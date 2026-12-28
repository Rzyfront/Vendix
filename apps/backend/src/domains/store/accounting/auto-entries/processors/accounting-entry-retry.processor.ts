import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Job } from 'bullmq';
import { RequestContextService } from '../../../../../common/context/request-context.service';
import {
  AutoEntryService,
  AutoEntryEventData,
  CREDIT_SALE_INTEREST_SOURCE,
  CREDIT_SALE_LIFECYCLE_SOURCE,
  isIntercompanySource,
  isTransferLossWithoutCost,
} from '../auto-entry.service';
import { ManualRefundDeliveryService, MANUAL_REFUND_DELIVERY_KEY } from '../manual-refund-delivery.service';
import {
  ACCOUNTING_ENTRY_RETRY_QUEUE,
  AccountingEntryRetryJob,
  AccountingEntryFailureService,
} from '../accounting-entry-failure.service';
import {
  MovementsService,
  REFUND_CASH_MOVEMENT_KEY,
} from '../../../cash-registers/movements/movements.service';
import { InvoiceFlowService } from '../../../invoicing/invoice-flow/invoice-flow.service';
import { SUPPORT_SETTLEMENT_KEY } from '../../../invoicing/support-documents/support-document-settlement.constants';

/**
 * Reintenta asientos automáticos fallidos. Reejecuta `postAutoEntry` con el
 * payload crudo guardado. El re-post es idempotente (createAutoEntry salta si
 * ya existe un asiento para el mismo `source_type/source_id/entity`), así que
 * un reintento nunca duplica. El re-throw en el catch deja que BullMQ aplique
 * el backoff exponencial hasta agotar `attempts`.
 *
 * Dos claves semánticas NO van a `postAutoEntry`: `manual_refund_delivery_v1`
 * (asiento de un refund manual) y `refund_cash_movement_v1` (movimiento de
 * caja de un refund en efectivo) — cada una va a su entrega durable. La
 * omisión de un abono de Cartera sin origen contabilizado (u3-21) reproduce
 * su handler (`replayArPaymentRegistered`), que vuelve a comprobar el origen.
 */
@Processor(ACCOUNTING_ENTRY_RETRY_QUEUE)
export class AccountingEntryRetryProcessor extends WorkerHost {
  private readonly logger = new Logger(AccountingEntryRetryProcessor.name);

  constructor(
    private readonly auto_entry_service: AutoEntryService,
    private readonly failure_service: AccountingEntryFailureService,
    private readonly manualRefundDelivery: ManualRefundDeliveryService,
    private readonly moduleRef: ModuleRef,
  ) {
    super();
  }

  async process(job: Job<AccountingEntryRetryJob>): Promise<void> {
    const { failure_id } = job.data;
    const failure = await this.failure_service.findOne(failure_id);
    if (!failure) {
      this.logger.warn(`Retry job for missing failure #${failure_id}; skipping`);
      return;
    }
    if (failure.resolved_at) {
      // Ya se resolvió (p.ej. por un reintento manual o el evento original).
      return;
    }
    if (failure.handler_key === MANUAL_REFUND_DELIVERY_KEY) {
      await this.manualRefundDelivery.deliver(failure_id);
      return;
    }
    if (failure.handler_key === REFUND_CASH_MOVEMENT_KEY) {
      // Release-853 (paso 6): el reintento (manual desde la bandeja o de
      // cola) de un movimiento de caja va a la entrega durable, NUNCA a
      // `postAutoEntry` — el payload no es un asiento contable. `ModuleRef`
      // perezoso (`strict: false`) en vez de importar CashRegistersModule:
      // evita cablear módulos entre dominios y con eso cualquier ciclo.
      const movements = this.moduleRef.get(MovementsService, {
        strict: false,
      });
      await movements.deliverRefundCashMovement(failure_id);
      return;
    }

    if (failure.handler_key === SUPPORT_SETTLEMENT_KEY) {
      await this.completeSupportSettlement(failure);
      return;
    }

    // u3-21 — a skipped Cartera abono (origin without its receivable debit)
    // stores the EVENT, not a journal: replaying the handler re-checks the
    // origin, so «Reintentar» never credits a receivable accounting never
    // debited. Still unposted → the same row stays open, no entry.
    const ar_payment_event = AutoEntryService.arPaymentReplayEvent(
      failure.event_payload,
    );
    if (failure.handler_key === 'ar_payment' && ar_payment_event) {
      await this.replayArPayment(failure_id, ar_payment_event);
      return;
    }

    let payload = this.keepLegacyAccounts(
      this.revive(failure.event_payload as unknown as AutoEntryEventData),
    );

    try {
      if (payload.source_type === 'purchase_vat_contribution') {
        const scope = this.validatePurchaseVatContributionScope(payload);
        const entry = await RequestContextService.run(
          {
            is_super_admin: false,
            is_owner: false,
            store_id: scope.store_id,
            organization_id: scope.organization_id,
            user_id: payload.user_id,
            request_id: `accounting-retry-${failure_id}`,
          },
          async () => {
            // Reconcile first: an earlier attempt may have posted the journal
            // but failed before linking it to its VAT contribution.
            const existing =
              await this.auto_entry_service.reconcilePurchaseVatContributionEntry(
                scope,
              );
            if (existing) {
              this.assertPurchaseVatContributionEntry(existing, scope);
              return existing;
            }

            const posted = await this.auto_entry_service.postAutoEntry(payload);
            if (!posted) return null;

            const linked =
              await this.auto_entry_service.reconcilePurchaseVatContributionEntry(
                scope,
                posted.id,
              );
            if (!linked) {
              throw new Error(
                `Could not link posted journal entry #${posted.id} to purchase VAT contribution #${scope.contribution_id}`,
              );
            }
            this.assertPurchaseVatContributionEntry(linked, scope, posted.id);
            return linked;
          },
        );

        if (!entry) {
          this.logger.warn(
            `Retry of auto-entry failure #${failure_id} produced NO entry ` +
              `(${payload.source_type}#${payload.source_id}); leaving it unresolved.`,
          );
          return;
        }
        await this.failure_service.markResolved(failure_id);
        this.logger.log(
          `Auto-entry failure #${failure_id} resolved on retry ` +
            `(${payload.source_type}#${payload.source_id})`,
        );
        return;
      }

      const context = {
        is_super_admin: false,
        is_owner: false,
        store_id: payload.store_id,
        organization_id: payload.organization_id,
        user_id: payload.user_id,
        request_id: `accounting-retry-${failure_id}`,
      };
      // QUI-1361: el aviso falló antes de armar su asiento. Se repite entero, y no
      // dejar asiento también es un resultado válido (ya no queda nada pendiente).
      if (payload.source_type === CREDIT_SALE_LIFECYCLE_SOURCE && payload.source_id) {
        const order_id = payload.source_id;
        await RequestContextService.run(context, () =>
          this.auto_entry_service.retryCreditSaleLifecycle({
            order_id,
            organization_id: payload.organization_id,
            user_id: payload.user_id,
          }),
        );
        await this.failure_service.markResolved(failure_id);
        this.logger.log(`Auto-entry failure #${failure_id} resolved on retry (order #${order_id})`);
        return;
      }

      // QUI-1399: igual con el paso de un anticipo que falló antes de su asiento.
      if (payload.employee_advance) {
        const { step, event } = payload.employee_advance;
        const done = await RequestContextService.run(context, () =>
          this.auto_entry_service.retryEmployeeAdvance(step, event),
        );
        if (done) await this.failure_service.markResolved(failure_id);
        this.logger.log(
          `Retry of auto-entry failure #${failure_id} (${payload.source_type}#${payload.source_id}): ` +
            (done ? 'resolved' : 'no entry, left open'),
        );
        return;
      }

      // QUI-1419: en orden y con las mismas comprobaciones de la primera vez. No se
      // relanza: entra cuando entre el asiento que espera, o al reintentarlo a mano.
      const hold = await this.auto_entry_service.retryHoldReason(payload);
      if (hold) {
        await this.failure_service.recordAttempt(failure_id, new Error(hold));
        if (!(await this.auto_entry_service.retryHoldReason(payload))) {
          await this.failure_service.enqueueRetry(failure_id);
        }
        this.logger.warn(`Retry of auto-entry failure #${failure_id} held: ${hold}`);
        return;
      }

      payload = await this.auto_entry_service.withDocumentDate(payload);
      const entry = await RequestContextService.run(
        context,
        async () => {
          // QUI-1400: also completes the balance between the two stores.
          if (isIntercompanySource(payload.source_type)) {
            return this.auto_entry_service.retryIntercompanyTransfer(payload);
          }
          if (isTransferLossWithoutCost(payload)) {
            return this.auto_entry_service.retryTransferLoss(payload);
          }
          // QUI-1451: la venta a crédito y sus intereses quedan en un mismo libro,
          // aunque uno se reintente después de cambiar de modo fiscal.
          if (['credit_sale.created', CREDIT_SALE_INTEREST_SOURCE].includes(payload.source_type)) {
            const book = await this.auto_entry_service.creditSaleBook(payload);
            if (book != null) payload.accounting_entity_id = book;
          }
          if (payload.source_type === 'expense.refunded') {
            payload = await this.auto_entry_service.refreshExpenseRefund(payload);
          }
          const posted =
            payload.source_type === 'payroll.approved' && payload.source_id
              ? await this.auto_entry_service.postRetriedPayrollAccrual(payload)
              : await this.auto_entry_service.postRetriedEntry(payload);
          // Before closing the failure, so an error here is retried too.
          if (
            posted &&
            ['credit_sale.created', CREDIT_SALE_INTEREST_SOURCE].includes(payload.source_type) &&
            payload.source_id
          ) {
            await this.auto_entry_service.voidRetriedCreditSale({
              order_id: payload.source_id,
              organization_id: payload.organization_id,
              user_id: payload.user_id,
            });
          }
          if (posted && payload.expense_kind === 'vendor_support_document') {
            await this.auto_entry_service.settleSupportDocumentEntry(payload);
          } else if (posted && payload.source_type === 'expense.approved' && payload.source_id) {
            await this.auto_entry_service.cancelRetriedExpense({
              expense_id: payload.source_id,
              organization_id: payload.organization_id,
              user_id: payload.user_id,
            });
          }
          // QUI-1451: el saldo que usó este documento puede estar en otro libro.
          if (posted) await this.auto_entry_service.carryAfterRetry(payload, posted);
          return posted;
        },
      );
      // CP-PURCHASE-TRANSPARENCY C.9 — `postAutoEntry` puede devolver `null`
      // sin lanzar (área contable inactiva, menos de dos líneas válidas). Antes
      // ese retorno nulo marcaba el fallo como RESUELTO: la bandeja se vaciaba
      // sola sin que ningún asiento existiera. La causa del salto ya quedó
      // escrita en la misma fila por `recordSkip`, así que aquí basta con no
      // mentir: sin asiento, el fallo sigue abierto. Una causación de nómina que
      // ya no aplica la cierra el propio servicio (QUI-1419).
      if (!entry) {
        this.logger.warn(
          `Retry of auto-entry failure #${failure_id} produced NO entry ` +
            `(${payload.source_type}#${payload.source_id ?? '?'}); not resolved by this retry.`,
        );
        return;
      }
      await this.failure_service.markResolved(failure_id);
      await this.auto_entry_service.retryEntriesWaitingFor(payload);
      this.logger.log(
        `Auto-entry failure #${failure_id} resolved on retry ` +
          `(${payload.source_type}#${payload.source_id ?? '?'})`,
      );
    } catch (error: any) {
      await this.failure_service.recordAttempt(failure_id, error as Error);
      this.logger.error(
        `Retry of auto-entry failure #${failure_id} failed: ${error.message}`,
      );
      throw error; // BullMQ aplica backoff / agota attempts
    }
  }

  private async replayArPayment(
    failure_id: number,
    event: NonNullable<ReturnType<typeof AutoEntryService.arPaymentReplayEvent>>,
  ): Promise<void> {
    try {
      // Worker: the tenant must not leak to code running outside the ALS.
      const entry = await RequestContextService.runIsolated(
        {
          is_super_admin: false,
          is_owner: false,
          store_id: event.store_id,
          organization_id: event.organization_id,
          user_id: event.user_id,
          request_id: `accounting-retry-${failure_id}`,
        },
        () => this.auto_entry_service.replayArPaymentRegistered(event),
      );
      if (!entry) {
        this.logger.warn(
          `Retry of auto-entry failure #${failure_id} produced NO entry ` +
            `(ar_payment#${event.ar_payment_id}); leaving it unresolved.`,
        );
        return;
      }
      await this.failure_service.markResolved(failure_id);
      this.logger.log(
        `Auto-entry failure #${failure_id} resolved on retry (ar_payment#${event.ar_payment_id})`,
      );
    } catch (error: any) {
      await this.failure_service.recordAttempt(failure_id, error as Error);
      this.logger.error(
        `Retry of auto-entry failure #${failure_id} failed: ${error.message}`,
      );
      throw error;
    }
  }

  /**
   * QUI-1382: los efectos de un documento soporte aceptado que fallaron. El
   * servicio los aplica una sola vez y cierra él mismo la fila.
   */
  private async completeSupportSettlement(failure: {
    id: number;
    organization_id: number;
    store_id: number | null;
    source_id: number | null;
    event_payload: unknown;
  }): Promise<void> {
    const { user_id } = (failure.event_payload ?? {}) as {
      user_id?: number | null;
    };
    try {
      await RequestContextService.run(
        {
          is_super_admin: false,
          is_owner: false,
          store_id: failure.store_id ?? undefined,
          organization_id: failure.organization_id,
          user_id: user_id ?? undefined,
          request_id: `accounting-retry-${failure.id}`,
        },
        () =>
          this.moduleRef
            .get(InvoiceFlowService, { strict: false })
            .completeSupportSettlement(Number(failure.source_id)),
      );
    } catch (error) {
      await this.failure_service.recordAttempt(failure.id, error as Error);
      throw error;
    }
  }

  /**
   * El payload viaja por JSON en la cola/BD, así que `entry_date` llega como
   * string ISO. Se rehidrata a `Date` para que la búsqueda del período fiscal
   * (`start_date lte / end_date gte`) opere con un valor temporal real.
   */
  private revive(payload: AutoEntryEventData): AutoEntryEventData {
    const raw = payload as unknown as { entry_date?: unknown };
    if (typeof raw.entry_date === 'string') {
      return { ...payload, entry_date: new Date(raw.entry_date) };
    }
    return payload;
  }

  /**
   * A payload stored before #1836 only has account codes, often grouping ones
   * (1105, 4135, 2408), and no mapping key. Without this mark the engine would
   * send those lines to «Partidas por Clasificar» and the failure would be
   * closed with no sale, cash or VAT recorded.
   */
  private keepLegacyAccounts(payload: AutoEntryEventData): AutoEntryEventData {
    const lines = payload.lines;
    if (payload.accounts_validated || !Array.isArray(lines)) return payload;
    if (lines.some((l) => l && (l.mapping || l.unresolved || l.posted_account))) {
      return payload;
    }
    return {
      ...payload,
      lines: lines.map((l) => (l ? { ...l, legacy_account: true as const } : l)),
    };
  }

  private validatePurchaseVatContributionScope(payload: AutoEntryEventData): {
    contribution_id: number;
    organization_id: number;
    accounting_entity_id: number;
    store_id: number;
  } {
    const values = {
      contribution_id: payload.source_id,
      organization_id: payload.organization_id,
      accounting_entity_id: payload.accounting_entity_id,
      store_id: payload.store_id,
    };
    for (const [key, value] of Object.entries(values)) {
      if (!Number.isSafeInteger(value) || (value as number) <= 0) {
        throw new Error(
          `Invalid ${key} on purchase VAT contribution retry payload`,
        );
      }
    }
    return values as {
      contribution_id: number;
      organization_id: number;
      accounting_entity_id: number;
      store_id: number;
    };
  }

  private assertPurchaseVatContributionEntry(
    entry: {
      id?: unknown;
      status?: unknown;
      source_type?: unknown;
      source_id?: unknown;
      organization_id?: unknown;
      accounting_entity_id?: unknown;
      store_id?: unknown;
    },
    scope: {
      contribution_id: number;
      organization_id: number;
      accounting_entity_id: number;
      store_id: number;
    },
    expected_entry_id?: number,
  ): void {
    if (
      !Number.isSafeInteger(entry?.id) ||
      (entry.id as number) <= 0 ||
      (expected_entry_id !== undefined && entry.id !== expected_entry_id) ||
      entry.status !== 'posted' ||
      entry.source_type !== 'purchase_vat_contribution' ||
      entry.source_id !== scope.contribution_id ||
      entry.organization_id !== scope.organization_id ||
      entry.accounting_entity_id !== scope.accounting_entity_id ||
      entry.store_id !== scope.store_id
    ) {
      throw new Error(
        `Purchase VAT contribution #${scope.contribution_id} did not resolve to the expected posted journal entry`,
      );
    }
  }
}
