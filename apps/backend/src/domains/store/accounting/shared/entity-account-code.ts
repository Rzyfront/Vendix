import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

/**
 * Custom account on a catalog entity (expense category, product category,
 * fixed-asset category…): the merchant's own PUC account for the automatic
 * entries of that entity. One rule for every entity, so the whole app
 * behaves the same (C6):
 *
 *   - empty / null  → no override, the flow uses the account mapping;
 *   - otherwise it must exist in the organization's PUC, be active, be an
 *     AUXILIARY account (`accepts_entries`, never a grouping account such as
 *     5195) and belong to one of the allowed PUC prefixes for that entity.
 *
 * Save-time validation throws `ACC_ENTITY_ACCOUNT_001` with an actionable
 * message; post-time resolution (`resolveEntityAccountCode`) never throws and
 * falls back to the mapping, so a later PUC change can never leave a business
 * event without its journal entry.
 */
export interface EntityAccountRule {
  /** Human name of the field, e.g. «La categoría de gasto». */
  entity_label: string;
  /**
   * Allowed PUC prefixes (class, group or account), e.g. ['5', '6', '7'] for
   * expenses or ['1592', '1597'] for accumulated depreciation.
   */
  allowed_prefixes: readonly string[];
  /** Prefixes excluded inside the allowed ones (e.g. 4175 devoluciones). */
  excluded_prefixes?: readonly string[];
  /** What the allowed prefixes mean, for the error message. */
  allowed_label: string;
}

export interface ChartAccountReader {
  chart_of_accounts: {
    findFirst(args: any): Promise<any>;
  };
}

interface PostableAccountRow {
  code: string;
  name: string;
  is_active: boolean;
  accepts_entries: boolean;
}

export const EXPENSE_CATEGORY_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La categoría de gasto',
  allowed_prefixes: ['5', '6', '7'],
  // 54 Impuesto de renta and 59 Ganancias y pérdidas (closing account) never
  // receive operating expenses from a category.
  excluded_prefixes: ['54', '59'],
  allowed_label:
    'una cuenta de gasto o costo (clase 5, 6 o 7, sin 54 impuesto de renta ni 59 ganancias y pérdidas)',
};

/**
 * r9 H3 — the expense account of a platform vendor support document: the same
 * class rule as an expense category (it posts through the same
 * `expense.approved` entry).
 */
export const VENDOR_SUPPORT_DOCUMENT_ACCOUNT_RULE: EntityAccountRule = {
  ...EXPENSE_CATEGORY_ACCOUNT_RULE,
  entity_label: 'El documento soporte',
};

export const PRODUCT_CATEGORY_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La categoría de producto',
  allowed_prefixes: ['41', '42'],
  // 4175 Devoluciones en ventas is a debit-nature contra-revenue account.
  excluded_prefixes: ['4175'],
  allowed_label:
    'una cuenta de ingresos operacionales o no operacionales (41 o 42, sin 4175 devoluciones)',
};

export const FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La cuenta de depreciación acumulada de la categoría de activo',
  allowed_prefixes: ['1592', '1597'],
  allowed_label:
    'una subcuenta de depreciación o amortización acumulada (1592 o 1597)',
};

/**
 * S12 — the cost of a fixed asset sits in 15 Propiedades, planta y equipo,
 * never in its contra accounts 1592/1597 (accumulated depreciation).
 */
export const FIXED_ASSET_COST_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La categoría de activo fijo',
  allowed_prefixes: ['15'],
  // r3 H10.3: all of 159 are credit adjustments (accumulated depreciation,
  // amortisation and depletion, provisions): never the asset's cost. Same
  // range (150–158) as the selector of the category modal.
  excluded_prefixes: ['159'],
  allowed_label:
    'una cuenta de propiedades, planta y equipo (150 a 158; las 159 son depreciación, amortización, agotamiento acumulados y provisiones)',
};

export const FIXED_ASSET_EXPENSE_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La cuenta de gasto por depreciación de la categoría de activo',
  allowed_prefixes: ['5160', '5165', '5260', '5265', '73'],
  allowed_label:
    'una cuenta de gasto por depreciación o amortización (5160, 5165, 5260, 5265) o de costos indirectos (73)',
};

/**
 * The concept's account is the WITHHOLDER's liability (practiced / self
 * withholding): 2365 retención en la fuente, 2367 IVA retenido, 2368 ICA
 * retenido. Suffered withholdings always post through the mapping (1355xx).
 */
export const WITHHOLDING_CONCEPT_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La cuenta del concepto de retención',
  allowed_prefixes: ['2365', '2367', '2368'],
  allowed_label:
    'una subcuenta de retenciones por pagar (2365 retención en la fuente, 2367 IVA retenido o 2368 ICA retenido)',
};

/**
 * r5 H3 — the concept's account must match its withholding type: a
 * retefuente concept in 2368 (ICA) would leave the liability in the wrong
 * withholding and break form 350 and the municipal ReteICA return.
 */
const WITHHOLDING_ACCOUNT_BY_TYPE = {
  retefuente: { prefix: '2365', label: '2365 retención en la fuente' },
  reteiva: { prefix: '2367', label: '2367 impuesto a las ventas retenido' },
  reteica: { prefix: '2368', label: '2368 impuesto de industria y comercio retenido' },
} as const;

export type WithholdingConceptType = keyof typeof WITHHOLDING_ACCOUNT_BY_TYPE;

/** Rule for a concept of the given type; unknown or empty type → retefuente. */
export function withholdingConceptAccountRule(
  withholding_type?: string | null,
): EntityAccountRule {
  const entry =
    WITHHOLDING_ACCOUNT_BY_TYPE[
      (withholding_type ?? 'retefuente') as WithholdingConceptType
    ] ?? WITHHOLDING_ACCOUNT_BY_TYPE.retefuente;
  return {
    entity_label: 'La cuenta del concepto de retención',
    allowed_prefixes: [entry.prefix],
    allowed_label: `una subcuenta de retenciones por pagar de ${entry.label}, según el tipo del concepto`,
  };
}

/**
 * S9 / D6 — the ledger account linked to a bank account holds cash: an
 * auxiliary of 1105 Caja, 1110 Bancos or 1120 Cuentas de ahorro.
 */
export const BANK_ACCOUNT_LEDGER_RULE: EntityAccountRule = {
  entity_label: 'La cuenta bancaria',
  allowed_prefixes: ['1105', '1110', '1120'],
  allowed_label: 'una auxiliar de caja o bancos (1105, 1110 o 1120)',
};

/**
 * r4 H4 — work in process of a plant (`manufacturing_settings.wip_account_id`):
 * an auxiliary of 1410 Productos en proceso or of 71 Costos de producción.
 */
export const WIP_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La cuenta de productos en proceso',
  allowed_prefixes: ['1410', '71'],
  allowed_label:
    'una auxiliar de productos en proceso (1410) o de costos de producción (71)',
};

/**
 * S9 / D6 — the ledger account of a payment method receives the money of
 * the payment: an auxiliary of 11 Disponible.
 */
export const PAYMENT_METHOD_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'El medio de pago',
  allowed_prefixes: ['11'],
  allowed_label: 'una auxiliar del disponible (11: caja, bancos o cuentas de ahorro)',
};

/**
 * r3 H3 — any active auxiliary account. Used at post time for overrides that
 * only need to be postable in the entry's accounting entity (product/variant
 * revenue account, withholding concept).
 */
export const ANY_POSTABLE_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La cuenta',
  allowed_prefixes: [''],
  allowed_label: 'una cuenta auxiliar activa',
};

/** True when the code belongs to the rule's allowed PUC prefixes. */
export function matchesEntityRule(code: string, rule: EntityAccountRule): boolean {
  return (
    rule.allowed_prefixes.some((p) => code.startsWith(p)) &&
    !(rule.excluded_prefixes ?? []).some((p) => code.startsWith(p))
  );
}

/**
 * C6 — a product may sit in several categories. The revenue cascade takes the
 * first one (lowest category id) that declares an account, so the result is
 * deterministic and independent of assignment order. r7 H8: an inactive or
 * archived category no longer governs the revenue account (the flow falls to
 * the next active category or the mapping). When the query does not select
 * `state`, every category counts, as before.
 */
export function firstCategoryAccountCode(
  product_categories?: ReadonlyArray<{
    categories?: { account_code?: string | null; state?: string | null } | null;
  }> | null,
): string | null {
  for (const link of product_categories ?? []) {
    const state = link.categories?.state;
    if (state != null && state !== 'active') continue;
    const code = normalizeAccountCode(link.categories?.account_code);
    if (code) return code;
  }
  return null;
}

export function normalizeAccountCode(code?: string | null): string | null {
  const trimmed = (code ?? '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Why an account cannot be used as an entity override, or null if it can. */
export function entityAccountProblem(
  code: string,
  account: PostableAccountRow | null | undefined,
  rule: EntityAccountRule,
): string | null {
  if (!account) {
    return `la cuenta ${code} no existe en el plan de cuentas. Créala en Contabilidad → Plan de Cuentas o elige otra`;
  }
  if (!account.is_active) {
    return `la cuenta ${code} (${account.name}) está inactiva`;
  }
  if (!account.accepts_entries) {
    return `la cuenta ${code} (${account.name}) es de agrupación: solo suma a sus subcuentas y no recibe asientos. Elige una subcuenta de 6 dígitos`;
  }
  if (!matchesEntityRule(code, rule)) {
    return `la cuenta ${code} (${account.name}) no corresponde: debe ser ${rule.allowed_label}`;
  }
  return null;
}

async function readAccount(
  prisma: ChartAccountReader,
  organization_id: number,
  code: string,
  accounting_entity_id?: number | null,
): Promise<PostableAccountRow | null> {
  const select = { code: true, name: true, is_active: true, accepts_entries: true };
  if (accounting_entity_id) {
    // Post time: only the PUC of the entry's accounting entity (or the
    // legacy rows without entity), exactly what `createAutoEntry` accepts.
    // A code that only exists in a sibling entity must fall back to the
    // mapping instead of leaving the business event without its entry.
    return (
      (await prisma.chart_of_accounts.findFirst({
        where: { organization_id, code, accounting_entity_id },
        select,
      })) ??
      (await prisma.chart_of_accounts.findFirst({
        where: { organization_id, code, accounting_entity_id: null },
        select,
      }))
    );
  }
  // Save time: every caller passes `StorePrismaService`, whose
  // `chart_of_accounts` is fiscal-entity scoped (the store's entity, or the
  // organization entity under ORGANIZATION fiscal scope, plus legacy rows
  // without entity). So this read is already limited to the PUC the store
  // posts to; it is never organization-wide.
  return prisma.chart_of_accounts.findFirst({
    where: { organization_id, code },
    select,
    // Entity row and legacy row may coexist; prefer the usable one.
    orderBy: [{ accepts_entries: 'desc' }, { is_active: 'desc' }],
  });
}

/**
 * Save-time guard. Returns the normalized code (or null to clear the
 * override) and throws `ACC_ENTITY_ACCOUNT_001` when it cannot be used.
 */
export async function assertEntityAccountCode(
  prisma: ChartAccountReader,
  organization_id: number,
  code: string | null | undefined,
  rule: EntityAccountRule,
): Promise<string | null> {
  const normalized = normalizeAccountCode(code);
  if (!normalized) return null;
  const account = await readAccount(prisma, organization_id, normalized);
  const problem = entityAccountProblem(normalized, account, rule);
  if (problem) {
    throw new VendixHttpException(
      ErrorCodes.ACC_ENTITY_ACCOUNT_001,
      `${rule.entity_label} no se guardó: ${problem}.`,
      { account_code: normalized },
    );
  }
  return normalized;
}

/**
 * r7 H7 — the account an EDIT sends for an entity that may be shared by the
 * whole organization (expense, product and fixed-asset categories,
 * withholding concepts). An unchanged account is not a new choice: it is kept
 * without validating it again, because the plan of the store editing it today
 * may not have it (it was chosen in another accounting entity) and renaming
 * the category must not force clearing the override of every other store.
 * A changed account goes through `validate` (the same checks as on create).
 * Returns `undefined` when the edit does not touch the account.
 */
export async function assertChangedAccountCode(
  sent: string | null | undefined,
  current: string | null | undefined,
  validate: (code: string | null | undefined) => Promise<string | null>,
): Promise<string | null | undefined> {
  if (sent === undefined) return undefined;
  const normalized = normalizeAccountCode(sent);
  if (normalized === normalizeAccountCode(current)) return normalized;
  return validate(sent);
}

function plainName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

type OrganizationChartReader = {
  withoutScope(): { chart_of_accounts: { findMany(args: any): Promise<any[]> } };
};

/**
 * r3 H8 / r9 H2 — the single organization-wide rule for an entity shared by
 * the whole organization (expense and fixed-asset categories, withholding
 * concepts without accounting entity) whose account posts in the chart of
 * EACH accounting entity: the code must name the same account in every chart
 * of the organization that has it. Returns the Spanish description of the
 * divergence («en Tienda A es «X», en Tienda B es «Y»»), or null when every
 * chart that has the code names it the same (or only one chart has it).
 * Used when saving (`assertOrganizationWideAccountCode`) and when posting
 * (the engine falls back to the mapping with a notice): a chart created or
 * imported AFTER the entity was saved can give the number another meaning.
 */
export async function organizationWideAccountConflict(
  prisma: OrganizationChartReader,
  organization_id: number,
  code: string | null | undefined,
): Promise<string | null> {
  const normalized = normalizeAccountCode(code);
  if (!normalized) return null;
  const rows: Array<{ name: string; accounting_entity?: { name: string } | null }> =
    await prisma.withoutScope().chart_of_accounts.findMany({
      where: { organization_id, code: normalized },
      select: { name: true, accounting_entity: { select: { name: true } } },
    });
  if (new Set(rows.map((r) => plainName(r.name))).size <= 1) return null;
  return rows
    .map((r) => `en ${r.accounting_entity?.name ?? 'el plan de la organización'} es «${r.name}»`)
    .join(', ');
}

/**
 * r3 H8 — save-time guard for an entity shared by the whole organization:
 * see `organizationWideAccountConflict`. A chart without the code is fine
 * (the entry falls back to the mapping, with notice). Never
 * organization-wide silently: different names mean different accounts.
 */
export async function assertOrganizationWideAccountCode(
  prisma: OrganizationChartReader,
  organization_id: number,
  code: string | null | undefined,
  rule: EntityAccountRule,
): Promise<void> {
  const where = await organizationWideAccountConflict(prisma, organization_id, code);
  if (!where) return;
  const normalized = normalizeAccountCode(code);
  throw new VendixHttpException(
    ErrorCodes.ACC_ENTITY_ACCOUNT_001,
    `${rule.entity_label} no se guardó: la cuenta ${normalized} es distinta en los planes de tu organización (${where}). ` +
      `Elige una cuenta que sea la misma en todos, o deja la categoría sin cuenta para usar el mapeo de cada plan.`,
    { account_code: normalized },
  );
}

/**
 * Post-time resolution. Returns the entity code when it is still usable in
 * the entry's accounting entity, otherwise null so the caller falls back to
 * the account mapping.
 */
export async function resolveEntityAccountCode(
  prisma: ChartAccountReader,
  organization_id: number,
  code: string | null | undefined,
  rule: EntityAccountRule,
  accounting_entity_id?: number | null,
): Promise<string | null> {
  const normalized = normalizeAccountCode(code);
  if (!normalized) return null;
  const account = await readAccount(
    prisma,
    organization_id,
    normalized,
    accounting_entity_id,
  );
  return entityAccountProblem(normalized, account, rule) ? null : normalized;
}

/**
 * Reversals (expense cancelled/refunded, fixed-asset disposal) must cancel
 * the balance where it was POSTED, not where the entity points today: a
 * category remapped between the accrual and the reversal would otherwise
 * leave one account with an orphan debit and the other with an orphan
 * credit. Splits `amount` across the posted ledger (account → posted total),
 * in account-code order, never exceeding what each account holds. Whatever
 * the ledger does not cover (`remainder`, e.g. history posted before the
 * ledger existed) is left to the normal cascade. Works in cents.
 */
export function allocateAgainstLedger(
  ledger: ReadonlyMap<string, number>,
  amount: number,
): { allocations: { code: string; amount: number }[]; remainder: number } {
  let left = Math.round(Number(amount || 0) * 100);
  const allocations: { code: string; amount: number }[] = [];
  for (const code of [...ledger.keys()].sort()) {
    if (left <= 0) break;
    const available = Math.round(Number(ledger.get(code) || 0) * 100);
    if (available <= 0) continue;
    const take = Math.min(available, left);
    allocations.push({ code, amount: take / 100 });
    left -= take;
  }
  return { allocations, remainder: left / 100 };
}
