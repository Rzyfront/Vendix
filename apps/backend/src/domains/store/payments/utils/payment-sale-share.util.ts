/**
 * Porción de la venta que reconoce UN pago parcial de la orden.
 *
 * `payment.received` (rama «sin factura» de AutoEntryService.onPaymentReceived)
 * debita caja por `amount` y acredita subtotal + impuesto + flete + propina. Si
 * cada pago parcial (mesas con cuenta dividida) emite los totales de la ORDEN,
 * el asiento no cuadra (DR = pago, CR = orden entera) y se rechaza.
 *
 * Reparto: se reproducen los pagos previos de la orden en orden y cada uno toma
 * su parte del REMANENTE de cada componente por mayor residuo en centavos. Así:
 *   · Σ componentes del pago = monto del pago, al centavo (el asiento cuadra);
 *   · el pago que completa la orden toma el remanente exacto (Σ pagos = orden);
 *   · un pago único por el total devuelve los totales de la orden intactos.
 *
 * Devuelve `null` (el llamador conserva el payload histórico) cuando los datos
 * no permiten un reparto honesto: componentes que no suman el total de la orden,
 * o pagos que exceden lo que queda por reconocer.
 */
import type { Prisma } from '@prisma/client';
import {
  buildTaxBreakdown,
  scaleBreakdownToTotal,
  type TaxBreakdownItem,
} from '@common/interfaces/tax-breakdown.interface';
import type { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import {
  COMPLETED_REFUNDS_NET_SELECT,
  isShippingOnlyRefund,
  isTipOnlyRefund,
  refundedOnCancelledLines,
} from '../../orders/shared/refund-cancelled-lines.util';
import { getPaidTowardSale, returnedCharges } from '../services/payment-validator.service';
import { creditUnappliedAmount, isCreditOnlineMoney } from './credit-payment-legs.util';
import { buildOrderSaleTaxPayload } from './order-sale-tax-payload.util';
import { settledPaymentAmount } from './payment-settled-amount.util';
import {
  type Cents,
  DISCOUNTED_TAXES_KEY,
  ROUNDING_CENTS,
  centsOf,
  centsOfParts,
  minus,
  partsOf,
  plus,
  readDiscountedTaxes,
  readReturnedCharge,
  returnedSaleFields,
  takeFrom,
  total,
} from './returned-charge-parts.util';

export interface PaymentSaleShareInput {
  subtotal_amount: number;
  discount_amount?: number;
  /** Impuesto de productos + impuesto del envío. */
  tax_amount: number;
  /** Flete NETO del impuesto del envío. */
  shipping_amount?: number;
  tip_amount?: number;
  /**
   * Desglose del impuesto por tipo (Σ = `tax_amount`). Si viene, cada fila se
   * reparte como componente propio y la porción devuelve `tax_breakdown`.
   */
  tax_rows?: Array<Pick<TaxBreakdownItem, 'tax_type' | 'tax_amount'>>;
  grand_total: number;
  /** Monto de ESTE pago. */
  amount: number;
  /** Montos de los otros pagos ya liquidados de la orden, en su orden. */
  prior_amounts: number[];
  /**
   * QUI-1343 — lo que cada pago previo YA reconoció (paralelo a
   * `prior_amounts`; `null` = sin registro, se reproduce por reparto). Una
   * cuenta de mesa puede crecer después de un pago parcial: repartir ese pago
   * sobre la orden de hoy movería impuesto o propina que nunca asentó.
   */
  prior_recognized?: Array<PaymentSaleShare | null>;
}

export interface PaymentSaleShare {
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  shipping_amount: number;
  tip_amount: number;
  /** Sólo cuando la entrada trajo `tax_rows`. */
  tax_breakdown?: TaxBreakdownItem[];
}

const toCents = (value: number | null | undefined) =>
  Math.round(Number(value || 0) * 100);
const fromCents = (cents: number) => cents / 100;

/** Reparte `amount` sobre `weights` por mayor residuo; Σ resultado = amount. */
function allocate(amount: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0 || amount <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (amount * w) / total);
  const floors = raw.map((r) => Math.floor(r));
  let left = amount - floors.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] += 1;
    left -= 1;
  }
  return floors;
}

export function computePaymentSaleShare(
  input: PaymentSaleShareInput,
): PaymentSaleShare | null {
  const discount = toCents(input.discount_amount);
  const tax_rows = input.tax_rows?.length ? input.tax_rows : null;
  const tax_components = tax_rows
    ? tax_rows.map((row) => toCents(row.tax_amount))
    : [toCents(input.tax_amount)];
  const components = [
    toCents(input.subtotal_amount) - discount, // ingreso neto
    ...tax_components,
    toCents(input.shipping_amount),
    toCents(input.tip_amount),
  ];
  const grand_total = toCents(input.grand_total);
  if (
    discount < 0 ||
    components.some((c) => c < 0) ||
    components.reduce((a, b) => a + b, 0) !== grand_total ||
    (tax_rows &&
      tax_components.reduce((a, b) => a + b, 0) !== toCents(input.tax_amount))
  ) {
    return null;
  }

  const recognized = subtractRecognized(input, components, discount, tax_rows);
  let remaining = [...(recognized?.remaining ?? components)];
  let remaining_discount = recognized?.discount ?? discount;
  const take = (amount: number) => {
    const available = remaining.reduce((a, b) => a + b, 0);
    if (amount <= 0 || amount > available) return null;
    const shares = allocate(amount, remaining);
    const disc =
      remaining[0] > 0
        ? Math.round((remaining_discount * shares[0]) / remaining[0])
        : amount === available
          ? remaining_discount
          : 0;
    remaining = remaining.map((r, i) => r - shares[i]);
    remaining_discount -= disc;
    return { shares, disc };
  };

  for (const [index, prior] of input.prior_amounts.entries()) {
    if (recognized && input.prior_recognized?.[index]) continue;
    if (!take(toCents(prior))) return null;
  }
  const current = take(toCents(input.amount));
  if (!current) return null;

  const shares = current.shares;
  const net = shares[0];
  const taxes = shares.slice(1, 1 + tax_components.length);
  const shipping = shares[1 + tax_components.length];
  const tip = shares[2 + tax_components.length];
  return {
    subtotal_amount: fromCents(net + current.disc),
    discount_amount: fromCents(current.disc),
    tax_amount: fromCents(taxes.reduce((a, b) => a + b, 0)),
    shipping_amount: fromCents(shipping),
    tip_amount: fromCents(tip),
    ...(tax_rows
      ? {
          tax_breakdown: tax_rows
            .map((row, index) => ({
              tax_type: row.tax_type,
              tax_amount: fromCents(taxes[index]),
            }))
            .filter((row) => row.tax_amount > 0),
        }
      : {}),
  };
}

/**
 * Lo que queda por reconocer después de restar lo que los pagos previos YA
 * asentaron. `null` (reparto histórico) sin registros o si no caben en la orden
 * de hoy: por ejemplo, se quitó una línea que un pago ya había reconocido.
 */
function subtractRecognized(
  input: PaymentSaleShareInput,
  components: number[],
  discount: number,
  tax_rows: PaymentSaleShareInput['tax_rows'] | null,
): { remaining: number[]; discount: number } | null {
  const recorded = (input.prior_recognized ?? []).filter((row) => row != null);
  if (recorded.length === 0) return null;
  let remaining = [...components];
  let remaining_discount = discount;
  for (const row of recorded) {
    const taxes = recognizedTaxCents(row, tax_rows);
    if (!taxes) return null;
    const parts = [
      toCents(row.subtotal_amount) - toCents(row.discount_amount),
      ...taxes,
      toCents(row.shipping_amount),
      toCents(row.tip_amount),
    ];
    remaining = remaining.map((value, i) => value - parts[i]);
    remaining_discount -= toCents(row.discount_amount);
  }
  return remaining.some((value) => value < 0) || remaining_discount < 0
    ? null
    : { remaining, discount: remaining_discount };
}

/** Impuesto ya reconocido, en las mismas filas que reparte la orden. */
function recognizedTaxCents(
  row: PaymentSaleShare,
  tax_rows: PaymentSaleShareInput['tax_rows'] | null | undefined,
): number[] | null {
  const total = toCents(row.tax_amount);
  if (!tax_rows || total === 0) return (tax_rows ?? [null]).map(() => total);
  const cents = tax_rows.map((tax) =>
    (row.tax_breakdown ?? [])
      .filter((item) => item.tax_type === tax.tax_type)
      .reduce((sum, item) => sum + toCents(item.tax_amount), 0),
  );
  // Tipos repetidos, ausentes o sin desglose: no se puede ubicar sin inventar.
  return cents.reduce((a, b) => a + b, 0) === total ? cents : null;
}

const RECOGNIZED_SALE_KEY = 'recognized_sale';
/**
 * QUI-1440 — devoluciones (`refunds.id`) que la porción guardada ya tiene restadas. Solo la
 * escribe `correctBookedSale`; sin ella la porción es la del cobro completo.
 */
export const RECOGNIZED_AFTER_REFUNDS_KEY = 'recognized_after_refunds';
/** QUI-1343 — parte del pago que no cabía en la cuenta: no se asienta. */
const OVERPAID_AMOUNT_KEY = 'overpaid_amount';

/** Suma de la venta que reconoce una porción, en centavos. */
const saleTotalCents = (sale: PaymentReceivedSaleFields): number =>
  toCents(sale.subtotal_amount) -
  toCents(sale.discount_amount) +
  toCents(sale.tax_amount) +
  toCents(sale.shipping_amount) +
  toCents(sale.tip_amount);

/** ¿La porción suma exactamente `amount`? Si no, su asiento no cuadraría. */
export const saleShareMatches = (
  sale: PaymentReceivedSaleFields,
  amount: number,
): boolean => saleTotalCents(sale) === toCents(amount);

/** `gateway_response` de un pago de más: asienta `sale`; `overpaid` queda por conciliar. */
export function withOverpaidSale(
  gateway_response: unknown,
  sale: PaymentReceivedSaleFields,
  overpaid: number,
): Prisma.InputJsonObject {
  return {
    ...withRecognizedSale(gateway_response, sale),
    [OVERPAID_AMOUNT_KEY]: overpaid,
  };
}

/** Lo que un pago asienta: lo que saldó, menos lo que entró de más. */
export function bookedPaymentAmount(
  gateway_response: unknown,
  settled: number,
): number {
  const overpaid = (gateway_response as Record<string, unknown> | null)?.[
    OVERPAID_AMOUNT_KEY
  ];
  return fromCents(toCents(settled) - toCents(Number(overpaid ?? 0)));
}

/**
 * Lo que un pago recibido NO asentó como venta: el sobrante de un pago de más, o
 * todo lo que quedó por conciliar (p. ej. aprobado después de anularlo). El
 * sobrante de un abono a crédito SÍ está asentado (`customerCreditAmount`).
 */
export function unbookedPaymentAmount(payment: {
  amount?: unknown;
  gateway_response?: unknown;
}): number {
  if (isCreditOnlineMoney(payment)) return 0;
  const overpaid = (payment.gateway_response as Record<string, unknown> | null)?.[
    OVERPAID_AMOUNT_KEY
  ];
  return overpaid != null ? Number(overpaid) : creditUnappliedAmount(payment);
}

/** `gateway_response` del pago con la porción de venta que reconoció. */
export function withRecognizedSale(
  gateway_response: unknown,
  sale: PaymentReceivedSaleFields,
): Prisma.InputJsonObject {
  const current =
    gateway_response && typeof gateway_response === 'object' && !Array.isArray(gateway_response)
      ? (gateway_response as Prisma.InputJsonObject)
      : {};
  return {
    ...current,
    [RECOGNIZED_SALE_KEY]: {
      subtotal_amount: sale.subtotal_amount,
      discount_amount: sale.discount_amount,
      tax_amount: sale.tax_amount,
      shipping_amount: sale.shipping_amount ?? 0,
      tip_amount: sale.tip_amount,
      ...(sale.tax_breakdown
        ? {
            tax_breakdown: sale.tax_breakdown.map((row) => ({
              tax_type: row.tax_type,
              tax_amount: row.tax_amount,
            })),
          }
        : {}),
    },
  };
}

/** La porción guardada, solo si suma exactamente lo que el pago asienta. */
export function readRecognizedSale(
  gateway_response: unknown,
  settled: number,
): PaymentSaleShare | null {
  const sale = (gateway_response as Record<string, unknown> | null)?.[
    RECOGNIZED_SALE_KEY
  ] as PaymentSaleShare | undefined;
  if (!sale) return null;
  return saleShareMatches(sale, bookedPaymentAmount(gateway_response, settled))
    ? sale
    : null;
}

/**
 * Reparte cada línea de `wh.lines` (retención sufrida de la orden) entre los
 * tramos de un cobro multimétodo, proporcional al monto de cada tramo
 * (`legAmounts`), con el residuo en centavos en el ÚLTIMO tramo — mismo
 * criterio que `sale_share` (ver `resolvePaymentReceivedSaleFields`/`take`):
 * así el tramo que completa la orden absorbe el redondeo y Σ porciones =
 * línea original, al centavo, por tipo/concepto.
 *
 * La retención se reconoce UNA vez por orden (regla de negocio): sin este
 * reparto, cada tramo emitía `wh.lines` completo y la retención se
 * contabilizaba N veces (una por tramo).
 *
 * `legAmounts.length <= 1` (pago escalar, o un solo tramo) devuelve las
 * líneas intactas envueltas en un arreglo de un elemento — el payload
 * histórico no cambia.
 *
 * Pura: no toca Prisma ni el `amount`/`base`/`rate` de cada línea (esos
 * describen la retención tal como se calculó una sola vez; sólo el `amount`
 * que ve CADA asiento se prorratea aquí).
 */
export function splitWithholdingLines(
  lines: WithholdingLine[] | undefined,
  legAmounts: number[],
): WithholdingLine[][] {
  if (!lines || lines.length === 0) return legAmounts.map(() => []);
  if (legAmounts.length <= 1) return [lines];

  const weights = legAmounts.map((amount) => toCents(amount));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const lastIndex = weights.length - 1;

  // Por línea: porción de cada tramo (salvo el último) por proporción entera
  // hacia abajo; el último tramo toma el remanente exacto. `floor(x) <= x`
  // por tramo previo garantiza que el remanente del último nunca sea
  // negativo mientras todos los montos de tramo sean positivos (lo que ya
  // garantiza `normalizePaymentLegs`).
  const centsByLinePerLeg = lines.map((line) => {
    const lineCents = toCents(line.amount);
    if (lineCents <= 0 || totalWeight <= 0) return weights.map(() => 0);
    const portions = weights.map((weight, index) =>
      index === lastIndex ? 0 : Math.floor((lineCents * weight) / totalWeight),
    );
    portions[lastIndex] =
      lineCents - portions.slice(0, lastIndex).reduce((a, b) => a + b, 0);
    return portions;
  });

  return legAmounts.map((_, legIndex) =>
    lines
      .map((line, lineIndex) => ({
        ...line,
        amount: fromCents(centsByLinePerLeg[lineIndex][legIndex]),
      }))
      .filter((line) => line.amount > 0),
  );
}

/**
 * Escala la retención sufrida de la ORDEN a la porción que cubre ESTE cobro
 * (PR #858 hallazgo 3): con abonos previos, `payOrder` cobra
 * `grand_total − settledAmount`, pero la retención se resuelve sobre todos
 * los ítems. Sin escalar, el último cobro reconocía la retención completa.
 *
 * `portion` = Σ montos de los tramos de este cobro; `total` = `grand_total`.
 * Factor = portion / total, en centavos:
 *   · el total retenido del cobro es `round(Σ líneas × factor)` y se reparte
 *     entre las líneas por mayor residuo (`allocate`, mismo criterio que
 *     `computePaymentSaleShare`), así Σ porciones = total escalado al centavo;
 *   · la `base` de cada línea se escala con el mismo factor (redondeo al
 *     centavo), porque la fila persistida la suma el certificado;
 *   · `rate` no cambia.
 *
 * Identidad: `portion >= total`, o `total <= 0` (sin dato para prorratear),
 * devuelve las MISMAS líneas, sin tocar — un cobro por el total produce
 * exactamente el resultado histórico. Líneas que quedan en 0 se descartan.
 *
 * Pura: no toca Prisma.
 */
export function prorateWithholdingLines(
  lines: WithholdingLine[] | undefined,
  portion: number,
  total: number,
): WithholdingLine[] {
  if (!lines || lines.length === 0) return [];
  const portionCents = toCents(portion);
  const totalCents = toCents(total);
  if (totalCents <= 0 || portionCents >= totalCents) return lines;
  if (portionCents <= 0) return [];

  const lineCents = lines.map((line) => Math.max(0, toCents(line.amount)));
  const whTotal = lineCents.reduce((a, b) => a + b, 0);
  const target = Math.round((whTotal * portionCents) / totalCents);
  const shares = allocate(target, lineCents);

  return lines
    .map((line, index) => ({
      ...line,
      base: fromCents(
        Math.round((toCents(line.base) * portionCents) / totalCents),
      ),
      amount: fromCents(shares[index]),
    }))
    .filter((line) => line.amount > 0);
}

/**
 * QUI-576 — Monto que un pago SALDÓ de la orden (`amount + withheld_amount`).
 * Vive en `payment-settled-amount.util.ts`; se re-exporta aquí por los
 * consumidores existentes.
 */
export { settledPaymentAmount };

/** Campos de venta del evento `payment.received` para un pago de la orden. */
export interface PaymentReceivedSaleFields {
  subtotal_amount: number;
  tax_amount: number;
  shipping_amount?: number;
  discount_amount: number;
  tip_amount: number;
  /**
   * Desglose por tipo de la porción: el proyectado con descuento/deriva, o
   * (M6) el de las filas tipadas de la orden repartiendo el impuesto
   * histórico de la porción, sin cambiar montos.
   */
  tax_breakdown?: TaxBreakdownItem[];
}

/** Clave de `gateway_response` con la propina que entró con el pago. */
export const CHARGED_TIP_KEY = 'charged_tip';

/** Propina anotada al cobrar, o `null` si el pago no la trae. */
export function readChargedTip(gateway_response: unknown): number | null {
  const noted = (gateway_response as Record<string, unknown> | null)?.[CHARGED_TIP_KEY];
  return typeof noted === 'number' ? noted : null;
}

type SaleShareBase = Omit<
  PaymentSaleShareInput,
  'amount' | 'prior_amounts' | 'prior_recognized'
>;
interface PriorPayment {
  amount: number;
  recognized: PaymentSaleShare | null;
  /** Propina con la que entró, si quedó anotada. */
  tip?: number | null;
}

/**
 * Pagos previos con una devolución: su asiento de cobro sigue vigente, con SU
 * propina. Al anular otro cobro la orden pierde solo la propina del anulado, así
 * que repartirlos sobre la orden de hoy le daría al cobro nuevo propina que ya se
 * asentó. Cada uno toma su propina tal cual y el resto se reparte sin propina.
 * `null` si no caben en la orden de hoy (se usa el reparto histórico).
 */
function recognizeRefunded(
  base: SaleShareBase,
  known: PriorPayment[],
  refunded: PriorPayment[],
): PriorPayment[] | null {
  const order_tip = toCents(base.tip_amount);
  const done = [...known];
  for (const row of refunded) {
    if (row.recognized) {
      done.push(row);
      continue;
    }
    const tip = Number(row.tip ?? 0);
    const share = computePaymentSaleShare({
      ...base,
      tip_amount: 0,
      grand_total: fromCents(toCents(base.grand_total) - order_tip),
      amount: fromCents(toCents(row.amount) - toCents(tip)),
      prior_amounts: done.map((prior) =>
        fromCents(toCents(prior.amount) - toCents(prior.recognized?.tip_amount)),
      ),
      prior_recognized: done.map(
        (prior) => prior.recognized && { ...prior.recognized, tip_amount: 0 },
      ),
    });
    if (!share) return null;
    done.push({ ...row, recognized: { ...share, tip_amount: tip } });
  }
  const booked_tip = done.reduce((sum, row) => sum + toCents(row.recognized?.tip_amount), 0);
  return booked_tip > order_tip ? null : done;
}

/** Porción de este pago y los pagos previos con los que se calculó. */
function shareAfterPrior(
  base: SaleShareBase,
  amount: number,
  prior: PriorPayment[],
  refunded: PriorPayment[],
): { share: PaymentSaleShare | null; prior: PriorPayment[] } {
  const compute = (rows: PriorPayment[]) =>
    computePaymentSaleShare({
      ...base,
      amount,
      prior_amounts: rows.map((row) => row.amount),
      prior_recognized: rows.map((row) => row.recognized),
    });
  if (refunded.length > 0) {
    const known = recognizeRefunded(
      base,
      prior.filter((row) => row.recognized),
      refunded,
    );
    if (known) {
      const rows = [...known, ...prior.filter((row) => !row.recognized)];
      const share = compute(rows);
      if (share) return { share, prior: rows };
    }
  }
  return { share: compute(prior), prior };
}

/**
 * Lee la orden y los OTROS pagos liquidados dentro de la misma transacción y
 * devuelve la porción de venta de este pago. Si el reparto no es posible,
 * devuelve los totales de la orden (payload histórico).
 */
export async function resolvePaymentReceivedSaleFields(
  tx: {
    orders: { findUnique: (args: any) => Promise<any> };
    payments: { findMany: (args: any) => Promise<any[]> };
  },
  args: {
    order_id: number;
    payment_id: number;
    amount: number;
    /**
     * Orden creada con el contrato nuevo (POS, 2026-09-28): `tax_amount` y
     * `order_item_taxes` ya salen post-descuento y `discount_amount` es
     * base-only. Evita re-proyectar el descuento. Omitido = histórico.
     */
    discount_already_applied_to_lines?: boolean;
  },
): Promise<PaymentReceivedSaleFields> {
  const order = await tx.orders.findUnique({
    where: { id: args.order_id },
    select: {
      subtotal_amount: true,
      discount_amount: true,
      tax_amount: true,
      shipping_cost: true,
      shipping_tax_amount: true,
      tip_amount: true,
      grand_total: true,
      shipping_tax_type: true,
      shipping_tax_rate: true,
      refunds: {
        ...COMPLETED_REFUNDS_NET_SELECT,
        select: {
          ...COMPLETED_REFUNDS_NET_SELECT.select,
          id: true,
          gateway_response: true,
          processed_at: true,
          created_at: true,
          refund_items: {
            select: {
              refund_amount: true,
              tax_amount: true,
              order_items: {
                select: {
                  cancelled_at: true,
                  order_item_taxes: { select: { tax_type: true, tax_amount: true } },
                },
              },
            },
          },
        },
        orderBy: { id: 'asc' },
      },
      // Descuento de orden: el impuesto de la porción sale de la MISMA
      // proyección que la factura (`buildOrderSaleTaxPayload`).
      order_items: {
        where: { cancelled_at: null },
        select: {
          total_price: true,
          discount_amount: true,
          quantity: true,
          tax_amount_item: true,
          weight: true,
          price_unit_quantity: true,
          order_item_taxes: {
            select: { tax_type: true, tax_amount: true, tax_rate: true },
          },
        },
      },
    },
  });
  const legacy: PaymentReceivedSaleFields = {
    subtotal_amount: Number(order?.subtotal_amount || 0),
    tax_amount: Number(order?.tax_amount || 0),
    discount_amount: Number(order?.discount_amount || 0),
    tip_amount: Number(order?.tip_amount || 0),
  };
  if (!order) return legacy;

  const prior_rows = await tx.payments.findMany({
    where: {
      order_id: args.order_id,
      state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
      id: { not: args.payment_id },
    },
    select: {
      id: true, state: true, amount: true, withheld_amount: true, gateway_response: true,
      paid_at: true, created_at: true,
    },
    orderBy: { id: 'asc' },
  });
  // La venta de un cobro devuelto sin quitar productos la paga el cobro nuevo:
  // el devuelto solo ocupa lo que quedó en la tienda.
  const returned = returnedCharges({ ...order, payments: prior_rows }, { withDiscounts: true });
  const again = returned.size > 0 ? saleReturnedBefore(order, prior_rows, args.amount) : null;
  if (again) return again;
  const discounted = await saleAfterDiscounts(order, prior_rows, args);
  if (discounted) return discounted;
  // QUI-576 — un cobro POS de contado a un cliente agente retenedor cobra el
  // NETO y la retención sufrida salda el resto de su porción de la orden
  // (`gateway_response.metadata.withholding_amount`). Para repartir la venta,
  // cada pago previo pesa lo que SALDÓ (cobrado + retención), no sólo lo
  // cobrado; sin retención es el `amount` de siempre.
  // Los que guardaron su porción van primero: se restan tal cual y los demás
  // se reparten sobre lo que queda.
  const kept_amount = (row: any): number =>
    fromCents(toCents(settledPaymentAmount(row)) - toCents(returned.get(row.id)?.toNumber()));
  const returned_whole = (row: any) => returned.has(row.id) && kept_amount(row) <= 0;
  const read_prior = (row: any): PriorPayment => {
    const amount = kept_amount(row);
    if (returned.has(row.id)) {
      return {
        amount,
        recognized:
          recognizedAfterReturns(row, order.refunds, amount) ??
          recognizedAfterDiscounts(row, order.refunds),
      };
    }
    return {
      amount,
      recognized: readRecognizedSale(row.gateway_response, amount),
      tip: readChargedTip(row.gateway_response),
    };
  };
  const was_refunded = (row: any) =>
    row.state === 'partially_refunded' || row.state === 'refunded';
  const prior = prior_rows
    .filter((row) => !was_refunded(row) && !returned_whole(row))
    .map(read_prior)
    .sort((a, b) => Number(b.recognized != null) - Number(a.recognized != null));
  // Sin nota de su propina no se sabe qué asentó: no cuenta, como siempre.
  const refunded = prior_rows
    .filter(was_refunded)
    .map(read_prior)
    .filter((row) => row.recognized != null || row.tip != null);
  // Descuento de orden: impuesto por tipo neto del descuento y 4175 sólo por
  // la parte de base. Sin descuento (o si no reconcilia) sigue el reparto
  // histórico, idéntico.
  const sale_tax = Array.isArray(order.order_items)
    ? buildOrderSaleTaxPayload({
        product_tax_rows: [],
        order: { ...order, id: args.order_id },
        order_items: order.order_items,
        discount_already_applied_to_lines:
          args.discount_already_applied_to_lines,
      })
    : null;
  if (sale_tax?.discount_projected) {
    const tax_rows = sale_tax.tax_breakdown.map((row) => ({
      tax_type: row.tax_type,
      tax_amount: row.tax_amount,
    }));
    const { share: projected_share } = shareAfterPrior({
      subtotal_amount: Number(order.subtotal_amount || 0),
      discount_amount: sale_tax.discount_amount,
      tax_amount: sale_tax.tax_amount,
      tax_rows,
      shipping_amount: sale_tax.shipping_amount,
      tip_amount: Number(order.tip_amount || 0),
      grand_total: Number(order.grand_total || 0),
    }, args.amount, prior, refunded);
    if (projected_share) return projected_share;
  }

  const shipping_tax = Number(order.shipping_tax_amount || 0);
  const legacy_share_input = {
    subtotal_amount: Number(order.subtotal_amount || 0),
    discount_amount: Number(order.discount_amount || 0),
    // `orders.tax_amount` NO incluye el impuesto del envío (va bruto en
    // shipping_cost): se suma aquí y el flete queda NETO.
    tax_amount: Number(order.tax_amount || 0) + shipping_tax,
    shipping_amount: Number(order.shipping_cost || 0) - shipping_tax,
    tip_amount: Number(order.tip_amount || 0),
    grand_total: Number(order.grand_total || 0),
  };
  const { share, prior: counted } = shareAfterPrior(
    legacy_share_input,
    args.amount,
    prior,
    refunded,
  );
  if (!share) return legacy;
  const tax_breakdown = typedShareBreakdown(
    order,
    args.order_id,
    share,
    [...counted.map((row) => row.amount), args.amount],
    (index, amounts) =>
      counted[index].recognized ??
      computePaymentSaleShare({
        ...legacy_share_input,
        amount: amounts[index],
        prior_amounts: amounts.slice(0, index),
        prior_recognized: counted.map((row) => row.recognized),
      }),
  );
  return tax_breakdown ? { ...share, tax_breakdown } : share;
}

/**
 * QUI-1397 — venta que asienta un cobro cuando parte de lo devuelto quedó como descuento.
 * El descuento solo bajó productos, mientras que cada cobro anterior asentó también su
 * parte de propina y envío. Por eso se parte del pedido como era antes de rebajarlo, se
 * reproduce lo que asentó cada cobro y se suma lo que las devoluciones dejaron debiendo:
 * lo que queda es lo que falta por asentar. `null`: no aplica o los datos no cuadran con
 * lo que el pedido debe, y sigue el reparto por proporción.
 */
async function saleAfterDiscounts(
  order: any,
  payments: any[],
  args: { order_id: number; payment_id: number; amount: number; discount_already_applied_to_lines?: boolean },
): Promise<PaymentReceivedSaleFields | null> {
  const refunds: any[] = order.refunds ?? [];
  if (!refunds.some((row) => toCents(row.order_discount_amount) > 0)) return null;
  const amount = toCents(args.amount);
  const due = toCents(order.grand_total) - toCents(getPaidTowardSale({ ...order, payments }).toNumber());
  if (amount <= 0 || amount > due + ROUNDING_CENTS) return null;

  const today = await resolvePaymentReceivedSaleFields(
    {
      orders: { findUnique: async () => ({ ...order, refunds: [] }) },
      payments: { findMany: async () => [] },
    },
    { ...args, payment_id: 0, amount: Number(order.grand_total) },
  );
  if (!saleShareMatches(today, Number(order.grand_total))) return null;

  // El pedido antes de lo que ya salió de su total: descuentos y productos cancelados.
  let removed: Cents = {};
  let forgiven = 0;
  for (const refund of refunds) {
    const gone = [discountedSale(refund), cancelledSale(refund)];
    if (gone.includes(null)) return null;
    for (const part of gone as Cents[]) removed = plus(removed, part);
    forgiven += gone[0]!.subtotal ?? 0;
  }

  const sold = plus(centsOf(today), removed);

  const debts = refunds.filter((row) => returnedCharges({ ...order, payments, refunds: [row] }).size > 0);
  const known = debts
    .map((row) => ({ charge: readReturnedCharge(row.gateway_response), at: momentOf(row) }))
    .filter((row) => row.charge?.left_debt);
  let left = sold;
  let booked: Cents = {};
  const owe_again = (part: Cents) => {
    left = plus(left, part);
    booked = minus(booked, part);
  };
  // Después de un descuento el reparto ya no es proporcional: importa el orden en que
  // entró y salió el dinero (un pago pendiente se cobra después de otros más nuevos).
  const moments = payments.map((payment) => ({ payment, at: momentOf(payment) }));
  if (moments.every((row) => !Number.isNaN(row.at))) moments.sort((a, b) => a.at - b.at);
  for (const { payment, at } of moments) {
    const settled = settledPaymentAmount(payment);
    const recorded = readRecognizedSale(payment.gateway_response, settled);
    const cents = toCents(bookedPaymentAmount(payment.gateway_response, settled));
    // Antes de este cobro, una devolución ya había dejado debiendo su parte.
    while (known.length && (known[0].at < at || cents > total(left) + ROUNDING_CENTS)) {
      owe_again(centsOfParts(known.shift()!.charge!));
    }
    const part = recorded ? centsOf(recorded) : takeFrom(left, cents);
    if (!part) return null;
    left = minus(left, part);
    booked = plus(booked, part);
  }
  for (const { charge } of known) owe_again(centsOfParts(charge!));

  // Una devolución recién completada, o vieja, que todavía no guarda su desglose.
  const missing = due - total(left);
  if (missing > ROUNDING_CENTS && debts.some((row) => !readReturnedCharge(row.gateway_response))) {
    // Los productos pueden haberse rebajado más de lo que estos cobros les asentaron: sale
    // de lo que sí queda asentado y el próximo cobro lo empareja.
    const held = minus(booked, removed);
    const part =
      takeFrom(held, missing) ??
      takeFrom(Object.fromEntries(Object.entries(held).filter(([, cents]) => cents > 0)), missing);
    if (!part) return null;
    left = plus(left, part);
  }
  if (Math.abs(due - total(left)) > ROUNDING_CENTS) return null;

  const sale = takeFrom(left, amount);
  if (!sale) return null;
  const { subtotal, tax_amount, tax_breakdown, shipping, tip_amount } = partsOf(sale);
  // La promoción que ya tenía la venta conserva su línea; lo perdonado ya asentó la suya.
  const promotion = Math.max(toCents(today.discount_amount) - forgiven, 0);
  const discount =
    sold.subtotal > 0 ? fromCents(Math.round((promotion * toCents(subtotal)) / sold.subtotal)) : 0;
  return {
    subtotal_amount: fromCents(toCents(subtotal) + toCents(discount)),
    discount_amount: discount,
    tax_amount,
    tax_breakdown,
    shipping_amount: shipping,
    tip_amount,
  };
}

/** Cuándo entró un cobro o salió una devolución. `NaN`: no se sabe. */
const momentOf = (row: any): number =>
  new Date(row.processed_at ?? row.paid_at ?? row.created_at ?? NaN).getTime();

/** Venta que un descuento por devolución sacó del pedido. `null`: no se sabe su impuesto. */
function discountedSale(refund: any): Cents | null {
  const amount = toCents(refund.order_discount_amount);
  if (amount <= 0) return {};
  const charge = readReturnedCharge(refund.gateway_response);
  if (charge && toCents(charge.amount) === amount) return centsOfParts(charge);
  if (!(refund.gateway_response as Record<string, unknown> | null)?.[DISCOUNTED_TAXES_KEY]) return null;
  return withTaxes(amount, buildTaxBreakdown(readDiscountedTaxes(refund.gateway_response)));
}

/** Venta que se llevaron los productos cancelados antes de entregar. */
function cancelledSale(refund: any): Cents | null {
  let sale: Cents = { subtotal: 0 };
  for (const item of refund.refund_items ?? []) {
    if (!item.order_items?.cancelled_at) continue;
    const taxes = scaleBreakdownToTotal(
      buildTaxBreakdown(item.order_items.order_item_taxes ?? []),
      Number(item.tax_amount ?? 0),
    );
    if (!taxes.length && toCents(item.tax_amount) > 0) return null;
    sale = plus(sale, withTaxes(toCents(item.refund_amount), taxes));
  }
  return sale;
}

const withTaxes = (amount: number, taxes: TaxBreakdownItem[]): Cents => {
  const tax_amount = taxes.reduce((sum, row) => sum + toCents(row.tax_amount), 0);
  return centsOf({
    subtotal_amount: fromCents(amount - tax_amount),
    discount_amount: 0,
    tax_amount: fromCents(tax_amount),
    tip_amount: 0,
    tax_breakdown: taxes,
  });
};

/**
 * QUI-1397 — venta que sigue reconociendo un cobro cuando todo lo que devolvió quedó como
 * descuento: la que asentó menos lo que salió del pedido. `null`: se reparte por proporción.
 */
function recognizedAfterDiscounts(payment: any, refunds: any[]): PaymentSaleShare | null {
  const recognized = readRecognizedSale(payment.gateway_response, settledPaymentAmount(payment));
  if (!recognized) return null;
  let sale = centsOf(recognized);
  for (const refund of refunds ?? []) {
    if (refund.payment_id !== payment.id) continue;
    const charge = readReturnedCharge(refund.gateway_response);
    if (!charge || !(Number(refund.order_discount_amount ?? 0) > 0)) return null;
    sale = minus(sale, centsOfParts(charge));
  }
  if (Object.values(sale).some((cents) => cents < 0)) return null;
  const { subtotal, tax_amount, tax_breakdown, shipping, tip_amount } = partsOf(sale);
  return {
    subtotal_amount: subtotal, discount_amount: 0, tax_amount, tax_breakdown,
    shipping_amount: shipping, tip_amount,
  };
}

/**
 * QUI-1440 — venta que sigue reconociendo un cobro al que se le devolvió dinero, cuando se
 * guardó después de esas devoluciones; las posteriores se restan con su propio desglose.
 * `null`: no se guardó así, o ya no suma `amount`.
 */
export function recognizedAfterReturns(
  payment: { id: number; gateway_response?: unknown },
  refunds: ReadonlyArray<{ id: number; gateway_response?: unknown }> | null | undefined,
  amount: number,
): PaymentSaleShare | null {
  const response = payment.gateway_response as Record<string, unknown> | null | undefined;
  const counted = response?.[RECOGNIZED_AFTER_REFUNDS_KEY];
  const saved = response?.[RECOGNIZED_SALE_KEY] as PaymentSaleShare | undefined;
  if (!Array.isArray(counted) || !saved) return null;
  let sale = centsOf(saved);
  for (const refund of refunds ?? []) {
    const charge = readReturnedCharge(refund.gateway_response);
    if (charge?.payment_id !== payment.id || counted.includes(refund.id)) continue;
    sale = minus(sale, centsOfParts(charge));
  }
  if (total(sale) !== toCents(amount) || Object.values(sale).some((cents) => cents < 0)) return null;
  const { subtotal, tax_amount, tax_breakdown, shipping, tip_amount } = partsOf(sale);
  return {
    subtotal_amount: fromCents(toCents(subtotal) + toCents(saved.discount_amount)),
    discount_amount: saved.discount_amount,
    tax_amount,
    shipping_amount: shipping,
    tip_amount,
    ...(saved.tax_breakdown ? { tax_breakdown } : {}),
  };
}

/**
 * QUI-1397 — venta que asienta un cobro cuando la orden, ya pagada, devolvió productos o propina y
 * además un cobro sin decir productos. La venta de hoy todavía tiene los productos
 * devueltos, así que repartirla cobraría impuesto que ya no está: el cobro asienta lo que
 * deshicieron esas devoluciones. `null`: no aplica o alguna no guardó su desglose.
 */
function saleReturnedBefore(
  order: any,
  payments: any[],
  amount: number,
): PaymentReceivedSaleFields | null {
  const refunds: any[] = order.refunds ?? [];
  const itemized = refunds.some(
    (row) =>
      row.refund_items?.length ||
      isShippingOnlyRefund(row) ||
      isTipOnlyRefund(row, order.tip_amount),
  );
  if (!itemized) return null;
  const charges = refunds
    .filter((row) => returnedCharges({ ...order, payments, refunds: [row] }).size > 0)
    .map((row) => readReturnedCharge(row.gateway_response));
  if (!charges.every((charge) => charge != null)) return null;
  const paid = payments.reduce(
    (sum, row) => sum + toCents(bookedPaymentAmount(row.gateway_response, settledPaymentAmount(row))),
    0,
  );
  const repaid =
    paid - toCents(refundedOnCancelledLines(refunds).amount.toNumber()) - toCents(order.grand_total);
  if (repaid < -ROUNDING_CENTS) return null;
  return returnedSaleFields(charges, Math.max(repaid, 0), toCents(amount));
}

/**
 * M6 — desglose tipado de la porción SIN proyección (sin descuento ni
 * deriva). No cambia ningún monto: reparte el `tax_amount` ya calculado de la
 * porción entre las filas tipadas de la orden (productos por tipo + envío).
 * Sin él el asiento cae a la línea legada `vat_payable` (2408) y pierde el
 * tipo (IVA 240802 / INC 243605).
 *
 * `undefined` cuando la orden no tiene filas tipadas o no suman su impuesto.
 */
function typedShareBreakdown(
  order: any,
  order_id: number,
  share: PaymentSaleShare,
  /** Montos de los pagos liquidados en orden; el último es ESTE pago. */
  sequence: number[],
  legacyShareAt: (index: number, amounts: number[]) => PaymentSaleShare | null,
): TaxBreakdownItem[] | undefined {
  const items: any[] = Array.isArray(order.order_items) ? order.order_items : [];
  const product_tax_rows = items.flatMap((item) =>
    (item.order_item_taxes ?? []).map((row: any) => ({
      tax_type: row.tax_type ?? null,
      tax_amount: row.tax_amount,
      tax_rate: row.tax_rate,
      taxable_amount: item.total_price,
    })),
  );
  if (product_tax_rows.length === 0) return undefined;
  // Descuento en 0 sólo para esta lectura: sin líneas la proyección no corre y
  // el desglose es el de las filas de la orden (el descuento no lo altera).
  const typed = buildOrderSaleTaxPayload({
    product_tax_rows,
    order: { ...order, id: order_id, discount_amount: 0 },
  });
  // Una fila por tipo (el desglose de la porción no lleva tarifa ni base).
  const by_type = new Map<TaxBreakdownItem['tax_type'], number>();
  for (const row of typed.tax_breakdown) {
    by_type.set(row.tax_type, (by_type.get(row.tax_type) ?? 0) + toCents(row.tax_amount));
  }
  const rows = [...by_type.entries()].map(([tax_type, cents]) => ({
    tax_type,
    tax_amount: fromCents(cents),
  }));
  const row_cents = rows.map((row) => toCents(row.tax_amount));
  const share_tax_cents = toCents(share.tax_amount);
  if (
    rows.length === 0 ||
    row_cents.some((c) => c < 0) ||
    row_cents.reduce((a, b) => a + b, 0) !==
      toCents(Number(order.tax_amount || 0) + Number(order.shipping_tax_amount || 0))
  ) {
    return undefined;
  }
  // Se reproducen los pagos en orden: cada uno reparte su impuesto histórico
  // sobre el REMANENTE de cada tipo (mayor residuo). Así cada tipo cierra al
  // centavo entre pagos: el que completa la orden toma el residuo por tipo.
  let remaining = [...row_cents];
  let tax_cents: number[] = [];
  for (let index = 0; index < sequence.length; index += 1) {
    const step =
      index === sequence.length - 1 ? share : legacyShareAt(index, sequence);
    if (!step) return undefined;
    const step_tax = toCents(step.tax_amount);
    if (step_tax > remaining.reduce((a, b) => a + b, 0)) return undefined;
    const recorded = step.tax_breakdown ? recognizedTaxCents(step, rows) : null;
    tax_cents =
      recorded && recorded.every((value, i) => value <= remaining[i])
        ? recorded
        : allocate(step_tax, remaining);
    remaining = remaining.map((value, i) => value - tax_cents[i]);
  }
  if (tax_cents.reduce((a, b) => a + b, 0) !== share_tax_cents) {
    return undefined;
  }
  return rows
    .map((row, index) => ({
      tax_type: row.tax_type,
      tax_amount: fromCents(tax_cents[index]),
    }))
    .filter((row) => row.tax_amount > 0);
}
