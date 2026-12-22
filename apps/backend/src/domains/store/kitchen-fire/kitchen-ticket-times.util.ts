/**
 * QUI-1329 — horas de cierre de una comanda. El tablero detiene el conteo en
 * «Listo», «Entregado» y «Cancelado» y muestra tiempos que salen de aquí:
 * preparación = `ready_at - fired_at`, entrega = `delivered_at - ready_at`.
 *
 * Único lugar que decide qué horas se fijan y cuáles se borran con cada
 * estado: toda escritura de `kitchen_tickets.status` esparce este resultado en
 * su `data`. Volver atrás borra las horas de los estados que ya no valen.
 */
export type KitchenTicketTimes = {
  ready_at?: Date | null;
  delivered_at?: Date | null;
  cancelled_at?: Date | null;
};

type TimedStatus = 'pending' | 'in_preparation' | 'ready' | 'delivered' | 'cancelled';

export function kitchenTicketStatusTimes(
  status: TimedStatus,
  now: Date = new Date(),
): KitchenTicketTimes {
  switch (status) {
    case 'pending':
    case 'in_preparation':
      return { ready_at: null, delivered_at: null, cancelled_at: null };
    case 'ready':
      return { ready_at: now, delivered_at: null, cancelled_at: null };
    case 'delivered':
      return { delivered_at: now, cancelled_at: null };
    case 'cancelled':
      return { cancelled_at: now };
  }
}

/**
 * Deshacer un estado. Al volver a «Listo» desde entregado o cancelado se
 * conserva la hora en que quedó listo; si nunca la tuvo, sigue sin dato (no se
 * inventa una).
 */
export function kitchenTicketRevertTimes(
  target: 'pending' | 'in_preparation' | 'ready',
): KitchenTicketTimes {
  return target === 'ready'
    ? { delivered_at: null, cancelled_at: null }
    : kitchenTicketStatusTimes(target);
}
