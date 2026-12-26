import { Injectable } from '@angular/core';
import { Order, OrderItem } from '../interfaces/order.interface';
import { TicketData, TicketItem } from '../../pos/models/ticket.model';
import { customerDisplayName } from '../../../../../shared/utils/customer-display-name.util';
import { formatStoreDate } from '../../../../../shared/utils/date.util';
import { onlineAbonoUnapplied, pendingOnlineSurplus } from '../utils/order-settlement.util';
import { creditTotalToday } from '../utils/order-net-total.util';
import { isTipOnlyRefundRow } from '../utils/order-refund-tip.util';

/**
 * Cashier name printed when the caller does not know who sold the order.
 * The mapper never resolves it from the session — see `toTicketData`.
 */
const DEFAULT_CASHIER_NAME = 'Administrador';

/** Reembolsos con dinero comprometido: los mismos que imprime el backend. */
const COMMITTED_REFUND_STATES = ['completed', 'pending_approval', 'processing'];

/**
 * CP-REFUND-FLOW-REDESIGN paso 9 — una línea reembolsada de la sección
 * Reembolsos/NC. Espejo del `lines[]` que los providers backend
 * (`pos-sale-ticket`, `sales-order-invoice`) publican en
 * `custom_variables.refunds`: mismos nombres, misma semántica (cantidades y
 * montos agregados del ledger de `refund_items`). Las NC referenciadas por
 * línea (`notes`) solo existen en el carril backend — el `findOne` que
 * alimenta este mapper no trae el puente `credit_note_refund_items`, así que
 * el tiquete cliente muestra líneas y montos y deja la cobertura NC al
 * banner FE→NC del detalle (paso 8) y a la reimpresión backend.
 */
export interface TicketRefundLine {
  order_item_id: number;
  product_name: string;
  refunded_qty: number;
  refunded_amount: number;
}

/**
 * CP-REFUND-FLOW-REDESIGN paso 9 — sección Reembolsos del tiquete cliente.
 * `refunded_total` es lo devuelto (Σ del caché por línea + envío y propina);
 * `net_total = total − refunded_total` es el neto derivado (sin volver a restar
 * lo devuelto de líneas canceladas, que ya salió de `total`). El `total`
 * (grand_total) queda INTACTO: los documentos originales no se reescriben.
 */
export interface TicketRefundsSection {
  lines: TicketRefundLine[];
  refunded_total: number;
  net_total: number;
}

/**
 * CP-REFUND-FLOW-REDESIGN paso 9 — `TicketData` con sección Reembolsos.
 * Subtipo aditivo: los llamadores que esperan `TicketData` siguen compilando
 * y el renderer la ignora hasta que pinte la sección (fuera de este paso).
 * Sin líneas reembolsadas, `toTicketData` NO escribe la clave y el payload
 * sale byte-idéntico al de antes.
 */
export interface RefundAwareTicketData extends TicketData {
  refunds?: TicketRefundsSection;
}

/**
 * QUI-979 — un abono del historial de la sección Crédito. Espejo del
 * `payments[]` que el provider backend (`pos-sale-ticket`) publica en
 * `custom_variables.credit`: mismos nombres, misma semántica. Los abonos
 * del módulo CxC (sin pago POS) solo existen en el carril backend: el tiquete
 * cliente muestra los abonos POS (inicial + caja) y los hechos con saldo a favor
 * (QUI-1360), y deja el historial completo a la reimpresión backend. Los totales (total /
 * abonado / saldo) sí salen del ledger de la orden y cuadran en ambos
 * carriles.
 */
export interface TicketCreditPayment {
  date_formatted: string;
  amount: number;
  method: string;
  is_initial: boolean;
}

/**
 * QUI-979 — una cuota pendiente del calendario de la sección Crédito.
 * Espejo de `pending_installments[]` del provider backend.
 */
export interface TicketCreditPending {
  number: number;
  state: string;
  due_date_formatted: string;
  balance: number;
}

/**
 * QUI-979 — sección Crédito del tiquete cliente. `paid_total` es derivado
 * (`total − saldo`), igual que en el backend: las tres cifras cuadran
 * siempre, incluso con condonaciones. El `total` (grand_total) queda
 * INTACTO: los documentos originales no se reescriben.
 */
export interface TicketCreditSection {
  is_installments: boolean;
  total: number;
  paid_total: number;
  balance: number;
  installments_total: number;
  installments_paid: number;
  last_payment: { amount: number; date_formatted: string } | null;
  payments: TicketCreditPayment[];
  pending_installments: TicketCreditPending[];
}

/**
 * QUI-979 — `TicketData` con sección Crédito. Subtipo aditivo: los
 * llamadores que esperan `TicketData` (o `RefundAwareTicketData`) siguen
 * compilando y el renderer la ignora hasta que pinte la sección. Sin
 * crédito, `toTicketData` NO escribe la clave y el payload sale
 * byte-idéntico al de antes.
 */
export interface CreditAwareTicketData extends RefundAwareTicketData {
  credit?: TicketCreditSection;
}

/**
 * Maps the `Order` domain object onto the `TicketData` contract consumed by
 * `PosTicketService`. Extracted from `OrderDetailsPageComponent` so the order
 * detail page and the bulk print flow share one mapping instead of two that
 * drift apart.
 *
 * Deliberately lives under `orders/services/` and NOT inside `PosTicketService`:
 * that service knows `TicketData` and paper formats, not the `Order` domain.
 * Putting the mapping there would invert the dependency — the arrow is
 * `orders → pos` today and must stay one-way.
 *
 * Holds no injected session state, so it is safe to call once per order inside a
 * batch of hundreds.
 */
@Injectable({ providedIn: 'root' })
export class OrderTicketService {
  /**
   * Build the ticket payload for a single order.
   *
   * `options.cashier` must be supplied by the caller that actually knows who
   * sold the order. The mapper does NOT read the current user: in bulk printing
   * that would name the operator running the printer instead of the seller,
   * stamping a false statement on every ticket in the batch.
   */
  toTicketData(
    order: Order,
    options?: { cashier?: string; timeZone?: string },
  ): CreditAwareTicketData {
    const items: TicketItem[] = (order.order_items || []).map((item) => ({
      id: String(item.id || '0'),
      name: item.product_name || 'Producto',
      sku: item.variant_sku || 'N/A',
      quantity: Number(item.quantity) || 0,
      unitPrice: Number(item.unit_price) || 0,
      totalPrice: Number(item.total_price) || 0,
      tax: Number(item.tax_amount_item) || 0,
      appliedPriceTierName: item.applied_price_tier_name_snapshot ?? null,
      isPackageUnit: this.hasPackageStockConsumption(item),
      unitsPerPackage: this.packageMultiplier(item),
      ...this.priceUnitFields(item),
    }));

    // Determine payment method from the latest succeeded payment.
    //
    // The name comes from the RELATION, never from `gateway_response.metadata`.
    // The previous cascade read `metadata.payment_method`, a key nobody writes:
    // `PaymentsService` persists `metadata: { register_id, seller_user_id,
    // amount_received, is_pos_payment }` and the method travels as the
    // `store_payment_method_id` FK. So every ticket printed
    // `Método de pago: N/A`, verified against real orders.
    //
    // `store_payment_methods.display_name` is the store's own alias and is
    // nullable, so it falls through to `system_payment_methods.display_name`
    // (NOT NULL, the catalogue name — "Efectivo", "Tarjeta"…) before 'N/A'.
    // The cascade uses trimmed `||` rather than `??` on purpose: the alias is a
    // nullable VarChar, so a store that saved a blank one would otherwise print
    // an empty payment-method line — `??` only catches null/undefined.
    const succeededPayment = (order.payments || []).find((p) => p.state === 'succeeded');
    const paymentRelation = succeededPayment?.store_payment_method;
    const paymentMethod =
      paymentRelation?.display_name?.trim() ||
      paymentRelation?.system_payment_method?.display_name?.trim() ||
      'N/A';
    // These two DO exist in the metadata the POS writes — keep reading them.
    const cashReceived = succeededPayment?.gateway_response?.metadata?.amount_received;
    const change = succeededPayment?.gateway_response?.change;

    // Delivery address from the order's shipping address (may be undefined for
    // counter POS sales without a shipping address).
    const shippingAddress = this.formatShippingAddress(order);

    // Fiscal fix: an order that already produced a validated electronic invoice
    // must print as an informative copy pointing at that invoice, instead of
    // repeating a tax breakdown and claiming "no es una factura electrónica".
    //
    // `dian_status === 'accepted'` used to live filtered into the backend
    // query, so any row present meant "accepted". `OrdersService.findOne`
    // stopped pre-filtering (the order detail's invoice card needs to see
    // rejected / pending / contingency invoices too), so that endpoint's rows
    // now carry the real `dian_status` and the acceptance check has to be
    // written here.
    //
    // La comparación es ESTRICTA contra `'accepted'`: ausencia de columna no
    // cuenta como aceptación. Este mapper también sirve a la impresión masiva
    // (`OrdersBulkService.bulkPrint`), cuya consulta es otra y conserva su
    // `where: { dian_status: 'accepted' }` — así que ahí la fila ya está
    // pre-filtrada y `dian_status` viaja igual, redundante a propósito
    // (`orders-bulk.service.ts`), para que este chequeo pueda exigir la
    // columna. Tratar `undefined` como «aceptada» dejaría el pie afirmando
    // validación DIAN por omisión: cualquier consulta futura que llene
    // `invoices` sin proyectar `dian_status` imprimiría la afirmación falsa sin
    // que nada falle.
    const invoice = order.invoices?.[0];
    const electronicInvoice =
      invoice?.dian_status === 'accepted' && invoice.invoice_number
        ? { number: invoice.invoice_number, cufe: invoice.cufe ?? undefined }
        : undefined;

    // [print-fiscal-gate] — El alias vive en `customer_alias` (columna del
    // modelo `orders` introducida por keilis en el payload de listado/detalle).
    // Si está presente, el renderer del tiquete lo prefiere sobre el nombre
    // del cliente. Va por separado de `customer` porque el alias NO es
    // identificación fiscal — no debe leerse como nombre del cliente a efectos
    // del QR de FE ni del encabezado fiscal.
    const customerAlias = order.customer_alias ?? null;

    // CP-REFUND-FLOW-REDESIGN paso 9 — sección Reembolsos desde el caché por
    // línea (`refunded_qty`/`refunded_amount`, paso 3). Solo líneas con
    // cantidad reembolsada > 0; sin ellas `refunds` queda `undefined` y el
    // payload sale byte-idéntico al de antes. `total` (grand_total) intacto.
    const total = Number(order.grand_total) || 0;
    const refundLines: TicketRefundLine[] = (order.order_items || [])
      .map((item) => {
        return {
          order_item_id: item.id,
          product_name: item.product_name || 'Producto',
          refunded_qty: Number(item.refunded_qty || 0),
          refunded_amount: Number(item.refunded_amount || 0),
        };
      })
      .filter((line) => line.refunded_qty > 0);
    const beyondItems = this.refundedBeyondItems(order);
    const refundedTotal =
      refundLines.reduce((sum, line) => sum + line.refunded_amount, 0) + beyondItems;
    // Lo devuelto de líneas canceladas antes de entregar ya salió de `total`.
    // QUI-1397: lo que quedó como descuento también.
    const alreadyOut =
      (order.order_items || [])
        .filter((item) => !!item.cancelled_at)
        .reduce((sum, item) => sum + Number(item.refunded_amount || 0), 0) +
      (order.refunds || [])
        .filter((refund) => COMMITTED_REFUND_STATES.includes(refund.state))
        .reduce((sum, refund) => sum + Number(refund.order_discount_amount || 0), 0);
    const refunds: TicketRefundsSection | undefined =
      refundLines.length > 0 || beyondItems > 0
        ? { lines: refundLines, refunded_total: refundedTotal, net_total: total - refundedTotal + alreadyOut }
        : undefined;

    // QUI-979 — sección Crédito desde el ledger de la orden
    // (`payment_form === '2'`, vocabulario DIAN: '1' contado, '2' crédito).
    // La orden cancelada no debe saldo, así que no publica sección. Sin
    // crédito `credit` queda `undefined` y el payload sale byte-idéntico.
    const credit = this.buildCreditSection(order, options?.timeZone);

    const ticket: CreditAwareTicketData = {
      id: order.order_number || 'N/A',
      orderId: order.id,
      date: new Date(order.created_at || Date.now()),
      items,
      subtotal: Number(order.subtotal_amount) || 0,
      tax: Number(order.tax_amount) || 0,
      discount: Number(order.discount_amount) || 0,
      ...(Number(order.shipping_cost) > 0 ? { shipping: Number(order.shipping_cost) } : {}),
      total,
      paymentMethod,
      cashReceived: cashReceived ? Number(cashReceived) : undefined,
      change: cashReceived ? Number(change || 0) : undefined,
      cashier: options?.cashier || DEFAULT_CASHIER_NAME,
      transactionId: order.order_number,
      customer: order.users
        ? {
            name: customerDisplayName(order.users, 'Consumidor Final'),
            email: order.users.email,
            phone: order.users.phone,
            shippingAddress,
            customerAlias,
          }
        : { name: 'Consumidor Final', shippingAddress, customerAlias },
      store: order.stores
        ? {
            name: order.stores.name,
            address: '',
            phone: '',
            email: '',
            taxId: '',
            id: order.stores.id,
          }
        : undefined,
      electronicInvoice,
      // Spread condicional: sin reembolsos la clave NO existe en el payload
      // (cero regresión); con reembolsos viaja la sección refund-aware.
      ...(refunds ? { refunds } : {}),
      // QUI-979 — mismo contrato para el crédito: sin crédito la clave NO
      // existe (cero regresión en el tiquete de contado).
      ...(credit ? { credit } : {}),
    };
    return ticket;
  }

  /**
   * Envío y propina devueltos: van en el monto del reembolso y no en sus
   * líneas. Espejo de `refundedBeyondItems` del backend. Sin `refund_items` en
   * la respuesta (backend anterior) no se puede separar y cuenta como 0.
   */
  private refundedBeyondItems(order: Order): number {
    const cents = (value: unknown) => Math.round((Number(value) || 0) * 100);
    return (
      (order.refunds || [])
        .filter((refund) => COMMITTED_REFUND_STATES.includes(refund.state))
        .reduce((sum, refund) => {
          if (isTipOnlyRefundRow(refund, order.tip_amount)) {
            return sum + cents(refund.amount);
          }
          const items = refund.refund_items || [];
          if (items.length === 0) return sum + cents(refund.order_discount_amount);
          const inItems = items.reduce((acc, item) => acc + cents(item.refund_amount), 0);
          return sum + Math.max(0, cents(refund.amount) - inItems);
        }, 0) / 100
    );
  }

  /**
   * QUI-979 — construye la sección Crédito o `undefined` (contado,
   * cancelada, o payload sin ledger). Espejo de `attachCreditSection` del
   * provider backend: mismos nombres, misma semántica; el historial solo
   * trae abonos POS (ver `TicketCreditPayment`).
   */
  private buildCreditSection(order: Order, timeZone?: string): TicketCreditSection | undefined {
    if (order.payment_form !== '2' || order.state === 'cancelled') {
      return undefined;
    }
    const tz = timeZone || 'America/Bogota';
    const total = creditTotalToday(
      Number(order.total_with_interest ?? order.grand_total ?? 0),
      Number(order.grand_total ?? 0),
      order.refunds || [],
      order.credit_since ?? order.order_installments?.[0]?.created_at,
    );
    const balance = Math.max(Number(order.remaining_balance ?? 0), 0);
    // Derivado, no sumado: condonaciones y redondeos ya viven en el saldo.
    const paidTotal = Math.max(Math.round((total - balance) * 100) / 100, 0);

    const installments = (order.order_installments || []).filter(
      (i) => i.state !== 'cancelled',
    );
    const paidCount = installments.filter((i) => i.state === 'paid').length;

    const fromCredit = (order.receivable_collections || [])
      .filter((abono) => abono.from_customer_credit)
      .map((abono) => ({
        date_formatted: abono.payment_date ? formatStoreDate(abono.payment_date, tz) : '—',
        amount: Number(abono.amount) || 0,
        method: 'Abono',
        is_initial: false,
        _at: abono.payment_date ? new Date(abono.payment_date).getTime() : 0,
        _id: abono.id,
      }));
    const payments: TicketCreditPayment[] = (order.payments || [])
      .filter((p) => p.state === 'succeeded')
      .map((p) => {
        const metadata = (p.gateway_response?.metadata ?? {}) as Record<string, unknown>;
        const at = p.created_at;
        return {
          date_formatted: at ? formatStoreDate(at, tz) : '—',
          // QUI-1360 — lo «Por conciliar» no abonó esta venta.
          amount:
            Math.round(
              ((Number(p.amount) || 0) -
                Math.max(onlineAbonoUnapplied(p), pendingOnlineSurplus(p, true, []))) *
                100,
            ) / 100,
          method:
            p.store_payment_method?.display_name?.trim() ||
            p.store_payment_method?.system_payment_method?.display_name?.trim() ||
            (metadata['is_credit_payment'] === true ? 'Abono' : 'Pago'),
          is_initial: metadata['is_initial_credit_payment'] === true,
          _at: at ? new Date(at).getTime() : 0,
          _id: p.id,
        };
      })
      .filter((p) => p.amount > 0)
      .concat(fromCredit)
      .sort((a, b) => a._at - b._at || a._id - b._id)
      .map(({ _at: _a, _id: _i, ...rest }) => rest);
    const last = payments.length > 0 ? payments[payments.length - 1] : null;

    const pendingStates = new Set(['pending', 'partial', 'overdue']);
    const pending: TicketCreditPending[] = installments
      .filter((i) => pendingStates.has(i.state))
      .map((i) => ({
        number: i.installment_number,
        state: i.state,
        due_date_formatted: i.due_date ? formatStoreDate(i.due_date, tz) : '—',
        balance: Number(i.remaining_balance ?? 0),
      }));

    return {
      is_installments: order.credit_type === 'installments',
      total,
      paid_total: paidTotal,
      balance,
      installments_total: installments.length,
      installments_paid: paidCount,
      last_payment: last
        ? { amount: last.amount, date_formatted: last.date_formatted }
        : null,
      payments,
      pending_installments: pending,
    };
  }

  /**
   * Build a single-line delivery address from the order's shipping address
   * relation. Returns `undefined` when there is no address (e.g. counter POS
   * sales) so the ticket omits the line entirely. Empty parts are skipped.
   */
  formatShippingAddress(order: Order): string | undefined {
    const addr = order.addresses_orders_shipping_address_idToaddresses;
    if (!addr) return undefined;
    const parts = [
      addr.address_line1,
      addr.address_line2,
      addr.city,
      addr.state_province,
    ]
      .map((p) => (p ?? '').trim())
      .filter((p) => p.length > 0);
    return parts.length > 0 ? parts.join(', ') : undefined;
  }

  /**
   * QUI-1096 — la reimpresión dice "300 g x $25.000/kg" igual que el tiquete
   * original. Solo aplica a líneas que guardaron la unidad del precio; las
   * órdenes viejas (sin `price_unit_code_snapshot`) se imprimen como antes.
   */
  private priceUnitFields(
    item: OrderItem,
  ): Pick<TicketItem, 'saleUnitCode' | 'saleQuantity' | 'priceUnitCode'> {
    const priceUnitCode = item.price_unit_code_snapshot?.trim();
    const saleUnitCode = item.sale_unit_code_snapshot?.trim();
    const saleQuantity = Number(item.sale_quantity_snapshot);
    if (
      !priceUnitCode ||
      !saleUnitCode ||
      item.sale_quantity_snapshot == null ||
      !Number.isFinite(saleQuantity)
    ) {
      return {};
    }
    return { saleUnitCode, saleQuantity, priceUnitCode };
  }

  /**
   * True when the line consumed a different number of stock units than the
   * quantity sold — i.e. the product was sold by package while stock is kept in
   * the contained unit.
   *
   * Una línea de PESO (`weight > 0`) guarda en `stock_units_consumed` la
   * pesada en unidades de stock (0,180 kg ⇒ 180 g): no es un empaque y no
   * debe imprimirse "× 180".
   */
  hasPackageStockConsumption(item: OrderItem): boolean {
    if (Number(item.weight || 0) > 0) return false;
    const consumed = Number(item.stock_units_consumed || 0);
    const quantity = Number(item.quantity || 0);
    return consumed > 0 && quantity > 0 && consumed !== quantity;
  }

  /** Units contained per sold package, or `null` when the line is not packaged. */
  packageMultiplier(item: OrderItem): number | null {
    if (!this.hasPackageStockConsumption(item)) return null;
    const consumed = Number(item.stock_units_consumed || 0);
    const quantity = Number(item.quantity || 0);
    if (quantity <= 0) return null;
    return consumed / quantity;
  }
}
