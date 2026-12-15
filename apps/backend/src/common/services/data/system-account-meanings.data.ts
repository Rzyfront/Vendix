/**
 * D1/D2 — meaning catalog of every account code the SYSTEM chooses by itself
 * (mapping defaults, industry presets, retefuente defaults per concept, the
 * suspense account) and the single rule that decides whether an account of a
 * chart of accounts still means what the system expects.
 *
 * Why: a code is only a number. In a plan imported from Decreto 2650 (or any
 * plan with its own names) 510568 is «Aportes ARP», 413505 «Venta de
 * vehículos», 135510 «Anticipo de ICA»… Posting a system default there by
 * number would book the concept into a foreign account. Every path that
 * uses a code the system picked validates it here first; codes the merchant
 * chose explicitly are respected (only structural checks apply).
 *
 * Fails CLOSED: a code outside the catalog, or an account whose name does not
 * contain the significant words of any accepted name, does not match.
 *
 * `names[0]` is always the name of the Vendix PUC (`colombia-puc.data.ts`),
 * never copied by hand. Extra names are semantic synonyms only (the same
 * concept under its legal/older name), never «close enough» names.
 */
import { getColombiaPucAccounts } from './colombia-puc.data';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  RETEFUENTE_ACCOUNT_BY_APPLIES_TO,
} from './default-account-mappings.data';
import { INDUSTRY_ACCOUNT_PRESETS } from './industry-account-presets.data';

export type SystemAccountType =
  | 'asset'
  | 'liability'
  | 'equity'
  | 'revenue'
  | 'expense';

export interface SystemAccountMeaning {
  code: string;
  /** Accepted names; `[0]` = Vendix PUC name. */
  names: readonly string[];
  account_type: SystemAccountType;
  nature: 'debit' | 'credit';
  /**
   * Only for the «Otros/Otras» subaccounts (XX95…): accepted names of the
   * PARENT. Decreto 2650 names them just «Otros» under «Diversos», so the
   * meaning lives in the parent (review r1 H3).
   */
  parent_names?: readonly string[];
}

/**
 * D7 — transitory account «Partidas por Clasificar» (Rafael, P1 = B). Liability
 * auxiliary under 2895 Diversos (28 Otros pasivos). 289590 is free in the
 * Vendix PUC and in Decreto 2650 (whose 2895 subaccounts are 05, 10, 15 and
 * 95); 289580 / 289570 are tried when a plan uses 289590 for something else.
 */
export const SUSPENSE_ACCOUNT = {
  code: '289590',
  name: 'Partidas por Clasificar',
  parent_code: '2895',
  parent_name: 'Diversos',
  grandparent_code: '28',
  grandparent_name: 'Otros Pasivos',
  alternative_codes: ['289580', '289570'] as readonly string[],
  account_type: 'liability' as const,
  nature: 'credit' as const,
};

/**
 * Semantic synonyms. ARL (Administradora de Riesgos Laborales) is the legal
 * name since Ley 1562 de 2012 of the former ARP (Administradora de Riesgos
 * Profesionales): plans built on Decreto 2650 still say «riesgos
 * profesionales». r3 H3 adds the Decreto 2650 names of the highest-volume
 * concepts (inventory, VAT, cost of sales, severance). Nothing else is
 * aliased: without a verified synonym the catalog fails closed.
 */
const SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  // r3 H3 — Decreto 2650 names of the highest-volume concepts. In the 2650
  // the subaccount often carries only the qualifier and the parent says
  // «Impuesto sobre las ventas por pagar» (IVA is its legal name, Estatuto
  // Tributario art. 420); 1435 and 6135 repeat the account name.
  '143505': ['Mercancías no fabricadas por la empresa'],
  '240802': ['Impuesto sobre las ventas generado por ventas'],
  '240804': ['Impuesto sobre las ventas descontable'],
  // Ley 50 de 1990 is the current severance regime: 2650 subaccount 251010.
  '251005': ['Ley 50 de 1990 y normas posteriores'],
  '613505': ['Mercancías vendidas'],
  '237006': ['Aportes riesgos profesionales'],
  '510570': ['Aportes riesgos profesionales'],
  '520570': ['Aportes riesgos profesionales'],
  '720570': ['Aportes riesgos profesionales'],
};

/** Every code the system can choose on its own (without the merchant). */
export function systemChosenCodes(): string[] {
  const codes = new Set<string>();
  for (const def of Object.values(DEFAULT_ACCOUNT_MAPPINGS)) codes.add(def.code);
  for (const code of Object.values(RETEFUENTE_ACCOUNT_BY_APPLIES_TO)) codes.add(code);
  for (const preset of Object.values(INDUSTRY_ACCOUNT_PRESETS)) {
    codes.add(preset.revenue);
    codes.add(preset.cost_of_sales);
  }
  // Seeded withholding concepts for labor (salarios) and the suspense account.
  codes.add('236505');
  codes.add(SUSPENSE_ACCOUNT.code);
  return [...codes].sort();
}

function buildCatalog(): Record<string, SystemAccountMeaning> {
  const puc = new Map(getColombiaPucAccounts().map((a) => [a.code, a]));
  const catalog: Record<string, SystemAccountMeaning> = {};
  for (const code of systemChosenCodes()) {
    const account = puc.get(code);
    if (!account) {
      // Pinned by system-account-meanings.data.spec.ts: never happens in a
      // consistent build. Fail closed: the code simply has no meaning entry.
      continue;
    }
    const parent = account.parent_code ? puc.get(account.parent_code) : undefined;
    catalog[code] = {
      code,
      names: [account.name, ...(SYNONYMS[code] ?? [])],
      account_type: account.account_type,
      nature: account.nature,
      ...(parent &&
        // Plain regex: buildCatalog runs at module load, before STOPWORDS.
        /^otr[oa]s?( |$)/.test(normalizeAccountName(account.name)) && {
          parent_names: [parent.name],
        }),
    };
  }
  for (const code of SUSPENSE_ACCOUNT.alternative_codes) {
    catalog[code] = {
      code,
      names: [SUSPENSE_ACCOUNT.name],
      account_type: SUSPENSE_ACCOUNT.account_type,
      nature: SUSPENSE_ACCOUNT.nature,
    };
  }
  return catalog;
}

export const SYSTEM_ACCOUNT_MEANINGS: Readonly<Record<string, SystemAccountMeaning>> =
  buildCatalog();

/** Lowercase, no accents, single spaces: the comparison form of a PUC name. */
export function normalizeAccountName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  'a', 'al', 'con', 'de', 'del', 'e', 'el', 'en', 'la', 'las', 'lo', 'los',
  'o', 'para', 'por', 'sobre', 'u', 'y',
]);

/**
 * Singular-ish stem so «pensiones» matches «pensión» and «ventas» «venta».
 * «otra(s)» folds into «otro»: the gender follows the noun (Otras cuentas,
 * Otros deudores), not the meaning.
 */
function stem(word: string): string {
  if (word === 'otra' || word === 'otras' || word === 'otros') return 'otro';
  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
  return word;
}

/** Significant (stemmed) words of a name: no stopwords. */
export function significantWords(name: string): string[] {
  return normalizeAccountName(name)
    .split(' ')
    .filter((w) => w && !STOPWORDS.has(w))
    .map(stem);
}

/**
 * True when `text` (an account name plus, optionally, its parent's name)
 * contains every significant word of at least one accepted name. The parent
 * name counts because PUC subaccounts often carry only the qualifier
 * («Nacionales» under «Clientes»).
 */
export function namesMatch(names: readonly string[], text: string): boolean {
  const words = new Set(significantWords(text));
  return names.some((name) => {
    const expected = significantWords(name);
    return (
      expected.length > 0 &&
      expected.every((w) =>
        [...words].some((t) => t === w || (w.length >= 4 && t.startsWith(w))),
      )
    );
  });
}

function isOthersWord(word: string | undefined): boolean {
  return word === 'otro';
}

/**
 * r1 H3 — an «Otros/Otras» subaccount of an imported plan whose name carries
 * no concept (2650: 519595 «Otros» under «Diversos», 138095 «Otras» under
 * «Deudores varios»). It means the catalog entry only when its own name is
 * «otros» (plus words of the Vendix name) AND its parent carries the Vendix
 * parent name, under the same 4-digit account. Type and nature are still
 * checked by `matchMeaning`.
 */
function othersSubaccountMatch(
  meaning: SystemAccountMeaning,
  account: MatchableAccount,
): boolean {
  if (!meaning.parent_names || !account.parent_name) return false;
  if (!account.code.startsWith(meaning.code.slice(0, 4))) return false;
  const words = significantWords(account.name);
  const allowed = new Set(meaning.names.flatMap((n) => significantWords(n)));
  if (!words.some(isOthersWord)) return false;
  if (!words.every((w) => isOthersWord(w) || allowed.has(w))) return false;
  return namesMatch(meaning.parent_names, account.parent_name);
}

export type MeaningMismatchReason =
  | 'missing'
  | 'inactive'
  | 'not_postable'
  | 'type'
  | 'nature'
  | 'name'
  | 'unknown_code';

export interface MatchableAccount {
  code: string;
  name: string;
  account_type?: string | null;
  nature?: string | null;
  is_active?: boolean | null;
  accepts_entries?: boolean | null;
  /** Name of the parent account (gives context to short subaccount names). */
  parent_name?: string | null;
}

/**
 * Structural check (any account the engine posts to): exists, active and
 * accepts movements. `undefined` flags are treated as not loaded (not checked).
 */
export function structuralMismatch(
  account: MatchableAccount | null | undefined,
): MeaningMismatchReason | null {
  if (!account) return 'missing';
  if (account.is_active === false) return 'inactive';
  if (account.accepts_entries === false) return 'not_postable';
  return null;
}

/**
 * D2 — the single matching rule. `meaning` is the meaning the concept expects
 * (usually `SYSTEM_ACCOUNT_MEANINGS[code]`); null = unknown code → mismatch.
 */
export function matchMeaning(
  meaning: SystemAccountMeaning | null | undefined,
  account: MatchableAccount | null | undefined,
): { ok: true } | { ok: false; reason: MeaningMismatchReason } {
  const structural = structuralMismatch(account);
  if (structural) return { ok: false, reason: structural };
  if (!meaning) return { ok: false, reason: 'unknown_code' };
  const acc = account as MatchableAccount;
  if (acc.account_type && acc.account_type !== meaning.account_type) {
    return { ok: false, reason: 'type' };
  }
  // r2 H1 — a contra account of the catalog (240804 IVA descontable, 1592xx
  // depreciación acumulada, 4175xx devoluciones…) labeled with the plain
  // nature of its type is the same concept: plans imported by CSV, and many
  // Decreto 2650 plans, carry the class nature on every subaccount. Name and
  // type still have to match, so this never accepts a foreign account.
  if (
    acc.nature &&
    acc.nature !== meaning.nature &&
    !(isContraMeaning(meaning) && acc.nature === natureOfType(meaning.account_type))
  ) {
    return { ok: false, reason: 'nature' };
  }
  // `name` is NOT NULL in chart_of_accounts: a row always carries it. Only a
  // caller that did not load it (partial selects) skips the comparison, like
  // type and nature above.
  if (acc.name != null) {
    // r2 H2 — the parent only lends its words to a QUALIFIER subaccount
    // («Nacionales» under «Clientes»): one whose own words all belong to the
    // expected name. «Hotelería» under «Hoteles y Restaurantes» is not
    // «Restaurantes», «Rebajas y descuentos» under «Devoluciones en ventas»
    // is not «Devoluciones».
    const expected = meaningWords(meaning);
    const qualifier = significantWords(acc.name).every((w) => wordIn(w, expected));
    const text = qualifier ? `${acc.name} ${acc.parent_name ?? ''}` : acc.name;
    if (!namesMatch(meaning.names, text) && !othersSubaccountMatch(meaning, acc)) {
      return { ok: false, reason: 'name' };
    }
    if (moreSpecificMeaning(meaning, acc.name)) {
      return { ok: false, reason: 'name' };
    }
  }
  return { ok: true };
}

function meaningWords(meaning: SystemAccountMeaning): ReadonlySet<string> {
  return new Set(meaning.names.flatMap((n) => significantWords(n)));
}

/** Same tolerance as `namesMatch`: equal, or a longer form of a 4+ letter word. */
function wordIn(word: string, expected: ReadonlySet<string>): boolean {
  if (expected.has(word)) return true;
  for (const e of expected) if (e.length >= 4 && word.startsWith(e)) return true;
  return false;
}

/**
 * r2 H2 — true when the account's own name is better explained by ANOTHER
 * catalog concept of the same type that adds words the expected one lacks:
 * «Intereses sobre cesantías» contains «Cesantías» but is the interest
 * concept; «Devolución en venta de mercancías» contains «Venta de
 * mercancías» but is a return. The other concept must explain at least as
 * many words of the name as the expected one, so a compound name
 * («Aportes a fondos de pensiones y/o cesantías», Decreto 2650) still means
 * its main concept.
 */
function moreSpecificMeaning(meaning: SystemAccountMeaning, name: string): boolean {
  const own = significantWords(name);
  const expected = meaningWords(meaning);
  const covered = (words: ReadonlySet<string>) => own.filter((w) => wordIn(w, words)).length;
  const expectedCover = covered(expected);
  for (const other of Object.values(SYSTEM_ACCOUNT_MEANINGS)) {
    if (other === meaning || other.account_type !== meaning.account_type) continue;
    if (!namesMatch(other.names, name)) continue;
    const words = meaningWords(other);
    if (![...words].some((w) => !wordIn(w, expected))) continue;
    if (covered(words) >= expectedCover) return true;
  }
  return false;
}

/** Plain PUC nature of an account type: assets and expenses/costs are debit. */
export function natureOfType(type: string): 'debit' | 'credit' {
  return type === 'asset' || type === 'expense' ? 'debit' : 'credit';
}

/** A contra (corrective) account: its nature is the opposite of its type's. */
export function isContraMeaning(meaning: SystemAccountMeaning): boolean {
  return meaning.nature !== natureOfType(meaning.account_type);
}

/** D2 for a system code: the account must mean what the catalog says. */
export function matchSystemAccount(
  code: string,
  account: MatchableAccount | null | undefined,
) {
  return matchMeaning(SYSTEM_ACCOUNT_MEANINGS[code], account);
}

/**
 * D3 — the single equivalent of `meaning` among `accounts` (same 4-digit PUC
 * account as the system code, active, postable, same type/nature, matching
 * name), excluding `exclude_code`. More than one candidate = ambiguous = null.
 */
export function findEquivalentAccount<T extends MatchableAccount>(
  meaning: SystemAccountMeaning,
  accounts: readonly T[],
  exclude_code?: string | null,
): T | null {
  const prefix = meaning.code.slice(0, 4);
  const candidates = accounts.filter(
    (a) =>
      a.code !== exclude_code &&
      a.code.startsWith(prefix) &&
      a.code.length > 4 &&
      matchMeaning(meaning, a).ok,
  );
  return candidates.length === 1 ? candidates[0] : null;
}

const TYPE_TEXT: Readonly<Record<string, string>> = {
  asset: 'activo',
  liability: 'pasivo',
  equity: 'patrimonio',
  revenue: 'ingreso',
  expense: 'gasto o costo',
};
const NATURE_TEXT: Readonly<Record<string, string>> = {
  debit: 'débito',
  credit: 'crédito',
};

/**
 * Plain-language reason, Spanish UI copy. `expected` = the meaning the account
 * was judged against (defaults to the code's catalog entry); it lets type and
 * nature mismatches say what to fix instead of «no corresponde» (r2 H1).
 */
export function meaningMismatchText(
  reason: MeaningMismatchReason,
  code: string,
  account?: {
    name?: string | null;
    account_type?: string | null;
    nature?: string | null;
  } | null,
  expected?: SystemAccountMeaning | null,
): string {
  const meaning = expected ?? SYSTEM_ACCOUNT_MEANINGS[code];
  switch (reason) {
    case 'missing':
      return `la cuenta ${code} no existe en tu plan de cuentas`;
    case 'inactive':
      return `la cuenta ${code} está inactiva en tu plan de cuentas`;
    case 'not_postable':
      return `la cuenta ${code} es de agrupación (no recibe movimientos); se necesita una subcuenta auxiliar`;
    case 'unknown_code':
      return `la cuenta ${code} no tiene un significado del sistema que se pueda validar`;
    case 'type': {
      const has = TYPE_TEXT[account?.account_type ?? ''];
      const needs = meaning && TYPE_TEXT[meaning.account_type];
      if (has && needs) {
        return `en tu plan, ${code} «${account?.name ?? '?'}» es una cuenta de ${has}; este concepto necesita una cuenta de ${needs}`;
      }
      break;
    }
    case 'nature': {
      const has = NATURE_TEXT[account?.nature ?? ''];
      const needs = meaning && NATURE_TEXT[meaning.nature];
      if (has && needs) {
        return `en tu plan, ${code} «${account?.name ?? '?'}» tiene naturaleza ${has}; este concepto necesita una cuenta de naturaleza ${needs}`;
      }
      break;
    }
  }
  return `en tu plan, ${code} es «${account?.name ?? '?'}»: no corresponde a este concepto`;
}
