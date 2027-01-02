import type { CreditSurplusResolution, Order } from '../interfaces/order.interface';
import { isTipOnlyRefundRow } from './order-refund-tip.util';

/** Mirrors getSettledOrderAmount in the backend payment validator. */
export const SETTLED_PAYMENT_STATES_FE: ReadonlySet<string> = new Set([
  'succeeded',
  'captured',
  'partially_refunded',
  'refunded',
]);

/**
 * QUI-576 / M1 — Espejo de `payment-settled-amount.util.ts` (backend).
 *
 * Un cobro POS de contado a un cliente agente retenedor recauda el NETO
 * (`amount`) y la retención que el cliente practicó salda el resto
 * (`withheld_amount`). Lo que un pago SALDÓ de la orden es
 * `amount + withheld_amount`; la retención NO es deuda del cliente (es un
 * anticipo de impuesto a favor de la tienda que se declara ante la DIAN).
 * Sin retención todo devuelve exactamente lo de antes (`amount`).
 */
export interface SettlementPaymentLike {
  amount?: number | string | null;
  withheld_amount?: number | string | null;
  state?: string | null;
  gateway_response?: unknown;
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Retención sufrida que saldó este pago (0 si no hay o no es válida). */
export function paymentWithheldAmount(
  payment: SettlementPaymentLike | null | undefined,
): number {
  const column = toFiniteNumber(payment?.withheld_amount);
  if (column !== null) return column > 0 ? column : 0;
  const metadata = (
    payment?.gateway_response as
      | { metadata?: { withholding_amount?: unknown } }
      | null
      | undefined
  )?.metadata;
  const legacy = toFiniteNumber(metadata?.withholding_amount);
  return legacy !== null && legacy > 0 ? legacy : 0;
}

/** `amount + withheld_amount`: lo que el pago saldó de la orden. */
export function paymentSettledAmount(
  payment: SettlementPaymentLike | null | undefined,
): number {
  const amount = toFiniteNumber(payment?.amount) ?? 0;
  return round2(amount + paymentWithheldAmount(payment));
}

export interface OrderSettlementSummary {
  /** Σ `amount`: lo que el cliente efectivamente pagó (neto recibido). */
  received: number;
  /** Σ `withheld_amount`: retención practicada por el cliente. */
  withheld: number;
  /** Σ (`amount + withheld_amount`): lo que quedó saldado de la orden. */
  settled: number;
}

/**
 * Suma los pagos en `states` (por defecto los liquidados,
 * `SETTLED_PAYMENT_STATES_FE`).
 */
export function summarizeOrderSettlement(
  payments: ReadonlyArray<SettlementPaymentLike | null | undefined> | null | undefined,
  states: ReadonlySet<string> = SETTLED_PAYMENT_STATES_FE,
): OrderSettlementSummary {
  let received = 0;
  let withheld = 0;
  for (const payment of payments ?? []) {
    if (!payment || !states.has(String(payment.state ?? ''))) continue;
    received += toFiniteNumber(payment.amount) ?? 0;
    withheld += paymentWithheldAmount(payment);
  }
  received = round2(received);
  withheld = round2(withheld);
  return { received, withheld, settled: round2(received + withheld) };
}

/** Σ (`amount + withheld_amount`) de los pagos en `states`. */
export function sumSettledPayments(
  payments: ReadonlyArray<SettlementPaymentLike | null | undefined> | null | undefined,
  states: ReadonlySet<string> = SETTLED_PAYMENT_STATES_FE,
): number {
  return summarizeOrderSettlement(payments, states).settled;
}

type PaidOrder = Partial<Pick<Order, 'tip_amount' | 'payments' | 'refunds'>>;

/**
 * Lo devuelto por la pasarela sin quitar productos: ese cobro ya no paga la venta.
 * No cuentan el envío, la propina, lo que quedó como descuento (ya salió del total)
 * ni lo que no salió de un cobro vigente.
 */
export function returnedChargesAmount(order: PaidOrder | null | undefined): number {
  const charges = new Set(
    (order?.payments ?? [])
      .filter((payment) => SETTLED_PAYMENT_STATES_FE.has(String(payment.state)))
      .map((payment) => Number(payment.id)),
  );
  return round2(
    (order?.refunds ?? [])
      .filter(
        (refund) =>
          refund.state === 'completed' &&
          !refund.refund_items?.length &&
          refund.payment_id != null &&
          charges.has(Number(refund.payment_id)) &&
          !(Number(refund.shipping_refund ?? 0) > 0 && Number(refund.subtotal_refund ?? 0) === 0) &&
          !isTipOnlyRefundRow(refund, order?.tip_amount),
      )
      .reduce(
        (sum, refund) =>
          sum +
          (toFiniteNumber(refund.amount) ?? 0) -
          (toFiniteNumber(refund.order_discount_amount) ?? 0),
        0,
      ),
  );
}

/**
 * Lo que de verdad paga la venta. Espejo de `getPaidTowardSale` del servidor: a lo
 * recibido le quita lo devuelto por líneas que salieron antes de entregarse (el
 * total ya bajó), los descuentos de dinero devuelto y los cobros devueltos sin quitar
 * productos.
 */
export function paidTowardSale(order: PaidOrder | null | undefined): number {
  const beforeDelivery = (order?.refunds ?? [])
    .filter((refund) => refund.state === 'completed')
    .flatMap((refund) => refund.refund_items ?? [])
    .filter((item) => item.order_items?.cancelled_at)
    .reduce((sum, item) => sum + (toFiniteNumber(item.refund_amount) ?? 0), 0);
  const discounts = (order?.refunds ?? [])
    .filter((refund) => refund.state === 'completed')
    .reduce((sum, refund) => sum + (toFiniteNumber(refund.order_discount_amount) ?? 0), 0);
  return round2(
    sumSettledPayments(order?.payments) -
      beforeDelivery -
      discounts -
      returnedChargesAmount(order),
  );
}

/**
 * Lo que la ruta condonó y sigue sin deberse. Espejo de `forgivenByRoute` del
 * servidor: `owed` es el total menos lo pagado y `remaining` el saldo guardado.
 */
export function forgivenByRoute(
  order: (PaidOrder & Partial<Pick<Order, 'written_off_amount'>>) | null | undefined,
  owed: number,
  remaining: number,
): number {
  const onRecord = Math.max(remaining, Math.min(returnedChargesAmount(order), owed));
  return round2(
    Math.max(Math.min(toFiniteNumber(order?.written_off_amount) ?? 0, owed - onRecord), 0),
  );
}

/**
 * QUI-1376 — lo que una ruta no entregó de una orden con pago pendiente en
 * datáfono: ya salió de ese pago y nadie lo debe. Espejo de
 * `route-undelivered-payment.util.ts` (backend).
 */
export function routeUndeliveredAmount(
  payments: ReadonlyArray<SettlementPaymentLike | null | undefined> | null | undefined,
): number {
  let total = 0;
  for (const payment of payments ?? []) {
    const entries = (
      payment?.gateway_response as { route_undelivered?: unknown } | null | undefined
    )?.route_undelivered;
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) total += toFiniteNumber(entry?.amount) ?? 0;
  }
  return round2(total);
}

/**
 * La orden recibió dinero y ya no debe nada. A crédito manda el saldo guardado, que
 * incluye intereses. Una orden cancelada o reembolsada no está pagada.
 */
export function isOrderPaidInFull(
  order:
    | (PaidOrder &
        Partial<
          Pick<
            Order,
            'state' | 'grand_total' | 'remaining_balance' | 'total_paid' | 'payment_form' | 'written_off_amount'
          >
        >)
    | null
    | undefined,
): boolean {
  if (!order || ['draft', 'cancelled', 'refunded'].includes(String(order.state))) return false;
  const remaining = toFiniteNumber(order.remaining_balance) ?? 0;
  if (order.payment_form === '2') {
    const paid = Math.max(toFiniteNumber(order.total_paid) ?? 0, sumSettledPayments(order.payments));
    return paid > 0 && remaining <= 0.01;
  }
  if (!(sumSettledPayments(order.payments) > 0)) return false;
  const owed = round2(
    (toFiniteNumber(order.grand_total) ?? 0) -
      routeUndeliveredAmount(order.payments) -
      paidTowardSale(order),
  );
  // Reembolsar antes de entregar puede dejar centavos entre el total y lo devuelto.
  const removesLines = order.refunds?.some(
    (r) => r.state === 'completed' && r.refund_items?.some((i) => i.order_items?.cancelled_at),
  );
  return owed - forgivenByRoute(order, owed, remaining) <= (removesLines ? 0.05 : 0.01);
}

/** Los pagos que saldan la orden: cambia con cada cobro nuevo. */
export function settledPaymentsKey(order: Pick<Order, 'payments' | 'total_paid'>): string {
  const ids = (order.payments ?? [])
    .filter((payment) => SETTLED_PAYMENT_STATES_FE.has(String(payment.state)))
    .map((payment) => Number(payment.id))
    .sort((a, b) => a - b);
  return `${ids.join(',')}|${ids.length ? '' : order.total_paid}`;
}

export type SufferedWithholdingType = 'retefuente' | 'reteiva' | 'reteica';

export const WITHHOLDING_TYPE_LABELS: Readonly<
  Record<SufferedWithholdingType, string>
> = {
  retefuente: 'Retención en la fuente',
  reteiva: 'ReteIVA',
  reteica: 'ReteICA',
};

export interface SufferedWithholdingRow {
  withholding_type?: string | null;
  withholding_amount?: number | string | null;
}

export interface WithholdingDisplayLine {
  label: string;
  amount: number;
}

/**
 * Líneas de la retención practicada por el cliente para mostrar. Si las
 * filas tipadas (`withholding_calculations` sufridas) cuadran con el total
 * retenido de los pagos, se muestra una línea por tipo; si no (filas sin
 * tipo, legacy o descuadradas), una sola línea genérica con el total de los
 * pagos, que es el valor que saldó la orden.
 */
export function buildWithholdingDisplayLines(
  withheldTotal: number,
  rows: ReadonlyArray<SufferedWithholdingRow> | null | undefined,
): WithholdingDisplayLine[] {
  const total = round2(Number(withheldTotal) || 0);
  if (!(total > 0)) return [];
  const generic = [{ label: 'Retención practicada por el cliente', amount: total }];
  const typed = (rows ?? []).filter(
    (row): row is SufferedWithholdingRow & { withholding_type: SufferedWithholdingType } =>
      !!row?.withholding_type &&
      row.withholding_type in WITHHOLDING_TYPE_LABELS &&
      (toFiniteNumber(row.withholding_amount) ?? 0) > 0,
  );
  if (typed.length === 0 || typed.length !== (rows ?? []).length) return generic;
  const byType = new Map<SufferedWithholdingType, number>();
  for (const row of typed) {
    byType.set(
      row.withholding_type,
      (byType.get(row.withholding_type) ?? 0) + (toFiniteNumber(row.withholding_amount) ?? 0),
    );
  }
  const lines = [...byType.entries()].map(([type, amount]) => ({
    label: WITHHOLDING_TYPE_LABELS[type],
    amount: round2(amount),
  }));
  const linesTotal = round2(lines.reduce((sum, line) => sum + line.amount, 0));
  return Math.abs(linesTotal - total) <= 0.01 ? lines : generic;
}

/** QUI-1287 — pago en línea de un abono a crédito que todavía no se confirma. */
export function isPendingOnlineAbono(
  payment: SettlementPaymentLike | null | undefined,
): boolean {
  const response = payment?.gateway_response as
    | { credit_payment_leg?: unknown }
    | null
    | undefined;
  return (
    (payment?.state === 'pending' || payment?.state === 'authorized') &&
    response?.credit_payment_leg === true
  );
}

/** QUI-1287 — la venta a crédito tiene un abono en línea aprobado y no devuelto. */
export function hasApprovedOnlineAbono(
  payments: readonly SettlementPaymentLike[] | null | undefined,
): boolean {
  return (payments ?? []).some(
    (payment) =>
      (payment.state === 'succeeded' || payment.state === 'partially_refunded') &&
      (payment.gateway_response as { credit_payment_leg?: unknown } | null | undefined)
        ?.credit_payment_leg === true,
  );
}

/** Medios cuya página del banco llega después de crear el pago en Wompi. */
const LATE_BANK_PAGE_TYPES: ReadonlySet<string> = new Set([
  'PSE',
  'BANCOLOMBIA_TRANSFER',
  'BANCOLOMBIA_QR',
  'BANCOLOMBIA_BNPL',
  'SU_PLUS',
  'DAVIPLATA',
  'PCOL',
]);

/**
 * Qué falta para terminar el pago en línea: página del banco o código QR. La
 * dirección de retorno (`redirect_url`) nunca se muestra: vuelve a esta orden.
 */
export function onlineAbonoNextStep(payment: SettlementPaymentLike | null | undefined): {
  url: string | null;
  qrImage: string | null;
  /** El banco todavía no entrega su página: «Verificar pago» la trae. */
  preparing: boolean;
} {
  const response = payment?.gateway_response as {
    provider_response?: {
      payment_method_type?: string;
      payment_method?: {
        type?: string;
        extra?: { async_payment_url?: string; url?: string; qr_image?: string };
      };
    } | null;
  } | null | undefined;
  const transaction = response?.provider_response;
  const extra = transaction?.payment_method?.extra;
  const qr = extra?.qr_image;
  const url =
    [extra?.async_payment_url, extra?.url].find(
      (value) => typeof value === 'string' && /^https?:\/\//i.test(value),
    ) ?? null;
  const type = transaction?.payment_method_type ?? transaction?.payment_method?.type ?? '';
  return {
    url,
    preparing: !url && !qr && LATE_BANK_PAGE_TYPES.has(type),
    qrImage: !qr
      ? null
      : /^(data:|https?:)/.test(qr)
        ? qr
        : `data:image/svg+xml;base64,${qr}`,
  };
}

/**
 * Parte de un pago en línea aprobado que no se aplicó al saldo (por conciliar).
 * Cancelar la venta solo devuelve lo que se aplicó: el sobrante sigue visible.
 */
export function onlineAbonoUnapplied(
  payment: SettlementPaymentLike | null | undefined,
): number {
  const response = payment?.gateway_response as {
    credit_payment_leg?: unknown;
    reconciliation_required?: unknown;
    applied_amount?: unknown;
  } | null | undefined;
  if (payment?.state === 'refunded') return 0;
  // `applied_amount` sin tramo: mesa a crédito pagada en línea por el comensal.
  const isCredit = response?.credit_payment_leg === true || response?.applied_amount != null;
  if (!isCredit || response?.reconciliation_required !== true) {
    return 0;
  }
  const applied = toFiniteNumber(response.applied_amount) ?? 0;
  return Math.max(round2((toFiniteNumber(payment?.amount) ?? 0) - applied), 0);
}

/** QUI-1488 — el personal ya confirmó esta transferencia de la mesa: ahora se verifica o se rechaza en Pagos. */
export function confirmedAtTable(payment: SettlementPaymentLike | null | undefined): boolean {
  const response = payment?.gateway_response as { metadata?: { awaiting_bank?: unknown } } | null | undefined;
  return response?.metadata?.awaiting_bank === true;
}

/** Lo que ya se devolvió o se abonó del sobrante de un pago en línea (QUI-1360). */
export function surplusResolutions(
  payment: SettlementPaymentLike | null | undefined,
): CreditSurplusResolution[] {
  const rows = (payment?.gateway_response as { surplus_resolutions?: unknown } | null | undefined)
    ?.surplus_resolutions;
  return Array.isArray(rows) ? (rows as CreditSurplusResolution[]) : [];
}

/**
 * El cliente ya recibió este pago completo, con lo que pagó de más. Espejo de
 * `paymentFullyReturned` del servidor.
 */
function paymentFullyReturned(
  payment: SettlementPaymentLike & { id?: unknown },
  refunds: Order['refunds'],
): boolean {
  const response = payment.gateway_response as { void_noticed_at?: unknown } | null | undefined;
  if (typeof response?.void_noticed_at === 'string') return true;
  return (refunds ?? []).some(
    (refund) =>
      refund.payment_id != null &&
      Number(refund.payment_id) === Number(payment.id) &&
      refund.state === 'completed' &&
      (refund.refund_method === 'original_payment' ||
        refund.refund_method === 'gateway' ||
        (!refund.refund_items?.length &&
          round2(Number(refund.amount) - Number(refund.withholding_reversed ?? 0)) >=
            (toFiniteNumber(payment.amount) ?? 0))),
  );
}

/**
 * Sobrante que todavía nadie devolvió ni abonó. Una mesa a crédito cuyo pago
 * llegó tarde antes de QUI-1360 no guardó cuánto se aplicó: no se aplicó nada.
 */
export function pendingOnlineSurplus(
  payment: (SettlementPaymentLike & { id?: unknown }) | null | undefined,
  isCredit: boolean,
  refunds: Order['refunds'],
): number {
  if (!payment || paymentFullyReturned(payment, refunds)) return 0;
  const response = payment?.gateway_response as {
    reconciliation_required?: unknown;
    reconciliation_reason?: unknown;
    applied_amount?: unknown;
  } | null | undefined;
  const late =
    isCredit &&
    payment?.state !== 'refunded' &&
    response?.reconciliation_required === true &&
    response.reconciliation_reason === 'approved_after_local_cancellation' &&
    response.applied_amount == null;
  const unapplied = late ? (toFiniteNumber(payment?.amount) ?? 0) : onlineAbonoUnapplied(payment);
  const resolved = surplusResolutions(payment).reduce(
    (sum, row) => sum + (toFiniteNumber(row.amount) ?? 0),
    0,
  );
  return Math.max(round2(unapplied - resolved), 0);
}

/** Saldo apartado por abonos en línea sin confirmar (aún no baja la deuda). */
export function sumPendingOnlineAbonos(
  payments: readonly SettlementPaymentLike[] | null | undefined,
): number {
  return round2(
    (payments ?? [])
      .filter((payment) => isPendingOnlineAbono(payment))
      .reduce((sum, payment) => sum + (toFiniteNumber(payment.amount) ?? 0), 0),
  );
}
