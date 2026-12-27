import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AccountsPayableService } from '../accounts-payable.service';

type ReceptionPayable = Parameters<
  AccountsPayableService['upsertPayableForReception']
>[0];

const MAX_ATTEMPTS = 3;
/**
 * Choques pasajeros: otra cuenta activa de la compra se guardó a la vez, la espera
 * del bloqueo pasó el límite de la transacción o hubo un abrazo mortal.
 */
const RETRYABLE_CODES = ['P2002', 'P2028', 'P2034'];

@Injectable()
export class ApEventsListener {
  private readonly logger = new Logger(ApEventsListener.name);

  constructor(private readonly ap_service: AccountsPayableService) {}

  // ─── PURCHASE ORDER RECEIVED ───────────────────────────────
  @OnEvent('purchase_order.received')
  async handlePurchaseOrderReceived(event: {
    purchase_order_id: number;
    reception_id: number;
    supplier_id: number;
    /** BRUTO contributed by this reception (neto + vat_deductible for O-48,
     *  or net alone for O-49). Per `vendix-tax-typing` compras post solo el
     *  escalar `vat_deductible`, sin `tax_breakdown`. */
    gross_reception_share: number;
    /** Solo en la recepción que cierra la orden: total que se debe por ella. */
    order_payable_total?: number;
    document_number?: string;
    organization_id: number;
    store_id?: number;
    currency?: string;
  }) {
    try {
      const ap = await this.upsertWithRetry({
        supplier_id: event.supplier_id,
        source_id: event.purchase_order_id,
        reception_id: event.reception_id,
        gross_reception_share: event.gross_reception_share,
        order_payable_total: event.order_payable_total,
        document_number: event.document_number,
        currency: event.currency,
        organization_id: event.organization_id,
        store_id: event.store_id,
      });

      this.logger.log(
        `AP #${ap.id} upserted for purchase_order #${event.purchase_order_id} (reception #${event.reception_id})`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to upsert AP for purchase_order #${event.purchase_order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * Nadie vuelve a mandar este aviso: un choque sin reintento perdía la deuda.
   * Repetir es seguro, cada recepción suma una sola vez (`ap_reception_links`).
   */
  private async upsertWithRetry(data: ReceptionPayable) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.ap_service.upsertPayableForReception(data);
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS || !RETRYABLE_CODES.includes(error?.code)) {
          throw error;
        }
        this.logger.warn(
          `Retrying AP for purchase_order #${data.source_id} (reception #${data.reception_id}) after ${error.code}`,
        );
      }
    }
  }

  // ─── EXPENSE APPROVED ──────────────────────────────────────
  @OnEvent('expense.approved')
  async handleExpenseApproved(event: {
    expense_id: number;
    supplier_id?: number;
    total_amount: number;
    document_number?: string;
    organization_id: number;
    store_id?: number;
    due_date?: Date;
    currency?: string;
    notes?: string;
  }) {
    // Only create AP if the expense has a supplier_id
    if (!event.supplier_id) return;

    try {
      const ap = await this.ap_service.createFromEvent({
        supplier_id: event.supplier_id,
        source_type: 'expense',
        source_id: event.expense_id,
        document_number: event.document_number,
        original_amount: event.total_amount,
        currency: event.currency,
        due_date: event.due_date,
        organization_id: event.organization_id,
        store_id: event.store_id,
        notes: event.notes,
      });

      this.logger.log(`AP #${ap.id} created for expense #${event.expense_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to create AP for expense #${event.expense_id}: ${error.message}`,
        error.stack,
      );
    }
  }
}
