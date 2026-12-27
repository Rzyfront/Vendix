import { Prisma } from '@prisma/client';

/**
 * Chain of reversals of one accounting entry (odd/tasks/importador-universal.md
 * §6.5.1 point 1.5, §6.6 step 2). `voidEntryWithReversal` voids an entry and
 * books its opposite with `reversal_of_entry_id`; reversing that reversal
 * brings the effect of the original back. So the original is not the live
 * state: the LAST entry of the chain is.
 *
 *   original (live) → reversal (gone) → reversal of the reversal (live) → …
 *
 * Shared by the accounting undo of the importer (u3-02, u3-11) and by the
 * double-count check of the opening portfolio (u3-12): one rule, one place.
 */

/** What the chain needs of an entry. */
export interface EntryChainLink {
  id: number;
  status: string;
  /** Entry this one reverses; `null` for an original. */
  reversal_of_entry_id: number | null;
}

/**
 * - `live`: the effect of the original counts; `last` is the entry to void to
 *   take it out.
 * - `reverted`: it does not count; `last` is the reversal that took it out and
 *   the entry to void to bring it back.
 * - `broken`: nobody can tell (voided without a reversal, or `last` is not
 *   posted). Never write over it.
 */
export type EntryChainKind = 'live' | 'reverted' | 'broken';

export interface EntryChainState {
  kind: EntryChainKind;
  original_id: number;
  last_id: number;
  last_status: string;
  /** Reversals after the original: 0 = never reversed. */
  reversals: number;
}

/**
 * State of `original` from its chain. `links` may carry entries of other
 * chains. Pure: no reads, no clock.
 *
 * An entry with two reversals (data older than the row lock of the undo) goes
 * by the first one, the rule the undo already had.
 */
export function entryReversalChain(
  original: Pick<EntryChainLink, 'id' | 'status'>,
  links: readonly EntryChainLink[],
): EntryChainState {
  const next = new Map<number, EntryChainLink>();
  for (const link of [...links].sort((a, b) => a.id - b.id)) {
    if (link.reversal_of_entry_id === null || next.has(link.reversal_of_entry_id)) continue;
    next.set(link.reversal_of_entry_id, link);
  }
  let last: Pick<EntryChainLink, 'id' | 'status'> = original;
  let reversals = 0;
  const seen = new Set<number>([original.id]);
  // Only a voided entry hands its place over to its reversal.
  while (last.status === 'voided') {
    const following = next.get(last.id);
    if (!following || seen.has(following.id)) break;
    seen.add(following.id);
    last = following;
    reversals += 1;
  }
  const state = { original_id: original.id, last_id: last.id, last_status: last.status, reversals };
  if (last.status !== 'posted') return { kind: 'broken', ...state };
  return { kind: reversals % 2 === 0 ? 'live' : 'reverted', ...state };
}

/** Ids per read of {@link readEntryChains}. */
const CHAIN_READ_CHUNK = 1000;

/**
 * State of many entries of one organization, one read per generation (almost
 * always one or two). An id that is not in the organization has no state.
 */
export async function readEntryChains(
  tx: Pick<Prisma.TransactionClient, 'accounting_entries'>,
  scope: { organization_id: number; accounting_entity_id: number },
  entry_ids: readonly number[],
): Promise<Map<number, EntryChainState>> {
  const select = { id: true, status: true, reversal_of_entry_id: true } as const;
  const originals: EntryChainLink[] = [];
  const ids = [...new Set(entry_ids)];
  for (let at = 0; at < ids.length; at += CHAIN_READ_CHUNK) {
    originals.push(
      ...(await tx.accounting_entries.findMany({
        where: { ...scope, id: { in: ids.slice(at, at + CHAIN_READ_CHUNK) } },
        select,
      })),
    );
  }
  const links: EntryChainLink[] = [];
  const seen = new Set(originals.map((o) => o.id));
  let pending = originals.filter((o) => o.status === 'voided').map((o) => o.id);
  while (pending.length > 0) {
    const found: EntryChainLink[] = [];
    for (let at = 0; at < pending.length; at += CHAIN_READ_CHUNK) {
      found.push(
        ...(await tx.accounting_entries.findMany({
          where: {
            ...scope,
            source_type: 'reversal',
            reversal_of_entry_id: { in: pending.slice(at, at + CHAIN_READ_CHUNK) },
          },
          select,
        })),
      );
    }
    const fresh = found.filter((f) => !seen.has(f.id));
    fresh.forEach((f) => seen.add(f.id));
    links.push(...fresh);
    pending = fresh.filter((f) => f.status === 'voided').map((f) => f.id);
  }
  return new Map(originals.map((o) => [o.id, entryReversalChain(o, links)]));
}
