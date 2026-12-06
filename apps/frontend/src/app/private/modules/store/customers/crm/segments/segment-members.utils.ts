/** Identifiers read from one imported file (the API accepts at most 5000). */
export const IMPORT_IDENTIFIERS_MAX = 5000;

/**
 * Customer identifiers in the cells of an imported sheet: emails, document
 * numbers or phones. Headers and other text ("Correo", "Nombre") are skipped:
 * a cell counts when it has an `@` or at least 5 digits. Repeated values are
 * read once, in file order.
 */
export function identifiersFromRows(rows: unknown[][]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const row of rows) {
    for (const cell of row ?? []) {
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
