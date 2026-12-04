/**
 * Entrega por línea en el detalle de la orden: qué líneas siguen sin
 * entregar y cómo se rotula el contador del card «Ítems de la Orden».
 *
 * Una orden cerrada (entregada por el flujo de la orden, despachada,
 * finalizada, cancelada o reembolsada) no tiene nada pendiente aunque sus
 * líneas no lleven `delivered_at`: «Marcar entregado» y la venta de mostrador
 * no estampan cada línea.
 */
const CLOSED_FOR_ITEM_DELIVERY = new Set([
  'delivered',
  'shipped',
  'finished',
  'cancelled',
  'refunded',
]);

export interface DeliveryLine {
  delivered_at?: string | Date | null;
  cancelled_at?: string | Date | null;
}

/** Líneas activas (no canceladas) sin `delivered_at` de una orden abierta. */
export function pendingDeliveryItems<T extends DeliveryLine>(
  items: readonly T[],
  orderState: string | null | undefined,
): T[] {
  if (orderState && CLOSED_FOR_ITEM_DELIVERY.has(orderState)) return [];
  return items.filter((it) => it.cancelled_at == null && it.delivered_at == null);
}

/** «N productos», o «X productos sin entregar» si queda algo pendiente. */
export function orderItemsCountLabel(total: number, pending: number): string {
  if (pending > 0) {
    return `${pending} ${pending === 1 ? 'producto' : 'productos'} sin entregar`;
  }
  return `${total} productos`;
}

/**
 * Lo que ya salió de cocina o de producción y espera entrega: plato `ready`
 * (o `expired`, que el backend entrega como `ready`) en KDS, u orden de
 * producción `completed`.
 */
export function isReadyForHandOff(
  kitchenStatus: string | null | undefined,
  productionStatus: string | null | undefined,
): boolean {
  return (
    kitchenStatus === 'ready' ||
    kitchenStatus === 'expired' ||
    productionStatus === 'completed'
  );
}

/**
 * Control compacto de entrega de cada línea:
 * - `delivered`: ya entregada (indicador marcado).
 * - `deliverable`: pendiente y el backend permite entregarla (casilla).
 * - `waiting`: pendiente pero aún no entregable (cocina sin terminar).
 * - `none`: línea cancelada u orden cerrada sin entrega por línea.
 */
export type ItemDeliveryControl = 'delivered' | 'deliverable' | 'waiting' | 'none';

export function itemDeliveryControl(input: {
  cancelled: boolean;
  delivered: boolean;
  canDeliver: boolean;
  orderState: string | null | undefined;
}): ItemDeliveryControl {
  if (input.cancelled) return 'none';
  if (input.delivered) return 'delivered';
  if (input.orderState && CLOSED_FOR_ITEM_DELIVERY.has(input.orderState)) return 'none';
  return input.canDeliver ? 'deliverable' : 'waiting';
}
