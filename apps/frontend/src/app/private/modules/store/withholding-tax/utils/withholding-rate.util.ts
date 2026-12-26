import type { WithholdingConcept } from '../interfaces/withholding.interface';

const RATE_FORMAT = new Intl.NumberFormat('es-CO', {
  minimumFractionDigits: 0,
  maximumFractionDigits: 3,
});

/**
 * Formats a stored rate (fraction, 0-1) as a percentage keeping up to three
 * decimals so ReteICA rates such as 0,414 % are not truncated to 0,4 %.
 */
export function formatRatePercent(rate: number | string | null | undefined): string {
  const pct = Number(((Number(rate) || 0) * 100).toFixed(3));
  return `${RATE_FORMAT.format(pct)}%`;
}

/**
 * QUI-1208 — el concepto sigue un valor oficial que hoy no rige (p. ej. se
 * retiró por error): el motor usa su tarifa propia, que puede ser una copia de
 * la retirada.
 */
export function followsLapsedOfficial(
  concept: Pick<WithholdingConcept, 'is_active' | 'official_code' | 'official'>,
): boolean {
  return concept.is_active && !!concept.official_code && !concept.official;
}
