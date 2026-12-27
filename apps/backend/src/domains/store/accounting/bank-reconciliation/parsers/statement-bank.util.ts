import { normalizeText } from './statement-table.util';

/**
 * QUI-1330 — bancos de la primera versión. `tested`: su lectura se comprobó
 * con un extracto real; los demás se leen por el nombre de las columnas.
 */
export interface StatementBank {
  code: string;
  name: string;
  tested: boolean;
}

/** El orden importa: DaviPlata nombra a Davivienda, y Nequi a Bancolombia. */
const BANKS: Array<StatementBank & { pattern: RegExp }> = [
  { code: 'nequi', name: 'Nequi', tested: true, pattern: /\bnequi\b/ },
  {
    code: 'daviplata',
    name: 'DaviPlata',
    tested: false,
    pattern: /\bdaviplata\b/,
  },
  {
    code: 'davivienda',
    name: 'Davivienda',
    tested: false,
    pattern: /\bdavivienda\b/,
  },
  {
    code: 'bancolombia',
    name: 'Bancolombia',
    tested: false,
    pattern: /\bbancolombia\b/,
  },
  { code: 'bbva', name: 'BBVA', tested: false, pattern: /\bbbva\b/ },
  {
    code: 'banco_bogota',
    name: 'Banco de Bogotá',
    tested: false,
    pattern: /\bbanco de bogota\b/,
  },
];

export function findBank(text: string): StatementBank | null {
  const normalized = normalizeText(text);
  const found = BANKS.find((bank) => bank.pattern.test(normalized));
  if (!found) return null;
  const { code, name, tested } = found;
  return { code, name, tested };
}

/** Compara por los últimos dígitos: el extracto puede tapar los primeros. */
export function compareAccountNumbers(
  printed: string | undefined,
  registered: string,
): 'match' | 'mismatch' | 'unknown' {
  const tail = (value: string) =>
    /(\d+)$/.exec(value.replace(/[\s.-]/g, ''))?.[1] ?? '';
  const left = tail(printed ?? '');
  const right = tail(registered);
  if (left.length < 4 || right.length < 4) return 'unknown';
  const same = (a: string, b: string) => a.endsWith(b) || b.endsWith(a);
  // Uno puede traer los ceros de adelante y el otro no.
  const short = (value: string) => value.replace(/^0+(?=\d{4})/, '');
  return same(left, right) || same(short(left), short(right))
    ? 'match'
    : 'mismatch';
}
