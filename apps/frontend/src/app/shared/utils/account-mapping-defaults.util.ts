/**
 * Cuenta que el motor aplica cuando un formulario deja la cuenta vacía
 * («Por defecto»). Se lee de las filas de Mapeos —la misma fuente que ve
 * Contabilidad → Configuración → Mapeos— y es solo presentación: nunca se
 * escribe en un control.
 */
export interface AccountHint {
  code: string;
  name: string;
}

/** Subconjunto de la fila de Mapeos (tienda u organización) que se necesita. */
export interface MappingRowLike {
  mapping_key?: string | null;
  account_code?: string | null;
  description?: string | null;
  plan_account_name?: string | null;
  effective_account_code?: string | null;
  effective_account_name?: string | null;
}

/** Llaves de mapeo que aplica el motor por defecto en cada formulario. */
export const DEFAULT_MAPPING_KEYS = {
  revenue: 'invoice.validated.revenue',
  expense: 'expense.approved.expense',
  depreciationExpense: 'depreciation.monthly.depreciation_expense',
  accumulatedDepreciation: 'depreciation.monthly.accumulated_depreciation',
  assetCost: 'disposal.fixed_asset.asset_cost',
} as const;

/** Llave del mapeo de una retención por pagar según el tipo del concepto. */
export function withholdingMappingKeyFor(type: string | null | undefined): string {
  switch (type) {
    case 'reteiva':
      return 'withholding.practiced.reteiva_payable';
    case 'reteica':
      return 'withholding.practiced.reteica_payable';
    default:
      return 'withholding.practiced.retefuente_payable';
  }
}

/**
 * Cuenta efectiva de la primera llave que exista con cuenta. Prefiere la
 * cuenta que el motor aplica (`effective_*`) sobre la guardada en la fila.
 */
export function inheritedHintFor(
  rows: readonly MappingRowLike[] | null | undefined,
  ...keys: readonly string[]
): AccountHint | null {
  for (const key of keys) {
    const row = (rows ?? []).find((r) => r?.mapping_key === key);
    if (!row) continue;
    const code = (row.effective_account_code || row.account_code || '').trim();
    if (!code) continue;
    const name = (
      row.effective_account_name ||
      row.plan_account_name ||
      row.description ||
      ''
    ).trim();
    return { code, name };
  }
  return null;
}

/** «519595 · Otros», o solo el código si no se conoce el nombre. */
export function accountCodeNameLabel(
  code: string | null | undefined,
  name?: string | null,
): string {
  const c = code?.trim();
  if (!c) return '';
  const n = name?.trim();
  return n ? `${c} · ${n}` : c;
}

/** «Por defecto: 519595 · Otros» o, sin mapeo conocido, «Por defecto». */
export function defaultAccountLabel(hint: AccountHint | null | undefined): string {
  return hint?.code
    ? `Por defecto: ${accountCodeNameLabel(hint.code, hint.name)}`
    : 'Por defecto';
}
