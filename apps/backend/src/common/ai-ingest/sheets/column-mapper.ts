import { normalizeLabel } from './sheet-parser.service';
import type { ExtractionSchema } from '../extraction/ai-extraction.service';

/** header label (as in `SheetTable.headers`) → profile field. */
export type ColumnMapping<TField extends string> = Map<string, TField>;

/**
 * `normalizeLabel` plus initials joined: "C.C." → "c c" → "cc", "N.I.T" →
 * "nit". Runs of two or more one-letter words are glued; the rest stays.
 */
export function headerKey(value: string): string {
  return normalizeLabel(value).replace(
    /\b[a-z](?: [a-z]\b)+/g,
    (run) => run.replace(/ /g, ''),
  );
}

/** They join the words of a title and say nothing: «Código del producto» is «Código producto». */
const CONNECTORS = /\b(de|del|la|el|los|las|y)\b/g;

/** {@link headerKey} without connectors: how two titles are compared, always. */
export function titleKey(value: string): string {
  const key = headerKey(value);
  return key.replace(CONNECTORS, ' ').replace(/ +/g, ' ').trim() || key;
}

/**
 * Whether a header may take a field, whatever it says. `'last'`: only when no
 * other header of the table does («Precio mayorista» next to «Precio detal»).
 * `'whole'`: all of it names that field, so it is of no other one named by some
 * of its words («Ciudad del cliente» is a city, never the «cliente»).
 */
export type TakesField<TField extends string> = (header: string, field: TField) => boolean | 'last' | 'whole';

/** Under every sure match, exact or not. */
const LAST = 10_000;

/** «precio compra» says more than «precio»: the same words, and others. */
const saysMore = (long: string, short: string): boolean => long !== short && ` ${long} `.includes(` ${short} `);

/**
 * Deterministic header → field mapping from a synonym dictionary. It looks at
 * the whole table, never at the order of its columns:
 * - Priority: an exact label beats a whole-word match inside a longer one, a
 *   longer synonym beats a shorter one, and a doubtful header goes last, only
 *   for the field it is doubtful of.
 * - Exclusion: each header and each field is used once, and a header that names
 *   a field whole is not of another one named by some of those same words:
 *   «Precio compra» is a cost or nothing, never the sale price by its «precio».
 */
export function mapColumnsBySynonyms<TField extends string>(
  headers: readonly string[],
  synonyms: Record<TField, string[]>,
  takes: TakesField<TField> = () => true,
): ColumnMapping<TField> {
  const candidates: { header: string; field: TField; score: number }[] = [];
  for (const header of headers) {
    const label = titleKey(header);
    if (!label) continue;
    const padded = ` ${label} `;
    const named: { field: TField; key: string }[] = [];
    for (const field of Object.keys(synonyms) as TField[]) {
      let best = '';
      for (const synonym of synonyms[field]) {
        const key = titleKey(synonym);
        if (key.length > best.length && padded.includes(` ${key} `)) best = key;
      }
      if (best) named.push({ field, key: best });
    }
    const own = named
      .filter(({ field, key }) => !named.some((other) => other.field !== field && saysMore(other.key, key)))
      .flatMap(({ field, key }) => {
        const taken = takes(header, field);
        const score = (label === key || taken === 'whole' ? 1000 : 100) + key.length;
        return taken ? [{ header, field, whole: taken === 'whole', last: taken === 'last', score: taken === 'last' ? score - LAST : score }] : [];
      });
    // «Precio con IVA» is a price somebody has to confirm, or nothing: never the tax of the product.
    const whole = own.filter((c) => c.whole);
    candidates.push(...(whole.length ? whole : own.some((c) => c.last) ? own.filter((c) => c.last) : own));
  }
  candidates.sort((a, b) => b.score - a.score);

  const mapping: ColumnMapping<TField> = new Map();
  const usedFields = new Set<TField>();
  for (const c of candidates) {
    if (mapping.has(c.header) || usedFields.has(c.field)) continue;
    mapping.set(c.header, c.field);
    usedFields.add(c.field);
  }
  return mapping;
}

/**
 * Headers no synonym took that carry data in the sample rows: worth showing
 * to the AI mapping call (an empty or unnamed-and-empty column is not).
 */
export function unmappedHeadersWithData<TField extends string>(
  headers: readonly string[],
  mapping: ColumnMapping<TField>,
  sample: readonly Record<string, string>[],
): string[] {
  return headers.filter(
    (h) => !mapping.has(h) && sample.some((row) => (row[h] ?? '').trim() !== ''),
  );
}

/** Required groups (alternatives) that no mapped column covers. */
export function missingRequiredGroups<TField extends string>(
  mapping: ColumnMapping<TField>,
  required: TField[][],
): TField[][] {
  const mapped = new Set(mapping.values());
  return required.filter((group) => !group.some((f) => mapped.has(f)));
}

/**
 * Adds the AI answer to a synonym mapping: only headers still unmapped and
 * fields still free are taken, and unknown headers or fields are ignored.
 */
export function mergeAiColumnMapping<TField extends string>(
  base: ColumnMapping<TField>,
  headers: readonly string[],
  fields: readonly TField[],
  answer: { columns?: { column?: unknown; field?: unknown }[] },
): ColumnMapping<TField> {
  const merged: ColumnMapping<TField> = new Map(base);
  const used = new Set(merged.values());
  const byLabel = new Map(headers.map((h) => [normalizeLabel(h), h]));
  for (const entry of answer.columns ?? []) {
    const header =
      typeof entry.column === 'string'
        ? (headers.includes(entry.column)
            ? entry.column
            : byLabel.get(normalizeLabel(entry.column)))
        : undefined;
    const field = entry.field as TField;
    if (!header || !fields.includes(field) || merged.has(header) || used.has(field)) {
      continue;
    }
    merged.set(header, field);
    used.add(field);
  }
  return merged;
}

/** Schema of the single "map these columns" call. */
export function columnMappingSchema(fields: readonly string[]): ExtractionSchema {
  return {
    name: 'column_mapping',
    schema: {
      type: 'object',
      required: ['columns'],
      properties: {
        columns: {
          type: 'array',
          items: {
            type: 'object',
            required: ['column', 'field'],
            properties: {
              column: { type: 'string' },
              field: { type: 'string', enum: [...fields, 'ignore'] },
            },
          },
        },
        warnings: { type: 'array', items: { type: 'string' } },
      },
    },
  };
}

/** Row values of the mapped fields only. */
export function applyColumnMapping<TField extends string>(
  row: Record<string, string>,
  mapping: ColumnMapping<TField>,
): Partial<Record<TField, string>> {
  const out: Partial<Record<TField, string>> = {};
  for (const [header, field] of mapping) {
    const value = row[header];
    if (value) out[field] = value;
  }
  return out;
}
