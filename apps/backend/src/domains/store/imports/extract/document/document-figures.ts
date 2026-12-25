import { cellText, parseNumberCell } from '../../normalize/value-parsers';

/** Figures as a document prints them, and when two of them are the same. */

// ─── Figures ────────────────────────────────────────────────────────────────

/** «$ 1.250.000», «1.250.000 COP», «(5.000)» → the number; `null` when it is not one. */
export function documentAmount(text: string | null | undefined): number | null {
  const clean = cellText(text).replace(/\b(?:pesos|m\s*\/?\s*cte)\b\.?/gi, '').trim();
  return clean ? parseNumberCell(clean) : null;
}

/**
 * {@link documentAmount} of a printed total, which is only compared:
 * «1.250.000.-» and «1'250.000» too. In a line the load does not read them,
 * so there they keep their doubt.
 */
export function printedAmount(text: string | null | undefined): number | null {
  const clean = cellText(text)
    .replace(/(\d)\s*[.,]\s?-{1,2}(?=[^\d]*$)/, '$1')
    .replace(/(?<![\d.,])\d{1,3}(?:[.,]\d{3})*['’´`]\d{3}(?:['’´`.,]\d{3})*(?!\d)/, (whole) => whole.replace(/\D/g, ''));
  return documentAmount(clean);
}

/** «1.250.000», «45,5»: as a Colombian document prints it, whatever the locale data of the server. */
export function documentFigure(value: number): string {
  const [whole, decimals = ''] = Math.abs(value).toFixed(2).split('.');
  const cents = decimals.replace(/0+$/, '');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const sign = value < 0 && Number(`${whole}.${decimals}`) !== 0 ? '-' : '';
  return `${sign}${grouped}${cents ? `,${cents}` : ''}`;
}

export const round = (value: number): number => Math.round(value * 100) / 100;

/** A difference the rounding of the document explains: up to $1, less on small totals. */
export const tolerance = (total: number): number => Math.min(1, Math.max(0.01, Math.abs(total) * 0.001));

export const near = (a: number, b: number): boolean => Math.abs(a - b) <= tolerance(b) + 1e-6;
