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
  account_status?: string | null;
}

/** Estados en que el motor NO usa la cuenta de la fila y manda a la transitoria. */
const BLOCKING_ACCOUNT_STATUSES: readonly string[] = [
  'meaning_mismatch',
  'missing',
  'not_postable',
  'inactive',
];

/** Aviso (en rojo) cuando la cuenta por defecto de Mapeos no sirve. */
export const DEFAULT_ACCOUNT_BLOCKED_MESSAGE =
  'La cuenta por defecto no sirve: los asientos irán a Partidas por clasificar. Corrígela en Mapeos.';

function isBlockedRow(row: MappingRowLike): boolean {
  return !!row.account_status && BLOCKING_ACCOUNT_STATUSES.includes(row.account_status);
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
    // Con un estado bloqueante el motor no usa esa cuenta: no se ofrece como default.
    if (isBlockedRow(row)) return null;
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

/**
 * Aviso si la primera llave con fila tiene un estado bloqueante (la cuenta
 * configurada no sirve y el asiento irá a la transitoria); `null` si sirve.
 */
export function defaultAccountProblemFor(
  rows: readonly MappingRowLike[] | null | undefined,
  ...keys: readonly string[]
): string | null {
  for (const key of keys) {
    const row = (rows ?? []).find((r) => r?.mapping_key === key);
    if (!row) continue;
    return isBlockedRow(row) ? DEFAULT_ACCOUNT_BLOCKED_MESSAGE : null;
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
export function defaultAccountLabel(
  hint: AccountHint | null | undefined,
  blocked = false,
): string {
  if (blocked) return 'Por defecto: no sirve, va a Partidas por clasificar';
  return hint?.code
    ? `Por defecto: ${accountCodeNameLabel(hint.code, hint.name)}`
    : 'Por defecto';
}

/**
 * Rojo para el rótulo de una lista cuando la fila no tiene cuenta propia y la
 * cuenta por defecto no sirve (`defaultAccountProblemFor`); si no, sin clase.
 * Va con `!` porque la tabla y la tarjeta compartidas fijan su propio color.
 */
export function defaultAccountLabelClass(
  code: string | null | undefined,
  problem: string | null | undefined,
): string {
  return problem && !code?.trim() ? '!text-error' : '';
}
