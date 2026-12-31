import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { normalizeKitchenMode } from '../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import type { Order, OrderItem } from '../interfaces/order.interface';

/**
 * Qué platos entrega «Despachar». Espejo de `resolveDeliverDishesPolicy` del
 * servidor, que es quien decide; aquí solo sirve para avisar antes.
 */
export type DeliverDishes = 'all' | 'ready' | 'off';

interface DishSettings {
  dispatch?: { deliver_dishes_on_dispatch?: boolean | null } | null;
  restaurant?: { kitchen_mode?: unknown } | null;
}

/** El ajuste vigente: lo que la tienda eligió; si no, encendido en cocina física. */
export function deliversDishesOnDispatch(settings: DishSettings | null | undefined): boolean {
  return (
    settings?.dispatch?.deliver_dishes_on_dispatch ??
    normalizeKitchenMode(settings?.restaurant?.kitchen_mode) === 'physical'
  );
}

export function deliverDishesPolicy(settings: DishSettings | null | undefined): DeliverDishes {
  if (!deliversDishesOnDispatch(settings)) return 'off';
  return normalizeKitchenMode(settings?.restaurant?.kitchen_mode) === 'physical' ? 'all' : 'ready';
}

const DELIVERED: Record<DeliverDishes, readonly string[]> = {
  off: [],
  ready: ['ready'],
  all: ['pending', 'in_preparation', 'ready'],
};

/** Manda la última fila de cocina, igual que en el servidor. */
function dishStatus(item: OrderItem): string | null {
  return item.cancelled_at ? null : (item.kitchen_ticket_items?.[0]?.status ?? null);
}

/** Platos que quedan en la línea; 0 si ya se reembolsó toda. */
function units(item: OrderItem): number {
  const refunded = Number(item.refunded_qty ?? 0);
  if (refunded > 0 && refunded >= Number(item.quantity)) return 0;
  const quantity = Number(item.quantity) - refunded;
  // Un plato por peso cuenta como uno.
  return Number.isInteger(quantity) && quantity > 0 ? quantity : 1;
}

/** «Los platos quedarán como entregados…»; vacío si el despacho no entrega ninguno. */
export function dispatchDishesNotice(
  order: Order | null | undefined,
  policy: DeliverDishes,
  printsTicket: boolean,
): string {
  const count = (order?.order_items ?? [])
    .filter((item) => DELIVERED[policy].includes(dishStatus(item) ?? ''))
    .reduce((sum, item) => sum + units(item), 0);
  if (count === 0) return '';
  const dishes =
    policy === 'all'
      ? 'Los platos quedarán como entregados'
      : count === 1
        ? 'El plato listo se marcará como entregado'
        : `Los ${count} platos listos se marcarán como entregados`;
  return `${dishes}${printsTicket ? ' y se imprimirá el tiquete' : ''}.`;
}

/** Por qué la cocina no deja despachar, plato por plato. */
export interface DispatchBlock {
  orderNumber: string;
  dishes: Array<{ label: string; status: string; ready: boolean }>;
  message: string;
}

interface BlockedDish {
  order_item_id: number | null;
  name: string;
  status: string;
}

const DISH_STATUS: Record<string, string> = {
  not_sent: 'Sin enviar a cocina',
  pending: 'Pendiente',
  in_preparation: 'En preparación',
  ready: 'Listo',
  cancelled: 'Comanda cancelada',
};

const KITCHEN_BLOCK = 'ORDER_HAS_PENDING_KITCHEN_ITEMS';

/** Qué falta, agrupado por lo que hay que hacer. */
function blockMessage(blocking: BlockedDish[]): string {
  const names = (match: (status: string) => boolean) =>
    blocking.filter((dish) => match(dish.status)).map((dish) => dish.name).join(', ');
  const cancelled = names((status) => status === 'cancelled');
  const notReady = names((status) => status !== 'not_sent' && status !== 'cancelled');
  const notSent = names((status) => status === 'not_sent');
  return [
    notReady && `Falta que la cocina marque listo: ${notReady}.`,
    notSent && `Falta enviar a cocina: ${notSent}.`,
    cancelled && `Comanda cancelada: ${cancelled}. Reenvía o cancela el plato.`,
  ]
    .filter(Boolean)
    .join(' ');
}

function buildBlock(blocking: BlockedDish[], order: Order | null | undefined): DispatchBlock {
  const items = order?.order_items ?? [];
  const blockingIds = new Set(blocking.map((dish) => dish.order_item_id));
  const line = (name: string, status: string, item?: OrderItem) => ({
    label: item && units(item) > 0 ? `${units(item)} × ${name}` : name,
    status: DISH_STATUS[status] ?? 'Pendiente',
    ready: status === 'ready',
  });
  return {
    orderNumber: order?.order_number ?? '',
    dishes: [
      // Los que ya están listos también se muestran: así se ve cuál falta.
      ...items
        .filter(
          (item) => dishStatus(item) === 'ready' && !blockingIds.has(item.id) && units(item) > 0,
        )
        .map((item) => line(item.product_name, 'ready', item)),
      ...blocking.map((dish) =>
        line(dish.name, dish.status, items.find((item) => item.id === dish.order_item_id)),
      ),
    ],
    message: blockMessage(blocking),
  };
}

/**
 * El bloqueo de cocina que respondió el servidor. `null`: es otro error, o el
 * ajuste está apagado y se avisa como siempre.
 */
export function dispatchBlockFromError(
  error: unknown,
  order: Order | null | undefined,
  policy: DeliverDishes,
): DispatchBlock | null {
  if (policy === 'off') return null;
  const parsed = parseApiError((error as { original?: unknown } | null)?.original ?? error);
  const dishes = (parsed.details as { dishes?: BlockedDish[] } | null)?.dishes;
  if (parsed.errorCode !== KITCHEN_BLOCK || !Array.isArray(dishes) || !dishes.length) return null;
  return buildBlock(dishes, order);
}

/** El mismo bloqueo, visto en la orden ya cargada. `null`: no se sabe qué plato falta. */
export function dispatchBlockFromOrder(
  order: Order | null | undefined,
  policy: DeliverDishes,
  isRestaurant: boolean,
): DispatchBlock | null {
  if (policy === 'off') return null;
  const blocking: BlockedDish[] = [];
  for (const item of order?.order_items ?? []) {
    if (item.cancelled_at) continue;
    const status = dishStatus(item);
    const unsent =
      status === null &&
      isRestaurant &&
      item.products?.product_type === 'prepared' &&
      item.skip_kds !== true;
    if (
      unsent ||
      (status !== null && !['delivered', 'expired', ...DELIVERED[policy]].includes(status))
    ) {
      blocking.push({
        order_item_id: item.id,
        name: item.product_name,
        status: status ?? 'not_sent',
      });
    }
  }
  return blocking.length ? buildBlock(blocking, order) : null;
}
