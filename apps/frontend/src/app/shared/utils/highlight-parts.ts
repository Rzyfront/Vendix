/**
 * Accent-insensitive text search helpers shared by the finder screens
 * (chart of accounts, account mappings, notification flows). Pure functions.
 */

/** Lowercase without accents, so «nomina» finds «Nómina». */
export function normalizeText(value: string | null | undefined): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

export interface HighlightPart {
  text: string;
  hit: boolean;
}

/** Splits `text` around every accent-insensitive occurrence of `term`. */
export function highlightParts(text: string, term: string): HighlightPart[] {
  const needle = normalizeText(term);
  if (!text || !needle) return [{ text: text ?? '', hit: false }];
  // NFD can change the string length (accents become separate code points), so
  // match on a per-character normalized copy that keeps the original indexes.
  const folded = Array.from(text)
    .map((ch) => normalizeText(ch) || ch.toLowerCase())
    .join('');
  if (folded.length !== text.length) return [{ text, hit: false }];
  const parts: HighlightPart[] = [];
  let cursor = 0;
  let index = folded.indexOf(needle);
  while (index !== -1) {
    if (index > cursor) parts.push({ text: text.slice(cursor, index), hit: false });
    parts.push({ text: text.slice(index, index + needle.length), hit: true });
    cursor = index + needle.length;
    index = folded.indexOf(needle, cursor);
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return parts;
}
