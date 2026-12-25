/**
 * Normaliza un filtro multi-valor: params repetidos (`?state=a&state=b`) llegan
 * como array, el frontend serializa con coma (`?state=a,b`) y el valor único
 * es un string. Réplica local de `normalizeMultiValue` de order-query.dto.ts
 * (allí no es exportable). undefined/vacío -> undefined.
 */
export function normalizeMultiValue({
  value,
}: {
  value: unknown;
}): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    const parts = value
      .flatMap((v) => String(v).split(','))
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
    return parts.length > 0 ? parts : undefined;
  }
  if (typeof value !== 'string') return [String(value)];
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : undefined;
}

/** Igual que {@link normalizeMultiValue} pero convierte cada elemento a entero. */
export function normalizeIntMultiValue({
  value,
}: {
  value: unknown;
}): number[] | undefined {
  const parts = normalizeMultiValue({ value });
  if (!parts) return undefined;
  // NaN se conserva a propósito: @IsInt({each}) lo rechaza con 400.
  return parts.map((part) => Number(part));
}
