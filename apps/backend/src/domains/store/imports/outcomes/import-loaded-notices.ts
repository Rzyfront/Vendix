import { TAX_NOT_APPROVED } from '../adapters/products-tax-change';
import type { ImportRowChoice, ImportRowOutcome } from '../contracts/imports-contract';

/**
 * Notices of rows that did load and still leave something to do: a NIT another
 * supplier took during the load (the one «Revisar» showed is already known),
 * a tax only its approver may change, and a booking its station left pending.
 * The count and the download read this
 * one list, so the screen never offers a file without them, nor hides one.
 */
export const TAX_NOTICE = { code: TAX_NOT_APPROVED.code } as const;
export const LOADED_NOTICES = [{ code: 'tax_id_other_supplier', stage: 'apply' }, { code: 'booking_pending', stage: 'apply' }, TAX_NOTICE] as const;

/** Results of a row that is in the store because of this load. */
export const LOADED_OUTCOMES: readonly ImportRowOutcome[] = ['created', 'updated'];

/**
 * Results whose notices count: also a row the load reached and left as it was,
 * when the tax nobody approved was all it would have changed.
 */
export const NOTICED_OUTCOMES: readonly ImportRowOutcome[] = [...LOADED_OUTCOMES, 'unchanged'];

/**
 * Items the page of a row leaves on it for the categories and brands its cells
 * name: they do not say the row itself was loaded.
 */
export const REFERENCE_ENTITIES: readonly string[] = ['categories', 'brands'];

/** Choices of a repeated row that change its record (`isChangingChoice`). */
export const NOTICED_CHOICES: readonly ImportRowChoice[] = ['update', 'replace'];

/**
 * A row written by hand in «Revisar» is not of the file and has no result of
 * its own: the item says what it changed. Without one, the load reached it and
 * left it as it was. The count asks the same in SQL (`loadedNotices`).
 */
export function handwrittenReached(
  row: { id: bigint; action: string | null; status: string; excluded: boolean; matched_by?: string | null; existing_choice?: string | null },
  table: { status: string; apply_cursor: unknown },
): boolean {
  if (row.action !== 'update' || row.excluded || row.status === 'error' || !row.matched_by) return false;
  if (!NOTICED_CHOICES.includes(row.existing_choice as ImportRowChoice)) return false;
  if (table.status === 'applied') return true;
  const last = (table.apply_cursor as { last_row_id?: string | null } | null)?.last_row_id;
  return !!last && row.id <= BigInt(last);
}

export const isLoadedNotice = (issue: Record<string, unknown>): boolean =>
  LOADED_NOTICES.some((notice) => Object.entries(notice).every(([key, value]) => issue[key] === value));
