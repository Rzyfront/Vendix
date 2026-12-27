import { TAX_NOT_APPROVED } from '../adapters/products-tax-change';
import type { ImportRowOutcome } from '../contracts/imports-contract';

/**
 * Notices of rows that did load and still leave something to do: a NIT another
 * supplier took during the load (the one «Revisar» showed is already known),
 * and a tax only its approver may change. The count and the download read this
 * one list, so the screen never offers a file without them, nor hides one.
 */
export const LOADED_NOTICES = [{ code: 'tax_id_other_supplier', stage: 'apply' }, { code: TAX_NOT_APPROVED.code }] as const;

/** Results of a row that is in the store because of this load. */
export const LOADED_OUTCOMES: readonly ImportRowOutcome[] = ['created', 'updated'];

export const isLoadedNotice = (issue: Record<string, unknown>): boolean =>
  LOADED_NOTICES.some((notice) => Object.entries(notice).every(([key, value]) => issue[key] === value));
