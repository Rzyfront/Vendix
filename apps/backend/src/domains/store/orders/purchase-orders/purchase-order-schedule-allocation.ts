/**
 * QUI-714 — reparto de un pago de OC entre las cuotas de su plan.
 *
 * Reglas (Rafael, 2026-12-01):
 *  - Las cuotas elegidas reciben primero lo pedido para cada una, hasta su
 *    saldo (un monto menor que el saldo es un abono parcial).
 *  - D2: lo que sobre pasa a la cuota siguiente a la última elegida, en orden
 *    del plan (#2, #3…).
 *  - D1: un pago sin cuotas elegidas va a las cuotas más antiguas primero.
 *    Si tras la última cuota del plan aún sobra dinero, también va a las
 *    pendientes más antiguas (es dinero sin cuota elegida).
 *  - Si después de saldar todas las cuotas aún sobra, queda sin asignar: el
 *    pago se acepta igual que hoy (la guarda de sobrepago es contra el total
 *    de la orden, no contra el calendario).
 *
 * Todo el cálculo va en centavos enteros: `numeric(12,2)` no se compara con
 * dobles (ver memoria «el guard resta dobles»).
 */

export interface ScheduleBalance {
  id: number;
  /** Monto de la cuota en pesos (numeric(12,2)). */
  amount: number;
  /** Lo ya abonado a la cuota en pesos. */
  paid_amount: number;
}

export interface ScheduleAllocation {
  payment_schedule_id: number;
  /** Monto aplicado en pesos, a 2 decimales. */
  amount: number;
}

export interface RequestedAllocation {
  payment_schedule_id: number;
  amount: number;
}

export const toCents = (value: number): number => Math.round(Number(value) * 100);
const fromCents = (cents: number): number => cents / 100;

/**
 * @param paymentAmount monto total del pago.
 * @param pending cuotas pendientes en el ORDEN DEL PLAN (fecha asc, id asc).
 *   Una cuota pagada no entra (saldo 0).
 * @param requested cuotas elegidas y cuánto pide cada una. Una cuota elegida
 *   que ya no está pendiente no recibe nada: su monto pasa como sobrante.
 *   (`registerPayment` rechaza antes con 409 una cuota pedida que ya no está
 *   pendiente; este caso solo queda como defensa del helper puro.)
 * @returns lo aplicado por cuota (solo cuotas con monto > 0), en orden del plan.
 */
export function allocatePaymentToSchedules(
  paymentAmount: number,
  pending: ScheduleBalance[],
  requested: RequestedAllocation[] = [],
): ScheduleAllocation[] {
  let left = toCents(paymentAmount);
  const balance = new Map<number, number>();
  for (const s of pending) {
    balance.set(s.id, Math.max(toCents(s.amount) - toCents(s.paid_amount), 0));
  }
  const applied = new Map<number, number>();
  const apply = (id: number, wanted: number) => {
    const take = Math.min(wanted, balance.get(id) ?? 0, left);
    if (take <= 0) return;
    balance.set(id, (balance.get(id) ?? 0) - take);
    applied.set(id, (applied.get(id) ?? 0) + take);
    left -= take;
  };

  const requestedById = new Map<number, number>();
  for (const r of requested) {
    requestedById.set(
      r.payment_schedule_id,
      (requestedById.get(r.payment_schedule_id) ?? 0) + toCents(r.amount),
    );
  }

  // 1. Cuotas elegidas, en orden del plan.
  let lastChosen = -1;
  pending.forEach((s, idx) => {
    const wanted = requestedById.get(s.id);
    if (wanted === undefined) return;
    lastChosen = idx;
    apply(s.id, wanted);
  });

  // 2. Sobrante (D2): las que siguen a la última elegida; luego (D1) las más
  //    antiguas. Sin elegidas, `lastChosen = -1` y arranca por la #1.
  const order = [
    ...pending.slice(lastChosen + 1),
    ...pending.slice(0, lastChosen + 1),
  ];
  for (const s of order) {
    if (left <= 0) break;
    apply(s.id, left);
  }

  return pending
    .filter((s) => (applied.get(s.id) ?? 0) > 0)
    .map((s) => ({
      payment_schedule_id: s.id,
      amount: fromCents(applied.get(s.id) ?? 0),
    }));
}
