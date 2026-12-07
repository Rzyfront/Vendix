/** Identifiers read from one imported file (the API accepts at most 5000). */
export const IMPORT_IDENTIFIERS_MAX = 5000;

/** Header words that name an identifier column (accents and case ignored). */
const IDENTIFIER_HEADERS = /^(correo|e-?mail|mail|documento|cedula|cc|nit|identificacion|dni|celular|telefono|movil|whatsapp|phone|document)\b/;

function normalizeHeader(cell: unknown): string {
  return String(cell ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Columns to read: when the first row has recognizable headers (correo,
 * documento, celular…) only those columns count and the header row is
 * skipped; otherwise every cell is a candidate (`null`).
 */
function identifierColumns(rows: unknown[][]): number[] | null {
  const header = rows[0] ?? [];
  const columns = header
    .map((cell, index) => (IDENTIFIER_HEADERS.test(normalizeHeader(cell)) ? index : -1))
    .filter((index) => index >= 0);
  return columns.length ? columns : null;
}

/**
 * Customer identifiers in the cells of an imported sheet: emails, document
 * numbers or phones. With identifier headers only those columns are read, so
 * addresses, dates or amounts in other columns never become identifiers.
 * Without headers a cell counts when it has an `@` or at least 5 digits.
 * Repeated values are read once, in file order.
 */
export function identifiersFromRows(rows: unknown[][]): string[] {
  const columns = identifierColumns(rows);
  const body = columns ? rows.slice(1) : rows;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const row of body) {
    const cells = columns ? columns.map((index) => row?.[index]) : (row ?? []);
    for (const cell of cells) {
      if (cell === null || cell === undefined) continue;
      const value = String(cell).trim();
      if (!value) continue;
      const looksLikeId = value.includes('@') || value.replace(/[^0-9]/g, '').length >= 5;
      if (!looksLikeId) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(value);
    }
  }
  return result;
}

/** Plain-text files: one identifier per line, or separated by `,` `;` or tabs. */
export function rowsFromText(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .map((line) => line.split(/[,;\t]/));
}

/** Default name of the manual copy that freezes a segment. */
export function frozenSegmentName(name: string, today: Date): string {
  const day = String(today.getDate()).padStart(2, '0');
  const month = String(today.getMonth() + 1).padStart(2, '0');
  return `${name} · ${day}/${month}/${today.getFullYear()}`.slice(0, 120);
}
