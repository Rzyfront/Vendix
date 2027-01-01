import type { ChargeTicketRef } from '../../../domains/store/payment-validation/contracts/payment-check.contract';

type Data = Record<string, unknown>;
type Charge = { data: Data; path: string; body: Data };
/** Ids sin validar: se filtran al final. */
type Ref = Omit<ChargeTicketRef, 'order_id' | 'payment_id'> & { order_id: unknown; payment_id?: unknown };
type OrdersOf = (charge: Charge) => Ref[];
/** El servidor dice que este cobro no factura. */
const noInvoice = (data: Data) => (data.invoice === false ? { invoice: false as const } : {});

const obj = (value: unknown): Data => (value && typeof value === 'object' ? (value as Data) : {});
const received = (state: unknown): boolean => state === 'succeeded' || state === 'captured';
const pathOrder = (path: string): string | undefined =>
  /^store\/orders\/(\d+)\/(?:flow|split)\//.exec(path)?.[1];
/** Pago que todavía confirma la pasarela. */
const unconfirmed = (state: unknown): boolean => state === 'pending' || state === 'authorized';
/** En la caja solo la pasarela pide un paso siguiente; un pago manual pendiente no se sigue. */
const asksNextStep = (payment: Data): boolean => {
  const next = obj(payment.nextAction).type;
  return unconfirmed(payment.status) && !!next && next !== 'none';
};
const pendingRef = (order_id: unknown, payment_id: unknown): Ref => ({ order_id, payment_id, pending: true });

/** El pago que espera al banco: el panel sigue ese y no otro de la misma orden. */
const awaitedTransfer = (data: Data) => {
  if (data.awaiting_transfer !== true && obj(data.order).awaiting_transfer !== true) return {};
  const legs = [...(Array.isArray(data.payments) ? data.payments : []), data.payment].map(obj);
  const leg = legs.find(({ id, status, state }) => id && unconfirmed(status ?? state ?? 'pending'));
  return { awaiting_transfer: true as const, payment_id: data.payment_id ?? leg?.id };
};

const orderInPath: OrdersOf = ({ path }) => [{ order_id: pathOrder(path) }];
/** Wompi o billetera desde el detalle: solo esa reserva en línea trae el id del pago. */
const flowPay: OrdersOf = (charge) => {
  const { id } = obj(charge.data.payment);
  return charge.body.payment_type === 'online' && id
    ? [pendingRef(pathOrder(charge.path), id)]
    : orderInPath(charge).map((ref) => ({ ...ref, ...awaitedTransfer(charge.data) }));
};
/** Abono a crédito: no factura, y su tramo en línea puede quedar por confirmar. */
const creditPayment: OrdersOf = ({ data, path }) => {
  const order_id = pathOrder(path);
  const online = obj(data.online_payment);
  return [
    { order_id, invoice: false },
    ...(unconfirmed(online.state) ? [{ ...pendingRef(order_id, online.payment_id), invoice: false as const }] : []),
  ];
};
/** Sin dinero nuevo (otro ya lo confirmó, o «Addi me la pagó») el ticket ya salió. */
const confirmedOrder: OrdersOf = (charge) =>
  charge.data.payment_confirmation_applied === false || charge.data.payment_collected === false
    ? []
    : orderInPath(charge);
/** La misma petición cobró y despachó: su tiquete de despacho «Al vender» también sale. */
const shippedNow = (data: Data) => (data.shipped_now === true ? { shipped_now: true as const } : {});
/** Cobrada por transferencia, la orden queda por pagar y su respuesta no dice cuál es el pago. */
const stillUnpaid = (data: Data) => (data.state === 'pending_payment' ? { awaiting_transfer: true as const } : {});
/** Sin `payment` en la petición, o si otro equipo ya había cobrado, no se cobró nada. */
const fastTrack: OrdersOf = (charge) =>
  charge.body.payment && charge.data.payment_applied !== false
    ? [{ order_id: pathOrder(charge.path), ...shippedNow(charge.data), ...stillUnpaid(charge.data) }]
    : [];
const cashSessionOrder: OrdersOf = ({ data, body }) =>
  obj(body.flow).payment && data.payment_applied !== false
    ? [{ order_id: body.order_id, ...shippedNow(data), ...stillUnpaid(data) }]
    : [];
/**
 * Cobro de una orden existente. Pendiente, decide el medio: Wompi y monedero los aprueba la
 * pasarela; la transferencia, el banco; un contra entrega lo cobra el domiciliario y no se sigue.
 */
const storePayment: OrdersOf = ({ data, body }) => {
  const result = obj(data.data);
  if (received(result.status)) return [{ order_id: body.orderId }];
  if (!unconfirmed(result.status) || !result.paymentId) return [];
  const method = result.paymentMethodType;
  if (method === 'wompi' || method === 'wallet') return [pendingRef(body.orderId, result.paymentId)];
  return method === 'bank_transfer'
    ? [{ order_id: body.orderId, payment_id: result.paymentId, awaiting_transfer: true }]
    : [];
};
/** Solo una orden guardada: la venta directa nueva la imprime su propia confirmación. */
const posPayment: OrdersOf = ({ data, body }) => {
  const saved = body.order_id ?? body.table_session_id ?? body.replaces_order_id;
  const charged = body.is_draft !== true && body.requires_payment !== false;
  if (saved == null || !charged) return [];
  const order_id = obj(data.order).id;
  const payment = obj(data.payment);
  return asksNextStep(payment) && payment.id
    ? [pendingRef(order_id, payment.id)]
    : [{ order_id, invoices_now: true, ...awaitedTransfer(data) }];
};
const tablePayment: OrdersOf = ({ data }) => {
  if (data.payment_confirmation_applied === false) return [];
  if (data.state === 'succeeded') {
    return [{ order_id: data.order_id, payment_id: data.payment_id, invoice: false }];
  }
  return data.awaiting_transfer === true
    ? [{ order_id: data.order_id, invoice: false, ...awaitedTransfer(data) }]
    : [];
};
const splitAccount: OrdersOf = ({ data }) => {
  if (data.payment_confirmation_applied === false) return [];
  const payment = obj(data.payment);
  return received(payment.state)
    ? [{ order_id: obj(data.split).source_order_id, payment_id: payment.id }]
    : [];
};
/** La respuesta es la división del folio más el pago de la cuenta. */
const folioAccount: OrdersOf = ({ data }) =>
  data.payment_id ? [{ order_id: data.source_order_id, payment_id: data.payment_id }] : [];
/** Verificar un pago en línea: solo si esta consulta lo aplicó, no si ya lo estaba. */
const verifiedOnline: OrdersOf = ({ data }) =>
  received(data.state) && data.alreadyConfirmed !== true ? [{ order_id: data.order_id }] : [];
/** «Addi me la pagó»: ni sobrante, ni devolución, ni respuesta repetida. */
const lateAddi: OrdersOf = ({ data }) =>
  data.payment_applied === true ? [{ order_id: data.order_id, payment_id: data.payment_id }] : [];
/** Misma regla que la pantalla: cuenta saldada, sin crédito ni todo pagado en línea. */
const checkOut: OrdersOf = ({ data }) => {
  if (data.already_checked_out === true) return [];
  const folio = obj(data.folio);
  const payments = Array.isArray(folio.payments) ? folio.payments.map(obj) : [];
  const at_desk = payments.some((payment) => !payment.collected_online);
  return !data.invoices && Number(folio.balance) <= 0 && at_desk
    ? [{ order_id: folio.order_id }]
    : [];
};
/** El recaudo de la planilla registra el pago después de responder; la mercancía ya salió. */
const routeOrders =
  (route: 'settle' | 'close'): OrdersOf =>
  ({ data }) =>
    (Array.isArray(data.collected_order_ids)
      ? data.collected_order_ids
      : [data.collected_order_id]
    ).map((order_id) => ({ order_id, await_payment: true, route, dispatch: false }));
/** Verificar, enlazar un aviso o confirmar una solicitud. */
const validated: OrdersOf = ({ data }) => [
  { order_id: data.order_id, payment_id: data.payment_id, await_payment: data.await_payment === true, ...noInvoice(data) },
];
/** Cerrar o liquidar la atención: `no_ticket` si se pagó en línea o su ticket ya salió al cobrar. */
const appliedDeposit: OrdersOf = ({ data }) =>
  Number(data.applied) > 0 && data.no_ticket !== true ? [{ order_id: data.order_id }] : [];
const prepaid: OrdersOf = ({ data }) => [{ order_id: data.order_id, ...noInvoice(data) }];
/** Completar una reserva solo cobra cuando su anticipo pagó la orden. */
const completedBooking: OrdersOf = ({ data }) => [{ order_id: data.deposit_order_id }];
/** Solo una cartera de venta apunta a una orden. */
const receivable: OrdersOf = ({ data }) => {
  const ar = obj(data.ar);
  const from_sale = ar.source_type === 'credit_sale' || ar.source_type === 'order';
  return from_sale ? [{ order_id: ar.source_id, invoice: false }] : [];
};
const appliedSurplus: OrdersOf = ({ data }) => [
  { order_id: obj(data.resolution).order_id, invoice: false },
];
/** Contra entrega: se cobra al facturar solo si la orden tenía saldo. */
const invoicedNote: OrdersOf = ({ data }) =>
  data.collects_balance === true
    ? [{ order_id: data.order_id, await_payment: true, dispatch: false }]
    : [];

/** Rutas que reciben dinero de una venta y qué orden cobraron. */
export const CHARGE_ROUTES: Record<string, OrdersOf> = {
  'POST store/orders/:orderId/flow/pay': flowPay,
  'POST store/orders/:orderId/flow/credit-payment': creditPayment,
  'POST store/orders/:orderId/flow/confirm-payment': confirmedOrder,
  'POST store/orders/:orderId/flow/fast-track': fastTrack,
  'POST store/orders/bulk/cash-session-process': cashSessionOrder,
  'POST store/payments': storePayment,
  'POST store/payments/pos': posPayment,
  'POST store/payments/pos/confirm-wompi-payment/:paymentId': verifiedOnline,
  'POST store/payments/credit/confirm-wompi-payment/:paymentId': verifiedOnline,
  'POST store/payments/addi/late-payment/:paymentId': lateAddi,
  'POST store/table-sessions/:id/payments/:paymentId/confirm': tablePayment,
  'POST store/orders/:orderId/split/accounts/:accountId/pay': splitAccount,
  'POST store/orders/:orderId/split/accounts/:accountId/payments/:paymentId/confirm': splitAccount,
  'POST store/hospitality/reservations/:id/folio/split/accounts/:accountId/pay': folioAccount,
  'POST store/hospitality/reservations/:id/check-out': checkOut,
  'POST store/dispatch-routes/:id/stops/:stopId/settle': routeOrders('settle'),
  'POST store/dispatch-routes/:id/quick-close': routeOrders('close'),
  'POST store/dispatch-routes/:id/scan/confirm': routeOrders('settle'),
  'POST store/dispatch-notes/:id/invoice': invoicedNote,
  'POST store/accounts-receivable/:id/payment': receivable,
  'POST store/accounts-receivable/surplus/:paymentId/apply': appliedSurplus,
  'POST store/payment-requests/:id/confirm': validated,
  'POST store/payment-center/payments/:ref/validate': validated,
  'POST store/payment-center/notices/:id/link': validated,
  'PATCH store/service-sessions/:id': appliedDeposit,
  'POST store/service-sessions/:id/close-pending': appliedDeposit,
  'POST store/service-sessions/:id/settle': appliedDeposit,
  'POST store/reservations/:id/prepay-payment': prepaid,
  'PATCH store/reservations/:id/complete': completedBooking,
  'PATCH store/consultations/:bookingId/complete': completedBooking,
};

const positive = (value: unknown): number | undefined => {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
};

/**
 * Las órdenes que cobró una escritura del puente, para que la pantalla que la
 * aprobó saque sus tickets. La pantalla relee cada orden y solo imprime si
 * quedó pagada completa. Nunca lanza: el cobro ya quedó hecho.
 */
export function bridgeChargeTickets(
  route: string,
  path: string,
  response_body: string,
  request_body?: unknown,
): ChargeTicketRef[] {
  const orders_of = CHARGE_ROUTES[route];
  if (!orders_of) return [];
  let data: Data = {};
  try {
    data = obj((JSON.parse(response_body) as { data?: unknown } | null)?.data);
  } catch {
    /* Sin cuerpo legible solo sirve la orden que va en la ruta. */
  }
  const tickets = new Map<string, ChargeTicketRef>();
  for (const ref of orders_of({ data, path, body: obj(request_body) })) {
    const order_id = positive(ref.order_id);
    if (!order_id) continue;
    const payment_id = positive(ref.payment_id);
    // Sin el id del pago no hay a quién seguir.
    if (ref.pending && !payment_id) continue;
    tickets.set(`${order_id}:${payment_id ?? ''}`, {
      order_id,
      ...(payment_id && { payment_id }),
      ...(ref.await_payment && { await_payment: true }),
      ...(ref.route && { route: ref.route }),
      ...(ref.dispatch === false && { dispatch: false }),
      ...(ref.invoice === false && { invoice: false }),
      ...(ref.pending && { pending: true }),
      ...(ref.shipped_now && { shipped_now: true }),
      ...(ref.invoices_now && { invoices_now: true }),
      ...(ref.awaiting_transfer && { awaiting_transfer: true }),
    });
  }
  return [...tickets.values()];
}

/** El servidor falló después de cobrar (`details.payment_applied`). */
export function paymentWasApplied(error_body: unknown): boolean {
  return obj(obj(error_body).details).payment_applied === true;
}

export const CHARGED_BUT_FAILED_SUMMARY =
  'El cobro quedó registrado, pero falló un paso posterior. No lo cobres otra vez: revisa la orden.';
export const CHARGED_BUT_FAILED_NEXT_STEP =
  'El dinero ya entró. Dile a la persona que no cobre otra vez ni repita la acción, y que revise la orden para completar lo que faltó.';

/** Cuándo factura cada cobro, si no es lo que dice la orden. */
const FAILED_CHARGE_INVOICE: Record<string, Pick<ChargeTicketRef, 'invoice' | 'invoices_now'>> = {
  'POST store/orders/:orderId/flow/credit-payment': { invoice: false },
  'POST store/table-sessions/:id/payments/:paymentId/confirm': { invoice: false },
  'POST store/payments/pos': { invoices_now: true },
};

/**
 * La orden de un cobro que quedó aunque la respuesta fue un error: la de la ruta, la
 * del cuerpo enviado o la que dice el error (`details.order_id`, en mesas y atenciones).
 */
export function failedChargeTickets(
  route: string,
  path: string,
  request_body?: unknown,
  error_body?: unknown,
): ChargeTicketRef[] {
  if (!CHARGE_ROUTES[route]) return [];
  const body = obj(request_body);
  const details = obj(obj(error_body).details);
  const order_id = positive(pathOrder(path) ?? body.order_id ?? body.orderId ?? details.order_id);
  return order_id ? [{ order_id, ...FAILED_CHARGE_INVOICE[route], ...shippedNow(details) }] : [];
}
