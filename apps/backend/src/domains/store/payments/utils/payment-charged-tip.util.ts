/**
 * Propina que entró con cada pago (`gateway_response.charged_tip`).
 *
 * La propina vive en la orden (`orders.tip_amount`), no en el pago. Al anular un
 * cobro se anula también SU propina: con un solo cobro es toda la de la orden,
 * pero si otro pago sigue vigente hay que saber cuál entró con cuál. Se anota al
 * cobrar; un pago sin la nota (anterior a ella) es «no se sabe» y no se reparte.
 */
import { Prisma } from '@prisma/client';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';
import { readRecognizedSale } from './payment-sale-share.util';
import { settledPaymentAmount, type SettledPaymentRow } from './payment-settled-amount.util';

const CHARGED_TIP_KEY = 'charged_tip';

const toCents = (value: unknown) => Math.round(Number(value ?? 0) * 100);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/** Fragmento de `gateway_response` con la propina del pago; vacío si no se sabe. */
export const chargedTipField = (tip: number | undefined): { charged_tip?: number } =>
  tip == null ? {} : { [CHARGED_TIP_KEY]: tip };

/** Propina del pago en centavos, o `null` si no quedó anotada. */
function chargedTipCents(payment: SettledPaymentRow): number | null {
  const noted = (payment.gateway_response as Record<string, unknown> | null)?.[CHARGED_TIP_KEY];
  if (typeof noted === 'number') return toCents(noted);
  // Los pagos confirmados en la mesa guardan la porción de venta que asentaron.
  const sale = readRecognizedSale(payment.gateway_response, settledPaymentAmount(payment));
  return sale ? toCents(sale.tip_amount) : null;
}

/** Suma de las propinas, o `null` si de alguno no se sabe. */
function knownTipCents(payments: SettledPaymentRow[]): number | null {
  const tips = payments.map(chargedTipCents);
  return tips.some((tip) => tip == null) ? null : sum(tips as number[]);
}

/**
 * Propina que trae el cobro que se está registrando, repartida entre sus tramos
 * por monto (residuo en el último): la de la orden menos la de los pagos que ya
 * tenía. Un abono que no salda la orden trae solo su parte proporcional, como en
 * su asiento. Se llama ANTES de crear las filas, con la propina ya en la orden.
 * `settledAmounts` es lo que salda cada tramo (cobrado + retención).
 * `[]` cuando no se sabe la de un pago anterior.
 */
export async function resolveChargedTips(
  tx: Prisma.TransactionClient,
  orderId: number,
  settledAmounts: number[],
): Promise<number[]> {
  const order = await tx.orders.findFirst({
    where: { id: orderId },
    select: {
      tip_amount: true,
      grand_total: true,
      payments: {
        select: { state: true, amount: true, withheld_amount: true, gateway_response: true },
      },
    },
  });
  const priorPayments = (order?.payments ?? []).filter((payment) =>
    SETTLED_PAYMENT_STATES.has(payment.state),
  );
  const prior = knownTipCents(priorPayments);
  if (!order || prior == null) return [];
  const pendingTip = Math.max(0, toCents(order.tip_amount) - prior);
  const weights = settledAmounts.map(toCents);
  const total = sum(weights);
  const outstanding =
    toCents(order.grand_total) - sum(priorPayments.map((p) => toCents(settledPaymentAmount(p))));
  const brought =
    total < outstanding ? Math.round((pendingTip * total) / outstanding) : pendingTip;
  const tips = weights.map((weight) => (total > 0 ? Math.floor((brought * weight) / total) : 0));
  if (tips.length > 0) tips[tips.length - 1] += brought - sum(tips);
  return tips.map((tip) => tip / 100);
}

/**
 * Propina que sale de la orden al anular `voided`. Sin otro dinero vigente es
 * toda. Si queda alguno, solo la de los pagos anulados, o el resto si se sabe la
 * de todos los que quedan; si no se sabe ninguna de las dos, 0: no se inventa.
 */
export function tipRemovedByVoid(input: {
  tip_amount: unknown;
  voided: SettledPaymentRow[];
  kept: SettledPaymentRow[];
  /** Abonos de Cuentas por cobrar vigentes: no dicen si traían propina. */
  hasOtherMoney: boolean;
  /** Propina ya devuelta al cliente: sigue contando como cobrada. */
  refunded_tip_cents: number;
}): Prisma.Decimal {
  const tip = Math.max(0, toCents(input.tip_amount));
  if (input.kept.length === 0 && !input.hasOtherMoney) {
    return new Prisma.Decimal(tip).div(100);
  }
  const keptTip = input.hasOtherMoney ? null : knownTipCents(input.kept);
  const removed = knownTipCents(input.voided) ?? (keptTip == null ? 0 : tip - keptTip);
  const removable = Math.max(0, tip - input.refunded_tip_cents);
  return new Prisma.Decimal(Math.min(Math.max(0, removed), removable)).div(100);
}
