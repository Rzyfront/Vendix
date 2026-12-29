import { createHash } from 'crypto';

/**
 * Answer of the `auto_entries_overlap` card (odd/tasks/importador-universal.md
 * §6.5, §6.5.1 point 1.1; u3-11). One card asks two things of the same
 * periods, so its value has up to two parts, joined by `;`:
 *
 * - automatic entries: `exclude` (leave those periods out) or `import_anyway`;
 * - initial stock: `revert=<group>+<group>~<mark>` (load the historical entries
 *   whole and revert those initial loads) or `keep` (load everything).
 *
 * A `!` before the mark says that the balances do not match. Whatever may
 * count something twice, or leaves a difference, asks to type CARGAR.
 *
 * The mark sums up the figures the person saw ({@link stockMark}): the loads
 * of each group and the difference of each day. With other figures the answer
 * is another one, so the card asks again.
 *
 * The person may pick other groups than the ones the card proposes:
 * `revert=<groups>` without a mark. That does not answer the card: it asks for
 * its comparison, and the card comes back with those groups as one more option.
 *
 * Pure: shared by the target, the cards and the endpoint that answers them.
 */
export interface AutoEntriesChoice {
  autos: 'exclude' | 'import_anyway' | null;
  stock: { kind: 'keep' } | { kind: 'revert'; groups: string[]; differs: boolean; mark: string | null } | null;
}

/** Groups of a day per store go in the value: years of loads by hand fit. */
export const AUTO_ENTRIES_CHOICE_MAX = 60_000;

const GROUP_KEY = /^[rd]\d+s\d+$/;
const REVERT = /^revert=([^!~]+)(!?)(?:~([0-9a-f]{12}))?$/;

/** Short print of the figures an answer accepts. */
export const stockMark = (figures: unknown): string => createHash('sha256').update(JSON.stringify(figures)).digest('hex').slice(0, 12);

export function readAutoEntriesChoice(value: string | null | undefined): AutoEntriesChoice | null {
  if (!value) return null;
  const out: AutoEntriesChoice = { autos: null, stock: null };
  for (const part of value.split(';')) {
    if ((part === 'exclude' || part === 'import_anyway') && out.autos === null && out.stock === null) out.autos = part;
    else if (part === 'keep' && out.stock === null) out.stock = { kind: 'keep' };
    else if (part.startsWith('revert=') && out.stock === null) {
      const [, listed, differs, mark] = REVERT.exec(part) ?? [];
      const groups = listed?.split('+') ?? [];
      if (groups.length === 0 || new Set(groups).size !== groups.length || !groups.every((g) => GROUP_KEY.test(g))) return null;
      out.stock = { kind: 'revert', groups, differs: differs === '!', mark: mark ?? null };
    } else return null;
  }
  return out;
}

export function writeAutoEntriesChoice(choice: AutoEntriesChoice): string {
  const { autos, stock } = choice;
  const part = !stock
    ? null
    : stock.kind === 'keep'
      ? 'keep'
      : `revert=${[...stock.groups].sort().join('+')}${stock.differs ? '!' : ''}${stock.mark ? `~${stock.mark}` : ''}`;
  return [autos, part].filter((p) => p !== null).join(';');
}

/** Whether the answer asks to type CARGAR. Picking groups does not: it loads nothing until its figures are accepted. */
export function isTypedAutoEntriesChoice(value: string): boolean {
  const choice = readAutoEntriesChoice(value);
  if (!choice) return false;
  if (choice.stock?.kind === 'revert' && choice.stock.mark === null) return false;
  return choice.autos === 'import_anyway' || choice.stock?.kind === 'keep' || (choice.stock?.kind === 'revert' && choice.stock.differs);
}

/**
 * Whether `value` picks groups this card shows although it does not list them:
 * the same shape as one of its options, without a mark.
 */
export function isPickedInitialStock(value: string, options: readonly { value: string }[], details: unknown): boolean {
  const choice = readAutoEntriesChoice(value);
  if (choice?.stock?.kind !== 'revert' || choice.stock.mark !== null) return false;
  const listed = (details as { groups?: unknown } | null | undefined)?.groups;
  if (!Array.isArray(listed)) return false;
  const known = new Set(listed.map((g) => (g as { key?: unknown } | null)?.key));
  if (!choice.stock.groups.every((g) => known.has(g))) return false;
  return options.some((o) => {
    const offered = readAutoEntriesChoice(o.value);
    return offered !== null && offered.stock !== null && offered.autos === choice.autos;
  });
}

/** «Cargarlos otra vez» of `journal_repeated`: the mark says which entries, so with others the card asks again. */
const REPEATED_AGAIN = 'load_anyway:';
export const repeatedAgainValue = (mark: string): string => `${REPEATED_AGAIN}${mark}`;
export const isRepeatedAgain = (value: string): boolean => value.startsWith(REPEATED_AGAIN);
