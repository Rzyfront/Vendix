/**
 * QUI-1287 — tramos de un abono a una venta a crédito.
 *
 * A diferencia del cobro de contado (`normalizePaymentLegs`), el abono admite
 * todos los métodos menos «Contra entrega» y su suma puede ser menor al saldo:
 *   · Tramos inmediatos: bajan el saldo al guardar, todos o ninguno.
 *   · Tramo en línea (Wompi): nace `pending` con el marcador de abajo, reserva
 *     cupo del saldo y solo lo baja cuando la pasarela lo aprueba
 *     (`OrderFlowService.settleOnlineCreditPayment`).
 *
 * REGLA ÚNICA del pago en línea tardío: el tramo es dinero recibido solo desde
 * que la pasarela lo aprueba (`wasCreditOnlineApproved`), sin importar su estado
 * ni lo que haya pasado con la venta (anular, cancelar, reembolsar, abonar en
 * caja, cerrar). De ahí salen tres consecuencias:
 *   1. Sin aprobar, ningún flujo lo cuenta, lo devuelve ni lo marca como
 *      reembolsado (`saleMoneyCents` = 0).
 *   2. La primera aprobación siempre se registra: baja la deuda hasta donde
 *      alcance y el resto queda «Por conciliar» con aviso.
 *   3. Mientras no se apruebe, la conciliación lo consulta en cualquier estado.
 *
 * Lógica pura: no toca Prisma. Montos comparados en centavos enteros.
 */
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import type { PaymentLegInput } from './payment-legs.util';

/** Marcador en `payments.gateway_response` del tramo en línea de un abono. */
export const CREDIT_ONLINE_LEG_KEY = 'credit_payment_leg';

/** Estados en los que un tramo en línea todavía reserva saldo. */
export const CREDIT_ONLINE_PENDING_STATES = ['pending', 'authorized'] as const;

export interface CreditOnlineLegMarker {
  /** `online` impide que el personal lo confirme a mano (`confirmPayment`). */
  payment_type: 'online';
  credit_payment_leg: true;
  credit_installment_id: number | null;
  credit_created_by_user_id: number | null;
  metadata: Record<string, unknown>;
}

export interface CreditLegMethod {
  id: number;
  state?: string | null;
  system_payment_method: {
    type: string;
    processing_mode?: string | null;
    is_active?: boolean | null;
  };
}

export interface CreditPaymentLeg {
  store_payment_method_id: number;
  amount: number;
  amount_received?: number;
  payment_reference?: string;
  bank_account_id?: number;
  method: CreditLegMethod;
  kind: 'cash' | 'wallet' | 'online' | 'direct';
  change: number;
}

export const toCents = (value: unknown): number =>
  Math.round(Number(value || 0) * 100);
export const fromCents = (cents: number): number => cents / 100;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Marcador del tramo en línea, o `null` si el pago no es de un abono en línea. */
export function readCreditOnlineLeg(
  payment: { gateway_response?: unknown } | null | undefined,
): CreditOnlineLegMarker | null {
  const response = asRecord(payment?.gateway_response);
  if (response[CREDIT_ONLINE_LEG_KEY] !== true) return null;
  return {
    payment_type: 'online',
    credit_payment_leg: true,
    credit_installment_id:
      typeof response.credit_installment_id === 'number'
        ? response.credit_installment_id
        : null,
    credit_created_by_user_id:
      typeof response.credit_created_by_user_id === 'number'
        ? response.credit_created_by_user_id
        : null,
    metadata: asRecord(response.metadata),
  };
}

/** `gateway_event.source` del pago en línea que el personal descartó a mano. */
export const CREDIT_DISCARD_SOURCE = 'manual_discard';
/** `reconciliation_reason` del pago aprobado con el cobro o la venta ya anulados. */
export const LATE_APPROVAL_REASON = 'approved_after_local_cancellation';
/** `gateway_event.source` del pago en línea que venció sin confirmarse. */
export const CREDIT_EXPIRED_SOURCE = 'credit_online_expired';

/**
 * Medios en los que Wompi publica la página del banco (o el QR) DESPUÉS de crear
 * la transacción: hay que volver a consultarla hasta que aparezca.
 */
const LATE_NEXT_STEP_TYPES: ReadonlySet<string> = new Set([
  'PSE',
  'BANCOLOMBIA_TRANSFER',
  'BANCOLOMBIA_QR',
  'BANCOLOMBIA_BNPL',
  'SU_PLUS',
  'DAVIPLATA',
  'PCOL',
]);

export interface CreditOnlineNextStep {
  type: 'redirect' | 'await';
  url: string | null;
  qr_image: string | null;
  /** Wompi todavía no publica la página del banco o el QR. */
  preparing: boolean;
}

/**
 * Qué le falta al cliente para pagar, leído de la transacción de Wompi. Nunca
 * usa `redirect_url`: esa es la dirección de RETORNO al comercio, no el banco.
 */
export function readCreditOnlineNextStep(transaction: unknown): CreditOnlineNextStep {
  const txn = asRecord(transaction);
  const method = asRecord(txn.payment_method);
  const extra = asRecord(method.extra);
  const url =
    [extra.async_payment_url, extra.url].find(
      (value): value is string =>
        typeof value === 'string' && /^https?:\/\//i.test(value),
    ) ?? null;
  const qr_image =
    typeof extra.qr_image === 'string' && extra.qr_image ? extra.qr_image : null;
  const type = String(txn.payment_method_type ?? method.type ?? '');
  return {
    type: url ? 'redirect' : 'await',
    url,
    qr_image,
    preparing: !url && !qr_image && LATE_NEXT_STEP_TYPES.has(type),
  };
}

/** Parte de un pago en línea aprobado que no cupo en el saldo (por conciliar). */
export function creditUnappliedAmount(
  payment: { amount?: unknown; gateway_response?: unknown } | null | undefined,
): number {
  const response = asRecord(payment?.gateway_response);
  if (response.reconciliation_required !== true) return 0;
  return fromCents(
    Math.max(toCents(payment?.amount) - toCents(response.applied_amount), 0),
  );
}

/** Clave de `payments.gateway_response` con lo que ya se hizo con el sobrante. */
export const SURPLUS_RESOLUTIONS_KEY = 'surplus_resolutions';

/** Referencia del abono hecho con un sobrante: ahí nadie recibió dinero. */
export const SURPLUS_ABONO_REFERENCE = 'Saldo a favor · pago en línea #';

/** QUI-1360 — salida de una parte del sobrante «Por conciliar» de un pago. */
export interface SurplusResolution {
  /** `returned`: se le devolvió al cliente. `applied`: abonó una venta a crédito. */
  kind: 'returned' | 'applied';
  amount: number;
  at: string;
  user_id: number;
  /** `returned`: medio por el que salió el dinero. */
  method?: 'cash' | 'bank_transfer';
  reference?: string;
  /** `applied`: abono creado en Cuentas por cobrar y la venta que lo recibió. */
  ar_payment_id?: number;
  order_id?: number;
  order_number?: string | null;
}

export const CREDIT_SURPLUS_RESOLVED_EVENT = 'credit.surplus_resolved';

export interface CreditSurplusResolvedEvent {
  store_id: number;
  organization_id: number | null;
  order_id: number;
  order_number: string | null;
  payment_id: number;
  store_payment_method_id: number | null;
  customer_id: number | null;
  /** `null`: la cancelación la hizo el sistema. */
  user_id: number | null;
  /** Todo lo que el pago dejó sin aplicar al entrar: su asiento de entrada. */
  surplus_amount: number;
  /** `original_payment`: la pasarela devolvió el pago completo, con su sobrante. */
  resolution: Omit<SurplusResolution, 'method' | 'user_id'> & {
    user_id: number | null;
    method?: SurplusResolution['method'] | 'original_payment';
  };
}

export function readSurplusResolutions(
  payment: { gateway_response?: unknown } | null | undefined,
): SurplusResolution[] {
  const rows = asRecord(payment?.gateway_response)[SURPLUS_RESOLUTIONS_KEY];
  return Array.isArray(rows) ? (rows as SurplusResolution[]) : [];
}

/**
 * Sobrante que todavía nadie devolvió ni aplicó. `creditUnappliedAmount` sigue
 * diciendo cuánto del pago no es de la venta, se haya resuelto o no.
 */
export function creditPendingSurplus(
  payment: Parameters<typeof creditUnappliedAmount>[0],
): number {
  const resolved = readSurplusResolutions(payment).reduce(
    (sum, row) => sum + toCents(row.amount),
    0,
  );
  return fromCents(Math.max(toCents(creditUnappliedAmount(payment)) - resolved, 0));
}

/**
 * QUI-1360 — el cliente recibió de vuelta el pago COMPLETO, con lo que pagó de más:
 * ese sobrante también sale de su saldo a favor (2805) en los libros. `null` si el
 * pago no tiene sobrante en libros o ya se devolvió o abonó.
 */
export function surplusReturnedWithPayment(
  order: {
    id: number;
    store_id: number;
    order_number?: string | null;
    customer_id?: number | null;
    payment_form?: string | null;
    organization_id?: number | null;
  },
  payment: {
    id: number;
    amount?: unknown;
    gateway_response?: unknown;
    store_payment_method_id?: number | null;
  },
  method: 'cash' | 'bank_transfer' | 'original_payment',
  user_id: number | null,
): CreditSurplusResolvedEvent | null {
  if (order.payment_form !== '2') return null;
  if (!isCreditOnlineMoney(payment) && !isLateUnappliedPayment(payment)) return null;
  const amount = creditPendingSurplus(payment);
  if (amount <= 0) return null;
  return {
    store_id: order.store_id,
    organization_id: order.organization_id ?? null,
    order_id: order.id,
    order_number: order.order_number ?? null,
    payment_id: payment.id,
    store_payment_method_id: payment.store_payment_method_id ?? null,
    customer_id: order.customer_id ?? null,
    user_id,
    surplus_amount: creditUnappliedAmount(payment),
    resolution: { kind: 'returned', amount, method, at: new Date().toISOString(), user_id },
  };
}

/**
 * REGLA ÚNICA del dinero en línea que no es de la venta (QUI-1311). Todo el que
 * cancele, avise o devuelva sale de aquí o de `unbookedPaymentAmount`:
 *   · Sobrante de un ABONO A CRÉDITO: al entrar quedó en libros como saldo a
 *     favor del cliente (2805, `installment_payment.unapplied`). Es del cliente,
 *     no de la venta: cancelar no lo devuelve ni lo cuenta como retenido. Igual
 *     el de una MESA A CRÉDITO (QUI-1360), que se reconoce por `applied_amount`.
 *   · Cualquier otro dinero «por conciliar» (contado, mesa de contado u orden vacía) no
 *     tiene asiento: cancelar lo devuelve y tampoco asienta la salida.
 * Un pago está en un grupo o en el otro, nunca en los dos.
 */
export function customerCreditAmount(
  payment: { amount?: unknown; gateway_response?: unknown } | null | undefined,
): number {
  return isCreditOnlineMoney(payment) ? creditUnappliedAmount(payment) : 0;
}

/** Pago en línea a crédito cuyo sobrante, si lo hay, ya está en libros. */
export function isCreditOnlineMoney(
  payment: { gateway_response?: unknown } | null | undefined,
): boolean {
  return (
    readCreditOnlineLeg(payment) !== null ||
    asRecord(payment?.gateway_response).applied_amount != null
  );
}

/** El pago en línea ya se aprobó alguna vez, aunque después se haya devuelto. */
export function wasCreditOnlineApproved(
  payment: { paid_at?: unknown; gateway_response?: unknown } | null | undefined,
): boolean {
  return (
    payment?.paid_at != null ||
    asRecord(payment?.gateway_response).applied_amount != null
  );
}

/**
 * Dinero (en centavos) que un pago le aportó a la venta, y por tanto lo máximo
 * que un reembolso de la venta puede devolver por él. El tramo en línea sin
 * aprobar no aporta nada; el sobrante «Por conciliar» tampoco es de la venta.
 */
export function saleMoneyCents(payment: {
  amount?: unknown;
  paid_at?: unknown;
  gateway_response?: unknown;
}): number {
  if (!readCreditOnlineLeg(payment)) {
    // Pago en línea de una mesa a crédito que pasó del saldo (QUI-1360).
    return asRecord(payment.gateway_response).applied_amount == null
      ? toCents(payment.amount)
      : toCents(payment.amount) - toCents(creditUnappliedAmount(payment));
  }
  if (!wasCreditOnlineApproved(payment)) return 0;
  return toCents(payment.amount) - toCents(creditUnappliedAmount(payment));
}

/**
 * QUI-1360 — pago en línea aprobado cuando su cobro ya estaba anulado: se recibe
 * sin tocar la orden ni Cartera. A crédito no es un abono hasta que se aplique
 * (`applied_amount`) o se resuelva su conciliación.
 */
export function isLateUnappliedPayment(payment: { gateway_response?: unknown }): boolean {
  const response = asRecord(payment.gateway_response);
  return (
    response.reconciliation_required === true &&
    response.reconciliation_reason === LATE_APPROVAL_REASON &&
    // Los guardados antes no traen `applied_amount`; los de ahora, 0.
    toCents(response.applied_amount) === 0
  );
}

/** Estados en los que el dinero del pago sigue en la tienda. */
export const HELD_PAYMENT_STATES = [
  'succeeded',
  'captured',
  'partially_refunded',
  'cancelled',
] as const;

/**
 * Sobrante «Por conciliar» que sigue siendo saldo a favor del cliente. De contado
 * el dinero de más tiene su propio camino: cancelar lo devuelve.
 */
export function customerPendingSurplus(payment: {
  state: string;
  amount: unknown;
  gateway_response: unknown;
  orders: { payment_form: string | null };
}): number {
  return payment.orders.payment_form === '2' &&
    (HELD_PAYMENT_STATES as readonly string[]).includes(payment.state) &&
    (isCreditOnlineMoney(payment) || isLateUnappliedPayment(payment))
    ? creditPendingSurplus(payment)
    : 0;
}

/** Dinero (en centavos) que un pago le abonó a una venta A CRÉDITO. */
export function creditMoneyCents(payment: Parameters<typeof saleMoneyCents>[0]): number {
  return isLateUnappliedPayment(payment) ? 0 : saleMoneyCents(payment);
}

/** El pago no es un tramo en línea sin aprobar ni uno que quedó entero por conciliar. */
export function belongsToSale(payment: Parameters<typeof saleMoneyCents>[0]): boolean {
  return !readCreditOnlineLeg(payment) || saleMoneyCents(payment) > 0;
}

/**
 * La venta a crédito recibió dinero en línea (Wompi): un abono aprobado, de los
 * de ahora o de los registrados antes, o la cuota inicial. «Pago original» no
 * puede devolverlo, aunque toda la venta se haya pagado en línea.
 */
export function hasApprovedOnlineCreditPayment(
  payments:
    | Array<
        Parameters<typeof saleMoneyCents>[0] & {
          state?: string | null;
          store_payment_method?: {
            system_payment_method?: { type?: string | null } | null;
          } | null;
        }
      >
    | null
    | undefined,
): boolean {
  return (payments ?? []).some((payment) => {
    const metadata = asRecord(asRecord(payment.gateway_response).metadata);
    return (
      (payment.state === 'succeeded' || payment.state === 'partially_refunded') &&
      payment.store_payment_method?.system_payment_method?.type === 'wompi' &&
      (readCreditOnlineLeg(payment) !== null ||
        metadata.is_credit_payment === true ||
        metadata.is_initial_credit_payment === true) &&
      belongsToSale(payment)
    );
  });
}

/** Saldo (en centavos) reservado por abonos en línea que aún no se confirman. */
export function pendingCreditOnlineCents(
  payments:
    | Array<{ state?: string | null; amount?: unknown; gateway_response?: unknown }>
    | null
    | undefined,
): number {
  return (payments ?? [])
    .filter(
      (payment) =>
        (CREDIT_ONLINE_PENDING_STATES as readonly string[]).includes(
          payment.state ?? '',
        ) && readCreditOnlineLeg(payment) !== null,
    )
    .reduce((sum, payment) => sum + toCents(payment.amount), 0);
}

function legKind(method: CreditLegMethod): CreditPaymentLeg['kind'] {
  switch (method.system_payment_method.type) {
    case 'cash':
      return 'cash';
    case 'wallet':
      return 'wallet';
    case 'wompi':
      return 'online';
    default:
      return 'direct';
  }
}

/** Valida los tramos contra sus métodos. No compara contra el saldo. */
export function buildCreditPaymentLegs(
  inputs: PaymentLegInput[],
  methodsById: Map<number, CreditLegMethod>,
): CreditPaymentLeg[] {
  const legs = inputs.map((input): CreditPaymentLeg => {
    const detail = { store_payment_method_id: input.store_payment_method_id };
    const method = methodsById.get(input.store_payment_method_id);
    const isOnline = method?.system_payment_method.type === 'wompi';
    // Un abono de un solo método conserva las reglas de siempre; combinados y
    // en línea exigen un método activo de la tienda.
    if (
      !method ||
      ((inputs.length > 1 || isOnline) &&
        ((method.state != null && method.state !== 'enabled') ||
          method.system_payment_method.is_active === false ||
          method.system_payment_method.type === 'credit'))
    ) {
      throw new VendixHttpException(
        ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
        'Uno de los métodos de pago del abono no está disponible en la tienda.',
        detail,
      );
    }
    // Contra entrega es una promesa de pago, no dinero recibido.
    if (method.system_payment_method.type === 'cash_on_delivery') {
      throw new VendixHttpException(
        ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
        '«Contra entrega» no sirve para abonar una venta a crédito. Elige el método con el que pagó el cliente.',
        detail,
      );
    }
    if (toCents(input.amount) <= 0) {
      throw new VendixHttpException(
        ErrorCodes.PAY_INVALID_AMOUNT_001,
        'El monto de cada método debe ser mayor a cero.',
        detail,
      );
    }
    if (method.system_payment_method.type === 'addi') {
      throw new VendixHttpException(ErrorCodes.PAY_ADDI_ONLINE_ONLY_001, undefined, detail);
    }
    const kind = legKind(method);
    let change = 0;
    if (kind === 'cash' && input.amount_received != null) {
      const changeCents = toCents(input.amount_received) - toCents(input.amount);
      if (changeCents < 0) {
        throw new VendixHttpException(
          ErrorCodes.PAY_MULTI_TENDER_CASH_INSUFFICIENT,
          'El efectivo recibido es menor al monto que se abona en efectivo.',
          {
            ...detail,
            leg_amount: input.amount,
            amount_received: input.amount_received,
          },
        );
      }
      change = fromCents(changeCents);
    }
    return { ...input, method, kind, change };
  });

  if (legs.filter((leg) => leg.kind === 'cash').length > 1) {
    throw new VendixHttpException(
      ErrorCodes.PAY_MULTI_TENDER_MULTIPLE_CASH,
      'Solo uno de los métodos del abono puede ser efectivo.',
    );
  }
  if (legs.filter((leg) => leg.kind === 'online').length > 1) {
    throw new VendixHttpException(
      ErrorCodes.PAY_MULTI_TENDER_METHOD_NOT_ALLOWED,
      'Solo uno de los métodos del abono puede ser pago en línea.',
    );
  }
  return legs;
}

/** Suma en centavos de los tramos dados. */
export const sumLegCents = (legs: Array<{ amount: number }>): number =>
  legs.reduce((sum, leg) => sum + toCents(leg.amount), 0);
