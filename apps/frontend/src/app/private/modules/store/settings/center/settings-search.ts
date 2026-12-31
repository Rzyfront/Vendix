import { normalizeText } from '../../../../../shared/utils/highlight-parts';
import type { SettingEntry } from './settings-catalog';

const STOP_WORDS = new Set([
  'a', 'al', 'con', 'de', 'del', 'el', 'en', 'la', 'las', 'lo', 'los', 'mi', 'para', 'por', 'se', 'un', 'una', 'y',
  // What a switch does, not what it is about: «permitir sobreventa» is «sobreventa».
  'activar', 'configuracion', 'configurar', 'exigir', 'habilitar', 'incluir', 'mostrar', 'permitir', 'registrar', 'requerir',
  // What the person wants to do with it: «cambiar logo» is «logo».
  'agregar', 'anadir', 'borrar', 'cambiar', 'crear', 'editar', 'eliminar', 'modificar', 'poner', 'quitar', 'subir',
]);

/** Above any sum of word weights: the setting called exactly that goes first. */
const EXACT_NAME = 1000;
const EXACT_LABEL = 500;
/** Breaks ties: «whatsapp» is «WhatsApp y redes» before «Enviar al cliente a WhatsApp al terminar». */
const NAME_START = 0.5;

const words = (text: string): string[] => normalizeText(text).split(/[^a-z0-9]+/).filter(Boolean);

/** Light plural folding, so «propinas» finds «propina» and «roles» finds «rol». */
const stem = (word: string): string => (word.length > 3 ? word.replace(/(?<=[^aeiou])es$|s$/, '') : word);

/** The words that say what is being looked for; all of them when none does. */
function termsOf(text: string): string[] {
  const all = words(text);
  const meaningful = all.filter((word) => !STOP_WORDS.has(word));
  return (meaningful.length ? meaningful : all).map(stem);
}

interface Weighted {
  readonly weight: number;
  readonly words: readonly string[];
}

function fieldsOf(entry: SettingEntry): Weighted[] {
  return [
    { weight: 4, words: words(entry.name) },
    { weight: 3, words: words([entry.group.label, entry.keywords, ...(entry.labels ?? [])].join(' ')) },
    { weight: 2, words: words((entry.group.former ?? []).join(' ')) },
    { weight: 1, words: words(`${entry.hint} ${entry.sectionLabel}`) },
  ];
}

/** Every word, verb included: «email» is not the label «Requerir Email». */
const wholeText = (text: string): string => words(text).map(stem).join(' ');

function nameBonus(entry: SettingEntry, query: string, tokens: readonly string[]): number {
  const typed = tokens.join(' ');
  const name = termsOf(entry.name).join(' ');
  if (name === typed) return EXACT_NAME;
  if (entry.labels?.some((label) => wholeText(label) === wholeText(query))) return EXACT_LABEL;
  return name.startsWith(typed) ? NAME_START : 0;
}

/**
 * Settings that match every word of `query`, best first. Ignores accents, case
 * and plurals; a word matches from its beginning, so «iva» does not find
 * «archiva». Looks in the name, keywords, the labels of today's screens, old names
 * and places, hint and section.
 */
export function searchSettings(entries: readonly SettingEntry[], query: string): SettingEntry[] {
  const tokens = termsOf(query);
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
    if (matchesAll) scored.push({ entry, score: score + nameBonus(entry, query, tokens) });
  }
  return scored.sort((a, b) => b.score - a.score).map(({ entry }) => entry);
}
