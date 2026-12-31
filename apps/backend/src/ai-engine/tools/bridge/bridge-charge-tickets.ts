import type { ChargeTicketRef } from '../../../domains/store/payment-validation/contracts/payment-check.contract';

type ResponseData = Record<string, unknown>;
type OrdersOf = (data: ResponseData, path: string) => { ids: unknown[]; later?: boolean };

const orderInPath: OrdersOf = (_data, path) => ({
  ids: [/^store\/orders\/(\d+)\/flow\//.exec(path)?.[1]],
});
/** El recaudo de la planilla registra el pago de la orden después de responder. */
const routeOrders: OrdersOf = (data) => ({
  ids: Array.isArray(data.collected_order_ids)
    ? data.collected_order_ids
    : [data.collected_order_id],
  later: true,
});
const orderInData: OrdersOf = (data) => ({
  ids: [data.order_id],
  later: data.await_payment === true,
});
/** Cerrar la atención solo cobra cuando aplicó un anticipo a la cuenta. */
const closedSession: OrdersOf = (data) => ({
  ids: Number(data.applied) > 0 ? [data.order_id] : [],
});
/** Solo una cartera de venta apunta a una orden. */
const receivable: OrdersOf = (data) => {
  const ar = (data.ar ?? {}) as ResponseData;
  const from_sale = ar.source_type === 'credit_sale' || ar.source_type === 'order';
  return { ids: from_sale ? [ar.source_id] : [] };
};

/** Rutas que reciben dinero de una venta y dónde dice su respuesta qué orden cobró. */
const CHARGE_ROUTES: Record<string, OrdersOf> = {
  'POST store/orders/:orderId/flow/pay': orderInPath,
  'POST store/orders/:orderId/flow/credit-payment': orderInPath,
  'POST store/orders/:orderId/flow/confirm-payment': orderInPath,
  'POST store/dispatch-routes/:id/stops/:stopId/settle': routeOrders,
  'POST store/dispatch-routes/:id/quick-close': routeOrders,
  'POST store/dispatch-routes/:id/scan/confirm': routeOrders,
  'POST store/accounts-receivable/:id/payment': receivable,
  'POST store/payment-requests/:id/confirm': orderInData,
  'POST store/payment-center/payments/:ref/validate': orderInData,
  'PATCH store/service-sessions/:id': closedSession,
  'POST store/service-sessions/:id/close-pending': closedSession,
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
): ChargeTicketRef[] {
  const orders_of = CHARGE_ROUTES[route];
  if (!orders_of) return [];
  let data: ResponseData = {};
  try {
    const parsed = JSON.parse(response_body) as { data?: unknown } | null;
    if (parsed?.data && typeof parsed.data === 'object') data = parsed.data as ResponseData;
  } catch {
    /* Sin cuerpo legible solo sirve la orden que va en la ruta. */
  }
  const { ids, later } = orders_of(data, path);
  const order_ids = new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0));
  return [...order_ids].map((order_id) => ({
    order_id,
    ...(later && { await_payment: true }),
  }));
}
