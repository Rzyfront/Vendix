/** Condiciones de pago que se ofrecen en la compra; viaja la etiqueta. */
export const PAYMENT_TERM_LABELS = {
  immediate: 'Pago Inmediato',
  net_15: '15 Días',
  net_30: '30 Días',
  net_60: '60 Días',
  net_90: '90 Días',
  custom: 'Personalizado',
} as const;

const CREDIT_DAYS: Record<string, number> = {
  [PAYMENT_TERM_LABELS.net_15]: 15,
  [PAYMENT_TERM_LABELS.net_30]: 30,
  [PAYMENT_TERM_LABELS.net_60]: 60,
  [PAYMENT_TERM_LABELS.net_90]: 90,
};

/**
 * Vencimiento (`YYYY-MM-DD`) de una compra a N días, contados desde la fecha de
 * la compra y nunca antes de hoy. `null` si las condiciones no fijan un plazo
 * (sin definir, pago inmediato o texto libre).
 */
export function creditDueDate(
  terms: string | null | undefined,
  orderDate: string,
  today: string,
): string | null {
  const days = CREDIT_DAYS[terms ?? ''];
  if (!days) return null;
  const [year, month, day] = orderDate.split('-').map(Number);
  const due = new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
  return due < today ? today : due;
}
