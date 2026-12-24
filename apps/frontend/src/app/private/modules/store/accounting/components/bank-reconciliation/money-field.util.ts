/** Valor de un campo de dinero; `null` si quedó vacío. */
export function parseMoneyField(value: number | string | null): number | null {
  if (value === null || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}
