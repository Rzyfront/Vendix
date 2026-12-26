/**
 * Answer of the `auto_entries_overlap` card (odd/tasks/importador-universal.md
 * §6.5, §6.5.1 point 1.1; u3-11). One card asks two things of the same
 * periods, so its value has up to two parts, joined by `;`:
 *
 * - automatic entries: `exclude` (leave those periods out) or `import_anyway`;
 * - initial stock: `revert=<group>+<group>` (load the historical entries whole
 *   and revert those initial loads) or `keep` (load everything).
 *
 * A trailing `!` on `revert` says that the balances do not match. Whatever may
 * count something twice, or leaves a difference, asks to type CARGAR. The
 * person may pick other groups than the ones the card proposes: that answer is
 * not one of its options, so it is checked against `details.groups`.
 *
 * Pure: shared by the target, the cards and the endpoint that answers them.
 */
export interface AutoEntriesChoice {
  autos: 'exclude' | 'import_anyway' | null;
  stock: { kind: 'keep' } | { kind: 'revert'; groups: string[]; differs: boolean } | null;
}

const GROUP_KEY = /^[rd]\d+s\d+$/;

export function readAutoEntriesChoice(value: string | null | undefined): AutoEntriesChoice | null {
  if (!value) return null;
  const out: AutoEntriesChoice = { autos: null, stock: null };
  for (const part of value.split(';')) {
    if ((part === 'exclude' || part === 'import_anyway') && out.autos === null && out.stock === null) out.autos = part;
    else if (part === 'keep' && out.stock === null) out.stock = { kind: 'keep' };
    else if (part.startsWith('revert=') && out.stock === null) {
      const differs = part.endsWith('!');
      const groups = part.slice('revert='.length, differs ? -1 : undefined).split('+');
      if (groups.length === 0 || new Set(groups).size !== groups.length || !groups.every((g) => GROUP_KEY.test(g))) return null;
      out.stock = { kind: 'revert', groups, differs };
    } else return null;
  }
  return out;
}

export function writeAutoEntriesChoice(choice: AutoEntriesChoice): string {
  const { autos, stock } = choice;
  const part = !stock ? null : stock.kind === 'keep' ? 'keep' : `revert=${[...stock.groups].sort().join('+')}${stock.differs ? '!' : ''}`;
  return [autos, part].filter((p) => p !== null).join(';');
}

/** Whether the answer asks to type CARGAR. */
export function isTypedAutoEntriesChoice(value: string): boolean {
  const choice = readAutoEntriesChoice(value);
  if (!choice) return false;
  return choice.autos === 'import_anyway' || choice.stock?.kind === 'keep' || (choice.stock?.kind === 'revert' && choice.stock.differs);
}

/**
 * Whether `value` is a choice of groups this card admits although it does not
 * list it: the same shape as one of its options, with groups the card shows.
 * Its comparison is not the one the card gives, so it is always typed (`!`).
 */
export function isPickedInitialStock(value: string, options: readonly { value: string }[], details: unknown): boolean {
  const choice = readAutoEntriesChoice(value);
  if (choice?.stock?.kind !== 'revert' || !choice.stock.differs) return false;
  const listed = (details as { groups?: unknown } | null | undefined)?.groups;
  if (!Array.isArray(listed)) return false;
  const known = new Set(listed.map((g) => (g as { key?: unknown } | null)?.key));
  if (!choice.stock.groups.every((g) => known.has(g))) return false;
  return options.some((o) => {
    const offered = readAutoEntriesChoice(o.value);
    return offered !== null && offered.stock !== null && offered.autos === choice.autos;
  });
}
