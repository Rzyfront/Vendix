/**
 * D3 — the single decision of which account a mapping key really posts to.
 *
 * Used by the posting engine (`AutoEntryService.createAutoEntry`, the only
 * place lines are persisted), by the Mapeos screen (`getMappings`), by the
 * wizard proposal and by every reader (`AccountMappingService.resolve`). The
 * screen therefore shows exactly what the engine will do.
 *
 * - `origin = 'user'` (the merchant picked the account in Mapeos): respected
 *   in meaning; it must only exist, be active and accept movements.
 * - `origin = 'system'` (system default, seeded row, wizard proposal): the
 *   account must mean what the catalog says (`matchMeaning`). Otherwise the
 *   single equivalent of the plan is used; with none, the line goes to the
 *   suspense account «Partidas por Clasificar» with a notice (P1 = B).
 */
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import {
  findEquivalentAccount,
  MatchableAccount,
  matchMeaning,
  MeaningMismatchReason,
  meaningMismatchText,
  structuralMismatch,
  SYSTEM_ACCOUNT_MEANINGS,
  SystemAccountMeaning,
} from '../../../../common/services/data/system-account-meanings.data';

export type MappingOrigin = 'user' | 'system';
export type MappingSource = 'store' | 'organization' | 'default';

export type MappingDecisionStatus = 'ok' | 'equivalent' | 'meaning_mismatch';

export interface MappingDecision<T extends MatchableAccount = MatchableAccount> {
  status: MappingDecisionStatus;
  /** Account the engine posts to; null = suspense account. */
  account: T | null;
  /** Code as configured (row or system default). */
  configured_code: string;
  reason?: MeaningMismatchReason;
  /** Spanish explanation of the mismatch (UI and notices). */
  reason_text?: string;
}

/**
 * Meaning a system code is validated against: the code's own catalog entry
 * (default or preset), else the meaning of the key's system default (a
 * seeded row that kept an old grouping code such as 1105 is judged against
 * the concept, 110505 Caja General).
 */
export function expectedMeaning(
  mapping_key: string,
  code: string,
): SystemAccountMeaning | null {
  return (
    SYSTEM_ACCOUNT_MEANINGS[code] ??
    SYSTEM_ACCOUNT_MEANINGS[DEFAULT_ACCOUNT_MAPPINGS[baseMappingKey(mapping_key)]?.code ?? ''] ??
    null
  );
}

/**
 * Cost-center variants (`payroll.approved.salary.administrative`) and other
 * suffixed keys fall back to the longest prefix with a system default.
 */
export function baseMappingKey(mapping_key: string): string {
  let key = mapping_key;
  while (key && !DEFAULT_ACCOUNT_MAPPINGS[key]) {
    const dot = key.lastIndexOf('.');
    if (dot < 0) return mapping_key;
    key = key.slice(0, dot);
  }
  return key || mapping_key;
}

/**
 * Pure decision. `account` = the plan account with the configured code (null
 * when missing). `candidates` = plan accounts under the same 4-digit PUC
 * account as the expected meaning (only needed when the code mismatches).
 */
export function decideMappingAccount<T extends MatchableAccount>(params: {
  mapping_key: string;
  code: string;
  origin: MappingOrigin;
  account: T | null | undefined;
  candidates?: readonly T[];
}): MappingDecision<T> {
  const { mapping_key, code, origin } = params;
  const account = params.account ?? null;

  if (origin === 'user') {
    const reason = structuralMismatch(account);
    if (!reason) return { status: 'ok', account, configured_code: code };
    return {
      status: 'meaning_mismatch',
      account: null,
      configured_code: code,
      reason,
      reason_text: meaningMismatchText(reason, code, account),
    };
  }

  const meaning = expectedMeaning(mapping_key, code);
  // The configured code itself must carry a catalog meaning: an unknown
  // system code (legacy grouping 1105…) never matches, it can only be
  // replaced by the equivalent of the concept's meaning.
  const match = matchMeaning(SYSTEM_ACCOUNT_MEANINGS[code] ?? null, account);
  if (match.ok) return { status: 'ok', account, configured_code: code };

  const equivalent = meaning
    ? findEquivalentAccount(meaning, params.candidates ?? [], code)
    : null;
  const reason = match.reason;
  if (equivalent) {
    return {
      status: 'equivalent',
      account: equivalent,
      configured_code: code,
      reason,
      reason_text: meaningMismatchText(reason, code, account),
    };
  }
  return {
    status: 'meaning_mismatch',
    account: null,
    configured_code: code,
    reason,
    reason_text: meaningMismatchText(reason, code, account),
  };
}

/** 4-digit PUC account whose subaccounts may hold the equivalent. */
export function equivalentPrefix(mapping_key: string, code: string): string | null {
  const meaning = expectedMeaning(mapping_key, code);
  return meaning ? meaning.code.slice(0, 4) : null;
}
