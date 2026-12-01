import type { Order } from '../interfaces/order.interface';

/**
 * SSE `order.production_status_changed` → estado nuevo en las líneas de la
 * orden que la referencian; una OP cancelada se quita de la línea, igual
 * que al recargar el detalle. Inmutable: devuelve la misma orden si ninguna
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
    // El detalle no muestra OPs canceladas (el GET las excluye): se quita el
    // chip al instante en vez de pintarlo rojo y que desaparezca al recargar.
    if (status === 'cancelled') return { ...item, production_order: null };
    return { ...item, production_order: { ...po, status } };
  });
  return changed ? { ...order, order_items: items } : order;
}
