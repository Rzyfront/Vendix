/**
 * QUI-714 — vista previa del reparto de un pago entre las cuotas del plan de
 * una OC. Espejo de `allocatePaymentToSchedules` del backend
 * (`purchase-order-schedule-allocation.ts`); el servidor es quien decide, esto
 * solo muestra al usuario qué va a pasar antes de guardar.
 *
 * Reglas (Rafael, 2026-12-01):
 *  - Las cuotas elegidas reciben primero lo pedido, hasta su saldo (menos que
 *    el saldo es un abono parcial).
 *  - D2: lo que sobre pasa a la cuota siguiente a la última elegida.
 *  - D1: sin cuotas elegidas, el pago va a las más antiguas primero; lo que
 *    sobre tras la última cuota también vuelve a las más antiguas.
 *
 * En centavos enteros: nada de comparar dobles.
 */

export interface PoScheduleBalance {
  id: number;
  /** Saldo pendiente de la cuota en pesos. */
  balance: number;
}

export interface PoScheduleAllocation {
  payment_schedule_id: number;
  amount: number;
}

const toCents = (value: number): number => Math.round(Number(value) * 100);

/**
 * Lo que el modal envía como `allocations`: las cuotas elegidas, en orden del
 * plan, cada una con su saldo hasta agotar el monto. El sobrante no se envía:
 * el backend lo reparte (D2).
 */
export function requestedAllocationsFor(
  amount: number,
  pendingInPlanOrder: PoScheduleBalance[],
  selectedIds: ReadonlySet<number>,
): PoScheduleAllocation[] {
  let left = toCents(amount);
  const out: PoScheduleAllocation[] = [];
  for (const s of pendingInPlanOrder) {
    if (!selectedIds.has(s.id) || left <= 0) continue;
    const take = Math.min(toCents(s.balance), left);
    if (take <= 0) continue;
    out.push({ payment_schedule_id: s.id, amount: take / 100 });
    left -= take;
  }
  return out;
}

/** Cuánto recibe cada cuota pendiente con este pago (id → pesos). */
export function previewScheduleAllocation(
  amount: number,
  pendingInPlanOrder: PoScheduleBalance[],
  requested: PoScheduleAllocation[],
): Map<number, number> {
  let left = toCents(amount);
  const balance = new Map(
    pendingInPlanOrder.map((s) => [s.id, Math.max(toCents(s.balance), 0)]),
  );
  const applied = new Map<number, number>();
  const apply = (id: number, wanted: number) => {
    const take = Math.min(wanted, balance.get(id) ?? 0, left);
    if (take <= 0) return;
    balance.set(id, (balance.get(id) ?? 0) - take);
    applied.set(id, (applied.get(id) ?? 0) + take);
    left -= take;
  };

  const wantedById = new Map(
    requested.map((r) => [r.payment_schedule_id, toCents(r.amount)]),
  );
  let lastChosen = -1;
  pendingInPlanOrder.forEach((s, idx) => {
    const wanted = wantedById.get(s.id);
    if (wanted === undefined) return;
    lastChosen = idx;
    apply(s.id, wanted);
  });
  const rest = [
    ...pendingInPlanOrder.slice(lastChosen + 1),
    ...pendingInPlanOrder.slice(0, lastChosen + 1),
  ];
  for (const s of rest) {
    if (left <= 0) break;
    apply(s.id, left);
  }

  const out = new Map<number, number>();
  for (const [id, cents] of applied) out.set(id, cents / 100);
  return out;
}

/** Un pago de la OC con lo que aplicó a cada cuota del plan. */
export interface PoPaymentWithAllocations {
  id: number;
  created_at?: string | null;
  schedule_allocations?: { payment_schedule_id: number; amount: number | string }[];
}

/**
 * QUI-714 — etiqueta de las cuotas que cubrió un pago, por su número en el
 * plan: «Cuota #1» cuando ESE pago dejó la cuota saldada (aunque antes hubiera
 * abonos) y «Abono a cuota #2» cuando aún le queda saldo después de él.
 *
 * Se decide con lo acumulado en la cuota hasta este pago inclusive (pagos en
 * el orden en que se registraron), no con lo que aplicó este pago solo.
 */
export function paymentScheduleLabel(
  payment: PoPaymentWithAllocations,
  allPayments: readonly PoPaymentWithAllocations[],
  planInOrder: readonly { id: number; amount: number | string }[],
): string {
  const own = payment.schedule_allocations ?? [];
  if (own.length === 0) return '';
  const chronological = [...allPayments].sort((a, b) => {
    const byDate = (a.created_at ?? '').localeCompare(b.created_at ?? '');
    return byDate !== 0 ? byDate : a.id - b.id;
  });
  const cut = chronological.findIndex((p) => p.id === payment.id);
  const upToThis = cut < 0 ? [payment] : chronological.slice(0, cut + 1);
  return own
    .map((a) => {
      const idx = planInOrder.findIndex((s) => s.id === a.payment_schedule_id);
      if (idx < 0) return null;
      let paidCents = 0;
      for (const p of upToThis) {
        for (const x of p.schedule_allocations ?? []) {
          if (x.payment_schedule_id === a.payment_schedule_id) {
            paidCents += toCents(Number(x.amount));
          }
        }
      }
      const settled = paidCents >= toCents(Number(planInOrder[idx].amount));
      return settled ? `Cuota #${idx + 1}` : `Abono a cuota #${idx + 1}`;
    })
    .filter((label): label is string => !!label)
    .join(' · ');
}
