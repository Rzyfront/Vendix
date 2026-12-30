import type { OrderItem } from '../../orders/interfaces/order.interface';

/** Platos que ya no se preparan: no cuentan para ofrecer la comanda. */
const VOID_STATES = new Set<string>(['cancelled', 'expired']);

/**
 * QUI-1358 — tickets de cocina que imprime «Imprimir comanda» en el resumen de
 * la venta: todos los de la orden, uno por estación.
 *
 * Devuelve `[]` si la venta no lleva ningún plato de cocina: un producto que
 * solo se entrega por la estación (`is_delivery_only`) no cuenta como plato. En
 * cocina física la hoja omite lo ya entregado, así que una orden entregada por
 * completo tampoco tiene nada que imprimir. En híbrida, un ticket que solo tiene
 * productos «Por entregar» es de la pantalla, no una comanda (QUI-1518).
 */
export function saleKitchenTicketIds(
  items: ReadonlyArray<Pick<OrderItem, 'kitchen_ticket_items'>> | null | undefined,
  isPhysicalKitchen: boolean,
  isHybridKitchen: boolean,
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
  const sheets = isHybridKitchen ? rows.filter((row) => !row.is_delivery_only) : rows;
  return [...new Set(sheets.map((row) => row.kitchen_ticket_id))].sort((a, b) => a - b);
}
