import {
  RETURN_DECISION_COST_EVENT,
  type ReturnDecisionCostEvent,
} from '../../orders/shared/return-decision-cost.event';
import {
  ORDER_ITEM_RESTOCK_COST_EVENT,
  REFUND_RESTOCK_COST_EVENT,
  type OrderItemRestockCostEvent,
  type RefundRestockCostEvent,
} from '../../orders/shared/refund-restock-cost.event';
import type { CostExit } from '../../orders/shared/cost-exit';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { SUPPORT_ADJUSTMENT_ENTRY_SOURCE } from './support-document-entry';
import { AutoEntryService, AutoEntryLine, ExpenseEventKind, SupportDocumentAmounts } from './auto-entry.service';
import type { CreditSaleLifecycleEvent, EmployeeAdvanceMoneyEvent, EmployeeAdvanceStep, LoyaltyCreditEntryData, WalletCreditPart } from './auto-entry.service';
import { AccountMappingService } from '../account-mappings/account-mapping.service';
import { FiscalGateService } from '../../../../common/services/fiscal-gate.service';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { ManualRefundDeliveryService } from './manual-refund-delivery.service';
import {
  CREDIT_SURPLUS_RESOLVED_EVENT,
  type CreditSurplusResolvedEvent,
} from '../../payments/utils/credit-payment-legs.util';
import {
  BOOKED_SALE_CORRECTED,
  type BookedSaleCorrectedEvent,
} from '../../payments/utils/booked-sale-correction.util';
import { TaxBreakdownItem } from '@common/interfaces/tax-breakdown.interface';
import { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';

@Injectable()
export class AccountingEventsListener {
  private readonly logger = new Logger(AccountingEventsListener.name);

  constructor(
    private readonly auto_entry_service: AutoEntryService,
    private readonly account_mapping_service: AccountMappingService,
    private readonly fiscal_gate: FiscalGateService,
    private readonly platform_org_service: PlatformOrgService,
    private readonly entry_failure_service: AccountingEntryFailureService,
    @Optional() private readonly refund_delivery?: ManualRefundDeliveryService,
  ) {}

  /**
   * Gate de generación automática. Delega en FiscalGateService (fuente única
   * compartida con ModuleFlowGuard): el maestro `fiscal_status.<area>` decide,
   * `module_flows.accounting.<subflow>` refina. Resuelve la organización desde
   * el store cuando el evento no la trae; fail-closed si no se puede resolver
   * (default ESTRICTO: sin responsabilidad fiscal activa, no se generan asientos).
   *
   * `flow_key` es un subflow (payments, inventory, invoicing, payroll, …); el
   * gate lo mapea a su área fiscal gobernante vía SUBFLOW_TO_AREA.
   *
   * CP-PURCHASE-TRANSPARENCY C.9 — `organization_id` NO es opcional en la
   * práctica: todos los eventos lo traen y todos los llamadores lo pasan. Se
   * mantiene opcional solo por firma. La razón es concreta: una recepción en
   * bodega DE ORGANIZACIÓN llega con `store_id` indefinido, así que sin el
   * tercer argumento `org_id` caía a `0`, el gate devolvía `false` y el
   * manejador salía con un `return` desnudo. Dos de las 21 recepciones sin
   * asiento medidas en el entorno de referencia se explican exactamente así:
   * no era una decisión de configuración, era el gate resolviendo la
   * organización equivocada.
   */
  private async isFlowEnabled(
    store_id: number | undefined,
    flow_key: string,
    organization_id?: number,
  ): Promise<boolean> {
    const org_id =
      organization_id ?? (store_id ? await this.resolveOrgId(store_id) : 0);
    if (!org_id) return false;
    return this.fiscal_gate.isSubflowEnabled(
      org_id,
      store_id ?? null,
      flow_key,
    );
  }

  /**
   * CP-PURCHASE-TRANSPARENCY C.9 — variante INSTRUMENTADA de `isFlowEnabled`
   * para los flujos donde un asiento ausente descuadra inventario o cuentas por
   * pagar (compras, recepciones, ajustes). Cuando el gate dice «no», deja fila
   * en `accounting_entry_failures` con la causa `SKIPPED_FLOW_DISABLED` antes
   * de devolver `false`, de modo que un conteo «recepciones vs asientos» sea
   * respondible sin leer el log del contenedor — que cada despliegue borra.
   *
   * Deliberadamente NO se aplica a los eventos de alto volumen (ventas, pagos,
   * caja): una tienda con la contabilidad apagada a propósito llenaría la tabla
   * de bitácora con miles de filas por día y ahogaría los defectos reales. Los
   * flujos instrumentados tienen volumen acotado por operaciones de compra.
   */
  private async requireFlow(
    flow_key: string,
    ctx: {
      organization_id: number;
      store_id?: number;
      /** `source_type` del asiento que no se va a crear. */
      source_type: string;
      source_id?: number | null;
      event: unknown;
    },
  ): Promise<boolean> {
    if (
      await this.isFlowEnabled(ctx.store_id, flow_key, ctx.organization_id)
    ) {
      return true;
    }
    // C.9 — camino 2 de 4.
    await this.entry_failure_service.recordSkip({
      organization_id: ctx.organization_id,
      store_id: ctx.store_id,
      source_type: ctx.source_type,
      source_id: ctx.source_id,
      cause: 'SKIPPED_FLOW_DISABLED',
      detail:
        `El subflujo contable '${flow_key}' está apagado para la organización ` +
        `#${ctx.organization_id}${ctx.store_id ? ` / tienda #${ctx.store_id}` : ' (bodega de organización)'}. ` +
        `La operación de negocio se completó sin asiento.`,
      event_payload: ctx.event,
    });
    return false;
  }

  @OnEvent('invoice.accepted', { suppressErrors: false })
  async handleInvoiceAccepted(event: {
    financial_account_id?: number;
    invoice_id: number;
    invoice_number: string;
    invoice_type?: string;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    subtotal_amount: number;
    tax_amount: number;
    tax_breakdown?: TaxBreakdownItem[];
    withholding_breakdown?: WithholdingLine[];
    total_amount: number;
    user_id?: number;
    /** C4-followup: propagado desde invoice-flow.service.ts (updated.customer). */
    customer?: { id: number; name?: string; tax_id?: string };
    /** Platform document: `invoice_id` is a `fiscal_transmissions.id`. */
    platform_transmission?: boolean;
    /** Income of this sale when it is not the one of any invoice. */
    revenue_mapping_key?: string;
    /** The emitter already books this document elsewhere (reason code). */
    skip_auto_entry?: string;
  }) {
    try {
      if (event.skip_auto_entry) {
        this.logger.log(
          `invoice.accepted #${event.invoice_id}: no auto-entry ` +
            `(${event.skip_auto_entry}).`,
        );
        return;
      }
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'invoicing',
          event.organization_id,
        ))
      )
        return;

      // Una nota crédito aceptada llega por el MISMO evento invoice.accepted:
      // debe reversar la venta (DR devoluciones/impuestos, CR cartera), nunca
      // sumar ingresos. Una nota débito aumenta el cobro como factura normal.
      if (event.invoice_type === 'credit_note') {
        await this.auto_entry_service.onCreditNoteAccepted({
          invoice_id: event.invoice_id,
          organization_id: event.organization_id,
          store_id: event.store_id,
          accounting_entity_id: event.accounting_entity_id,
          subtotal: event.subtotal_amount,
          tax_amount: event.tax_amount,
          tax_breakdown: event.tax_breakdown,
          total: event.total_amount,
          user_id: event.user_id,
          platform_transmission: event.platform_transmission,
        });
        this.logger.log(
          `Auto-entry (credit note reversal) created for invoice.accepted #${event.invoice_id}`,
        );
        return;
      }

      await this.auto_entry_service.onInvoiceValidated({
        financial_account_id: event.financial_account_id,
        invoice_id: event.invoice_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        subtotal: event.subtotal_amount,
        tax_amount: event.tax_amount,
        // Plan Despacho Economía — FASE 4 paso 14. Propagar el monto del flete
        // para que el split producto/flete se contabilice correctamente.
        shipping_amount: (event as any).shipping_amount ?? 0,
        tax_breakdown: event.tax_breakdown,
        withholding_breakdown: event.withholding_breakdown,
        total: event.total_amount,
        user_id: event.user_id,
        customer: event.customer,
        platform_transmission: event.platform_transmission,
        revenue_mapping_key: event.revenue_mapping_key,
      });
      this.logger.log(
        `Auto-entry created for invoice.accepted #${event.invoice_id}`,
      );
      // H3.7 — the invoice of a guest folio crosses the advance its payments
      // left in 2805 against the receivable it just booked. A platform
      // transmission id is not an `invoices` id: never cross a tenant folio.
      if (!event.financial_account_id && !event.platform_transmission) {
        await this.handleLodgingFolioInvoiced(event);
      }
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for invoice.accepted #${event.invoice_id}: ${error.message}`,
        error.stack,
      );
      if (event.financial_account_id) throw error;
    }
  }

  @OnEvent('support_document.accepted')
  async handleSupportDocumentAccepted(event: {
    invoice_id: number;
    invoice_number: string;
    invoice_type?: string;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    subtotal_amount: number;
    discount_amount?: number;
    tax_amount: number;
    withholding_amount?: number;
    withholding_breakdown?: WithholdingLine[];
    total_amount: number;
    supplier_id?: number;
    expense_account_code?: string;
    tax_breakdown?: TaxBreakdownItem[];
    written_off_amount?: number;
    purchase_order_id?: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'purchases',
          event.organization_id,
        ))
      )
        return;
      // Same switch as `ap.written_off`: without that entry there is no income
      // to take back.
      const written_off_amount =
        event.written_off_amount &&
        (await this.isFlowEnabled(event.store_id, 'ar_ap', event.organization_id))
          ? event.written_off_amount
          : 0;
      await this.auto_entry_service.onSupportDocumentAccepted({
        invoice_id: event.invoice_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        subtotal: Number(event.subtotal_amount),
        discount_amount: Number(event.discount_amount || 0),
        tax_amount: Number(event.tax_amount || 0),
        withholding_amount: Number(event.withholding_amount || 0),
        withholding_breakdown: event.withholding_breakdown,
        total: Number(event.total_amount),
        user_id: event.user_id,
        is_adjustment_note: event.invoice_type === 'support_adjustment_note',
        expense_account_code: event.expense_account_code,
        tax_breakdown: event.tax_breakdown,
        written_off_amount,
        purchase_order_id: event.purchase_order_id,
      });
      this.logger.log(
        `Auto-entry created for support_document.accepted #${event.invoice_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for support_document.accepted #${event.invoice_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('payment.received', { suppressErrors: false })
  async handlePaymentReceived(event: {
    financial_account_id?: number;
    payment_id: number;
    store_id: number;
    organization_id: number;
    order_id: number;
    order_number: string;
    amount: number;
    /** Lo que entró, si solo una parte (`amount`) se asienta. */
    received_amount?: number;
    /** QUI-1311 — orden sin ítems activos: un borrador no la hace facturada. */
    emptied_order?: boolean;
    subtotal_amount?: number;
    tax_amount?: number;
    tax_breakdown?: TaxBreakdownItem[];
    withholding_breakdown?: WithholdingLine[];
    discount_amount?: number;
    /**
     * Flete NETO (`shipping_cost − shipping_tax_amount`) para 414505 en la
     * rama sin factura. Sin él el asiento no cuadra cuando hay envío.
     */
    shipping_amount?: number;
    /** GAP-6 — propina (sin IVA): pasivo custodio, línea CR en el asiento. */
    tip_amount?: number;
    currency: string;
    payment_method: string;
    user_id?: number;
    /** C4-followup: propagado desde payments.service.ts (order.customer_id). */
    customer?: { id: number; name?: string; tax_id?: string };
    /**
     * Set by the dispatch-route settlement when the stop's order is a credit
     * sale (payment_form '2'). That collection is booked once by
     * `installment_payment.received` (DR Caja / CR CxC); booking it here too
     * would debit cash twice and recognise revenue again ("venta directa").
     */
    source_type?: string;
    credit_order_collection?: boolean;
    /**
     * Real `orders.id` of a route collection (the route event keeps
     * `order_id` null on purpose). Lets the entry resolve the invoice branch.
     */
    accounting_order_id?: number;
  }) {
    try {
      if (event.source_type === 'dispatch_route' && event.credit_order_collection) {
        return;
      }
      // QUI-1311 — entró dinero, pero todo quedó por conciliar: no hay venta.
      if (Number(event.received_amount) > 0 && Number(event.amount) === 0) return;
      const is_route_collection = event.source_type === 'dispatch_route';
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'payments',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onPaymentReceived({
        financial_account_id: event.financial_account_id,
        payment_id: event.payment_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        order_id: is_route_collection
          ? (event.accounting_order_id ?? event.order_id)
          : event.order_id,
        order_number: event.order_number,
        payment_method: event.payment_method,
        amount: Number(event.amount),
        subtotal_amount:
          event.subtotal_amount != null
            ? Number(event.subtotal_amount)
            : undefined,
        tax_amount:
          event.tax_amount != null ? Number(event.tax_amount) : undefined,
        tax_breakdown: event.tax_breakdown,
        withholding_breakdown: event.withholding_breakdown,
        discount_amount:
          event.discount_amount != null
            ? Number(event.discount_amount)
            : undefined,
        shipping_amount:
          event.shipping_amount != null
            ? Number(event.shipping_amount)
            : undefined,
        tip_amount:
          event.tip_amount != null ? Number(event.tip_amount) : undefined,
        user_id: event.user_id,
        customer: event.customer,
        ...(is_route_collection ? { route_collection: true } : {}),
        ...(event.emptied_order ? { emptied_order: true } : {}),
      });
      this.logger.log(
        `Auto-entry created for payment.received #${event.payment_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for payment.received: ${error.message}`,
        error.stack,
      );
      if (event.financial_account_id) throw error;
    }
  }

  /**
   * platform_invoice.payment_received — cobro de una factura de PLATAFORMA a
   * crédito (superadmin). Sin `store_id`: gate por organización. Delega en
   * `AutoEntryService.onPlatformInvoicePaymentReceived` (DR caja/bancos,
   * CR 1305). Nunca lanza hacia el emisor: el pago de negocio ya se guardó.
   */
  @OnEvent('platform_invoice.payment_received')
  async handlePlatformInvoicePaymentReceived(event: {
    organization_id: number;
    accounting_entity_id: number;
    evidence_id: number;
    transmission_id?: number;
    document_number: string;
    amount: number;
    payment_method: string;
    paid_at: string;
    reference?: string | null;
    user_id?: number | null;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          undefined,
          'payments',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onPlatformInvoicePaymentReceived({
        organization_id: event.organization_id,
        accounting_entity_id: event.accounting_entity_id,
        evidence_id: event.evidence_id,
        transmission_id: event.transmission_id,
        document_number: event.document_number,
        amount: Number(event.amount),
        payment_method: event.payment_method,
        paid_at: event.paid_at,
        reference: event.reference,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for platform_invoice.payment_received #${event.evidence_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for platform_invoice.payment_received #${event.evidence_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * platform_invoice.payment_refunded — el dinero de ese cobro volvió al
   * cliente (DR 1305, CR caja/bancos). Mismo contrato que el cobro.
   */
  @OnEvent('platform_invoice.payment_refunded')
  async handlePlatformInvoicePaymentRefunded(event: {
    organization_id: number;
    accounting_entity_id: number;
    evidence_id: number;
    transmission_id?: number;
    document_number: string;
    amount: number;
    payment_method: string;
    paid_at: string;
    reference?: string | null;
    user_id?: number | null;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          undefined,
          'payments',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onPlatformInvoicePaymentRefunded({
        organization_id: event.organization_id,
        accounting_entity_id: event.accounting_entity_id,
        evidence_id: event.evidence_id,
        transmission_id: event.transmission_id,
        document_number: event.document_number,
        amount: Number(event.amount),
        payment_method: event.payment_method,
        paid_at: event.paid_at,
        reference: event.reference,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for platform_invoice.payment_refunded #${event.evidence_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for platform_invoice.payment_refunded #${event.evidence_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * payment.voided — reversa el asiento de `payment.received` cuando se anula
   * un pago ya asentado (`OrderFlowService.cancelPayment`). Delega en
   * `AutoEntryService.onPaymentVoided`, que localiza el asiento original por
   * `source_type='payment.received', source_id=payment_id` (la misma clave
   * que fija `onPaymentReceived`) y postea su espejo invertido. Idempotente y
   * nunca lanza hacia el emisor: la anulación del pago de negocio ya se
   * completó y no debe revertirse por un fallo contable.
   */
  @OnEvent('payment.voided')
  async handlePaymentVoided(event: {
    store_id: number;
    organization_id: number;
    order_id: number;
    payment_id: number;
    amount: number;
    payment_method: string | null;
    user_id: number | null;
    reason: 'payment_cancelled';
  }) {
    try {
      // El abono a crédito se asienta bajo `installments` y la cuota inicial bajo
      // `credit_sales`: basta que uno esté activo para que exista un asiento.
      let enabled = false;
      for (const flow of ['payments', 'installments', 'credit_sales']) {
        enabled ||= await this.isFlowEnabled(event.store_id, flow, event.organization_id);
      }
      if (!enabled) return;
      await this.auto_entry_service.onPaymentVoided({
        payment_id: event.payment_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        order_id: event.order_id,
        user_id: event.user_id ?? undefined,
      });
      this.logger.log(
        `Auto-entry reversal processed for payment.voided #${event.payment_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to reverse auto-entry for payment.voided #${event.payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * QUI-1440 — se canceló un producto entregado y los abonos habían asentado un impuesto que
   * la cuenta ya no tiene. No lanza hacia el emisor: la cancelación ya se completó.
   */
  @OnEvent(BOOKED_SALE_CORRECTED)
  async handleBookedSaleCorrected(event: BookedSaleCorrectedEvent) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      await this.auto_entry_service.onBookedSaleCorrected(event);
      this.logger.log(`Auto-entry processed for ${BOOKED_SALE_CORRECTED} #${event.event_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to process ${BOOKED_SALE_CORRECTED} #${event.event_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * QUI-1361 — venta a crédito cancelada: reversa lo que quede de su asiento.
   * No lanza hacia el emisor: la cancelación ya se completó.
   */
  @OnEvent('credit_sale.voided')
  async handleCreditSaleVoided(event: CreditSaleLifecycleEvent) {
    await this.runCreditSaleLifecycle('credit_sale.voided', event, () =>
      this.auto_entry_service.onCreditSaleVoided(event),
    );
  }

  /** Se canceló un producto de una venta a crédito: sale de la venta y de la cartera. */
  @OnEvent('credit_sale.reduced')
  async handleCreditSaleReduced(event: CreditSaleLifecycleEvent) {
    await this.runCreditSaleLifecycle('credit_sale.reduced', event, () =>
      this.auto_entry_service.onCreditSaleReduced(event),
    );
  }

  /** QUI-1361 — reactivar esa venta la devuelve a la contabilidad. */
  @OnEvent('credit_sale.reactivated')
  async handleCreditSaleReactivated(event: CreditSaleLifecycleEvent) {
    await this.runCreditSaleLifecycle('credit_sale.reactivated', event, () =>
      this.auto_entry_service.onCreditSaleReactivated(event),
    );
  }

  private async runCreditSaleLifecycle(
    name: string,
    event: CreditSaleLifecycleEvent,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'credit_sales', event.organization_id))) return;
      await run();
      this.logger.log(`Auto-entry processed for ${name} #${event.order_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to process ${name} #${event.order_id}: ${error.message}`,
        error.stack,
      );
      await this.auto_entry_service.recordCreditSaleLifecycleFailure(event, error);
    }
  }

  @OnEvent('credit_sale.created')
  async handleCreditSaleCreated(event: {
    order_id: number;
    organization_id: number;
    store_id?: number;
    order_number?: string;
    subtotal_amount: number;
    tax_amount: number;
    tax_breakdown?: TaxBreakdownItem[];
    withholding_breakdown?: WithholdingLine[];
    discount_amount?: number;
    /**
     * Plan Despacho Economía — FASE 4. Monto del flete de la venta a crédito.
     * En crédito, `subtotal_amount` YA excluye el flete y `total_amount` lo
     * incluye; sin esta línea CR el asiento no cuadra (DR CxC = grand_total).
     */
    shipping_amount?: number;
    total_amount: number;
    /** Propina (sin IVA) incluida en total_amount; se acredita a su pasivo. */
    tip_amount?: number;
    /** QUI-1398 — intereses pactados; no van en total_amount. */
    interest_amount?: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'credit_sales',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onCreditSaleCreated({
        order_id: event.order_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        order_number: event.order_number,
        subtotal_amount: Number(event.subtotal_amount),
        tax_amount: Number(event.tax_amount),
        tax_breakdown: event.tax_breakdown,
        withholding_breakdown: event.withholding_breakdown,
        discount_amount:
          event.discount_amount != null
            ? Number(event.discount_amount)
            : undefined,
        shipping_amount: Number(event.shipping_amount ?? 0),
        total_amount: Number(event.total_amount),
        tip_amount: Number(event.tip_amount ?? 0),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for credit_sale.created order #${event.order_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for credit_sale.created order #${event.order_id}: ${error.message}`,
        error.stack,
      );
    }
    if (Number(event.interest_amount ?? 0) > 0) await this.postCreditSaleInterest(event);
  }

  /** Aparte: si el asiento de la venta falla, el de los intereses entra igual. */
  private async postCreditSaleInterest(event: {
    order_id: number;
    organization_id: number;
    store_id?: number;
    order_number?: string;
    interest_amount?: number;
    user_id?: number;
  }): Promise<void> {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'credit_sales', event.organization_id))) return;
      await this.auto_entry_service.onCreditSaleInterest({
        order_id: event.order_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        order_number: event.order_number,
        interest_amount: Number(event.interest_amount),
        user_id: event.user_id,
      });
    } catch (error) {
      this.logger.error(
        `Failed to create interest auto-entry for credit sale #${event.order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * QUI-1307 — orden de $0 (cupón del 100 %) cerrada sin cobro desde el
   * detalle. Sin pago no hay `payment.received`; este asiento deja el mismo
   * rastro de la venta (DR descuento / CR ingreso + impuestos). Mismo flujo
   * `payments` que el asiento de la venta POS que reemplaza.
   */
  @OnEvent('order.zero_total_sale')
  async handleZeroTotalSale(event: {
    order_id: number;
    organization_id?: number;
    store_id: number;
    order_number?: string;
    subtotal_amount: number;
    tax_amount: number;
    tax_breakdown?: TaxBreakdownItem[];
    discount_amount: number;
    shipping_amount?: number;
    user_id?: number;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id = event.organization_id || (await this.resolveOrgId(event.store_id));
      const entry = await this.auto_entry_service.onZeroTotalSale({
        order_id: event.order_id,
        organization_id,
        store_id: event.store_id,
        order_number: event.order_number,
        subtotal_amount: Number(event.subtotal_amount),
        tax_amount: Number(event.tax_amount),
        tax_breakdown: event.tax_breakdown,
        discount_amount: Number(event.discount_amount),
        shipping_amount: Number(event.shipping_amount ?? 0),
        user_id: event.user_id,
      });
      if (entry) {
        this.logger.log(`Auto-entry created for order.zero_total_sale - order ${event.order_id}`);
      }
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for order.zero_total_sale - order ${event.order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * QUI-1159 — abono inicial cobrado al crear una venta a crédito (libre o en
   * cuotas). `credit_sale.created` debita la CxC por el total; este asiento
   * baja la CxC por lo abonado (DR caja/banco / CR CxC) y, si fue
   * transferencia, debita la cuenta PUC del banco elegido. Va bajo el mismo
   * flujo `credit_sales` que el débito original, para que ambos queden juntos.
   * Evento propio (no `installment_payment.received`): la CxC ya cuenta este
   * pago al nacer y aquel evento lo volvería a registrar.
   */
  @OnEvent('credit_sale.initial_payment_received')
  async handleCreditSaleInitialPayment(event: {
    payment_id: number;
    order_id: number;
    order_number: string;
    store_id: number;
    organization_id?: number;
    amount: number;
    store_payment_method_id: number;
    bank_account_id?: number | null;
    customer_id?: number | null;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'credit_sales',
          event.organization_id,
        ))
      )
        return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onInstallmentPaymentReceived({
        credit_id: event.order_id,
        installment_id: 0,
        payment_id: event.payment_id,
        amount: Number(event.amount),
        store_id: event.store_id,
        organization_id,
        store_payment_method_id: event.store_payment_method_id,
        bank_account_id: event.bank_account_id ?? null,
        credit_number: event.order_number,
        installment_number: 0,
        customer_id: event.customer_id ?? 0,
        order_id: event.order_id,
        user_id: event.user_id,
        description: `Abono inicial - Venta a crédito ${event.order_number}`,
      });
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for credit_sale.initial_payment_received payment #${event.payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('expense.approved')
  async handleExpenseApproved(event: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    user_id?: number;
    expense_date?: Date | null;
    expense_kind?: ExpenseEventKind;
    support_document?: SupportDocumentAmounts;
  }) {
    try {
      // Pass organization_id so platform-scoped expenses (store_id null, e.g.
      // vendor support documents) resolve the fiscal gate instead of falling
      // back to org_id=0 and being silently skipped.
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'expenses',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onExpenseApproved({
        expense_id: event.expense_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        user_id: event.user_id,
        expense_date: event.expense_date,
        expense_kind: event.expense_kind,
        support_document: event.support_document,
      });
      this.logger.log(
        `Auto-entry created for expense.approved #${event.expense_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for expense.approved #${event.expense_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** QUI-1381: nota de ajuste a un documento soporte de la plataforma. */
  @OnEvent(SUPPORT_ADJUSTMENT_ENTRY_SOURCE)
  async handleSupportDocumentAdjusted(
    event: Parameters<AutoEntryService['onSupportDocumentAdjusted']>[0],
  ) {
    try {
      if (
        !(await this.isFlowEnabled(
          undefined,
          'expenses',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onSupportDocumentAdjusted(event);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for support adjustment #${event.adjustment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('expense.paid')
  async handleExpensePaid(event: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    user_id?: number;
    paid_at?: Date | null;
    payment_source?: string | null;
    bank_account_id?: number | null;
    expense_kind?: ExpenseEventKind;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'expenses',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onExpensePaid({
        expense_id: event.expense_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        user_id: event.user_id,
        paid_at: event.paid_at,
        payment_source: event.payment_source,
        bank_account_id: event.bank_account_id,
        expense_kind: event.expense_kind,
      });
      this.logger.log(
        `Auto-entry created for expense.paid #${event.expense_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for expense.paid #${event.expense_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // QUI-1399: el dinero de un anticipo a un empleado (mismo interruptor que la
  // nómina que lo descuenta).
  @OnEvent('employee_advance.delivered')
  async handleEmployeeAdvanceDelivered(event: EmployeeAdvanceMoneyEvent) {
    await this.bookEmployeeAdvance('delivered', event);
  }

  @OnEvent('employee_advance.payment')
  async handleEmployeeAdvancePayment(event: EmployeeAdvanceMoneyEvent) {
    await this.bookEmployeeAdvance('payment', event);
  }

  @OnEvent('employee_advance.cancelled')
  async handleEmployeeAdvanceCancelled(event: EmployeeAdvanceMoneyEvent) {
    await this.bookEmployeeAdvance('cancelled', event);
  }

  private async bookEmployeeAdvance(
    step: EmployeeAdvanceStep,
    event: EmployeeAdvanceMoneyEvent,
  ) {
    try {
      // El pago y la cancelación siguen a la entrega: si ya está en los libros y
      // el interruptor está apagado, esperan en la bandeja en vez de perderse.
      if (
        step === 'delivered' &&
        !(await this.isFlowEnabled(
          event.store_id,
          'payroll',
          event.organization_id,
        ))
      )
        return;
      if (await this.auto_entry_service.bookEmployeeAdvance(step, event)) {
        this.logger.log(
          `Auto-entry created for employee_advance.${step} #${event.advance_id}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for employee_advance.${step} #${event.advance_id}: ${error.message}`,
        error.stack,
      );
      await this.auto_entry_service.recordEmployeeAdvanceFailure(step, event, error);
    }
  }

  // `payroll.approved` (P-FQ3.1 = A): lo emite `PayrollFlowService.approve()`
  // SOLO para tiendas que no transmiten nómina electrónica, así la causación
  // (gasto + retención) nace al aprobar. La ruta electrónica entra por
  // `payroll.dian_accepted`. Ambas llegan a `onPayrollApproved`, idempotente por
  // corrida (`source_type` 'payroll.approved' + `source_id`=run id y
  // `payroll_runs.accounting_entry_id`), de modo que una aceptación DIAN posterior
  // no duplica el asiento. El pago entra por `payroll.paid`.
  @OnEvent('payroll.approved')
  async handlePayrollApproved(event: Parameters<AccountingEventsListener['handlePayrollDianAccepted']>[0]) {
    await this.createPayrollAcceptedEntry(event);
  }

  @OnEvent('payroll.dian_accepted')
  async handlePayrollDianAccepted(event: {
    payroll_run_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    total_earnings: number;
    total_employer_costs: number;
    total_deductions: number;
    total_net_pay: number;
    health_deduction: number;
    pension_deduction: number;
    /** B1: suma de retenciones laborales (retefuente del empleado). */
    total_retention?: number;
    approved_by: number;
    cost_center_breakdown?: Record<
      string,
      { earnings: number; employer_costs: number }
    >;
  }) {
    await this.createPayrollAcceptedEntry(event);
  }

  private async createPayrollAcceptedEntry(event: {
    payroll_run_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    total_earnings: number;
    total_employer_costs: number;
    total_deductions: number;
    total_net_pay: number;
    health_deduction: number;
    pension_deduction: number;
    /** B1: suma de retenciones laborales (retefuente del empleado). */
    total_retention?: number;
    approved_by: number;
    cost_center_breakdown?: Record<
      string,
      { earnings: number; employer_costs: number }
    >;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'payroll',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onPayrollApproved({
        payroll_run_id: event.payroll_run_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        total_earnings: Number(event.total_earnings),
        total_employer_costs: Number(event.total_employer_costs),
        total_deductions: Number(event.total_deductions),
        total_net_pay: Number(event.total_net_pay),
        health_deduction: Number(event.health_deduction),
        pension_deduction: Number(event.pension_deduction),
        total_retention:
          event.total_retention !== undefined
            ? Number(event.total_retention)
            : undefined,
        user_id: event.approved_by,
        cost_center_breakdown: event.cost_center_breakdown,
      });
      this.logger.log(
        `Auto-entry created for payroll.approved #${event.payroll_run_id} (consolidated)`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for payroll.approved #${event.payroll_run_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('payroll.paid')
  async handlePayrollPaid(event: {
    payroll_run_id: number;
    organization_id: number;
    store_id?: number;
    user_id?: number;
    payroll_items: Array<{
      payroll_item_id: number;
      employee_id: number;
      cost_center: string;
      /** C4-followup: propagado desde payroll-flow.service.ts (item.employee). */
      employee_name?: string;
      employee_document?: string;
      earnings: any;
      deductions: any;
      employer_costs: any;
      provisions: any;
      net_pay: number;
    }>;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'payroll',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onPayrollPaid({
        payroll_run_id: event.payroll_run_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        user_id: event.user_id,
        payroll_items: event.payroll_items ?? [],
      });
      this.logger.log(
        `Auto-entries created for payroll.paid #${event.payroll_run_id} (${event.payroll_items?.length ?? 0} employees)`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entries for payroll.paid #${event.payroll_run_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('order.completed')
  async handleOrderCompleted(event: {
    order_id: number;
    order_number: string;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'inventory',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onOrderCompleted({
        order_id: event.order_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        total_cost: Number(event.total_cost),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for order.completed #${event.order_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for order.completed #${event.order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('production.sale_waste')
  async handleProductionSaleWaste(event: {
    production_order_id: number;
    order_id: number;
    organization_id: number;
    store_id?: number;
    product_name: string;
    quantity: number;
    total_cost: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'inventory',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onProductionSaleWaste({
        production_order_id: event.production_order_id,
        order_id: event.order_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        product_name: event.product_name,
        quantity: Number(event.quantity),
        total_cost: Number(event.total_cost),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for production.sale_waste #${event.production_order_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for production.sale_waste #${event.production_order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('production.sale_cogs')
  async handleProductionSaleCogs(event: {
    production_order_id: number;
    order_id: number;
    organization_id: number;
    store_id?: number;
    /** Number, or a Decimal string: normalized with Number() below. */
    total_cost: number | string;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'inventory',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onProductionSaleCogs({
        production_order_id: event.production_order_id,
        order_id: event.order_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        total_cost: Number(event.total_cost),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for production.sale_cogs #${event.production_order_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for production.sale_cogs #${event.production_order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('production.completed')
  async handleProductionCompleted(event: {
    production_order_id: number;
    organization_id: number;
    store_id?: number;
    product_name: string;
    produced_qty: number;
    produced_unit_cost: number;
    total_cost: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'inventory',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onProductionCompleted({
        production_order_id: event.production_order_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        product_name: event.product_name,
        produced_qty: Number(event.produced_qty),
        produced_unit_cost: Number(event.produced_unit_cost),
        total_cost: Number(event.total_cost),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for production.completed #${event.production_order_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for production.completed #${event.production_order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('kitchen.fired')
  async handleKitchenFired(event: {
    kitchen_ticket_id: number;
    order_id: number;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    consumed_line_count: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'inventory',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onKitchenFired({
        kitchen_ticket_id: event.kitchen_ticket_id,
        order_id: event.order_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        total_cost: Number(event.total_cost),
        consumed_line_count: Number(event.consumed_line_count),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for kitchen.fired ticket #${event.kitchen_ticket_id} (order #${event.order_id})`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for kitchen.fired #${event.kitchen_ticket_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('scheduled_order.produced')
  async handleScheduledOrderProduced(event: {
    schedule_id: number;
    order_id: number;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    consumed_line_count: number;
    user_id?: number;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'inventory', event.organization_id))) return;
      await this.auto_entry_service.onScheduledOrderProduced(event);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for scheduled_order.produced #${event.schedule_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('refund.completed')
  async handleRefundCompleted(event: {
    refund_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    tax_amount?: number;
    tax_breakdown?: TaxBreakdownItem[];
    return_type?: string;
    user_id?: number;
    // REFUND OVERHAUL — emitted by RefundFlowService since step 3. Drives
    // the credit-side mapping key in onRefundCompleted (1105/1110/2335).
    refund_method?: string;
    /** Base de productos devuelta; separa la base neta del envío. */
    subtotal?: number;
    /** Envío devuelto BRUTO; su base neta se reversa contra 414505. */
    shipping?: number;
    /** Canal EFECTIVO de salida del dinero (resolveEffectiveRefundChannel). */
    effective_channel?: string;
    /** Orden del refund (refund-flow) o de la devolución (return-orders). */
    order_id?: number;
    /** `return_order` ⇒ `refund_id` es `return_orders.id`. */
    source?: 'return_order';
    /** Manual completion has a transactional delivery row; never post twice. */
    accounting_delivery?: 'manual_durable' | 'not_booked';
    /** QUI-1397 — that row, when nobody has delivered it yet: it is posted here. */
    delivery_id?: number;
    /** QUI-576 (P0-2) — retención sufrida reversada (CR 1355xx). */
    withholding_reversal?: WithholdingLine[];
    /** QUI-1231 — part of `amount` that returns the tip (its liability). */
    tip_amount?: number;
    /** `amount` by channel, when part goes back to the wallet and the rest does not. */
    payouts?: { effective_channel: string; amount: number }[];
  }) {
    if (event.delivery_id != null) return this.deliverRefund(event.delivery_id);
    // `not_booked` (QUI-1311): el cobro devuelto nunca se asentó, no hay qué reversar.
    if (event.accounting_delivery) return;
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'returns',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onRefundCompleted({
        refund_id: event.refund_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        tax_amount:
          event.tax_amount != null ? Number(event.tax_amount) : undefined,
        tax_breakdown: event.tax_breakdown,
        return_type: event.return_type,
        user_id: event.user_id,
        refund_method: event.refund_method,
        subtotal: event.subtotal != null ? Number(event.subtotal) : undefined,
        shipping: event.shipping != null ? Number(event.shipping) : undefined,
        effective_channel: event.effective_channel,
        order_id: event.order_id != null ? Number(event.order_id) : undefined,
        source: event.source === 'return_order' ? 'return_order' : undefined,
        ...(event.withholding_reversal?.length
          ? { withholding_reversal: event.withholding_reversal }
          : {}),
        ...(Number(event.tip_amount ?? 0) > 0
          ? { tip_amount: Number(event.tip_amount) }
          : {}),
        ...(event.payouts?.length ? { payouts: event.payouts } : {}),
      });
      this.logger.log(
        `Auto-entry created for refund.completed #${event.refund_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for refund.completed #${event.refund_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** The row stays saved until its entry is posted: if it fails, the queue retries it. */
  private async deliverRefund(delivery_id: number): Promise<void> {
    try {
      await this.refund_delivery?.deliver(delivery_id);
    } catch (error) {
      this.logger.error(`Refund delivery #${delivery_id} is still unposted: ${error}`);
      await this.refund_delivery
        ?.enqueue(delivery_id)
        .catch((cause) =>
          this.logger.error(`Refund delivery #${delivery_id} could not be queued: ${cause}`),
        );
    }
  }

  @OnEvent('purchase_order.received')
  async handlePurchaseOrderReceived(event: {
    purchase_order_id: number;
    /**
     * D2: id of the specific `purchase_order_receptions` row that triggered
     * this event. Used as the auto-entry `source_id` (NOT purchase_order_id)
     * so each partial reception of the same order gets its own idempotency
     * key instead of being skipped as a duplicate of the first.
     */
    reception_id: number;
    organization_id: number;
    store_id?: number;
    /** F2: entidad fiscal resuelta por el emisor (propagación explícita). */
    accounting_entity_id?: number;
    total_amount: number;
    /**
     * CP-PURCHASE-TRANSPARENCY C.6 — flete de esta recepción que el comercio
     * ASUME como gasto (`shipping_cost_allocation = 'expense'`). Ausente o 0
     * en modo `prorate`, donde el flete ya viaja dentro de `total_amount`
     * porque entró al costo unitario. Ver `onPurchaseOrderReceived`.
     */
    shipping_expense_amount?: number;
    user_id?: number;
    /** C4-followup: propagado desde purchase-orders.service.ts (updated_po.suppliers). */
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    try {
      if (
        !(await this.requireFlow('purchases', {
          organization_id: event.organization_id,
          store_id: event.store_id,
          source_type: 'purchase_order.received',
          source_id: event.reception_id,
          event,
        }))
      )
        return;
      const entry = await this.auto_entry_service.onPurchaseOrderReceived({
        purchase_order_id: event.purchase_order_id,
        reception_id: event.reception_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        total_amount: Number(event.total_amount),
        shipping_expense_amount:
          event.shipping_expense_amount != null
            ? Number(event.shipping_expense_amount)
            : undefined,
        user_id: event.user_id,
        supplier: event.supplier,
      });
      // C.9 — este `log` afirmaba «Auto-entry created» aunque `postAutoEntry`
      // hubiera devuelto `null`. La afirmación de éxito ahora exige asiento.
      // El caso nulo YA dejó fila con su causa dentro de postAutoEntry.
      if (entry) {
        this.logger.log(
          `Auto-entry created for purchase_order.received #${event.purchase_order_id} (reception #${event.reception_id})`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for purchase_order.received #${event.purchase_order_id} (reception #${event.reception_id}): ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * F2 IVA lifecycle — VAT-only recognition of a POP purchase's deductible VAT.
   * Contribution-keyed events post by `contribution_id` without requiring an
   * invoice projection; legacy invoice-keyed events continue through
   * `onPurchaseVatRecognized`. Both paths are gated by the same `purchases`
   * subflow as purchase_order.received. Accounting failures are logged and
   * never roll back the already-completed reception.
   */
  @OnEvent('purchase.vat_recognized')
  async handlePurchaseVatRecognized(event: {
    purchase_order_id: number;
    reception_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    iva_amount: number;
    supplier?: { id: number; name?: string; tax_id?: string };
    user_id?: number;
  } & (
    | { contribution_id: number; invoice_id?: never }
    | { contribution_id?: never; invoice_id: number }
  )) {
    const hasContributionId = Object.prototype.hasOwnProperty.call(
      event,
      'contribution_id',
    );
    try {
      const validPositiveId = (value: unknown): value is number =>
        Number.isSafeInteger(value) && (value as number) > 0;
      if (hasContributionId) {
        const contributionId = event.contribution_id;
        if (!validPositiveId(contributionId)) {
          throw new Error('Invalid purchase VAT contribution_id; legacy fallback is prohibited');
        }
        if (
          !validPositiveId(event.organization_id) ||
          !validPositiveId(event.accounting_entity_id) ||
          !validPositiveId(event.store_id)
        ) {
          throw new Error('Missing or invalid fiscal scope for purchase VAT contribution; legacy fallback is prohibited');
        }
        if (
          !(await this.requireFlow('purchases', {
            organization_id: event.organization_id,
            store_id: event.store_id,
            source_type: 'purchase_vat_contribution',
            source_id: contributionId,
            event,
          }))
        ) {
          return;
        }
        const entry = await this.auto_entry_service.onPurchaseVatContributionRecognized({
          contribution_id: contributionId,
          organization_id: event.organization_id,
          accounting_entity_id: event.accounting_entity_id,
          store_id: event.store_id,
          user_id: event.user_id,
        });
        if (entry) {
          this.logger.log(
            `Auto-entry created for purchase VAT contribution #${contributionId} (PO #${event.purchase_order_id})`,
          );
        }
        return;
      }

      if (!validPositiveId(event.invoice_id)) {
        throw new Error('Invalid purchase VAT invoice_id');
      }
      if (
        !(await this.requireFlow('purchases', {
          organization_id: event.organization_id,
          store_id: event.store_id,
          source_type: 'purchase_vat',
          source_id: event.invoice_id,
          event,
        }))
      )
        return;
      const entry = await this.auto_entry_service.onPurchaseVatRecognized({
        invoice_id: event.invoice_id,
        purchase_order_id: event.purchase_order_id,
        reception_id: event.reception_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        iva_amount: Number(event.iva_amount),
        supplier: event.supplier,
        user_id: event.user_id,
      });
      if (entry) {
        this.logger.log(
          `Auto-entry created for purchase.vat_recognized invoice #${event.invoice_id} (PO #${event.purchase_order_id})`,
        );
      }
    } catch (error) {
      const eventKey = hasContributionId
        ? `contribution #${String(event.contribution_id)}`
        : `invoice #${String(event.invoice_id)}`;
      this.logger.error(
        `Failed to create auto-entry for purchase.vat_recognized ${eventKey} (PO #${event.purchase_order_id}): ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('purchase_order.payment')
  async handlePurchaseOrderPayment(event: {
    purchase_order_id: number;
    payment_id?: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    amount: number;
    payment_method: string;
    /** Resuelto por el emisor: la OC no tenía recepciones al pagar (anticipo). */
    is_advance?: boolean;
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
    /** R9 · DT-76 — retención tardía descontada de este pago. */
    withholding_breakdown?: WithholdingLine[];
  }) {
    try {
      if (
        !(await this.requireFlow('purchases', {
          organization_id: event.organization_id,
          store_id: event.store_id,
          source_type: event.is_advance
            ? 'purchase_order.advance_payment'
            : 'purchase_order.payment',
          source_id: event.payment_id ?? event.purchase_order_id,
          event,
        }))
      )
        return;
      const entry = await this.auto_entry_service.onPurchaseOrderPayment({
        purchase_order_id: event.purchase_order_id,
        payment_id: event.payment_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        amount: Number(event.amount),
        payment_method: event.payment_method,
        is_advance: event.is_advance,
        user_id: event.user_id,
        supplier: event.supplier,
        withholding_breakdown: event.withholding_breakdown,
      });
      if (entry) {
        this.logger.log(
          `Auto-entry created for purchase_order.payment PO #${event.purchase_order_id}` +
            (event.is_advance ? ' (anticipo)' : ''),
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for purchase_order.payment PO #${event.purchase_order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * purchase_order.advance_reclass: reclasifica el anticipo a proveedor contra
   * la CxP al recibir la OC → DR 2205 / CR 133005. El emisor
   * (purchase-orders.service.ts::receive) ya calculó `amount` como
   * min(monto_recibido_de_esta_recepción, saldo_anticipo). Gateado por el mismo
   * subflow `purchases`. Fallos contables se loguean y nunca revierten la
   * recepción ya completada.
   */
  @OnEvent('purchase_order.advance_reclass')
  async handlePurchaseOrderAdvanceReclass(event: {
    purchase_order_id: number;
    reception_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    amount: number;
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    try {
      if (
        !(await this.requireFlow('purchases', {
          organization_id: event.organization_id,
          store_id: event.store_id,
          source_type: 'purchase_order.advance_reclass',
          source_id: event.reception_id,
          event,
        }))
      )
        return;
      const entry = await this.auto_entry_service.onPurchaseOrderAdvanceReclass({
        purchase_order_id: event.purchase_order_id,
        reception_id: event.reception_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        amount: Number(event.amount),
        user_id: event.user_id,
        supplier: event.supplier,
      });
      if (entry) {
        this.logger.log(
          `Auto-entry created for purchase_order.advance_reclass PO #${event.purchase_order_id} (reception #${event.reception_id})`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for purchase_order.advance_reclass PO #${event.purchase_order_id} (reception #${event.reception_id}): ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('inventory.adjusted')
  async handleInventoryAdjusted(event: {
    adjustment_id: number;
    organization_id: number;
    store_id?: number;
    cost_amount: number;
    quantity_change: number;
    adjustment_type?: string;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.requireFlow('inventory', {
          organization_id: event.organization_id,
          store_id: event.store_id,
          source_type: 'inventory.adjusted',
          source_id: event.adjustment_id,
          event,
        }))
      )
        return;
      const entry = await this.auto_entry_service.onInventoryAdjusted({
        adjustment_id: event.adjustment_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        cost_amount: Number(event.cost_amount),
        quantity_change: Number(event.quantity_change),
        adjustment_type: event.adjustment_type,
        user_id: event.user_id,
      });
      if (entry) {
        this.logger.log(
          `Auto-entry created for inventory.adjusted #${event.adjustment_id}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for inventory.adjusted #${event.adjustment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== HOTELERÍA (H3.4) =====

  @OnEvent('lodging.folio_payment.received')
  async handleLodgingFolioPayment(event: {
    store_id: number;
    organization_id?: number;
    payment_id: number;
    order_number: string;
    amount: number;
    payment_method_type?: string;
    customer_id?: number | null;
    user_id?: number;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLodgingFolioPayment({
        payment_id: event.payment_id,
        order_number: event.order_number,
        organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        payment_method_type: event.payment_method_type,
        customer: event.customer_id ? { id: Number(event.customer_id), type: 'customer' } : undefined,
        user_id: event.user_id,
      });
      this.logger.log(`Auto-entry created for lodging.folio_payment - payment ${event.payment_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for lodging.folio_payment - payment ${event.payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * Check-out of a folio in a store WITHOUT electronic invoicing: the sale is
   * recognized at check-out (owner decision 2026-10-27). Same `payments` flow
   * as the folio payments that created the 2805 advance.
   */
  @OnEvent('lodging.folio.sale_recognized')
  async handleLodgingFolioSaleRecognized(event: {
    order_id: number;
    organization_id?: number;
    store_id: number;
    order_number?: string;
    subtotal_amount: number;
    tax_amount: number;
    tax_breakdown?: TaxBreakdownItem[];
    shipping_amount?: number;
    discount_amount?: number;
    total_amount: number;
    tip_amount?: number;
    user_id?: number;
    customer?: { id: number; name?: string; tax_id?: string };
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id = event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLodgingFolioSale({
        order_id: event.order_id,
        organization_id,
        store_id: event.store_id,
        order_number: event.order_number,
        subtotal_amount: Number(event.subtotal_amount),
        tax_amount: Number(event.tax_amount),
        tax_breakdown: event.tax_breakdown,
        shipping_amount: Number(event.shipping_amount ?? 0),
        discount_amount:
          event.discount_amount != null ? Number(event.discount_amount) : undefined,
        total_amount: Number(event.total_amount),
        tip_amount: Number(event.tip_amount ?? 0),
        user_id: event.user_id,
        customer: event.customer,
      });
      this.logger.log(`Auto-entry created for lodging.folio_sale - order ${event.order_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for lodging.folio_sale - order ${event.order_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** H3.7 — no-op unless the invoice belongs to a guest folio order. */
  private async handleLodgingFolioInvoiced(event: {
    invoice_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    total_amount: number;
    user_id?: number;
    customer?: { id: number; name?: string; tax_id?: string };
  }) {
    try {
      // The advance came from the `payments` flow: cross it only if it was booked.
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const entry = await this.auto_entry_service.onLodgingFolioInvoiced({
        invoice_id: event.invoice_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        total: Number(event.total_amount),
        customer: event.customer ? { ...event.customer, type: 'customer' } : undefined,
        user_id: event.user_id,
      });
      if (entry) {
        this.logger.log(`Auto-entry created for lodging.folio_settlement - invoice ${event.invoice_id}`);
      }
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for lodging.folio_settlement - invoice ${event.invoice_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // H6.6 — reservation paid online with the booking engine (direct payment, D3).
  @OnEvent('lodging.reservation_payment.received')
  async handleLodgingReservationPayment(event: {
    store_id: number;
    organization_id?: number;
    reservation_payment_id: number;
    reservation_number: string;
    amount: number;
    customer_id?: number | null;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLodgingReservationPayment({
        reservation_payment_id: event.reservation_payment_id,
        reservation_number: event.reservation_number,
        organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        customer: event.customer_id ? { id: Number(event.customer_id), type: 'customer' } : undefined,
      });
      this.logger.log(
        `Auto-entry created for lodging.reservation_payment - payment ${event.reservation_payment_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for lodging.reservation_payment - payment ${event.reservation_payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // H3.5 — reservation deposit received (customer advance, D3).
  @OnEvent('lodging.deposit.received')
  async handleLodgingDeposit(event: {
    store_id: number;
    organization_id?: number;
    deposit_id: number;
    reservation_number: string;
    amount: number;
    payment_method_type?: string;
    customer_id?: number | null;
    user_id?: number | null;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLodgingDeposit({
        deposit_id: event.deposit_id,
        reservation_number: event.reservation_number,
        organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        payment_method_type: event.payment_method_type,
        customer: event.customer_id ? { id: Number(event.customer_id), type: 'customer' } : undefined,
        user_id: event.user_id ?? undefined,
      });
      this.logger.log(`Auto-entry created for lodging.deposit - deposit ${event.deposit_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for lodging.deposit - deposit ${event.deposit_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // Station consumable deposit received (customer advance, 2805). Never `wallet.credited`:
  // this money is tied to its booking or session, it is not a wallet movement.
  @OnEvent('service_deposit.received')
  async handleServiceDepositReceived(event: {
    store_id: number;
    organization_id?: number;
    deposit_id: number;
    amount: number;
    payment_method_type?: string;
    customer_id?: number | null;
    booking_id?: number | null;
    session_id?: number | null;
    user_id?: number | null;
    bank_account_id?: number | null;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onServiceDepositReceived({
        deposit_id: event.deposit_id,
        organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        payment_method_type: event.payment_method_type,
        booking_id: event.booking_id ?? null,
        session_id: event.session_id ?? null,
        customer: event.customer_id ? { id: Number(event.customer_id), type: 'customer' } : undefined,
        user_id: event.user_id ?? undefined,
        bank_account_id: event.bank_account_id ?? null,
      });
      this.logger.log(`Auto-entry created for service_deposit.received - deposit ${event.deposit_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for service_deposit.received - deposit ${event.deposit_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // Station consumable deposit refunded to the customer.
  @OnEvent('service_deposit.refunded')
  async handleServiceDepositRefunded(event: {
    store_id: number;
    organization_id?: number;
    deposit_id: number;
    amount: number;
    payment_method_type?: string;
    customer_id?: number | null;
    booking_id?: number | null;
    session_id?: number | null;
    user_id?: number | null;
    bank_account_id?: number | null;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onServiceDepositRefunded({
        deposit_id: event.deposit_id,
        organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        payment_method_type: event.payment_method_type,
        booking_id: event.booking_id ?? null,
        session_id: event.session_id ?? null,
        customer: event.customer_id ? { id: Number(event.customer_id), type: 'customer' } : undefined,
        user_id: event.user_id ?? undefined,
        bank_account_id: event.bank_account_id ?? null,
      });
      this.logger.log(`Auto-entry created for service_deposit.refunded - deposit ${event.deposit_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for service_deposit.refunded - deposit ${event.deposit_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // H3.5 — deposit retained as a cancellation / no-show penalty.
  @OnEvent('lodging.deposit.retained')
  async handleLodgingDepositRetained(event: {
    store_id: number;
    organization_id?: number;
    deposit_id: number;
    reservation_number: string;
    amount: number;
    customer_id?: number | null;
    user_id?: number | null;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLodgingDepositRetained({
        deposit_id: event.deposit_id,
        reservation_number: event.reservation_number,
        organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        customer: event.customer_id ? { id: Number(event.customer_id), type: 'customer' } : undefined,
        user_id: event.user_id ?? undefined,
      });
      this.logger.log(`Auto-entry created for lodging.deposit_retained - deposit ${event.deposit_id}`);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for lodging.deposit_retained - deposit ${event.deposit_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // H6.6 — online reservation payment kept as a cancellation / no-show penalty.
  @OnEvent('lodging.reservation_payment.retained')
  async handleLodgingReservationPaymentRetained(event: {
    store_id: number;
    organization_id?: number;
    reservation_payment_id: number;
    reservation_number: string;
    amount: number;
    customer_id?: number | null;
    user_id?: number | null;
  }) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'payments', event.organization_id))) return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLodgingReservationPaymentRetained({
        reservation_payment_id: event.reservation_payment_id,
        reservation_number: event.reservation_number,
        organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        customer: event.customer_id ? { id: Number(event.customer_id), type: 'customer' } : undefined,
        user_id: event.user_id ?? undefined,
      });
      this.logger.log(
        `Auto-entry created for lodging.reservation_payment_retained - payment ${event.reservation_payment_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for lodging.reservation_payment_retained - payment ${event.reservation_payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== LAYAWAY (PLAN SEPARÉ) =====

  @OnEvent('layaway.down_payment_received')
  @OnEvent('layaway.payment_received')
  async handleLayawayPaymentReceived(event: {
    store_id: number;
    plan_id: number;
    plan_number: string;
    payment_id: number;
    amount: number;
    customer_id: number;
    payment_method?: string;
    organization_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'layaway',
          event.organization_id,
        ))
      )
        return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLayawayPaymentReceived({
        payment_id: event.payment_id,
        plan_number: event.plan_number,
        organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        payment_method: event.payment_method,
      });
      this.logger.log(
        `Auto-entry created for layaway.payment_received - plan ${event.plan_number}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for layaway.payment_received - plan ${event.plan_number}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('layaway.completed')
  async handleLayawayCompleted(event: {
    store_id: number;
    plan_id: number;
    plan_number: string;
    customer_id: number;
    total_amount: any;
    organization_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'layaway',
          event.organization_id,
        ))
      )
        return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLayawayCompleted({
        plan_id: event.plan_id,
        plan_number: event.plan_number,
        organization_id,
        store_id: event.store_id,
        total_amount: Number(event.total_amount),
      });
      this.logger.log(
        `Auto-entry created for layaway.completed - plan ${event.plan_number}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for layaway.completed - plan ${event.plan_number}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('layaway.cancelled')
  async handleLayawayCancelled(event: {
    store_id: number;
    plan_id: number;
    plan_number: string;
    customer_id?: number;
    total_paid?: number;
    refund_amount?: number;
    cancellation_fee?: number;
    refund_method?: string;
    organization_id?: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'layaway',
          event.organization_id,
        ))
      )
        return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onLayawayCancelled({
        plan_id: event.plan_id,
        plan_number: event.plan_number,
        organization_id,
        store_id: event.store_id,
        total_paid: Number(event.total_paid || 0),
        refund_amount: Number(event.refund_amount || 0),
        cancellation_fee: Number(event.cancellation_fee || 0),
        refund_method: event.refund_method,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for layaway.cancelled - plan ${event.plan_number}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for layaway.cancelled - plan ${event.plan_number}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== CREDIT INSTALLMENT PAYMENTS =====

  @OnEvent('installment_payment.received')
  async handleInstallmentPaymentReceived(event: {
    credit_id: number;
    installment_id: number;
    payment_id: number;
    amount: number;
    store_id: number;
    store_payment_method_id?: number;
    bank_account_id?: number | null;
    credit_number: string;
    installment_number: number;
    customer_id: number;
    order_id: number;
    organization_id?: number;
    withholding_amount?: number;
    withholding_breakdown?: {
      retefuente?: number;
      reteiva?: number;
      reteica?: number;
    };
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'installments',
          event.organization_id,
        ))
      )
        return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      // A withholding-only collection (cash 0) has no cash entry to book.
      if (Number(event.amount) > 0) {
        await this.auto_entry_service.onInstallmentPaymentReceived({
          credit_id: event.credit_id,
          installment_id: event.installment_id,
          payment_id: event.payment_id,
          amount: Number(event.amount),
          store_id: event.store_id,
          organization_id,
          store_payment_method_id: event.store_payment_method_id,
          ...(event.bank_account_id != null
            ? { bank_account_id: event.bank_account_id }
            : {}),
          credit_number: event.credit_number,
          installment_number: event.installment_number,
          customer_id: event.customer_id,
          order_id: event.order_id,
        });
      }
      // Route collection with customer withholding on a credit order: the
      // retention also settles the CxC (DR 1355xx / CR CxC).
      if (
        Number(event.withholding_amount || 0) > 0 &&
        event.withholding_breakdown
      ) {
        await this.auto_entry_service.onInstallmentWithholdingApplied({
          payment_id: event.payment_id,
          order_id: event.order_id,
          store_id: event.store_id,
          organization_id,
          credit_number: event.credit_number,
          breakdown: event.withholding_breakdown,
        });
      }
      this.logger.log(
        `Auto-entry created for installment_payment.received - Credit ${event.credit_number} cuota #${event.installment_number}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for installment_payment.received - Credit ${event.credit_number}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** QUI-1287 — lo que Wompi recibió de más queda como saldo a favor del cliente. */
  @OnEvent('credit.online_payment_unapplied')
  async handleCreditOnlinePaymentUnapplied(event: {
    store_id: number;
    organization_id?: number | null;
    order_id: number;
    order_number: string | null;
    payment_id: number;
    unapplied_amount: number;
    store_payment_method_id?: number | null;
    customer_id?: number | null;
  }) {
    try {
      if (!(Number(event.unapplied_amount) > 0)) return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      if (!(await this.isFlowEnabled(event.store_id, 'installments', organization_id))) return;
      await this.auto_entry_service.onInstallmentPaymentUnapplied({
        payment_id: event.payment_id,
        amount: Number(event.unapplied_amount),
        store_id: event.store_id,
        organization_id,
        store_payment_method_id: event.store_payment_method_id,
        order_id: event.order_id,
        order_number: event.order_number,
        ...(event.customer_id
          ? { customer: { id: event.customer_id, type: 'customer' as const } }
          : {}),
      });
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for credit.online_payment_unapplied #${event.payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** QUI-1360 — el sobrante se devolvió o se aplicó: sale del saldo a favor. */
  @OnEvent(CREDIT_SURPLUS_RESOLVED_EVENT)
  async handleCreditSurplusResolved(event: CreditSurplusResolvedEvent) {
    try {
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      if (!(await this.isFlowEnabled(event.store_id, 'installments', organization_id))) return;
      const customer = event.customer_id
        ? { customer: { id: event.customer_id, type: 'customer' as const } }
        : {};
      // Cada asiento por su cuenta: si uno falla queda en la bandeja con su propio
      // registro, y el otro no se pierde (el dinero ya se movió).
      const post = async (entry: string, run: () => Promise<unknown>) => {
        try {
          await run();
        } catch (error) {
          this.logger.error(
            `Failed to create ${entry} auto-entry for ${CREDIT_SURPLUS_RESOLVED_EVENT} #${event.payment_id}: ${error.message}`,
            error.stack,
          );
        }
      };
      // Su entrada primero (una sola vez por pago): los pagos tardíos de mesa
      // guardados antes no la tenían, y sin ella saldría dinero que nunca entró.
      await post('incoming', () =>
        this.auto_entry_service.onInstallmentPaymentUnapplied({
          payment_id: event.payment_id,
          amount: event.surplus_amount,
          store_id: event.store_id,
          organization_id,
          store_payment_method_id: event.store_payment_method_id,
          order_id: event.order_id,
          order_number: event.order_number,
          ...customer,
        }),
      );
      const { resolution } = event;
      await post('outgoing', () =>
        this.auto_entry_service.onCreditSurplusResolved({
          payment_id: event.payment_id,
          amount: resolution.amount,
          store_id: event.store_id,
          organization_id,
          order_id: event.order_id,
          order_number: event.order_number,
          ...(resolution.kind === 'applied' && resolution.ar_payment_id
            ? {
                applied_to: {
                  ar_payment_id: resolution.ar_payment_id,
                  order_number: resolution.order_number ?? null,
                },
              }
            : { returned_by: resolution.method }),
          ...customer,
          user_id: event.user_id ?? undefined,
        }),
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for ${CREDIT_SURPLUS_RESOLVED_EVENT} #${event.payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== PAYROLL SETTLEMENTS =====

  /**
   * settlement.approved (DEVENGO): causa el COSTO laboral de la liquidación
   * (gasto/provisiones) contra el pasivo 2505. El pago posterior SOLO drena
   * 2505 (ver handleSettlementPaid) → approved + paid juntos NO duplican el
   * gasto. Idempotente: createAutoEntry deduplica por source_type/source_id,
   * por lo que un re-emit de settlement.approved es un no-op.
   */
  @OnEvent('settlement.approved')
  async handleSettlementApproved(event: {
    settlement_id: number;
    settlement_number?: string;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    employee_id?: number;
    employee_name?: string;
    severance?: number;
    severance_interest?: number;
    bonus?: number;
    vacation?: number;
    pending_salary?: number;
    pending_transport_subsidy?: number;
    indemnification?: number;
    /** QUI-1454: día elegido para el gasto. */
    expense_date?: Date | null;
    net_settlement?: number;
    approved_by?: number;
    approved_at?: Date | null;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'settlements',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onSettlementApproved({
        settlement_id: event.settlement_id,
        settlement_number: event.settlement_number ?? `#${event.settlement_id}`,
        organization_id: event.organization_id,
        store_id: event.store_id,
        accounting_entity_id: event.accounting_entity_id,
        employee_name: event.employee_name ?? '',
        severance: Number(event.severance || 0),
        severance_interest: Number(event.severance_interest || 0),
        bonus: Number(event.bonus || 0),
        vacation: Number(event.vacation || 0),
        pending_salary: Number(event.pending_salary || 0),
        pending_transport_subsidy: Number(event.pending_transport_subsidy || 0),
        indemnification: Number(event.indemnification || 0),
        expense_date: event.expense_date,
        user_id: event.approved_by,
        approved_at: event.approved_at,
      });
      this.logger.log(
        `Auto-entry (accrual) created for settlement.approved #${event.settlement_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for settlement.approved #${event.settlement_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('settlement.paid')
  async handleSettlementPaid(event: {
    settlement_id: number;
    settlement_number: string;
    organization_id: number;
    store_id?: number;
    employee_name: string;
    severance: number;
    severance_interest: number;
    bonus: number;
    vacation: number;
    pending_salary: number;
    indemnification: number;
    health_deduction: number;
    pension_deduction: number;
    net_settlement: number;
    user_id?: number;
    paid_at?: Date | null;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'settlements',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onSettlementPaid({
        settlement_id: event.settlement_id,
        settlement_number: event.settlement_number,
        organization_id: event.organization_id,
        store_id: event.store_id,
        employee_name: event.employee_name,
        severance: Number(event.severance),
        severance_interest: Number(event.severance_interest),
        bonus: Number(event.bonus),
        vacation: Number(event.vacation),
        pending_salary: Number(event.pending_salary),
        indemnification: Number(event.indemnification),
        health_deduction: Number(event.health_deduction),
        pension_deduction: Number(event.pension_deduction),
        net_settlement: Number(event.net_settlement),
        user_id: event.user_id,
        paid_at: event.paid_at,
      });
      this.logger.log(
        `Auto-entry created for settlement.paid ${event.settlement_number}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for settlement.paid ${event.settlement_number}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== FIXED ASSETS - DEPRECIATION =====

  @OnEvent('depreciation.posted')
  async handleDepreciationPosted(event: {
    asset_id: number;
    asset_number: string;
    depreciation_entry_id?: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    period_date: Date;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'fixed_assets',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onDepreciationPosted({
        asset_id: event.asset_id,
        asset_number: event.asset_number,
        depreciation_entry_id: event.depreciation_entry_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        period_date: new Date(event.period_date),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for depreciation.posted - asset ${event.asset_number}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for depreciation.posted - asset ${event.asset_number}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('disposal.fixed_asset')
  async handleFixedAssetDisposed(event: {
    asset_id: number;
    asset_number: string;
    organization_id: number;
    store_id?: number;
    acquisition_cost: number;
    accumulated_depreciation: number;
    disposal_amount: number;
    book_value: number;
    gain_loss: number;
    disposal_date?: Date | string | null;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'fixed_assets',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onFixedAssetDisposed({
        asset_id: event.asset_id,
        asset_number: event.asset_number,
        organization_id: event.organization_id,
        store_id: event.store_id,
        acquisition_cost: Number(event.acquisition_cost),
        accumulated_depreciation: Number(event.accumulated_depreciation),
        disposal_amount: Number(event.disposal_amount),
        book_value: Number(event.book_value),
        gain_loss: Number(event.gain_loss),
        disposal_date: event.disposal_date
          ? new Date(event.disposal_date)
          : undefined,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for disposal.fixed_asset - asset ${event.asset_number}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for disposal.fixed_asset - asset ${event.asset_number}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== WITHHOLDING TAX (Retención en la Fuente) =====

  /** R9 · DT-76 — retención tardía asumida por la empresa (gasto). */
  @OnEvent('withholding.late_absorbed')
  async handleLateWithholdingAbsorbed(event: {
    late_withholding_id: number;
    purchase_order_id: number;
    organization_id: number;
    store_id?: number;
    accounting_entity_id?: number;
    amount: number;
    withholding_breakdown: WithholdingLine[];
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'withholding',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onLateWithholdingAbsorbed({
        ...event,
        amount: Number(event.amount),
      });
      this.logger.log(
        `Auto-entry created for withholding.late_absorbed #${event.late_withholding_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for withholding.late_absorbed #${event.late_withholding_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('withholding.applied')
  async handleWithholdingApplied(event: {
    organization_id: number;
    store_id?: number;
    invoice_id: number;
    base_amount: number;
    withholding_amount: number;
    net_amount: number;
    concept_name: string;
    supplier_name: string;
    withholding_breakdown?: WithholdingLine[];
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'withholding',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onWithholdingApplied({
        organization_id: event.organization_id,
        store_id: event.store_id,
        invoice_id: event.invoice_id,
        base_amount: Number(event.base_amount),
        withholding_amount: Number(event.withholding_amount),
        net_amount: Number(event.net_amount),
        concept_name: event.concept_name,
        supplier_name: event.supplier_name,
        withholding_breakdown: event.withholding_breakdown,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for withholding.applied - invoice #${event.invoice_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create withholding auto-entry: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== STOCK TRANSFERS =====

  /**
   * QUI-1452 — una recepción puede dar por perdidos muchos productos a la vez y
   * cada uno tiene su asiento. Escritos al tiempo se quitan el número unos a
   * otros y varios fallan: los de traslados de una organización van en fila, en
   * el orden en que se avisaron (las pérdidas, y luego el traslado).
   */
  private readonly transfer_turns = new Map<number, Promise<void>>();

  /** `work` maneja sus propios errores: uno fallido no detiene la fila. */
  private inTransferTurn(
    organization_id: number,
    work: () => Promise<void>,
  ): Promise<void> {
    const previous = this.transfer_turns.get(organization_id);
    const turn: Promise<void> = (previous ?? Promise.resolve()).then(work).finally(() => {
      if (this.transfer_turns.get(organization_id) === turn) {
        this.transfer_turns.delete(organization_id);
      }
    });
    this.transfer_turns.set(organization_id, turn);
    return turn;
  }

  /** `ended_partially`: closed with loss or cancelled after receiving a part. */
  @OnEvent('stock_transfer.completed')
  @OnEvent('stock_transfer.ended_partially')
  async handleStockTransferCompleted(event: {
    transfer_id: number;
    transfer_number: string;
    organization_id: number;
    store_id?: number;
    from_store_id?: number;
    to_store_id?: number;
    from_location_id: number;
    to_location_id: number;
    total_cost: number;
    user_id?: number;
  }): Promise<void> {
    return this.inTransferTurn(event.organization_id, () =>
      this.bookStockTransfer(event),
    );
  }

  private async bookStockTransfer(
    event: Parameters<
      AccountingEventsListener['handleStockTransferCompleted']
    >[0],
  ): Promise<void> {
    try {
      // QUI-1400: between two stores with separate books the event has no single
      // store; the service asks each store's switch instead of this one, which
      // without a store always answered «off» and dropped the transfer.
      if (
        !(await this.auto_entry_service.isIntercompanyStockTransfer(event)) &&
        !(await this.isFlowEnabled(
          event.store_id,
          'stock_transfers',
          event.organization_id,
        ))
      ) {
        this.logger.debug(
          `Skipping stock_transfer.completed auto-entry #${event.transfer_id}: stock_transfers accounting flow disabled for store=${event.store_id ?? 'n/a'}`,
        );
        return;
      }
      const posted = await this.auto_entry_service.onStockTransferCompleted({
        transfer_id: event.transfer_id,
        transfer_number: event.transfer_number,
        organization_id: event.organization_id,
        store_id: event.store_id,
        from_store_id: event.from_store_id,
        to_store_id: event.to_store_id,
        from_location_id: event.from_location_id,
        to_location_id: event.to_location_id,
        total_cost: Number(event.total_cost),
        user_id: event.user_id,
      });
      this.logger.log(
        posted
          ? `Auto-entry created for stock_transfer.completed #${event.transfer_id}`
          : `stock_transfer.completed #${event.transfer_id} finished without a complete auto-entry`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for stock_transfer.completed #${event.transfer_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** QUI-1452 — gasto de lo perdido en un traslado, o su corrección. */
  @OnEvent('stock_transfer.loss_booked')
  async handleStockTransferLossBooked(
    event: Parameters<AutoEntryService['onStockTransferLossBooked']>[0],
  ): Promise<void> {
    return this.inTransferTurn(event.organization_id, async () => {
      try {
        await this.auto_entry_service.onStockTransferLossBooked(event);
      } catch (error) {
        this.logger.error(
          `Failed to create auto-entry for stock_transfer.loss_booked #${event.event_id}: ${error.message}`,
          error.stack,
        );
      }
    });
  }

  // ===== DISPATCH NOTES (remisiones bidireccionales — Fase 4) =====

  /**
   * COGS de una remisión de salida STANDALONE (sin orden ni sales_order). El
   * stock listener sólo emite este evento cuando la remisión no está ligada a
   * una orden/SO (esas reconocen COGS vía order.completed) — aquí no hay que
   * re-gatear el anti-doble-COGS. total_cost es el costo REAL devuelto por
   * commitDispatchDelivery.
   */
  @OnEvent('dispatch_note.accounting.cogs')
  async handleDispatchNoteCogs(event: {
    dispatch_note_id: number;
    dispatch_number: string;
    organization_id: number;
    store_id?: number;
    total_cost: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'inventory',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onDispatchNoteDelivered({
        dispatch_note_id: event.dispatch_note_id,
        dispatch_number: event.dispatch_number,
        organization_id: event.organization_id,
        store_id: event.store_id,
        total_cost: Number(event.total_cost),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for dispatch_note.delivered #${event.dispatch_note_id} (COGS)`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for dispatch_note.delivered #${event.dispatch_note_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** QUI-1402 — costo de reponer un producto y de lo que volvió sin devolver su dinero. */
  @OnEvent(RETURN_DECISION_COST_EVENT)
  async handleReturnDecisionCost(event: ReturnDecisionCostEvent) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'inventory', event.organization_id))) return;
      await this.auto_entry_service.onReturnDecisionCost(event);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for return decision #${event.decision_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** QUI-1419 — costo de lo que un reembolso devolvió a la bodega. */
  @OnEvent(REFUND_RESTOCK_COST_EVENT)
  async handleRefundRestocked(event: RefundRestockCostEvent) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'inventory', event.organization_id))) return;
      await this.auto_entry_service.onRefundRestocked(event);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for the restocked cost of refund #${event.refund_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** QUI-1419 — costo de lo que volvió a la bodega al reversar una entrega. */
  @OnEvent(ORDER_ITEM_RESTOCK_COST_EVENT)
  async handleOrderItemRestocked(event: OrderItemRestockCostEvent) {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'inventory', event.organization_id))) return;
      await this.auto_entry_service.onOrderItemRestocked(event);
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for the restocked cost of order item #${event.order_item_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * Entrada de inventario de una remisión de entrada: purchase_receipt
   * (DR inventario / CR proveedores) o customer_return (DR inventario /
   * CR reversa COGS). transfer_in NO emite este evento (diferido).
   */
  @OnEvent('dispatch_note.accounting.received')
  async handleDispatchNoteReceived(event: {
    dispatch_note_id: number;
    dispatch_number: string;
    organization_id: number;
    store_id?: number;
    subtype: string;
    total_cost: number;
    occurred_at: Date;
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
    cost_exits?: CostExit[];
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'inventory',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onDispatchNoteReceived({
        dispatch_note_id: event.dispatch_note_id,
        dispatch_number: event.dispatch_number,
        organization_id: event.organization_id,
        store_id: event.store_id,
        subtype: event.subtype,
        total_cost: Number(event.total_cost),
        occurred_at: event.occurred_at,
        user_id: event.user_id,
        supplier: event.supplier,
        cost_exits: event.cost_exits,
      });
      this.logger.log(
        `Auto-entry created for dispatch_note.received #${event.dispatch_note_id} (${event.subtype})`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for dispatch_note.received #${event.dispatch_note_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * Reversa contable al anular una remisión ya materializada. Sólo llega para
   * los casos cuyo asiento original posteó este módulo (customer_delivery
   * standalone, purchase_receipt, customer_return). Postea el asiento espejo
   * (débito↔crédito invertidos) con source_type='dispatch_note.void'.
   */
  @OnEvent('dispatch_note.accounting.void')
  async handleDispatchNoteVoid(event: {
    dispatch_note_id: number;
    dispatch_number: string;
    organization_id: number;
    store_id?: number;
    direction: string;
    subtype: string;
    total_cost: number;
    occurred_at: Date;
    user_id?: number;
    supplier?: { id: number; name?: string; tax_id?: string };
    cost_exits?: CostExit[];
    received_cost?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'inventory',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onDispatchNoteVoided({
        dispatch_note_id: event.dispatch_note_id,
        dispatch_number: event.dispatch_number,
        organization_id: event.organization_id,
        store_id: event.store_id,
        direction: event.direction,
        subtype: event.subtype,
        total_cost: Number(event.total_cost),
        occurred_at: event.occurred_at,
        user_id: event.user_id,
        supplier: event.supplier,
        cost_exits: event.cost_exits,
        received_cost: event.received_cost,
      });
      this.logger.log(
        `Auto-entry created for dispatch_note.void #${event.dispatch_note_id} (${event.direction}/${event.subtype})`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for dispatch_note.void #${event.dispatch_note_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== CASH REGISTER =====

  @OnEvent('cash_register.opened')
  async handleCashRegisterOpened(event: {
    session_id: number;
    store_id: number;
    organization_id: number;
    opening_amount: number;
    user_id: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'cash_register',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onCashRegisterOpened({
        session_id: event.session_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        opening_amount: Number(event.opening_amount),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for cash_register.opened session #${event.session_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for cash_register.opened session #${event.session_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('cash_register.closed')
  async handleCashRegisterClosed(event: {
    session_id: number;
    store_id: number;
    organization_id: number;
    expected_amount: number;
    actual_amount: number;
    difference: number;
    user_id: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'cash_register',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onCashRegisterClosed({
        session_id: event.session_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        expected_amount: Number(event.expected_amount),
        actual_amount: Number(event.actual_amount),
        difference: Number(event.difference),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for cash_register.closed session #${event.session_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for cash_register.closed session #${event.session_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('cash_register.movement')
  async handleCashRegisterMovement(event: {
    movement_id: number;
    session_id: number;
    store_id: number;
    organization_id: number;
    type: 'cash_in' | 'cash_out';
    amount: number;
    reference?: string;
    notes?: string;
    user_id: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'cash_register',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onCashRegisterMovement({
        movement_id: event.movement_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        type: event.type,
        amount: Number(event.amount),
        reference: event.reference,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for cash_register.movement #${event.movement_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for cash_register.movement #${event.movement_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== DISPATCH ROUTES (PLANILLAS DSD) =====

  /**
   * dispatch_route.closed — contabiliza SOLO el cuadre de efectivo
   * (cash_variance) del conductor al cerrar la planilla. El recaudo y las
   * retenciones por parada ya se contabilizan al liquidar cada parada vía
   * payment.received / withholding; este handler NO los re-contabiliza.
   */
  @OnEvent('dispatch_route.closed')
  async handleDispatchRouteClosed(event: {
    route_id: number;
    route_number: string;
    store_id: number;
    organization_id?: number;
    cash_variance?: number;
    driver_user_id?: number;
    driver_label?: string;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'cash_register',
          event.organization_id,
        ))
      )
        return;
      const organization_id =
        event.organization_id || (await this.resolveOrgId(event.store_id));
      await this.auto_entry_service.onDispatchRouteClosed({
        route_id: event.route_id,
        route_number: event.route_number,
        organization_id,
        store_id: event.store_id,
        cash_variance: Number(event.cash_variance || 0),
        driver_user_id: event.driver_user_id,
        driver_label: event.driver_label,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry processed for dispatch_route.closed route ${event.route_number}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for dispatch_route.closed route ${event.route_number}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== ACCOUNTS RECEIVABLE =====

  @OnEvent('ar.written_off')
  async handleArWrittenOff(event: {
    ar_id: number;
    store_id: number;
    organization_id: number;
    customer_id: number;
    amount: number;
    document_number?: string;
    user_id: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'ar_ap',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onArWrittenOff({
        ar_id: event.ar_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        document_number: event.document_number,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for ar.written_off AR #${event.ar_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for ar.written_off AR #${event.ar_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== ACCOUNTS RECEIVABLE PAYMENTS (u3-21 · Q23 = B) =====

  /**
   * Abono registrado en Cartera (sin `payment_id`). Mismo flujo contable que
   * el castigo de CxC y el pago de CxP (`ar_ap`); con el flujo apagado no hay
   * asiento ni error. Un fallo nunca vuelve al usuario: el abono ya quedó
   * guardado y `createAutoEntry` deja la fila en el informe de fallas.
   */
  @OnEvent('ar.payment_registered')
  async handleArPaymentRegistered(event: {
    ar_id: number;
    ar_payment_id: number;
    organization_id: number;
    store_id: number;
    customer_id: number;
    customer?: { id: number; name?: string; tax_id?: string } | null;
    amount: number;
    payment_method?: string | null;
    payment_date?: Date | string | null;
    source_type: string;
    source_id?: number | null;
    document_number?: string | null;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'ar_ap',
          event.organization_id,
        ))
      )
        return;
      const entry = await this.auto_entry_service.onArPaymentRegistered({
        ar_id: event.ar_id,
        ar_payment_id: event.ar_payment_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        customer_id: event.customer_id,
        customer: event.customer ?? null,
        amount: Number(event.amount),
        payment_method: event.payment_method,
        payment_date: event.payment_date,
        source_type: event.source_type,
        source_id: event.source_id,
        document_number: event.document_number,
        user_id: event.user_id,
      });
      this.logger.log(
        entry
          ? `Auto-entry created for ar.payment_registered AR #${event.ar_id} payment #${event.ar_payment_id}`
          : `Auto-entry skipped for ar.payment_registered AR #${event.ar_id} payment #${event.ar_payment_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for ar.payment_registered AR #${event.ar_id} payment #${event.ar_payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== ACCOUNTS PAYABLE =====

  @OnEvent('ap.payment_registered')
  async handleApPaymentRegistered(event: {
    ap_id: number;
    ap_payment_id?: number;
    organization_id: number;
    store_id: number;
    supplier_id: number;
    amount: number;
    payment_method?: string;
    document_number?: string;
    user_id: number;
    /** R9 · DT-76 — retención tardía descontada de este pago. */
    withholding_breakdown?: WithholdingLine[];
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'ar_ap',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onApPaymentRegistered({
        ap_id: event.ap_id,
        ap_payment_id: event.ap_payment_id ?? event.ap_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        payment_method: event.payment_method,
        document_number: event.document_number,
        user_id: event.user_id,
        withholding_breakdown: event.withholding_breakdown,
      });
      this.logger.log(
        `Auto-entry created for ap.payment_registered AP #${event.ap_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for ap.payment_registered AP #${event.ap_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('ap.written_off')
  async handleApWrittenOff(event: {
    ap_id: number;
    organization_id: number;
    store_id: number;
    supplier_id: number;
    amount: number;
    document_number?: string;
    user_id: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'ar_ap',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onApWrittenOff({
        ap_id: event.ap_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        document_number: event.document_number,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for ap.written_off AP #${event.ap_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for ap.written_off AP #${event.ap_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== COMMISSIONS =====

  @OnEvent('commission.calculated')
  async handleCommissionCalculated(event: {
    store_id: number;
    organization_id: number;
    payment_id: number;
    commission_amount: number;
    rule_id: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'commissions',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onCommissionCalculated({
        payment_id: event.payment_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        commission_amount: Number(event.commission_amount),
        rule_id: event.rule_id,
      });
      this.logger.log(
        `Auto-entry created for commission.calculated payment #${event.payment_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for commission.calculated payment #${event.payment_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  // ===== WALLET =====

  @OnEvent('wallet.credited')
  async handleWalletCredited(event: {
    wallet_id: number;
    /** El movimiento de `wallet_transactions`: identifica el asiento. */
    wallet_transaction_id: number;
    store_id: number;
    organization_id: number;
    amount: number;
    reference_type: string;
    /** Solo en una recarga: por dónde entró el dinero. */
    payment_method?: string;
    /** Saldo que dejó una cancelación: lo que venía de cada medio. Suma `amount`. */
    payment_parts?: WalletCreditPart[];
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'wallet',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onWalletCredited({
        wallet_id: event.wallet_id,
        wallet_transaction_id: event.wallet_transaction_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        reference_type: event.reference_type,
        payment_method: event.payment_method,
        payment_parts: event.payment_parts,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for wallet.credited wallet #${event.wallet_id} movement #${event.wallet_transaction_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for wallet.credited wallet #${event.wallet_id} movement #${event.wallet_transaction_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  /** QUI-1492 — premio de la tarjeta de sellos en saldo a favor. */
  @OnEvent('loyalty.credit_granted')
  async handleLoyaltyCreditGranted(event: LoyaltyCreditEntryData) {
    await this.postLoyaltyCredit('loyalty.credit_granted', event, (data) =>
      this.auto_entry_service.onLoyaltyCreditGranted(data),
    );
  }

  /** QUI-1492 — se devolvió la compra y el premio salió de la billetera. */
  @OnEvent('loyalty.credit_reverted')
  async handleLoyaltyCreditReverted(event: LoyaltyCreditEntryData) {
    await this.postLoyaltyCredit('loyalty.credit_reverted', event, (data) =>
      this.auto_entry_service.onLoyaltyCreditReverted(data),
    );
  }

  private async postLoyaltyCredit(
    name: string,
    event: LoyaltyCreditEntryData,
    post: (data: LoyaltyCreditEntryData) => Promise<unknown>,
  ): Promise<void> {
    try {
      if (!(await this.isFlowEnabled(event.store_id, 'wallet', event.organization_id))) return;
      await post({ ...event, amount: Number(event.amount) });
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for ${name} reward #${event.reward_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('wallet.debited')
  async handleWalletDebited(event: {
    wallet_id: number;
    wallet_transaction_id: number;
    store_id: number;
    organization_id: number;
    amount: number;
    reference_type: string;
    order_id?: number;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'wallet',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onWalletDebited({
        wallet_id: event.wallet_id,
        wallet_transaction_id: event.wallet_transaction_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        reference_type: event.reference_type,
        order_id: event.order_id,
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for wallet.debited wallet #${event.wallet_id} movement #${event.wallet_transaction_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for wallet.debited wallet #${event.wallet_id} movement #${event.wallet_transaction_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('expense.refunded')
  async handleExpenseRefunded(event: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    user_id?: number;
    refunded_at?: Date | null;
    payment_source?: string | null;
    bank_account_id?: number | null;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'expenses',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onExpenseRefunded({
        expense_id: event.expense_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        user_id: event.user_id,
        refunded_at: event.refunded_at,
        payment_source: event.payment_source,
        bank_account_id: event.bank_account_id,
      });
      this.logger.log(
        `Auto-entry created for expense.refunded #${event.expense_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for expense.refunded #${event.expense_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  @OnEvent('expense.cancelled')
  async handleExpenseCancelled(event: {
    expense_id: number;
    organization_id: number;
    store_id?: number;
    amount: number;
    user_id?: number;
    expense_date?: Date | null;
    expense_kind?: ExpenseEventKind;
    support_document_paid?: boolean;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id,
          'expenses',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onExpenseCancelled({
        expense_id: event.expense_id,
        organization_id: event.organization_id,
        store_id: event.store_id,
        amount: Number(event.amount),
        user_id: event.user_id,
        expense_date: event.expense_date,
        expense_kind: event.expense_kind,
        support_document_paid: event.support_document_paid,
      });
      this.logger.log(
        `Auto-entry created for expense.cancelled #${event.expense_id}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to create auto-entry for expense.cancelled #${event.expense_id}: ${error.message}`,
        error.stack,
      );
    }
  }

  private async resolveOrgId(store_id: number): Promise<number> {
    const store = await this.auto_entry_service['prisma'].stores.findUnique({
      where: { id: store_id },
      select: { organization_id: true },
    });
    return store?.organization_id || 0;
  }

  /**
   * RNC-31 — Double accounting entry on a successful SaaS subscription
   * payment.
   *
   *   Store-cliente side  : DR 5135xx (SaaS expense)
   *                         CR 1110xx (cash/bank)
   *
   *   Vendix-platform side: DR 1110xx (cash/bank)
   *                         CR 4135xx (SaaS revenue)            -> vendix_share
   *                         CR 2335xx (partner payable)         -> partner_share (if any)
   *
   * Account codes are NOT hard-coded — they are resolved via
   * AccountMappingService against the new keys:
   *   - saas_subscription_expense.expense        (DR, store side)
   *   - saas_subscription_expense.cash_bank      (CR, store side)
   *   - saas_revenue.cash_bank                   (DR, platform side)
   *   - saas_revenue.revenue                     (CR vendix_share)
   *   - saas_revenue.partner_payable             (CR partner_share, optional)
   *
   * Idempotency
   * -----------
   * Source uniqueness is `(source_type, source_id)` where source_id is the
   * `subscription_payment.id`. Two calls with the same payment id will
   * collide on AutoEntryService's entry-number / source-id constraint and
   * fail to create a duplicate row, satisfying the RNC-31 dedup contract.
   *
   * Failure isolation: each side runs in its own try/catch — a missing
   * mapping on the platform side must NOT block the store-side expense, and
   * vice versa.
   */
  @OnEvent('accounting.saas_subscription_payment.succeeded')
  async handleSaasSubscriptionPaymentSucceeded(event: {
    invoiceId: number;
    invoiceNumber?: string;
    paymentId: number;
    subscriptionId?: number;
    dedupKey: number;
    entryDate: Date | string;
    currency?: string;
    store: {
      organization_id: number;
      store_id: number;
      amount: number;
    };
    platform: {
      organization_id: number;
      amount_total: number;
      vendix_share: number;
      partner_share: number;
      partner_organization_id: number | null;
    } | null;
  }) {
    const entryDate =
      event.entryDate instanceof Date
        ? event.entryDate
        : new Date(event.entryDate);
    const description = `Pago suscripción SaaS — Factura ${event.invoiceNumber ?? `#${event.invoiceId}`}`;

    // ── Store-cliente side: SaaS expense ────────────────────────────────
    if (
      (await this.isFlowEnabled(
        event.store.store_id,
        'expenses',
        event.store.organization_id,
      )) &&
      event.store.amount > 0
    ) {
      try {
        const lines = await Promise.all([
          this.auto_entry_service.resolveAccountLine(
            event.store.organization_id,
            'saas_subscription_expense.expense',
            'Gasto suscripción SaaS Vendix',
            event.store.amount,
            0,
            event.store.store_id,
          ),
          this.auto_entry_service.resolveAccountLine(
            event.store.organization_id,
            'saas_subscription_expense.cash_bank',
            'Pago a Vendix (suscripción)',
            0,
            event.store.amount,
            event.store.store_id,
          ),
        ]);

        await this.auto_entry_service.createAutoEntry({
          source_type: 'saas_subscription_expense',
          source_id: event.dedupKey,
          organization_id: event.store.organization_id,
          store_id: event.store.store_id,
          entry_date: entryDate,
          description,
          lines,
        });

        this.logger.log(
          `Auto-entry (store side) created for saas_subscription_expense ` +
            `payment=${event.paymentId} invoice=${event.invoiceId}`,
        );
      } catch (error: any) {
        this.logger.error(
          `Failed store-side auto-entry for SaaS payment #${event.paymentId}: ${error?.message ?? error}`,
          error?.stack,
        );
      }
    }

    // ── Vendix-platform side: SaaS revenue (+ partner payable split) ───
    if (event.platform && event.platform.amount_total > 0) {
      try {
        const lines: (AutoEntryLine | null)[] = [
          await this.auto_entry_service.resolveAccountLine(
            event.platform.organization_id,
            'saas_revenue.cash_bank',
            'Cobro suscripción SaaS',
            event.platform.amount_total,
            0,
          ),
          await this.auto_entry_service.resolveAccountLine(
            event.platform.organization_id,
            'saas_revenue.revenue',
            'Ingreso suscripción SaaS',
            0,
            event.platform.vendix_share,
          ),
        ];

        if (event.platform.partner_share > 0) {
          lines.push(
            await this.auto_entry_service.resolveAccountLine(
              event.platform.organization_id,
              'saas_revenue.partner_payable',
              `Comisión partner ${event.platform.partner_organization_id ?? ''}`.trim(),
              0,
              event.platform.partner_share,
            ),
          );
        }

        await this.auto_entry_service.createAutoEntry({
          source_type: 'saas_revenue',
          source_id: event.dedupKey,
          organization_id: event.platform.organization_id,
          entry_date: entryDate,
          description,
          lines,
        });

        this.logger.log(
          `Auto-entry (platform side) created for saas_revenue ` +
            `payment=${event.paymentId} invoice=${event.invoiceId} ` +
            `vendix_share=${event.platform.vendix_share} partner_share=${event.platform.partner_share}`,
        );
      } catch (error: any) {
        this.logger.error(
          `Failed platform-side auto-entry for SaaS payment #${event.paymentId}: ${error?.message ?? error}`,
          error?.stack,
        );
      }
    }
  }

  // ===== SAAS PLATFORM AUTO-ENTRY HANDLERS (RNC-MF-3) =====
  // These three listeners post journal entries against the Vendix platform
  // organization. The platform org is resolved via PlatformOrgService; when
  // the platform org is not bootstrapped (null context), the listener is a
  // no-op that logs a warning — the SaaS business flow must never fail because
  // of a missing platform accounting target.
  //
  // All three handlers share the same idempotency contract as the existing
  // SaaS succeeded handler: `source_id` is the business entity id (refund,
  // payment, or batch) and `createAutoEntry` guards on
  // `(source_type, source_id)` so redeliveries never produce a second entry.

  private async resolvePlatformOrgForSaasEntry(): Promise<number | null> {
    try {
      const ctx = await this.platform_org_service.getPlatformContext();
      return ctx?.organization_id ?? null;
    } catch (err: any) {
      this.logger.warn(
        `Failed to resolve platform org for SaaS auto-entry: ${err?.message ?? err}`,
      );
      return null;
    }
  }

  @OnEvent('subscription.payment.refunded')
  async handleSaasPaymentRefunded(event: {
    refundEventId: number;
    amount: number;
    entryDate: Date | string;
    userId?: number;
  }) {
    try {
      const platform_org_id = await this.resolvePlatformOrgForSaasEntry();
      if (!platform_org_id) {
        this.logger.warn(
          `Skipping saas_refund auto-entry for refund=${event.refundEventId}: platform org not bootstrapped`,
        );
        return;
      }

      const entryDate =
        event.entryDate instanceof Date
          ? event.entryDate
          : new Date(event.entryDate);

      await this.auto_entry_service.onSaasRefund({
        refund_event_id: event.refundEventId,
        organization_id: platform_org_id,
        amount: Number(event.amount),
        entry_date: entryDate,
        user_id: event.userId,
      });

      this.logger.log(
        `Auto-entry (saas_refund) created for refund=${event.refundEventId}`,
      );
    } catch (error: any) {
      this.logger.error(
        `Failed to create auto-entry for subscription.payment.refunded #${event.refundEventId}: ${error?.message ?? error}`,
        error?.stack,
      );
    }
  }

  @OnEvent('subscription.payment.failed')
  async handleSaasPaymentFailed(event: {
    paymentId: number;
    amount: number;
    entryDate: Date | string;
    userId?: number;
  }) {
    try {
      const platform_org_id = await this.resolvePlatformOrgForSaasEntry();
      if (!platform_org_id) {
        this.logger.warn(
          `Skipping saas_bad_debt auto-entry for payment=${event.paymentId}: platform org not bootstrapped`,
        );
        return;
      }

      const entryDate =
        event.entryDate instanceof Date
          ? event.entryDate
          : new Date(event.entryDate);

      await this.auto_entry_service.onSaasPaymentFailed({
        payment_id: event.paymentId,
        organization_id: platform_org_id,
        amount: Number(event.amount),
        entry_date: entryDate,
        user_id: event.userId,
      });

      this.logger.log(
        `Auto-entry (saas_bad_debt) created for payment=${event.paymentId}`,
      );
    } catch (error: any) {
      this.logger.error(
        `Failed to create auto-entry for subscription.payment.failed #${event.paymentId}: ${error?.message ?? error}`,
        error?.stack,
      );
    }
  }

  @OnEvent('partner_payout_batch.paid')
  async handlePartnerPayoutPaid(event: {
    batchId: number;
    amount: number;
    entryDate: Date | string;
    userId?: number;
  }) {
    try {
      const platform_org_id = await this.resolvePlatformOrgForSaasEntry();
      if (!platform_org_id) {
        this.logger.warn(
          `Skipping saas_partner_payout auto-entry for batch=${event.batchId}: platform org not bootstrapped`,
        );
        return;
      }

      const entryDate =
        event.entryDate instanceof Date
          ? event.entryDate
          : new Date(event.entryDate);

      await this.auto_entry_service.onPartnerPayoutPaid({
        batch_id: event.batchId,
        organization_id: platform_org_id,
        amount: Number(event.amount),
        entry_date: entryDate,
        user_id: event.userId,
      });

      this.logger.log(
        `Auto-entry (saas_partner_payout) created for batch=${event.batchId}`,
      );
    } catch (error: any) {
      this.logger.error(
        `Failed to create auto-entry for partner_payout_batch.paid #${event.batchId}: ${error?.message ?? error}`,
        error?.stack,
      );
    }
  }

  /**
   * F5 (paso 17) — Liquidación de IVA al aprobar la declaración `vat`. El
   * evento lo emite TaxDeclarationDraftService.approveDraft con el período AÚN
   * abierto, así que el asiento (fechado en period_end) no choca con el guard
   * FISCAL_PERIOD_CLOSED. Gated por el área `accounting` (resolveArea cae a
   * 'accounting' para subflows desconocidos). Los fallos se loguean y NUNCA
   * revierten la aprobación de la declaración.
   */
  @OnEvent('vat.declaration.approved')
  async handleVatDeclarationApproved(event: {
    declaration_id: number;
    organization_id: number;
    store_id?: number | null;
    accounting_entity_id?: number;
    generated_tax_amount: number;
    deductible_tax_amount: number;
    period_end: Date | string;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id ?? undefined,
          'accounting',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onVatSettlement({
        declaration_id: event.declaration_id,
        organization_id: event.organization_id,
        store_id: event.store_id ?? undefined,
        accounting_entity_id: event.accounting_entity_id,
        generated_tax_amount: Number(event.generated_tax_amount),
        deductible_tax_amount: Number(event.deductible_tax_amount),
        period_end:
          event.period_end instanceof Date
            ? event.period_end
            : new Date(event.period_end),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry created for vat.declaration.approved #${event.declaration_id}`,
      );
    } catch (error: any) {
      this.logger.error(
        `Failed to create auto-entry for vat.declaration.approved #${event.declaration_id}: ${error?.message ?? error}`,
        error?.stack,
      );
    }
  }

  /**
   * F5 (paso 18) — Reversa de la liquidación de IVA al anular/rechazar una
   * declaración `vat` ya liquidada. Postea el asiento espejo
   * (source_type='vat_declaration_reversal'). Si la declaración nunca se
   * liquidó, onVatSettlementReversed no hace nada. Si el período ya está
   * cerrado, createAutoEntry rechaza el espejo (FISCAL_PERIOD_CLOSED) y se
   * exige período correctivo. Los fallos se loguean y NUNCA revierten la
   * anulación/rechazo de la declaración.
   */
  @OnEvent('vat.declaration.reversed')
  async handleVatDeclarationReversed(event: {
    declaration_id: number;
    organization_id: number;
    store_id?: number | null;
    accounting_entity_id?: number;
    generated_tax_amount: number;
    deductible_tax_amount: number;
    period_end: Date | string;
    user_id?: number;
  }) {
    try {
      if (
        !(await this.isFlowEnabled(
          event.store_id ?? undefined,
          'accounting',
          event.organization_id,
        ))
      )
        return;
      await this.auto_entry_service.onVatSettlementReversed({
        declaration_id: event.declaration_id,
        organization_id: event.organization_id,
        store_id: event.store_id ?? undefined,
        accounting_entity_id: event.accounting_entity_id,
        generated_tax_amount: Number(event.generated_tax_amount),
        deductible_tax_amount: Number(event.deductible_tax_amount),
        period_end:
          event.period_end instanceof Date
            ? event.period_end
            : new Date(event.period_end),
        user_id: event.user_id,
      });
      this.logger.log(
        `Auto-entry (reversal) created for vat.declaration.reversed #${event.declaration_id}`,
      );
    } catch (error: any) {
      this.logger.error(
        `Failed to create auto-entry for vat.declaration.reversed #${event.declaration_id}: ${error?.message ?? error}`,
        error?.stack,
      );
    }
  }
}
