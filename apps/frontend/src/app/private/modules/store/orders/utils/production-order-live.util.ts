import type { Order } from '../interfaces/order.interface';

/**
 * SSE `production_order.status_changed` → estado nuevo en las líneas de la
 * orden que la referencian. Inmutable: devuelve la misma orden si ninguna
 * línea cambia (el signal no re-renderiza en vano).
 */
export function applyProductionOrderStatus(
  order: Order,
  productionOrderId: number,
  status: string,
): Order {
  let changed = false;
  const items = (order.order_items ?? []).map((item) => {
    const po = item.production_order;
    if (!po || po.id !== productionOrderId || po.status === status) return item;
    changed = true;
    return { ...item, production_order: { ...po, status } };
  });
  return changed ? { ...order, order_items: items } : order;
}
