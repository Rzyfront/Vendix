import { normalizeText } from '../../../../../shared/utils/highlight-parts';
import type { SettingEntry } from './settings-catalog';

const STOP_WORDS = new Set(['a', 'al', 'de', 'del', 'el', 'en', 'la', 'las', 'lo', 'los', 'mi', 'para', 'por', 'y']);

const words = (text: string): string[] => normalizeText(text).split(/[^a-z0-9]+/).filter(Boolean);

/** Light plural folding, so «propinas» finds «propina» and «roles» finds «rol». */
const stem = (word: string): string => (word.length > 3 ? word.replace(/(?<=[^aeiou])es$|s$/, '') : word);

interface Weighted {
  readonly weight: number;
  readonly words: readonly string[];
}

function fieldsOf(entry: SettingEntry): Weighted[] {
  return [
    { weight: 4, words: words(entry.name) },
    { weight: 3, words: words(`${entry.group.label} ${entry.keywords ?? ''}`) },
    { weight: 2, words: words((entry.group.former ?? []).join(' ')) },
    { weight: 1, words: words(`${entry.hint} ${entry.sectionLabel}`) },
  ];
}

/**
 * Settings that match every word of `query`, best first. Ignores accents, case
 * and plurals; a word matches from its beginning, so «iva» does not find
 * «archiva». Looks in the name, keywords, old names and places, hint and section.
 */
export function searchSettings(entries: readonly SettingEntry[], query: string): SettingEntry[] {
  const typed = words(query);
  const meaningful = typed.filter((word) => !STOP_WORDS.has(word));
  const tokens = (meaningful.length ? meaningful : typed).map(stem);
  if (!tokens.length) return [];

  const scored: { entry: SettingEntry; score: number }[] = [];
  for (const entry of entries) {
    const fields = fieldsOf(entry);
    let score = 0;
    const matchesAll = tokens.every((token) => {
      const hit = fields.find((field) => field.words.some((word) => word.startsWith(token)));
      score += hit?.weight ?? 0;
      return !!hit;
    });
    if (matchesAll) scored.push({ entry, score });
  }
  return scored.sort((a, b) => b.score - a.score).map(({ entry }) => entry);
}
