/**
 * QUI-1376 — recaudo combinado de una parada: parte en efectivo, parte en
 * transferencia o tarjeta. Se guarda en `payment_breakdown` y la parada queda
 * con `payment_method = 'mixed'`. Con un solo medio no hay desglose.
 */
export const STOP_PAYMENT_METHODS = ['cash', 'transfer', 'card'] as const;
export type StopPaymentMethod = (typeof STOP_PAYMENT_METHODS)[number];
export type StopPaymentBreakdown = Partial<Record<StopPaymentMethod, number>>;

export const MIXED_PAYMENT_METHOD = 'mixed';

export interface StopPaymentLine {
  method: string;
  amount: number;
}

/** Positive amounts of a breakdown, always cash first. */
export function breakdownLines(breakdown: unknown): StopPaymentLine[] {
  if (typeof breakdown !== 'object' || breakdown === null) return [];
  const values = breakdown as Record<string, unknown>;
  return STOP_PAYMENT_METHODS.map((method) => ({
    method,
    amount: Number(values[method] ?? 0),
  })).filter((line) => line.amount > 0);
}

/**
 * What a stop collected, per method. `payment_method` null stays null: the
 * caller decides what it means.
 */
export function stopPaymentLines(stop: {
  payment_method?: string | null;
  collected_amount?: unknown;
  payment_breakdown?: unknown;
}): Array<{ method: string | null; amount: number }> {
  const lines = breakdownLines(stop.payment_breakdown);
  if (lines.length > 0) return lines;
  const amount = Number(stop.collected_amount ?? 0);
  return amount > 0 ? [{ method: stop.payment_method ?? null, amount }] : [];
}
