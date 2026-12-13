/**
 * D3 — the single decision of which account a mapping key really posts to.
 *
 * Used by the posting engine (`AutoEntryService.createAutoEntry`, the only
 * place lines are persisted), by the Mapeos screen (`getMappings`), by the
 * wizard proposal and by every reader (`AccountMappingService.resolve`). The
 * screen therefore shows exactly what the engine will do.
 *
 * - `origin = 'user'` (the merchant picked the account in Mapeos): respected
 *   in name; it must exist, be active, accept movements and be of the type and
 *   nature of the key's meaning (CONTRATO-CONTABLE §2, r14 H3).
 * - `origin = 'system'` (system default, seeded row, wizard proposal): the
 *   account must mean what the catalog says (`matchMeaning`). Otherwise the
 *   single equivalent of the plan is used; with none, the line goes to the
 *   suspense account «Partidas por Clasificar» with a notice (P1 = B).
 */
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  RETEFUENTE_ACCOUNT_BY_APPLIES_TO,
} from '../../../../common/services/data/default-account-mappings.data';

import {
  COST_OF_SALES_KEYS,
  INDUSTRY_ACCOUNT_PRESETS,
  SALES_REVENUE_KEYS,
} from '../../../../common/services/data/industry-account-presets.data';
import {
  findEquivalentAccount,
  isContraMeaning,
  MatchableAccount,
  matchMeaning,
  MeaningMismatchReason,
  meaningMismatchText,
  natureOfType,
  structuralMismatch,
  SYSTEM_ACCOUNT_MEANINGS,
  SystemAccountMeaning,
} from '../../../../common/services/data/system-account-meanings.data';

/** Mapping key of a practiced retefuente (the retenedor's liability). */
export const RETEFUENTE_PRACTICED_KEY = 'withholding.practiced.retefuente_payable';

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
 * Codes the SYSTEM writes into a mapping ROW for a key: the key's default
 * and, for revenue / cost-of-sales keys, the industry presets the wizard
 * proposes (written with origin 'system' since this release). The one-time
 * `origin` backfill of rows that already existed does NOT use it (r9 H1): it
 * uses the codes published versions wrote (`PUBLISHED_SYSTEM_DEFAULTS`,
 * `FORMER_SYSTEM_DEFAULTS`), see 20270310085000 step 2a.
 */
export function keyPersistedSystemCodes(
  mapping_key: string,
): ReadonlySet<string> {
  const base = baseMappingKey(mapping_key);
  const codes = new Set<string>();
  const def = DEFAULT_ACCOUNT_MAPPINGS[base]?.code;
  if (def) codes.add(def);
  const presets = Object.values(INDUSTRY_ACCOUNT_PRESETS);
  if ((SALES_REVENUE_KEYS as readonly string[]).includes(base)) {
    for (const p of presets) codes.add(p.revenue);
  }
  if ((COST_OF_SALES_KEYS as readonly string[]).includes(base)) {
    for (const p of presets) codes.add(p.cost_of_sales);
  }
  return codes;
}

/**
 * Codes the SYSTEM itself assigns to a mapping key when posting: the codes it
 * persists (`keyPersistedSystemCodes`) plus the ones it picks at posting time
 * without writing them to the row (the retefuente auxiliary by `applies_to`).
 * Each is judged by its own meaning.
 */
export function keySystemCodes(mapping_key: string): ReadonlySet<string> {
  const base = baseMappingKey(mapping_key);
  const codes = new Set<string>(keyPersistedSystemCodes(mapping_key));
  // r6 H2: a practiced retefuente posts on the auxiliary of its concept's
  // `applies_to` (honorarios, servicios…); each is judged by its own meaning.
  if (base === RETEFUENTE_PRACTICED_KEY) {
    for (const code of Object.values(RETEFUENTE_ACCOUNT_BY_APPLIES_TO)) {
      codes.add(code);
    }
  }
  return codes;
}

/**
 * Meaning a system-origin row is validated against. It comes from the KEY,
 * never from the code alone (review r1 H1): a code is only a number, and the
 * same number means another concept in another plan (510569 is «Aportes a
 * pensión» in the Vendix PUC and «Aportes EPS» in Decreto 2650). So:
 * - the code is one the system assigns to this key (default or preset) →
 *   its own catalog entry;
 * - any other code (an equivalent the wizard saved, a legacy grouping such
 *   as 1105) → the meaning of the key's system default.
 * Keys without a system default fall back to the code's catalog entry.
 */
export function expectedMeaning(
  mapping_key: string,
  code: string,
): SystemAccountMeaning | null {
  const keyCodes = keySystemCodes(mapping_key);
  if (keyCodes.has(code)) return SYSTEM_ACCOUNT_MEANINGS[code] ?? null;
  const def = DEFAULT_ACCOUNT_MAPPINGS[baseMappingKey(mapping_key)]?.code;
  // r8 H2: an equivalent lives under the same 4-digit PUC account as the
  // system code it replaces (`findEquivalentAccount`). A code under the
  // account of an industry preset of the key is judged against that preset.
  const sibling = samePucAccountSystemCode(mapping_key, code);
  if (sibling && sibling !== def) return SYSTEM_ACCOUNT_MEANINGS[sibling] ?? null;
  if (def) return SYSTEM_ACCOUNT_MEANINGS[def] ?? null;
  return SYSTEM_ACCOUNT_MEANINGS[code] ?? null;
}

/**
 * r8 H2 — the system code of the key (default first, then presets) under the
 * same 4-digit PUC account as `code`, or null. A system-origin row on a code
 * outside every such account was not written as an equivalent: its number
 * belongs to another PUC account (520518 «Comisiones» de ventas, personal, for
 * the gateway fee 530515), so containing the expected words is not enough.
 */
export function samePucAccountSystemCode(
  mapping_key: string,
  code: string,
): string | null {
  const prefix = code.slice(0, 4);
  if (prefix.length < 4) return null;
  const def = DEFAULT_ACCOUNT_MAPPINGS[baseMappingKey(mapping_key)]?.code;
  const ordered = [...(def ? [def] : []), ...keySystemCodes(mapping_key)];
  return ordered.find((c) => c.slice(0, 4) === prefix) ?? null;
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
 * Meaning of a key's system default: the accounting type and nature any
 * account chosen for the key must have. Single source for the posting
 * decision, the save validation and the account pickers (`/keys`).
 */
export function mappingExpectedMeaning(
  mapping_key: string,
): SystemAccountMeaning | null {
  return expectedMeaning(
    mapping_key,
    DEFAULT_ACCOUNT_MAPPINGS[mapping_key]?.code ?? '',
  );
}

/** PUC classes (code prefixes) that hold each accounting type. */
const CLASS_PREFIXES_BY_TYPE: Readonly<Record<string, readonly string[]>> = {
  asset: ['1'],
  liability: ['2'],
  equity: ['3'],
  revenue: ['4'],
  expense: ['5', '6', '7'],
};

/**
 * Code prefixes an account picker may offer for a mapping key (empty = no
 * restriction): the PUC classes of the accounting type the key expects.
 */
export function mappingAllowedPrefixes(mapping_key: string): string[] {
  const meaning = mappingExpectedMeaning(mapping_key);
  return meaning ? [...(CLASS_PREFIXES_BY_TYPE[meaning.account_type] ?? [])] : [];
}

/**
 * Type and nature a merchant-chosen account must have for a key (the part of
 * the meaning that does not depend on the name). A contra concept
 * (depreciación acumulada, devoluciones 4175, IVA descontable) also accepts
 * the plain nature of its type, as `matchMeaning` does for plans that label
 * every subaccount with the class nature. `undefined` flags are not checked.
 */
export function userAccountMismatch(
  mapping_key: string,
  account: MatchableAccount | null | undefined,
): 'type' | 'nature' | null {
  const expected = mappingExpectedMeaning(mapping_key);
  if (!expected || !account) return null;
  if (account.account_type && account.account_type !== expected.account_type) {
    return 'type';
  }
  if (
    account.nature &&
    account.nature !== expected.nature &&
    !(isContraMeaning(expected) && account.nature === natureOfType(expected.account_type))
  ) {
    return 'nature';
  }
  return null;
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
    // The merchant may pick any name, but the account must exist, accept
    // movements and be of the accounting type and nature the concept expects
    // (the same rule Mapeos applies when saving). Rows saved before that rule existed
    // are flagged here instead of posting to a foreign account.
    const expected = mappingExpectedMeaning(mapping_key);
    const reason: MeaningMismatchReason | null =
      structuralMismatch(account) ?? userAccountMismatch(mapping_key, account);
    if (!reason) return { status: 'ok', account, configured_code: code };
    return {
      status: 'meaning_mismatch',
      account: null,
      configured_code: code,
      reason,
      reason_text: meaningMismatchText(reason, code, account, expected),
    };
  }

  // r1 H1: the configured account is judged against the meaning of the KEY
  // (see `expectedMeaning`), so an equivalent saved with origin 'system' is
  // still recognised and never re-mapped through another concept's meaning.
  // A legacy grouping code (1105…) fails the structural check and can only be
  // replaced by the equivalent of the concept.
  const meaning = expectedMeaning(mapping_key, code);
  // r8 H2 — a code that is not a system code of the key must sit under the
  // PUC account of one (where its equivalents live). Otherwise it is another
  // concept whatever its name says (520518 «Comisiones de Ventas» for the
  // gateway fee): it goes to the equivalent or to the suspense account.
  const foreignPucAccount =
    keySystemCodes(mapping_key).size > 0 &&
    !keySystemCodes(mapping_key).has(code) &&
    !samePucAccountSystemCode(mapping_key, code);
  const match: { ok: true } | { ok: false; reason: MeaningMismatchReason } =
    foreignPucAccount
      ? { ok: false, reason: structuralMismatch(account) ?? 'name' }
      : matchMeaning(meaning, account);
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
      reason_text: meaningMismatchText(reason, code, account, meaning),
    };
  }
  return {
    status: 'meaning_mismatch',
    account: null,
    configured_code: code,
    reason,
    reason_text: meaningMismatchText(reason, code, account, meaning),
  };
}

/** 4-digit PUC account whose subaccounts may hold the equivalent. */
export function equivalentPrefix(mapping_key: string, code: string): string | null {
  const meaning = expectedMeaning(mapping_key, code);
  return meaning ? meaning.code.slice(0, 4) : null;
}
