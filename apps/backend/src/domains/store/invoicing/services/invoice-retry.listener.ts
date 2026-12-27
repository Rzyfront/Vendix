import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { StoreContextRunner } from '../../../../common/context/store-context-runner.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { InvoiceFlowService } from '../invoice-flow/invoice-flow.service';
import { InvoiceRetryQueueService } from './invoice-retry-queue.service';

export interface InvoiceRetryEvent {
  retry_queue_id: number;
  invoice_id: number;
  invoice_number: string;
  store_id: number;
  organization_id: number;
  attempt: number;
  max_attempts: number;
}

/**
 * Closes the DIAN retry loop. `InvoiceRetryJob` (cron) marks queue items as
 * 'processing' and emits `invoice.retry`; without this listener the items
 * stayed stuck in 'processing' forever.
 *
 * The cron runs outside an HTTP request, so there is no AsyncLocalStorage
 * tenant context. `StoreContextRunner.runInStoreContext()` establishes it from
 * the event's store_id (resolving the organization from the store row), which
 * lets the scoped `StorePrismaService` and `InvoiceFlowService.send()` operate
 * with normal tenant isolation — never `withoutScope()`.
 *
 * Re-transmission reuses `InvoiceFlowService.send()`, which is idempotent via
 * `FiscalTransmissionLedgerService.ensureInvoiceTransmission()` and re-checks
 * the fiscal gate / state machine on every attempt.
 *
 * The whole handler is wrapped in try/catch: a retry failure must never crash
 * the process — it only feeds the backoff via `markFailed()`.
 */
const IN_PROGRESS_RESCHEDULE_MS = 2 * 60 * 1000;

@Injectable()
export class InvoiceRetryListener {
  private readonly logger = new Logger(InvoiceRetryListener.name);

  constructor(
    private readonly context_runner: StoreContextRunner,
    private readonly prisma: StorePrismaService,
    private readonly invoice_flow: InvoiceFlowService,
    private readonly retry_queue: InvoiceRetryQueueService,
  ) {}

  /**
   * Whether the document already carries a contingency declaration.
   *
   * Read inside the store context so the scoped client applies tenant isolation.
   * Degrades to `false` on any failure: treating an unknown as non-contingency is
   * the conservative choice, because it never invents a 48 h obligation that the
   * tenant does not actually have.
   */
  private async isUnderContingency(
    invoice_id: number,
    store_id: number,
  ): Promise<boolean> {
    try {
      return await this.context_runner.runInStoreContext(store_id, async () => {
        const row = await this.prisma.invoices.findFirst({
          where: { id: invoice_id },
          select: { contingency_type: true },
        });
        return Boolean(row?.contingency_type);
      });
    } catch {
      return false;
    }
  }

  /** Best-effort reason for a send() that returned a non-accepted invoice. */
  private extractReason(sent: any): string {
    const pr = sent?.provider_response;
    let detail: string | undefined;
    if (typeof pr === 'string') detail = pr;
    else if (pr && typeof pr === 'object') {
      detail =
        pr.message ??
        pr.error ??
        (Array.isArray(pr.errors) && pr.errors.length
          ? pr.errors
              .map((e: any) => (typeof e === 'string' ? e : e?.message ?? JSON.stringify(e)))
              .join('; ')
          : undefined);
      if (detail !== undefined && typeof detail !== 'string') {
        detail = JSON.stringify(detail);
      }
    }
    return (
      detail ||
      `status=${sent?.status ?? 'unknown'} send_status=${sent?.send_status ?? 'unknown'}`
    ).slice(0, 2000);
  }

  @OnEvent('invoice.retry')
  async handleInvoiceRetry(event: InvoiceRetryEvent): Promise<void> {
    try {
      await this.context_runner.runInStoreContext(event.store_id, async () => {
        const invoice = await this.prisma.invoices.findFirst({
          where: { id: event.invoice_id },
          select: {
            id: true,
            status: true,
            invoice_type: true,
            invoice_number: true,
            contingency_type: true,
          },
        });

        if (!invoice) {
          this.logger.warn(
            `Retry skipped: invoice #${event.invoice_id} not found for store #${event.store_id}`,
          );
          await this.retry_queue.markFailed(
            event.retry_queue_id,
            `Invoice #${event.invoice_id} not found in store #${event.store_id}`,
          );
          return;
        }

        // Already accepted (e.g. a manual resend succeeded between cron runs):
        // close the queue item without re-transmitting.
        if (invoice.status === 'accepted') {
          this.logger.log(
            `Invoice #${invoice.id} (${invoice.invoice_number}) already accepted; closing retry item #${event.retry_queue_id}`,
          );
          await this.retry_queue.markSuccess(event.retry_queue_id);
          return;
        }

        // «En proceso», o rechazado con un reenvío sin respuesta: la DIAN pudo
        // recibirlo. Solo se le pregunta, nunca se vuelve a enviar. Con respuesta
        // definitiva se cierra el reintento: lo rechazado o no recibido lo reenvía
        // la persona después de revisarlo.
        if (
          (invoice.status === 'sent' || invoice.status === 'rejected') &&
          (invoice.invoice_type === 'support_document' ||
            invoice.invoice_type === 'support_adjustment_note')
        ) {
          if (
            invoice.status === 'rejected' &&
            !(await this.invoice_flow.hasUnconfirmedSupport(invoice.id))
          ) {
            await this.retry_queue.markSuccess(event.retry_queue_id);
            return;
          }
          const { outcome } = await this.invoice_flow.confirmSupportDocument(
            invoice.id,
          );
          if (outcome === 'in_process') {
            await this.retry_queue.markFailed(
              event.retry_queue_id,
              'La DIAN aún no responde por este documento',
            );
          } else {
            await this.retry_queue.markSuccess(event.retry_queue_id);
          }
          return;
        }

        this.logger.log(
          `Retrying DIAN transmission for invoice #${invoice.id} (${invoice.invoice_number}), attempt ${event.attempt}/${event.max_attempts}`,
        );

        const sent: any = await this.invoice_flow.send(event.invoice_id);

        if (sent?.status === 'accepted') {
          await this.retry_queue.markSuccess(event.retry_queue_id);
          this.logger.log(
            `Retry succeeded for invoice #${invoice.id} (${invoice.invoice_number})`,
          );
          return;
        }

        const reason = this.extractReason(sent);
        this.logger.warn(
          `Retry did not succeed for invoice #${invoice.id}: status=${sent?.status} reason=${reason}`,
        );
        await this.retry_queue.markFailed(event.retry_queue_id, reason);
      });
    } catch (error) {
      if ((error as any)?.errorCode === 'FISCAL_SEND_IN_PROGRESS') {
        try {
          await this.retry_queue.reschedule(
            event.retry_queue_id,
            IN_PROGRESS_RESCHEDULE_MS,
          );
          this.logger.log(
            `Invoice #${event.invoice_id} is already being transmitted; retry item #${event.retry_queue_id} rescheduled without consuming an attempt`,
          );
        } catch (resched_error) {
          this.logger.error(
            `Failed to reschedule retry item #${event.retry_queue_id}: ${
              resched_error instanceof Error ? resched_error.message : resched_error
            }`,
          );
        }
        return;
      }
      const message =
        error instanceof Error ? error.message : String(error ?? 'unknown');
      this.logger.warn(
        `Retry attempt ${event.attempt}/${event.max_attempts} failed for invoice #${event.invoice_id}: ${message}`,
      );
      try {
        // A document ALREADY under contingency stays contingency-eligible when
        // its retries run out: it was expedited legitimately under Anexo §12.2 and
        // must not be downgraded to `failed`, which would strip the 48 h
        // obligation the tenant still owes the DIAN.
        const under_contingency = await this.isUnderContingency(
          event.invoice_id,
          event.store_id,
        );
        await this.retry_queue.markFailed(
          event.retry_queue_id,
          message,
          under_contingency,
        );
      } catch (mark_error) {
        // Last line of defense: the listener must never bring the process down.
        this.logger.error(
          `Failed to mark retry item #${event.retry_queue_id} as failed: ${
            mark_error instanceof Error ? mark_error.message : mark_error
          }`,
        );
      }
    }
  }
}
