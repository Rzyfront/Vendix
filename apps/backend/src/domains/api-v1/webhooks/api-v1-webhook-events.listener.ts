import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { invoice_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  V1_DOCUMENT_TYPES,
  toV1Document,
} from '../fiscal/api-v1-documents.service';
import { ApiV1WebhookEmitter } from './api-v1-webhook-emitter.service';
import type { ApiV1WebhookEvent } from './api-v1-webhook.constants';

/** Internal events this listener turns into partner webhooks. */
export const INVOICE_DIAN_REJECTED_EVENT = 'invoice.dian_rejected';
export const INVOICE_RADIAN_EVENT = 'invoice.radian_event';

/** Minimal payload every internal invoice event carries. */
export interface InvoiceSignal {
  invoice_id: number;
  store_id: number;
  /** SaaS invoices of the platform: `invoice_id` is a fiscal transmission. */
  platform_transmission?: boolean;
}

export interface RadianSignal extends InvoiceSignal {
  event_row_id: number;
  event_code: string;
  cude: string | null;
  status: string;
  issued_at: Date | string | null;
}

const V1_TYPES = Object.values(V1_DOCUMENT_TYPES) as invoice_type_enum[];

/**
 * Bridges the invoicing state machine to `/v1` webhooks. Only live documents
 * (simulations publish from `/v1` itself) and only the kinds `/v1` exposes
 * (sales invoice, credit/debit notes, support document and adjustment note),
 * of any origin (panel, POS, API).
 *
 * The document is re-read from the database with the store of the signal,
 * only when the store has a live subscription to one of the events: the
 * payload is always the public `V1Document`, never the internal event.
 * Errors are logged and swallowed: a webhook never fails an emission.
 */
@Injectable()
export class ApiV1WebhookEventsListener {
  private readonly logger = new Logger(ApiV1WebhookEventsListener.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly emitter: ApiV1WebhookEmitter,
  ) {}

  @OnEvent('invoice.accepted')
  async onAccepted(signal: InvoiceSignal): Promise<void> {
    // The platform's own SaaS invoices also emit `invoice.accepted`, with a
    // fiscal transmission id as `invoice_id`: never a store document.
    if (signal?.platform_transmission) return;
    await this.publish(signal, ['document.issued', 'document.accepted']);
  }

  // InvoiceFlowService emits `support_document.accepted` (not `invoice.accepted`)
  // for both `support_document` and `support_adjustment_note`.
  @OnEvent('support_document.accepted')
  async onSupportDocumentAccepted(signal: InvoiceSignal): Promise<void> {
    await this.onAccepted(signal);
  }

  @OnEvent(INVOICE_DIAN_REJECTED_EVENT)
  async onRejected(signal: InvoiceSignal): Promise<void> {
    await this.publish(signal, ['document.issued', 'document.rejected']);
  }

  @OnEvent(INVOICE_RADIAN_EVENT)
  async onRadianEvent(signal: RadianSignal): Promise<void> {
    if (signal?.status !== 'accepted') return;
    await this.publish(signal, ['document.radian_event'], {
      id: Number(signal.event_row_id),
      event_code: String(signal.event_code),
      cude: signal.cude ?? null,
      status: signal.status,
      issued_at: signal.issued_at
        ? new Date(signal.issued_at).toISOString()
        : null,
    });
  }

  private async publish(
    signal: InvoiceSignal,
    types: ApiV1WebhookEvent[],
    radian_event?: Parameters<ApiV1WebhookEmitter['publish']>[0]['radian_event'],
  ): Promise<void> {
    try {
      const store_id = Number(signal?.store_id);
      const invoice_id = Number(signal?.invoice_id);
      if (!Number.isInteger(store_id) || !Number.isInteger(invoice_id)) return;
      // Most stores never subscribe: skip the document read for them.
      if (!(await this.emitter.hasSubscribers(store_id, 'live', types))) return;
      const row = await this.prisma.withoutScope().invoices.findFirst({
        where: { id: invoice_id, store_id, invoice_type: { in: V1_TYPES } },
      });
      if (!row) return;
      const document = toV1Document(row as Record<string, any>);
      for (const type of types) {
        await this.emitter.publish({
          store_id,
          environment: 'live',
          type,
          document,
          radian_event,
        });
      }
    } catch (e) {
      this.logger.error(
        `Webhook listener failed for invoice ${signal?.invoice_id}: ${(e as Error)?.message}`,
      );
    }
  }
}
