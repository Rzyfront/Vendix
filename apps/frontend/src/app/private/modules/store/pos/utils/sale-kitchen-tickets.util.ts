import type { OrderItem } from '../../orders/interfaces/order.interface';

/** Estados que el papel ya no lleva (mismo criterio que la hoja del backend). */
const VOID_STATES = new Set<string>(['cancelled', 'expired']);

/**
 * QUI-1358 — tickets de cocina que imprime «Imprimir comanda» en el resumen de
 * la venta: todos los de la orden, uno por estación.
 *
 * Devuelve `[]` si la venta no lleva ningún plato de cocina: un producto que
 * solo se entrega por la estación (`is_delivery_only`) no cuenta como plato. En
 * cocina física la hoja omite lo ya entregado, así que una orden entregada por
 * completo tampoco tiene nada que imprimir.
 */
export function saleKitchenTicketIds(
  items: ReadonlyArray<Pick<OrderItem, 'kitchen_ticket_items'>> | null | undefined,
  isPhysicalKitchen: boolean,
): number[] {
  const rows = (items ?? [])
    .flatMap((item) => item.kitchen_ticket_items ?? [])
    .filter(
      (row) =>
        !VOID_STATES.has(row.status) &&
        !VOID_STATES.has(row.kitchen_ticket?.status ?? '') &&
        !(isPhysicalKitchen && row.status === 'delivered'),
    );
  if (!rows.some((row) => !row.is_delivery_only)) return [];
  return [...new Set(rows.map((row) => row.kitchen_ticket_id))].sort((a, b) => a - b);
}
