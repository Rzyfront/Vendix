import { creditUnappliedAmount } from '../../../payments/utils/credit-payment-legs.util';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { Prisma, refunds_state_enum } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { prorateShippingTaxRefundCents } from '../../../shipping/utils/shipping-tax.util';
import { projectOrderInvoiceLines } from '../../../invoicing/utils/order-invoice-lines.util';
import type { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import {
  SUFFERED_WITHHOLDING_SELECT,
  buildWithholdingReversalLines as buildWithholdingReversalLinesFromRows,
} from '../utils/withholding-reversal-lines.util';
import {
  paymentWithheldDecimal,
  settledPaymentDecimal,
} from '../../../payments/utils/payment-settled-amount.util';
import { chargedAgainAmount } from '../../../payments/services/payment-validator.service';
import { totalRefundedTipCents } from '../utils/refund-tip.util';
import { splitRefundByPending } from '../../shared/cancellation-refund-split.util';
import {
  loadReturnRefunds,
  refundableAfterNotes,
} from '../../../dispatch-routes/undelivered-returns/undelivered-return-money.util';
import type { RefundTipMode } from '../dto/create-refund.dto';
import { returnLimits } from '../utils/return-decision.util';
import {
  creditOrderBalanceDue,
  withCreditReceivable,
} from '../../../payments/utils/order-balance-sync.util';
import {
  type CreditInterest,
  type InterestAnswers,
  type InterestSlice,
  afterInterestDecision,
  agreedInterestCents,
  decideInterest,
  decidedInterestOf,
  interestOfReturn,
} from '../../shared/credit-interest-return.util';

const DECIDED_ROW_SELECT = {
  id: true, order_item_id: true, decision: true, quantity: true, inventory_action: true,
  replacement_status: true, created_at: true, replacement_at: true,
} satisfies Prisma.order_return_decisionsSelect;

/** Step 1 (CP-REFUND-FLOW-REDESIGN): states that reserve ceiling once the
 * caller opts into a pending-aware ceiling. `failed` never reserves;
 * `requested`/`approved` stay out until the plan assigns them. */
const CEILING_RESERVING_STATES: refunds_state_enum[] = [
  refunds_state_enum.completed,
  refunds_state_enum.pending_approval,
  refunds_state_enum.processing,
];

/** M2 fix-forward (review 78/100): states that count toward per-line
 * coverage. Same set as the ceiling: `failed`/`cancelled`/`requested`/
 * `approved` rows keep their `refund_items` but must NOT mark line badges,
 * feed `is_full_refund`, or shrink per-line guards — otherwise a failed
 * refund permanently overstates coverage and the retry path loses its UI
 * (guards report no refundable balance while the backend would allow it).
 * Exported so the coverage endpoint filters with the identical set. */
export const REFUND_LEDGER_STATES: refunds_state_enum[] = CEILING_RESERVING_STATES;

/** Step 3 (CP-REFUND-FLOW-REDESIGN): unified per-line coverage ledger.
 *
 * The ledger is the aggregation of `refund_items` per `order_item_id`,
 * across LEDGER states only (`REFUND_LEDGER_STATES` — same set as the
 * ceiling). It feeds `is_full_refund`, the per-line `maxRefundableQty`
 * guard, and (via `RefundFlowService` §2b) the
 * `order_items.refunded_qty` / `refunded_amount` cache columns, which are
 * absolute re-aggregations of this same ledger — never increments.
 *
 * Item-less refunds (cancellation legs, legacy rows) contribute NOTHING
 * per line: they only count order-level through `already_refunded`. That
 * is the documented orphan fallback: a cancellation refund cannot mark
 * any line badge, it only shrinks the remaining `max_refundable` ceiling.
 *
 * M2 fix-forward: refunds carrying a `state` outside `REFUND_LEDGER_STATES`
 * are skipped. Callers that pre-filter at the query (e.g. `calculate`)
 * are unaffected; `state` stays optional so typeless aggregations keep
 * the legacy include behavior instead of silently dropping rows.
 */
export interface RefundLineCoverage {
  order_item_id: number;
  refunded_qty: number;
  refunded_amount: Prisma.Decimal;
}

export function buildRefundCoverageLedger(
  refunds: Array<{
    state?: refunds_state_enum | string | null;
    refund_items: Array<{
      order_item_id: number;
      quantity: number;
      refund_amount?: Prisma.Decimal | number | string | null;
    }>;
  }>,
): Map<number, RefundLineCoverage> {
  const ledger = new Map<number, RefundLineCoverage>();
  for (const refund of refunds) {
    // M2 fix-forward: a present-but-non-ledger state (failed/cancelled/…)
    // contributes nothing; absent state keeps legacy include behavior.
    if (
      refund.state != null &&
      !(REFUND_LEDGER_STATES as string[]).includes(refund.state)
    ) {
      continue;
    }
    for (const ri of refund.refund_items) {
      const current = ledger.get(ri.order_item_id) ?? {
        order_item_id: ri.order_item_id,
        refunded_qty: 0,
        refunded_amount: new Prisma.Decimal(0),
      };
      current.refunded_qty += ri.quantity;
      current.refunded_amount = current.refunded_amount.plus(
        ri.refund_amount ?? 0,
      );
      ledger.set(ri.order_item_id, current);
    }
  }
  return ledger;
}

/**
 * Tope de la devolución de UNA línea contra lo que se cobró por ella.
 *
 * `charged` es lo cobrado por la línea (base proyectada + impuesto de
 * `order_item_taxes`); `charged_share` lo cobrado hasta las unidades que deja
 * devueltas esta devolución (`null` = la cierra) y `prior_refunded` lo ya
 * devuelto de la línea. Si neto + impuesto pasa ese límite, se baja el NETO
 * (no el impuesto) al mayor valor cuyo `Σ trunc(neto × tarifa)` cabe: el
 * impuesto sigue siendo exactamente el que recalcula la nota crédito sobre la
 * línea de factura en base, así la NC del reembolso no cae en
 * `refund_snapshot_amount_mismatch`. Cuando la tarifa no alcanza el centavo
 * exacto (`b + trunc(0,19·b)` salta de a 2 ¢), la devolución queda un centavo
 * debajo, también la que CIERRA la línea: nunca se pone ese centavo en el
 * impuesto, porque la NC lo recalcula y exige igualdad exacta.
 *
 * `rates` en `null`: la línea no tiene tarifas legibles, y neto e impuesto bajan en
 * la misma proporción (sin impuesto, baja solo el neto).
 */
export function capSliceToCharged(input: {
  net_amount: number;
  tax_amount: number;
  rates: number[] | null;
  charged: Prisma.Decimal;
  charged_share: number | null;
  prior_refunded: Prisma.Decimal;
}): { net_amount: number; tax_amount: number } {
  const cents = (v: Prisma.Decimal.Value) =>
    new Prisma.Decimal(v).times(100).toDecimalPlaces(0).toNumber();
  const limit = Math.max(
    0,
    cents(input.charged_share ?? input.charged) - cents(input.prior_refunded),
  );
  const net = cents(input.net_amount);
  if (net + cents(input.tax_amount) <= limit) {
    return { net_amount: input.net_amount, tax_amount: input.tax_amount };
  }
  const { rates } = input;
  if (!rates) {
    const tax = cents(input.tax_amount);
    const kept = Math.round((tax * limit) / (net + tax));
    return { net_amount: (limit - kept) / 100, tax_amount: kept / 100 };
  }
  const taxOf = (net_cents: number) =>
    rates.reduce(
      (sum, rate) =>
        sum +
        new Prisma.Decimal(net_cents)
          .times(rate)
          .dividedBy(100)
          .toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN)
          .times(100)
          .toNumber(),
      0,
    );
  const total_rate = rates.reduce((sum, rate) => sum + rate, 0);
  let n = Math.min(net, Math.floor(limit / (1 + total_rate)) + 2);
  while (n > 0 && n + taxOf(n) > limit) n -= 1;
  return { net_amount: n / 100, tax_amount: taxOf(n) / 100 };
}

export interface RefundItemRequest {
  order_item_id: number;
  quantity: number;
  /** QUI-1376 — de ellas, cuántas ya habían vuelto con la ruta. */
  route_returned_quantity?: number | null;
  inventory_action: 'restock' | 'write_off' | 'no_return';
  location_id?: number;
  reason?: string;
}

export interface RefundItemCalculation {
  order_item_id: number;
  product_name: string;
  variant_sku?: string;
  variant_attributes?: string;
  image_url?: string;
  quantity: number;
  unit_price: number;
  gross_amount: number;
  discount_amount: number;
  net_amount: number;
  tax_amount: number;
  refund_amount: number;
  inventory_action: string;
  location_id?: number;
  reason?: string;
}

export interface RefundCalculationResult {
  items: RefundItemCalculation[];
  subtotal_refund: number;
  tax_refund: number;
  shipping_refund: number;
  /**
   * Impuesto del envío contenido en `shipping_refund` (que es BRUTO): la
   * parte proporcional de la copia `orders.shipping_tax_amount`, a centavos.
   * 0 si la orden no tiene copia o no se devuelve envío. NO se suma a
   * `total_refund` (ya va dentro de `shipping_refund`) ni a `tax_refund`
   * (impuesto de productos, como `orders.tax_amount`).
   */
  shipping_tax_refund: number;
  /** Tipo fiscal de la copia del envío (null sin copia). */
  shipping_tax_type: string | null;
  /**
   * QUI-1293 / QUI-1300 — propina que devuelve ESTE reembolso (0 si el modo es
   * `none` o la orden no tiene propina). Va dentro de `total_refund` pero NO
   * en `subtotal_refund`: en la fila del reembolso queda como el residuo
   * `amount − subtotal − impuesto − envío`, igual que la cancelación.
   */
  tip_refund: number;
  /**
   * QUI-1293 / QUI-1300 — propina máxima que puede devolver este reembolso
   * (la propina pendiente completa acotada al saldo cobrado disponible):
   * corresponde a la opción «Devolver completa». 0 sin propina pendiente.
   */
  tip_refundable: number;
  /** QUI-1300 — propina cobrada en la orden (`orders.tip_amount`). */
  tip_total: number;
  /** QUI-1300 — propina ya devuelta en reembolsos previos del techo. */
  tip_already_refunded: number;
  /** QUI-1300 — propina que falta por devolver en la orden (`tip_total − tip_already_refunded`). */
  tip_pending: number;
  total_refund: number;
  is_full_refund: boolean;
  already_refunded: number;
  max_refundable: number;
  /**
   * QUI-576 (P0-2, regla A) — retención sufrida que esta devolución reversa
   * (cuentas 1355xx). En una venta POS de contado a un cliente agente
   * retenedor la orden se saldó con `payments.amount` (neto) +
   * `payments.withheld_amount`: el techo es lo saldado y la retención se
   * reversa en proporción a `total_refund / saldado`, al centavo, con el
   * residuo en la devolución que agota el techo. 0 sin retención.
   */
  withholding_reversal: number;
  /**
   * Dinero que sale (caja, banco, pasarela o wallet):
   * `total_refund − withholding_reversal`. Igual a `total_refund` sin
   * retención.
   */
  cash_refund: number;
  /**
   * `withholding_reversal` por concepto, en proporción a las filas
   * `withholding_calculations` sufridas de la orden (Σ = reversa al
   * centavo). `[]` sin retención.
   */
  withholding_reversal_lines: WithholdingLine[];
  /**
   * QUI-1359 — solo con `whole_payment`: esta devolución deshace la venta entera
   * (todas las líneas, el envío y la propina, sin reembolsos previos) y lo que la
   * separa de lo pagado es solo redondeo.
   */
  returns_whole_payment?: boolean;
  /**
   * QUI-1383 — venta a crédito con entrega parcial: lo que la nota crédito ya bajó
   * de la deuda por estas unidades, y por eso no se devuelve en dinero.
   */
  debt_covered?: number;
  /** QUI-1398 — solo si lo que se devuelve trae intereses por decidir. */
  interest?: RefundInterest;
}

/** QUI-1398 — intereses de lo que se devuelve y lo que hacen las respuestas dadas. */
export interface RefundInterest {
  /** Los que el cliente todavía debe. */
  owed: number;
  /** Los que ya pagó. */
  paid: number;
  forgiven: number;
  kept_owed: number;
  refunded: number;
  kept_paid: number;
  /** Lo que el cliente debe de la venta antes y después de esta devolución. */
  balance: number;
  balance_after: number;
  /** Todo lo que se le devuelve: productos (`cash_refund`) e intereses. */
  customer_refund: number;
}

const toCents = (value: Prisma.Decimal | number) =>
  new Prisma.Decimal(value).times(100).toDecimalPlaces(0).toNumber();

/**
 * QUI-576 (P0-2) — retención que reversa UNA devolución de valor `grossCents`
 * sobre una orden saldada por `settledCents` con `withheldCents` de retención.
 * Proporcional y redondeada al centavo (half-up), acotada a lo que queda por
 * reversar. Determinista: con ella se reconstruye lo ya reversado por las
 * devoluciones previas anteriores a `refunds.withholding_reversed`.
 */
function proportionalWithholdingCents(
  grossCents: number,
  settledCents: number,
  withheldCents: number,
): number {
  if (grossCents <= 0 || settledCents <= 0 || withheldCents <= 0) return 0;
  return new Prisma.Decimal(grossCents)
    .times(withheldCents)
    .div(settledCents)
    .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
    .toNumber();
}

export interface CalculateRefundParams {
  order_id: number;
  items: RefundItemRequest[];
  include_shipping: boolean;
  /**
   * QUI-1402 — subtotal del pedido sobre el que se reparte el envío, cuando una misma
   * devolución sale en dos reembolsos: el primero pudo sacar sus líneas del pedido y
   * bajar `subtotal_amount`. Ausente = el subtotal de hoy.
   */
  shipping_subtotal?: number;
  /**
   * Step 1 (CP-REFUND-FLOW-REDESIGN): count `pending_approval`/`processing`
   * refunds against the ceiling, not just `completed`. Opt-in so
   * cancellation callers keep the legacy completed-only ceiling: their
   * `processing` cash leg is already tracked via `alreadyPlanned` and
   * counting it again would double-book the ceiling. Defaults to false.
   */
  include_pending_states?: boolean;
  /**
   * B19: por defecto el techo es `min(grand_total, Σ pagos recibidos) − ya
   * reembolsado`. La cancelación calcula su tramo desde el propio pago, así
   * que desactiva el tope por pagos (los pagos pueden estar ya anulados).
   */
  skip_paid_cap?: boolean;
  /**
   * QUI-1383 — el resumen le pregunta a la persona cuántas unidades volvieron con
   * la ruta: hasta que responda no se rechaza por falta de dinero.
   */
  is_route_answer_pending?: boolean;
  /**
   * QUI-1293 / QUI-1300 — compatibilidad con clientes anteriores: si llega
   * `include_tip: true` sin `tip_mode`, devuelve la propina pendiente completa
   * (nunca proporcional). Ausente y sin `tip_mode` = sin propina.
   */
  include_tip?: boolean;
  /**
   * QUI-1300 — modo de propina (`full` = toda la pendiente acotada a lo
   * cobrado, `amount` = valor exacto en pesos enteros, `none` = $0).
   */
  tip_mode?: RefundTipMode;
  /**
   * QUI-1300 — valor de propina a devolver cuando `tip_mode === 'amount'`.
   * Validado como entero > 0, <= propina pendiente y dentro de lo cobrado.
   */
  tip_amount?: number;
  /**
   * QUI-1359 — para una pasarela que solo anula el pago completo. `check` informa
   * en `returns_whole_payment` si esta devolución lo es; `settle`, además, deja el
   * reembolso por lo pagado de verdad: el redondeo de la calculadora queda en la
   * base de productos, igual que en el asiento (impuesto, envío y propina no
   * cambian, y las líneas siguen siendo las que recalcula la nota crédito).
   */
  whole_payment?: 'check' | 'settle';
  /** QUI-1398 — lo que la persona eligió; `refunded_before`: ver `PreviewRefundDto`. */
  interest_answers?: InterestAnswers;
  refunded_before?: ReadonlyArray<{ order_item_id: number; quantity: number }>;
}

@Injectable()
export class RefundCalculationService {
  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * B19/H1 — lo cobrado = pagos vivos de la orden + abonos de su CxC. El abono
   * de una venta a crédito solo crea `ar_payments` (no fila en `payments`);
   * si el abono apunta a un pago ya contado, no se suma dos veces.
   *
   * Retención de un cobro de ruta a crédito: el pago guarda solo el efectivo
   * y su abono enlazado baja la CxC por efectivo + retención. La retención
   * cuenta como cobrada, así que de ese abono se suma solo el excedente sobre
   * su pago (0 cuando no hubo retención).
   */
  private async paidTotal(
    order: {
      id: number;
      store_id: number;
      payments?: {
        id: number;
        amount: Prisma.Decimal | number;
        withheld_amount?: Prisma.Decimal | number | null;
        gateway_response?: unknown;
      }[];
    },
    client: Prisma.TransactionClient | StorePrismaService,
  ): Promise<number> {
    // QUI-576 (P0-2) — cada pago cuenta lo que SALDÓ (`amount +
    // withheld_amount`): la retención sufrida de un cobro POS de contado es
    // parte de lo pagado. Sin retención es `amount` intacto.
    const payments = order.payments ?? [];
    const counted_payments = new Map(
      payments.map((p) => [p.id, settledPaymentDecimal(p)]),
    );
    let paid = payments.reduce(
      // QUI-1287: el sobrante «Por conciliar» de un abono en línea es del
      // cliente, no de la venta: no sube el tope del reembolso.
      (sum, p) => sum.plus(settledPaymentDecimal(p)).minus(creditUnappliedAmount(p)),
      new Prisma.Decimal(0),
    );

    const receivables = await client.accounts_receivable.findMany({
      where: {
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        source_id: order.id,
      },
      select: { ar_payments: { select: { payment_id: true, amount: true } } },
    });
    for (const ar of receivables) {
      for (const abono of ar.ar_payments) {
        const counted =
          abono.payment_id != null
            ? counted_payments.get(abono.payment_id)
            : undefined;
        if (counted !== undefined) {
          const withheld = new Prisma.Decimal(abono.amount).minus(counted);
          if (withheld.greaterThan(0)) paid = paid.plus(withheld);
          continue;
        }
        paid = paid.plus(abono.amount);
      }
    }
    return paid.toNumber();
  }

  async calculate(
    params: CalculateRefundParams,
    client: Prisma.TransactionClient | StorePrismaService = this.prisma,
  ): Promise<RefundCalculationResult> {
    const {
      order_id,
      items,
      include_shipping,
      include_pending_states,
      skip_paid_cap,
      include_tip,
      tip_mode,
      tip_amount,
      whole_payment,
    } = params;

    // Load order with items, taxes, and previous refunds
    const order = await client.orders.findFirst({
      where: { id: order_id },
      include: {
        order_items: {
          // Step 1: same exclusion as the creation read in
          // `RefundFlowService.createRefund` — cancelled lines never were a
          // purchase, so they are not a refund base either.
          where: { cancelled_at: null },
          include: {
            order_item_taxes: true,
            products: {
              select: {
                id: true,
                track_inventory: true,
                product_images: {
                  where: { is_main: true },
                  select: { image_url: true },
                  take: 1,
                },
              },
            },
          },
        },
        // B19: solo pagos que retuvieron dinero. `refunded` cuenta porque su
        // devolución ya está dentro de `already_refunded`.
        payments: {
          where: {
            state: {
              in: ['succeeded', 'captured', 'partially_refunded', 'refunded'],
            },
          },
          select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
        },
        refunds: {
          where: include_pending_states
            ? { state: { in: CEILING_RESERVING_STATES } }
            : { state: 'completed' },
          include: { refund_items: true },
        },
        return_decisions: { select: DECIDED_ROW_SELECT },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order #${order_id} not found`);
    }

    // Internal callers can bypass the DTO. Do not merge duplicate lines:
    // their inventory actions or destinations may contradict each other.
    const requestedQtyMap = new Map<number, number>();
    for (const item of items) {
      if (requestedQtyMap.has(item.order_item_id)) {
        throw new VendixHttpException(
          ErrorCodes.REF_VALIDATE_001,
          `Order item #${item.order_item_id} appears more than once in the refund request`,
        );
      }
      requestedQtyMap.set(item.order_item_id, item.quantity);
    }

    // Step 3: `is_full_refund` and the per-line quantity guard below both
    // read from the unified coverage ledger (single aggregation point).
    const coverageLedger = buildRefundCoverageLedger(order.refunds);
    const refundedQtyMap = new Map<number, number>(
      [...coverageLedger].map(([id, cov]) => [id, cov.refunded_qty]),
    );

    // Already refunded total amount
    const already_refunded = order.refunds.reduce(
      (sum, r) => sum + Number(r.amount),
      0,
    );

    const grand_total = Number(order.grand_total);
    // B19 — no se puede devolver más de lo que entró: en órdenes con saldo
    // parcial o a crédito `grand_total` es mayor que lo cobrado.
    // QUI-1210 — un reembolso antes de la entrega cancela su línea y baja
    // `grand_total`, pero su monto sigue en `already_refunded`. Sin volver a
    // sumar lo devuelto de líneas ya canceladas, el techo se descontaría dos
    // veces y bloquearía el siguiente reembolso de la misma orden.
    const activeLineIds = new Set(order.order_items.map((item) => item.id));
    const refundedOnCancelledLines = [...coverageLedger.values()]
      .filter((cov) => !activeLineIds.has(cov.order_item_id))
      .reduce((sum, cov) => sum + Number(cov.refunded_amount), 0);
    // QUI-1397 — dinero devuelto que quedó como descuento: también bajó `grand_total`.
    const discounted = order.refunds.reduce(
      (sum, refund) => sum + Number(refund.order_discount_amount ?? 0),
      0,
    );
    const already_out = refundedOnCancelledLines + discounted;
    const ceiling_total = grand_total + already_out;
    const paid_total = skip_paid_cap
      ? ceiling_total
      : await this.paidTotal(order, client);
    // Un cobro devuelto que el cliente ya volvió a pagar no gasta lo que se puede devolver.
    const charged_again = skip_paid_cap
      ? 0
      : chargedAgainAmount(order, { grand_total, paid_total, already_out });
    const refund_base = Math.min(ceiling_total, paid_total - charged_again);
    const max_refundable = refund_base - (already_refunded - charged_again);
    const subtotal_amount = Number(order.subtotal_amount) || 0;
    const discount_amount = Number(order.discount_amount) || 0;
    const discount_ratio =
      subtotal_amount > 0 ? discount_amount / subtotal_amount : 0;
    // F2 — neto e impuesto de cada línea con la MISMA proyección que factura
    // la orden (`projectOrderInvoiceLines`): respeta el descuento por línea
    // del contrato nuevo (`order_items.discount_amount`) y reparte el de
    // orden del contrato legado igual que la factura. Así la devolución total
    // devuelve lo cobrado y la nota crédito anula la factura completa. Si la
    // proyección no aplica (la factura tampoco saldría), se conserva el
    // cálculo histórico.
    const invoiceProjection = projectOrderInvoiceLines(
      order.order_items as any,
      order.discount_amount,
    );
    const projectedLines = invoiceProjection.error
      ? null
      : invoiceProjection.lines;

    const calculatedItems: RefundItemCalculation[] = [];
    // QUI-1359 — centavos que el redondeo puede separar de lo pagado: por línea,
    // lo cobrado por esas unidades menos lo calculado, y 1 ¢ del total de la orden.
    let rounding_room_cents = 1;

    for (const reqItem of items) {
      const orderItem = order.order_items.find(
        (oi) => oi.id === reqItem.order_item_id,
      );
      if (!orderItem) {
        throw new BadRequestException(
          `Order item #${reqItem.order_item_id} does not belong to order #${order_id}`,
        );
      }

      const alreadyRefundedQty = refundedQtyMap.get(orderItem.id) || 0;
      const maxRefundableQty = orderItem.quantity - alreadyRefundedQty;

      if (reqItem.quantity > maxRefundableQty) {
        throw new BadRequestException(
          `Cannot refund ${reqItem.quantity} units of "${orderItem.product_name}". ` +
            `Max refundable: ${maxRefundableQty} (original: ${orderItem.quantity}, already refunded: ${alreadyRefundedQty})`,
        );
      }

      // QUI-1402 — lo pendiente por reponer se entrega, no se paga; y lo que ya volvió
      // a la tienda no entra al inventario otra vez.
      const decided = order.return_decisions ?? [];
      if (decided.length > 0) {
        const { available, returnable } = returnLimits(
          orderItem,
          order.refunds.flatMap((refund) => refund.refund_items),
          decided,
        );
        if (reqItem.quantity > available) {
          throw new VendixHttpException(ErrorCodes.RET_DECISION_QUANTITY_001, undefined, {
            order_item_id: orderItem.id,
            available,
          });
        }
        if (reqItem.inventory_action !== 'no_return' && reqItem.quantity > returnable) {
          throw new VendixHttpException(ErrorCodes.RET_DECISION_ALREADY_BACK_001, undefined, {
            order_item_id: orderItem.id,
            returnable,
          });
        }
      }

      if (reqItem.inventory_action === 'restock' && !reqItem.location_id) {
        // REFUND OVERHAUL — `location_id` is now optional. The caller
        // (RefundFlowService) resolves the store's default warehouse AFTER
        // this preview returns. Here we only validate that if explicitly
        // provided, it must be a positive integer (>0). The error message
        // moved to the eventual flow call to keep the preview contract
        // synchronous and pure.
        // Casting to unknown → null is fine; both producers respect null.
      }

      // REFUND OVERHAUL — base the refund on `order_items.total_price` (the
      // actual line amount the customer paid, already net of order-level
      // discount and proportional tax), NOT on `unit_price * quantity`
      // (which is the LIST price — over-refunds when the order line has
      // been discounted to a fraction of its list price, e.g. presentations
      // like QUI648R T5 with unit_price=5000 but total_price=5).
      const line_total = Number(orderItem.total_price);
      const qty_ratio =
        orderItem.quantity > 0 ? reqItem.quantity / orderItem.quantity : 0;
      const projected =
        projectedLines?.[order.order_items.indexOf(orderItem)] ?? null;

      let gross_amount: number;
      let item_discount: number;
      let net_amount: number;
      let tax_amount: number;
      if (projected && orderItem.quantity > 0) {
        // Prorrateo ACUMULADO por unidades: lo devuelto hasta ahora más esta
        // devolución, menos lo devuelto antes. Cada parte se redondea a
        // centavo y la última unidad devuelta se lleva el residuo, así la
        // suma de todas las devoluciones de la línea es exactamente su base
        // facturada.
        const before = Math.min(alreadyRefundedQty, orderItem.quantity);
        const after = Math.min(before + reqItem.quantity, orderItem.quantity);
        const share = (total: number, units: number) =>
          units >= orderItem.quantity
            ? total
            : Math.round((total * units * 100) / orderItem.quantity) / 100;
        const slice = (total: number) =>
          Math.round((share(total, after) - share(total, before)) * 100) / 100;
        gross_amount = slice(line_total);
        net_amount = slice(projected.base.toNumber());
        // Impuesto = Σ por fila de `trunc(neto devuelto × tarifa)`: es EXACTO
        // lo que recalcula la nota crédito sobre la fuente (línea de factura
        // en base, `dianAmount` trunca), así la NC del reembolso no cae en
        // `refund_snapshot_amount_mismatch` por un centavo. Sin tarifas
        // legibles (impuesto escalar) se prorratea el impuesto facturado.
        const rows = orderItem.order_item_taxes ?? [];
        const rates = rows.map((row) => Number(row.tax_rate) || 0);
        const ratesUsable =
          rows.length > 0 &&
          rows.every(
            (row, k) => rates[k] > 0 || Number(row.tax_amount || 0) === 0,
          );
        tax_amount = ratesUsable
          ? rates.reduce(
              (sum, rate) =>
                sum +
                new Prisma.Decimal(net_amount)
                  .times(rate)
                  .toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN)
                  .toNumber(),
              0,
            )
          : slice(projected.tax_total.toNumber());
        tax_amount = Math.round(tax_amount * 100) / 100;
        // Tope por línea: lo devuelto (acumulado) nunca supera lo COBRADO por
        // la línea. Con IVA incluido la orden guardó la cuota redondeada por
        // unidad × cantidad, que puede quedar debajo de `trunc(base × tarifa)`
        // (orden 31171: 2.083,59 cobrado contra 2.083,61 recalculado), y la
        // devolución total pasaba lo cobrado. Sólo baja, nunca sube.
        // QUI-1397 — un descuento por dinero devuelto sale solo de las unidades que
        // quedaban: con impuesto o sin él, lo que falta por devolver de la línea se
        // reparte entre ellas, sin volver a contar las que ya volvieron.
        if (ratesUsable || discounted > 0) {
          const charged = projected.base.plus(projected.tax_total);
          const prior_refunded =
            coverageLedger.get(orderItem.id)?.refunded_amount ??
            new Prisma.Decimal(0);
          let charged_share: number | null = null;
          if (after < orderItem.quantity) {
            charged_share = share(charged.toNumber(), after);
            if (discounted > 0) {
              const left = charged
                .minus(prior_refunded)
                .times(after - before)
                .dividedBy(orderItem.quantity - before);
              charged_share = Math.max(
                charged_share,
                prior_refunded.plus(left).toDecimalPlaces(2).toNumber(),
              );
            }
          }
          const capped = capSliceToCharged({
            net_amount,
            tax_amount,
            rates: ratesUsable ? rates : null,
            charged,
            prior_refunded,
            charged_share,
          });
          net_amount = capped.net_amount;
          tax_amount = capped.tax_amount;
        }
        item_discount = Math.round((gross_amount - net_amount) * 100) / 100;
      } else {
        gross_amount = line_total * qty_ratio;
        item_discount = gross_amount * discount_ratio;
        net_amount = gross_amount - item_discount;

        // Calculate tax from order_item_taxes
        let tax_rate = 0;
        if (orderItem.order_item_taxes && orderItem.order_item_taxes.length > 0) {
          tax_rate = orderItem.order_item_taxes.reduce(
            (sum, t) => sum + Number(t.tax_rate),
            0,
          );
        } else if (orderItem.tax_rate) {
          tax_rate = Number(orderItem.tax_rate);
        }

        tax_amount = net_amount * tax_rate;
      }
      const refund_amount = projected
        ? Math.round((net_amount + tax_amount) * 100) / 100
        : net_amount + tax_amount;
      rounding_room_cents += 1;
      if (projected && reqItem.quantity >= orderItem.quantity) {
        rounding_room_cents += Math.abs(
          toCents(projected.base.plus(projected.tax_total)) - toCents(refund_amount),
        );
      }

      calculatedItems.push({
        order_item_id: orderItem.id,
        product_name: orderItem.product_name,
        variant_sku: orderItem.variant_sku || undefined,
        variant_attributes: orderItem.variant_attributes || undefined,
        image_url:
          orderItem.products?.product_images?.[0]?.image_url || undefined,
        quantity: reqItem.quantity,
        // REFUND OVERHAUL — report the EFFECTIVE per-unit price (the
        // actual amount the customer paid per unit), not the LIST price.
        // For a presentation SKU with unit_price=5000 but total_price=5,
        // this reports 5 (or 5/qty if multiple units per presentation).
        unit_price:
          orderItem.quantity > 0 ? line_total / orderItem.quantity : Number(orderItem.unit_price),
        gross_amount,
        discount_amount: item_discount,
        net_amount,
        tax_amount,
        refund_amount,
        inventory_action: reqItem.inventory_action,
        location_id: reqItem.location_id,
        reason: reqItem.reason,
      });
    }

    const debt_covered = await this.takeOutNotedDebt(
      order,
      calculatedItems,
      items,
      client,
    );

    const subtotal_refund = calculatedItems.reduce(
      (sum, i) => sum + i.net_amount,
      0,
    );
    const tax_refund = calculatedItems.reduce(
      (sum, i) => sum + i.tax_amount,
      0,
    );

    // Proportional shipping refund. La proporción es la de la base ANTES del
    // descuento (`gross_amount` contra `subtotal_amount`, ambas pre-descuento):
    // devolver todos los productos de una venta con promoción devuelve el
    // envío completo. Sin descuento coincide con la proporción de siempre.
    let shipping_refund = 0;
    const shipping_subtotal = params.shipping_subtotal ?? subtotal_amount;
    if (include_shipping && shipping_subtotal > 0) {
      const shipping_cost = Number(order.shipping_cost) || 0;
      const shipping_base_refund = calculatedItems.reduce(
        (sum, i) => sum + i.gross_amount,
        0,
      );
      shipping_refund =
        shipping_cost * Math.min(1, shipping_base_refund / shipping_subtotal);
    }

    const products_refund = subtotal_refund + tax_refund + shipping_refund;

    // QUI-1300 — propina: nunca proporcional. Opciones:
    //   - `full` (o cliente viejo con `include_tip: true`): toda la propina
    //     pendiente exacta (cierra cualquier saldo de centavos), acotada a lo
    //     que el cliente realmente pagó (crédito / abonos parciales).
    //   - `amount`: valor escrito en pesos enteros, > 0, <= propina pendiente
    //     y que no supere lo pagado por el cliente.
    //   - `none` (o sin campos): $0.
    const tip_total_cents = toCents(new Prisma.Decimal(order.tip_amount ?? 0));
    const prior_tip_cents = totalRefundedTipCents(
      order.refunds,
      order.tip_amount,
    );
    const pending_tip_cents = Math.max(0, tip_total_cents - prior_tip_cents);
    const room_cents =
      Math.round(max_refundable * 100) - Math.round(products_refund * 100);
    const tip_refundable_cents =
      pending_tip_cents > 0
        ? Math.max(0, Math.min(pending_tip_cents, room_cents))
        : 0;

    const resolvedTipMode: RefundTipMode =
      tip_mode ??
      (tip_amount !== undefined && tip_amount !== null
        ? 'amount'
        : include_tip === true
          ? 'full'
          : 'none');

    let tip_refund_cents = 0;
    if (resolvedTipMode === 'full') {
      tip_refund_cents = tip_refundable_cents;
    } else if (resolvedTipMode === 'amount') {
      if (
        tip_amount === undefined ||
        tip_amount === null ||
        typeof tip_amount !== 'number' ||
        !Number.isFinite(tip_amount)
      ) {
        throw new VendixHttpException(
          ErrorCodes.REF_VALIDATE_001,
          'Debes indicar el valor de la propina a devolver.',
        );
      }
      if (!Number.isInteger(tip_amount)) {
        throw new VendixHttpException(
          ErrorCodes.REF_VALIDATE_001,
          'La propina a devolver debe ser un valor en pesos enteros, sin centavos.',
        );
      }
      if (tip_amount <= 0) {
        throw new VendixHttpException(
          ErrorCodes.REF_VALIDATE_001,
          'La propina a devolver debe ser mayor que cero.',
        );
      }
      if (pending_tip_cents <= 0) {
        throw new VendixHttpException(
          ErrorCodes.REF_VALIDATE_001,
          'Esta orden no tiene propina pendiente por devolver.',
        );
      }
      const requested_tip_cents = tip_amount * 100;
      if (requested_tip_cents > pending_tip_cents) {
        throw new VendixHttpException(
          ErrorCodes.REF_VALIDATE_001,
          `La propina a devolver ($${tip_amount.toLocaleString('es-CO')}) supera la propina pendiente ($${(pending_tip_cents / 100).toLocaleString('es-CO')}).`,
        );
      }
      const available_room_cents = Math.max(0, room_cents);
      if (requested_tip_cents > available_room_cents) {
        throw new VendixHttpException(
          ErrorCodes.REF_VALIDATE_001,
          `La propina a devolver ($${tip_amount.toLocaleString('es-CO')}) supera el saldo pagado disponible ($${(available_room_cents / 100).toLocaleString('es-CO')}).`,
        );
      }
      tip_refund_cents = requested_tip_cents;
    }
    let total_refund = products_refund + tip_refund_cents / 100;

    if (
      debt_covered > 0 &&
      !params.is_route_answer_pending &&
      Math.round(total_refund * 100) <= 0
    ) {
      throw new VendixHttpException(
        ErrorCodes.REF_VALIDATE_001,
        'Estos productos volvieron con la ruta y la nota crédito ya los descontó de la deuda: no hay dinero por devolver. Si el cliente devuelve también otras unidades, súmalas a estas.',
      );
    }

    // Impuesto del envío: proporcional a lo devuelto del envío BRUTO, sobre
    // la copia congelada de la orden (nunca la tarifa actual), en centavos.
    const shipping_refund_cents = Math.round(shipping_refund * 100);
    const shipping_cost_cents = Math.round((Number(order.shipping_cost) || 0) * 100);
    const shipping_tax_cents = Math.round(
      (Number(order.shipping_tax_amount) || 0) * 100,
    );
    // Lo ya devuelto del impuesto del envío no está persistido: se reconstruye
    // con la MISMA fórmula sobre el `shipping_refund` de cada devolución
    // completada (determinista). Si con ésta el envío queda devuelto por
    // completo, se devuelve el REMANENTE exacto de la copia: la suma de las
    // devoluciones cierra al centavo contra `shipping_tax_amount` en vez de
    // arrastrar ±1 ¢ de redondeo por cada parcial.
    const prior_shipping_refund_cents = (order.refunds ?? [])
      .map((refund) => Math.round(Number(refund.shipping_refund ?? 0) * 100))
      .filter((refund_cents) => refund_cents > 0);
    const shipping_tax_refund_cents = prorateShippingTaxRefundCents(
      shipping_cost_cents,
      shipping_tax_cents,
      prior_shipping_refund_cents,
      shipping_refund_cents,
    );

    // Coverage is per original line. Excess historical units of one product
    // must never stand in for units still outstanding on another product.
    // The non-empty guard closes the vacuous-truth promotion: once cancelled
    // lines are excluded, the set can be empty, and an empty request must not
    // read as a full refund.
    //
    // Release-853 (paso 7): el historial que cubre es SÓLO `completed` —
    // la guarda por línea de arriba sigue pendiente-aware (un parcial en
    // vuelo reserva su parte del techo), pero la PROMOCIÓN a `refunded`
    // exige dinero completado: un `pending_approval`/`processing` previo no
    // puede completar la orden junto con este request. `state` ausente
    // conserva el include legacy (misma convención del builder M2): en
    // prod la columna es NOT NULL y siempre viaja.
    const completedQtyMap = new Map<number, number>(
      [...buildRefundCoverageLedger(
        order.refunds.filter((r) => r.state == null || r.state === 'completed'),
      )].map(([id, cov]) => [id, cov.refunded_qty]),
    );
    // QUI-1293 / QUI-1300 — con propina, la orden sólo queda reembolsada por
    // completo si la propina también se devolvió (completada + la de este
    // request), usando la misma atribución que el tiquete y el reporte.
    const completed_tip_cents = totalRefundedTipCents(
      order.refunds.filter((r) => r.state == null || r.state === 'completed'),
      order.tip_amount,
    );
    // QUI-1300 — en una orden antes de la entrega, un reembolso previo
    // completado pudo cancelar todas las líneas originales (`order_items`
    // llega vacío mientras aún falta devolver propina). Si el libro completado
    // ya cubrió líneas, la devolución del saldo de propina sí cierra la orden;
    // la guarda anti-vacío se mantiene cuando no hubo ninguna línea cubierta.
    const has_covered_lines =
      order.order_items.length > 0 || completedQtyMap.size > 0;
    const is_full_refund =
      has_covered_lines &&
      order.order_items.every(
        (item) =>
          (completedQtyMap.get(item.id) || 0) +
            (requestedQtyMap.get(item.id) || 0) >=
          item.quantity,
      ) &&
      completed_tip_cents + tip_refund_cents >= tip_total_cents;

    // QUI-1359 — ¿se devuelve el pago entero? Lo decide QUÉ se devuelve, nunca lo
    // cerca que quede el monto: una parte de 1 centavo menos no es el total.
    let settled_subtotal_cents: number | null = null;
    let returns_whole_payment = false;
    if (whole_payment) {
      const paid_cents = Math.round(paid_total * 100);
      returns_whole_payment =
        is_full_refund &&
        order.refunds.length === 0 &&
        shipping_refund_cents === shipping_cost_cents &&
        Math.abs(paid_cents - Math.round(total_refund * 100)) <= rounding_room_cents;
      if (returns_whole_payment && whole_payment === 'settle') {
        total_refund = paid_cents / 100;
        settled_subtotal_cents =
          paid_cents -
          Math.round(tax_refund * 100) -
          shipping_refund_cents -
          tip_refund_cents;
      }
    }

    if (settled_subtotal_cents === null && total_refund > max_refundable + 0.01) {
      throw new BadRequestException(
        `Total refund (${total_refund.toFixed(2)}) exceeds max refundable amount (${max_refundable.toFixed(2)})`,
      );
    }

    // QUI-576 (P0-2, regla A) — reversa proporcional de la retención sufrida.
    // `refunds.amount` guarda el valor devuelto (bruto, igual que
    // `total_refund`); lo ya reversado por las devoluciones previas se
    // reconstruye con la misma fórmula y la suma nunca pasa la retención.
    const total_refund_cents = Math.round(total_refund * 100);
    const withheld_cents = (order.payments ?? []).reduce(
      (sum, p) => sum + toCents(paymentWithheldDecimal(p)),
      0,
    );
    let withholding_reversal_cents = 0;
    let prior_reversed_cents = 0;
    if (withheld_cents > 0 && total_refund_cents > 0) {
      const settled_cents = (order.payments ?? []).reduce(
        (sum, p) => sum + toCents(settledPaymentDecimal(p)),
        0,
      );
      for (const prior of order.refunds) {
        // P3-4 — lo reversado persistido manda; las filas anteriores a la
        // columna (0) caen a la misma fórmula proporcional sobre su `amount`.
        const persisted_cents = toCents(
          new Prisma.Decimal(prior.withholding_reversed ?? 0),
        );
        prior_reversed_cents += Math.min(
          Math.max(0, withheld_cents - prior_reversed_cents),
          persisted_cents > 0
            ? persisted_cents
            : proportionalWithholdingCents(
                toCents(new Prisma.Decimal(prior.amount ?? 0)),
                settled_cents,
                withheld_cents,
              ),
        );
      }
      const remaining_cents = Math.max(0, withheld_cents - prior_reversed_cents);
      // La devolución que agota el techo se lleva el residuo exacto.
      const exhausts_ceiling = total_refund_cents >= Math.round(max_refundable * 100) - 1;
      withholding_reversal_cents = Math.min(
        total_refund_cents,
        exhausts_ceiling
          ? remaining_cents
          : Math.min(
              remaining_cents,
              proportionalWithholdingCents(
                total_refund_cents,
                settled_cents,
                withheld_cents,
              ),
            ),
      );
    }
    const withholding_reversal_lines =
      withholding_reversal_cents > 0
        ? await this.buildWithholdingReversalLines(
            order_id,
            prior_reversed_cents,
            withholding_reversal_cents,
            client,
          )
        : [];

    const cash_refund_cents = total_refund_cents - withholding_reversal_cents;
    const interest = skip_paid_cap || items.length === 0
      ? null
      : await this.interestOf(
          order,
          {
            sale_cents: Math.round(ceiling_total * 100),
            paid_cents: Math.round((paid_total - charged_again) * 100),
            cash_cents: cash_refund_cents,
            valueOf: (item) => {
              const line = projectedLines?.[order.order_items.indexOf(item)];
              return line ? toCents(line.base.plus(line.tax_total)) : toCents(item.total_price);
            },
            refunded: refundedQtyMap,
            requested: requestedQtyMap,
          },
          params,
          client,
        );

    return {
      ...(interest ? { interest } : {}),
      items: calculatedItems,
      subtotal_refund:
        (settled_subtotal_cents ?? Math.round(subtotal_refund * 100)) / 100,
      tax_refund: Math.round(tax_refund * 100) / 100,
      shipping_refund: Math.round(shipping_refund * 100) / 100,
      shipping_tax_refund: shipping_tax_refund_cents / 100,
      shipping_tax_type:
        shipping_tax_refund_cents > 0
          ? (order.shipping_tax_type ?? null)
          : null,
      tip_refund: tip_refund_cents / 100,
      tip_refundable: tip_refundable_cents / 100,
      tip_total: tip_total_cents / 100,
      tip_already_refunded: prior_tip_cents / 100,
      tip_pending: pending_tip_cents / 100,
      total_refund: Math.round(total_refund * 100) / 100,
      is_full_refund,
      already_refunded,
      max_refundable: Math.round(max_refundable * 100) / 100,
      withholding_reversal: withholding_reversal_cents / 100,
      cash_refund: cash_refund_cents / 100,
      withholding_reversal_lines,
      ...(whole_payment ? { returns_whole_payment } : {}),
      ...(debt_covered > 0 ? { debt_covered } : {}),
    };
  }

  /**
   * QUI-1398 — la parte de los intereses que corresponde a lo que se devuelve, según el
   * valor de esos productos entre los que faltaban por devolver. `null`: no hay nada que
   * decidir, y la devolución es la de siempre.
   */
  private async interestOf<
    L extends { id: number; quantity: number; total_price: Prisma.Decimal },
  >(
    order: {
      id: number;
      store_id: number;
      payment_form: string | null;
      grand_total: Prisma.Decimal;
      total_paid: Prisma.Decimal | null;
      remaining_balance: Prisma.Decimal | null;
      total_with_interest: Prisma.Decimal | null;
      interest_rate: Prisma.Decimal | null;
      order_items: L[];
      payments: Parameters<typeof creditOrderBalanceDue>[1];
      refunds: Parameters<typeof decidedInterestOf>[0];
    },
    sale: {
      sale_cents: number;
      paid_cents: number;
      cash_cents: number;
      valueOf: (line: L) => number;
      refunded: ReadonlyMap<number, number>;
      requested: ReadonlyMap<number, number>;
    },
    params: Pick<CalculateRefundParams, 'interest_answers' | 'refunded_before'>,
    client: Prisma.TransactionClient | StorePrismaService,
  ): Promise<RefundInterest | null> {
    if (order.payment_form !== '2' || order.total_with_interest == null) return null;
    const db = client as Prisma.TransactionClient;
    const decided = decidedInterestOf(order.refunds);
    const agreed = agreedInterestCents({
      total_with_interest: order.total_with_interest,
      interest_rate: order.interest_rate,
      sale_cents: sale.sale_cents,
      forgiven: decided.forgiven,
      installments: await db.order_installments.findMany({
        where: { order_id: order.id },
        select: { interest_amount: true },
      }),
    });
    if (agreed <= 0) return null;
    const receivables = await db.accounts_receivable.findMany({
      where: {
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        source_id: order.id,
      },
      select: { balance: true, status: true },
    });
    // Lo que Cartera ya no cobra (castigado, anulado) tampoco se puede quitar aquí.
    const in_cartera = receivables
      .filter((row) => ['open', 'partial', 'overdue'].includes(row.status))
      .reduce((sum, row) => sum + toCents(row.balance), 0);
    const on_order = toCents(
      creditOrderBalanceDue(await withCreditReceivable(db, order), order.payments),
    );
    let state: CreditInterest = {
      ...decided,
      agreed,
      balance: receivables.length > 0 ? Math.min(on_order, in_cartera) : on_order,
      paid_beyond_sale: sale.paid_cents - sale.sale_cents,
    };

    const back = new Map(sale.refunded);
    const sliceOf = (units: ReadonlyMap<number, number>): InterestSlice => {
      const slice: InterestSlice = { value: 0, left: 0, is_last: true };
      for (const line of order.order_items) {
        const left = Math.max(line.quantity - (back.get(line.id) ?? 0), 0);
        const now = Math.min(units.get(line.id) ?? 0, left);
        if (now < left) slice.is_last = false;
        const unit = line.quantity > 0 ? sale.valueOf(line) / line.quantity : 0;
        slice.left += unit * left;
        slice.value += unit * now;
        back.set(line.id, (back.get(line.id) ?? 0) + now);
      }
      return slice;
    };
    const answers = params.interest_answers ?? {};
    if (params.refunded_before?.length) {
      const before = interestOfReturn(
        state,
        sliceOf(new Map(params.refunded_before.map((row) => [row.order_item_id, row.quantity]))),
      );
      // Sin responder todavía, esa parte igual ya no es de esta: conservarla no cambia montos.
      state = afterInterestDecision(
        state,
        decideInterest(before, {
          interest_owed: answers.interest_owed ?? 'keep',
          interest_paid: answers.interest_paid ?? 'keep',
        }),
      );
    }
    const part = interestOfReturn(state, sliceOf(sale.requested));
    if (part.owed <= 0 && part.paid <= 0) return null;
    const now = decideInterest(part, answers);
    const after = afterInterestDecision(state, now);
    return {
      owed: part.owed / 100,
      paid: part.paid / 100,
      forgiven: now.forgiven / 100,
      kept_owed: now.kept_owed / 100,
      refunded: now.refunded / 100,
      kept_paid: now.kept_paid / 100,
      balance: state.balance / 100,
      balance_after: after.balance / 100,
      customer_refund: (sale.cash_cents + now.refunded) / 100,
    };
  }

  /**
   * QUI-1383 — en una venta a crédito, la nota de una entrega parcial baja primero
   * la deuda: de esas unidades solo se devuelve lo que el cliente pagó de más.
   * Ajusta las líneas y devuelve cuánto se les quitó.
   */
  private async takeOutNotedDebt(
    order: { id: number; store_id: number; payment_form: string | null },
    items: RefundItemCalculation[],
    requested: readonly RefundItemRequest[],
    client: Prisma.TransactionClient | StorePrismaService,
  ): Promise<number> {
    if (order.payment_form !== '2' || items.length === 0) return 0;
    const { returns, refunds } = await loadReturnRefunds(
      client as unknown as Prisma.TransactionClient,
      { store_id: order.store_id, order_id: order.id },
    );
    const noted = returns.filter((row) => !row.is_unpaid && row.debt_applied != null);
    if (!noted.some((row) => row.debt_applied! > 0)) return 0;
    const amounts = refundableAfterNotes(
      refunds,
      // Una nota que no bajó la deuda no limita el dinero.
      noted.map((row) => (row.debt_applied! > 0 ? row : { ...row, total: null })),
      items.map((item) => ({
        order_item_id: item.order_item_id,
        quantity: item.quantity,
        route_returned_quantity: requested.find(
          (row) => row.order_item_id === item.order_item_id,
        )?.route_returned_quantity,
        amount: item.refund_amount,
      })),
    );
    let covered_cents = 0;
    items.forEach((item, index) => {
      const full = toCents(item.refund_amount);
      const left = toCents(amounts[index]);
      if (left >= full) return;
      covered_cents += full - left;
      const tax = Math.round((toCents(item.tax_amount) * left) / full);
      item.tax_amount = tax / 100;
      item.net_amount = (left - tax) / 100;
      item.refund_amount = left / 100;
    });
    return covered_cents / 100;
  }

  /**
   * QUI-576 (P0-2) — reparte la reversa entre los conceptos de la retención
   * sufrida de la orden (`withholding_calculations`, role `suffered`), en
   * proporción a su monto y al centavo (mayor residuo sobre lo ACUMULADO:
   * reparto de `prior + actual` menos reparto de `prior`, así la devolución
   * que completa la reversa cierra cada concepto al centavo). Mismas líneas que el
   * cobro POS emitió en `payment.received`: el asiento resuelve la misma
   * cuenta 1355xx por `account_role`. Sin filas (dato histórico) queda una
   * sola línea de retefuente por el total, para que el asiento cuadre.
   */
  private async buildWithholdingReversalLines(
    orderId: number,
    priorReversedCents: number,
    reversalCents: number,
    client: Prisma.TransactionClient | StorePrismaService,
  ): Promise<WithholdingLine[]> {
    const rows = await client.withholding_calculations.findMany({
      where: { order_id: orderId, role: 'suffered' },
      select: SUFFERED_WITHHOLDING_SELECT,
      orderBy: { id: 'asc' },
    });
    return buildWithholdingReversalLinesFromRows(
      rows ?? [],
      priorReversedCents,
      reversalCents,
    );
  }

  /** Cancellation refunds are payment-scoped, not item-return requests. Keep
   * the grand_total ceiling and prior completed refunds in the same calculator
   * used by the ordinary refund flow, under the caller's order lock/transaction.
   *
   * QUI-576 (regla A): `paidAmount` es el dinero que sale (Σ `payments.amount`)
   * y `withheldAmount` la retención sufrida que esos pagos saldaron. El
   * reembolso documental es lo saldado (`paidAmount + withheldAmount`).
   */
  async calculateCancellationCashRefund(
    orderId: number,
    paidAmount: Prisma.Decimal,
    client: Prisma.TransactionClient,
    totals: {
      grand_total: Prisma.Decimal;
      tax_amount: Prisma.Decimal;
      shipping_cost: Prisma.Decimal;
      shipping_tax_amount: Prisma.Decimal;
      shipping_tax_type: string | null;
      tip_amount?: Prisma.Decimal | null;
      retained_remainder?: Prisma.Decimal;
    },
    withheldAmount: Prisma.Decimal.Value = 0,
  ) {
    return this.calculateCancellationRefund(
      orderId, paidAmount, client, totals, 'Cash refund', withheldAmount,
    );
  }

  /** ADR-12 — same ceiling math for non-cash cancellation legs. Only the
   * breach message changes (`kindLabel`); the cash entry point above keeps
   * its exact message so the cash lane stays byte-identical.
   *
   * QUI-576 (regla A) — cancelar una orden pagada es devolverla: con
   * `withheldAmount > 0` el reembolso documental (`amount`) es lo saldado
   * (`paidAmount + withheldAmount`), de caja sale `cash` (= `paidAmount`) y
   * la retención de esos pagos se reversa entera (`withholding_reversal`),
   * repartida por concepto sobre lo ya reversado por reembolsos previos o
   * piernas anteriores de la misma cancelación. Sin retención el resultado
   * es idéntico al histórico (`cash === amount`, sin líneas).
   */
  async calculateCancellationRefund(
    orderId: number,
    paidAmount: Prisma.Decimal,
    client: Prisma.TransactionClient,
    totals: {
      grand_total: Prisma.Decimal;
      tax_amount: Prisma.Decimal;
      shipping_cost: Prisma.Decimal;
      shipping_tax_amount: Prisma.Decimal;
      shipping_tax_type: string | null;
      tip_amount?: Prisma.Decimal | null;
      /** QUI-1311 — orden sin ítems activos: lo cobrado que no se ha devuelto
       * es el techo exacto (sus totales ya no lo reflejan). */
      retained_remainder?: Prisma.Decimal;
    },
    kindLabel = 'Cancellation refund',
    withheldAmount: Prisma.Decimal.Value = 0,
    /** QUI-1311 — parte de `paidAmount` que nunca se asentó como venta: no lleva
     * impuesto, envío ni propina. */
    unbookedAmount: Prisma.Decimal.Value = 0,
  ) {
    const ceiling = totals.retained_remainder
      ? { max_refundable: totals.retained_remainder.toNumber() }
      : await this.calculate(
          { order_id: orderId, items: [], include_shipping: false, skip_paid_cap: true },
          client,
        );
    const cash = new Prisma.Decimal(paidAmount);
    const withheldRaw = new Prisma.Decimal(withheldAmount ?? 0);
    const withholdingReversal = withheldRaw.greaterThan(0)
      ? withheldRaw.toDecimalPlaces(2)
      : new Prisma.Decimal(0);
    const amount = cash.plus(withholdingReversal);
    if (amount.lessThanOrEqualTo(0) || amount.greaterThan(ceiling.max_refundable)) {
      throw new VendixHttpException(
        ErrorCodes.REF_VALIDATE_001,
        `${kindLabel} ${amount.toString()} exceeds the remaining refundable total ${ceiling.max_refundable.toFixed(2)}`,
      );
    }
    const booked = amount.minus(unbookedAmount);
    const ratio =
      booked.isZero() || totals.retained_remainder ? new Prisma.Decimal(0) : booked.div(totals.grand_total);
    const concepts = {
      tax: new Prisma.Decimal(totals.tax_amount),
      shipping: new Prisma.Decimal(totals.shipping_cost),
      tip: new Prisma.Decimal(totals.tip_amount ?? 0),
    };
    // Sin ítems activos, `totals` es lo pendiente de cada concepto: el reparto
    // cierra al centavo y ninguno queda negativo.
    const { tax, shipping, tip } = totals.retained_remainder
      ? splitRefundByPending(booked, {
          ...concepts,
          goods: new Prisma.Decimal(totals.grand_total)
            .minus(concepts.tax)
            .minus(concepts.shipping)
            .minus(concepts.tip),
        })
      : {
          tax: concepts.tax.mul(ratio).toDecimalPlaces(2),
          shipping: concepts.shipping.mul(ratio).toDecimalPlaces(2),
          tip: concepts.tip.mul(ratio).toDecimalPlaces(2),
        };
    // El impuesto del envío sigue al envío devuelto, así nunca lo supera.
    const shippingRatio =
      totals.retained_remainder && concepts.shipping.gt(0) ? shipping.div(concepts.shipping) : ratio;
    const shippingTax = new Prisma.Decimal(totals.shipping_tax_amount)
      .mul(shippingRatio)
      .toDecimalPlaces(2);
    let withholdingReversalLines: WithholdingLine[] = [];
    if (withholdingReversal.greaterThan(0)) {
      // Lo ya reversado: reembolsos vivos de la orden (incluidas las piernas
      // `processing` que esta misma cancelación creó antes en el tx).
      const prior = await client.refunds.findMany({
        where: { order_id: orderId, state: { in: ['completed', 'processing'] } },
        select: { withholding_reversed: true },
      });
      const priorReversedCents = (prior ?? []).reduce(
        (sum, row) => sum + toCents(new Prisma.Decimal(row.withholding_reversed ?? 0)),
        0,
      );
      withholdingReversalLines = await this.buildWithholdingReversalLines(
        orderId,
        priorReversedCents,
        toCents(withholdingReversal),
        client,
      );
    }
    return {
      amount,
      /** QUI-576 — dinero que sale (caja, banco, pasarela o wallet). */
      cash,
      /** QUI-576 — retención sufrida (1355xx) que se reversa. 0 sin retención. */
      withholdingReversal,
      withholdingReversalLines,
      // Product revenue excludes the voluntary tip. The refund amount still
      // includes it; replay debits the tip payable liability separately.
      subtotal: amount.minus(tax).minus(shipping).minus(tip),
      tax,
      shipping,
      tip,
      shippingTax,
      shippingTaxType: totals.shipping_tax_type,
    };
  }
}
