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

/** Words of a search, without accents or case: «Cuota  proveedor» → [«cuota», «proveedor»]. */
export function searchTokens(term: string | null | undefined): string[] {
  return normalizeText(term).split(/\s+/).filter(Boolean);
}

/**
 * Splits `text` around every accent-insensitive occurrence of any word of
 * `term`, so each word is highlighted apart. Overlapping matches merge.
 */
export function highlightTokenParts(text: string, term: string): HighlightPart[] {
  const tokens = searchTokens(term);
  if (!text || !tokens.length) return [{ text: text ?? '', hit: false }];
  const folded = Array.from(text)
    .map((ch) => normalizeText(ch) || ch.toLowerCase())
    .join('');
  if (folded.length !== text.length) return [{ text, hit: false }];
  const ranges: Array<[number, number]> = [];
  for (const token of tokens) {
    let index = folded.indexOf(token);
    while (index !== -1) {
      ranges.push([index, index + token.length]);
      index = folded.indexOf(token, index + token.length);
    }
  }
  if (!ranges.length) return [{ text, hit: false }];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parts.push({ text: text.slice(cursor, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return parts;
}
