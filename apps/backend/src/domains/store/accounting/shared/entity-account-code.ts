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
 *     5195) and belong to one of the allowed PUC classes for that entity.
 *
 * Save-time validation throws `ACC_ENTITY_ACCOUNT_001` with an actionable
 * message; post-time resolution (`resolveEntityAccountCode`) never throws and
 * falls back to the mapping, so a later PUC change can never leave a business
 * event without its journal entry.
 */
export interface EntityAccountRule {
  /** Human name of the field, e.g. «La categoría de gasto». */
  entity_label: string;
  /** Allowed PUC classes (first digit), e.g. ['5', '6', '7'] for expenses. */
  allowed_classes: readonly string[];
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
  allowed_classes: ['5', '6', '7'],
};

export const PRODUCT_CATEGORY_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La categoría de producto',
  allowed_classes: ['4'],
};

export const FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La cuenta de depreciación acumulada de la categoría de activo',
  allowed_classes: ['1'],
};

export const FIXED_ASSET_EXPENSE_ACCOUNT_RULE: EntityAccountRule = {
  entity_label: 'La cuenta de gasto por depreciación de la categoría de activo',
  allowed_classes: ['5', '7'],
};

/**
 * C6 — a product may sit in several categories. The revenue cascade takes the
 * first one (lowest category id) that declares an account, so the result is
 * deterministic and independent of assignment order.
 */
export function firstCategoryAccountCode(
  product_categories?: ReadonlyArray<{
    categories?: { account_code?: string | null } | null;
  }> | null,
): string | null {
  for (const link of product_categories ?? []) {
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
  if (!rule.allowed_classes.includes(code.charAt(0))) {
    return `la cuenta ${code} (${account.name}) no es de la clase ${rule.allowed_classes.join(', ')} que corresponde`;
  }
  return null;
}

async function readAccount(
  prisma: ChartAccountReader,
  organization_id: number,
  code: string,
): Promise<PostableAccountRow | null> {
  return prisma.chart_of_accounts.findFirst({
    where: { organization_id, code },
    select: { code: true, name: true, is_active: true, accepts_entries: true },
    // An org may hold the code in several accounting entities; prefer a usable one.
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
 * Post-time resolution. Returns the entity code when it is still usable,
 * otherwise null so the caller falls back to the account mapping.
 */
export async function resolveEntityAccountCode(
  prisma: ChartAccountReader,
  organization_id: number,
  code: string | null | undefined,
  rule: EntityAccountRule,
): Promise<string | null> {
  const normalized = normalizeAccountCode(code);
  if (!normalized) return null;
  const account = await readAccount(prisma, organization_id, normalized);
  return entityAccountProblem(normalized, account, rule) ? null : normalized;
}
