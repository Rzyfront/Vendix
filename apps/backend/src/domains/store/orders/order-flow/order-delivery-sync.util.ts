/**
 * Regla única "la orden refleja la entrega de sus ítems".
 *
 * Una orden en sitio (mesa, mostrador, para recoger) pasa a `delivered`
 * cuando TODOS sus ítems activos (no cancelados) tienen `delivered_at`, sin
 * importar si la entrega vino del KDS (cocina) o del detalle de la orden
 * (entrega por ítem). Y nunca se queda en `delivered` con ítems pendientes:
 * si una reversa o una línea nueva deja un ítem sin entregar, vuelve a
 * `processing`.
 *
 * Es una función PURA: solo decide. `OrderFlowService.syncOrderDeliveryFromItems`
 * carga la orden, la aplica y escribe la transición. Así el puente de cocina,
 * la entrega por ítem, la cancelación de un ítem pendiente y la reversa del
 * KDS comparten exactamente el mismo criterio.
 *
 * Dirección explícita (la decide el llamador según lo que acaba de pasar):
 *
 *   - `advance`: algo se entregó o se quitó una línea pendiente. Solo puede
 *     mover `processing -> delivered`. Nunca reabre: una orden marcada como
 *     entregada por otro camino (despacho, "Marcar entregado") no se reabre
 *     porque alguien estampe un ítem después.
 *   - `reopen`: algo dejó de estar entregado (reversa de ticket en KDS) o se
 *     agregó una línea. Solo puede mover `delivered -> processing`, la única
 *     arista de retroceso de la máquina de estados (dueño `kitchen_bridge`).
 *
 * EXCEPCIÓN DOMICILIO (`home_delivery`), solo para `advance`: entregar los
 * platos es entregarlos al domiciliario, no al cliente. La entrega real la
 * gobierna el flujo de despacho (remisión / ruta), así que la orden se queda
 * en `processing` lista para despachar. La reversa sí aplica a domicilio
 * (mismo comportamiento que ya tenía el puente de reversa del KDS): nunca
 * "Entregado" con ítems pendientes.
 */

export type OrderDeliverySyncDirection = 'advance' | 'reopen';

export interface OrderDeliverySyncItem {
  delivered_at: Date | string | null;
  cancelled_at: Date | string | null;
}

export interface OrderDeliverySyncInput {
  state: string | null | undefined;
  delivery_type: string | null | undefined;
  items: OrderDeliverySyncItem[];
  direction: OrderDeliverySyncDirection;
}

/** Estado destino de la transición, o `null` si no hay nada que mover. */
export type OrderDeliverySyncTarget = 'delivered' | 'processing' | null;

/**
 * `true` cuando hay al menos un ítem activo y todos los activos están
 * entregados. Los cancelados no cuentan (ni para bien ni para mal).
 */
export function areAllActiveItemsDelivered(
  items: OrderDeliverySyncItem[],
): boolean {
  const active = items.filter((item) => item.cancelled_at == null);
  return active.length > 0 && active.every((item) => item.delivered_at != null);
}

export function resolveOrderDeliverySync(
  input: OrderDeliverySyncInput,
): OrderDeliverySyncTarget {
  const active = input.items.filter((item) => item.cancelled_at == null);
  // Sin líneas activas no hay entrega que reflejar (orden vaciada o toda
  // cancelada): no se mueve en ninguna dirección.
  if (active.length === 0) return null;
  const allDelivered = active.every((item) => item.delivered_at != null);

  if (input.direction === 'advance') {
    if (input.state !== 'processing') return null;
    if (input.delivery_type === 'home_delivery') return null;
    return allDelivered ? 'delivered' : null;
  }

  if (input.state !== 'delivered') return null;
  return allDelivered ? null : 'processing';
}
