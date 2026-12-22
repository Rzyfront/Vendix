import {
  isBlockingMappingStatus,
  type MappingAccountStatus,
} from '../../private/modules/store/accounting/components/shared/accounting-finder';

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
  account_status?: MappingAccountStatus | null;
  /** Transitoria que usa el motor; `null` = los asientos quedan pendientes. */
  suspense_account_code?: string | null;
  suspense_account_name?: string | null;
}

/** Nombre de la transitoria cuando la fila no lo trae. */
const SUSPENSE_FALLBACK_NAME = 'Partidas por clasificar';

/** Con un estado bloqueante el motor NO usa la cuenta de la fila. */
function isBlockedRow(row: MappingRowLike): boolean {
  return isBlockingMappingStatus(row.account_status ?? undefined);
}

/** `null` = el plan no tiene dónde crear la transitoria: el asiento queda pendiente. */
function suspenseNameOf(row: MappingRowLike): string | null {
  if (row.suspense_account_code === null) return null;
  return row.suspense_account_name?.trim() || SUSPENSE_FALLBACK_NAME;
}

/** «no sirve, va a Partidas por Clasificar», con la transitoria que resolvió el backend. */
function blockedRowText(row: MappingRowLike): string {
  const suspense = suspenseNameOf(row);
  return suspense ? `no sirve, va a ${suspense}` : 'no sirve, queda pendiente';
}

/** La fila de la primera llave que exista. */
function firstRow(
  rows: readonly MappingRowLike[] | null | undefined,
  keys: readonly string[],
): MappingRowLike | undefined {
  for (const key of keys) {
    const row = (rows ?? []).find((r) => r?.mapping_key === key);
    if (row) return row;
  }
  return undefined;
}

/** Llaves de mapeo que aplica el motor por defecto en cada formulario. */
export const DEFAULT_MAPPING_KEYS = {
  revenue: 'invoice.validated.revenue',
  expense: 'expense.approved.expense',
  depreciationExpense: 'depreciation.monthly.depreciation_expense',
  accumulatedDepreciation: 'depreciation.monthly.accumulated_depreciation',
  assetCost: 'disposal.fixed_asset.asset_cost',
} as const;

/**
 * QUI-1234 — llaves de ingreso que la cuenta de la categoría de producto
 * reemplaza, por canal de venta. `wallet.debit.revenue` queda fuera a
 * propósito: el motor solo la usa en ajustes manuales de saldo, sin productos
 * ni categorías (`onWalletDebited`).
 */
const REVENUE_CHANNELS: readonly { key: string; label: string }[] = [
  { key: DEFAULT_MAPPING_KEYS.revenue, label: 'facturas' },
  { key: 'payment.received.revenue', label: 'ventas sin factura' },
  { key: 'credit_sale.created.revenue', label: 'ventas a crédito' },
  { key: 'layaway.completed.revenue', label: 'plan separé' },
];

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
  const row = firstRow(rows, keys);
  if (!row || !isBlockedRow(row)) return null;
  const suspense = suspenseNameOf(row);
  const destination = suspense
    ? `irán a ${suspense}`
    : 'quedarán pendientes en Contabilidad';
  return `La cuenta por defecto no sirve: los asientos ${destination}. Corrígela en Mapeos.`;
}

/** Versión corta del mismo aviso para listas: «no sirve, va a Partidas por Clasificar». */
export function defaultAccountBlockedTextFor(
  rows: readonly MappingRowLike[] | null | undefined,
  ...keys: readonly string[]
): string | null {
  const row = firstRow(rows, keys);
  return row && isBlockedRow(row) ? blockedRowText(row) : null;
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

/**
 * Aviso si la cuenta de ingreso por defecto no es la misma en todos los
 * canales de venta; `null` si todos usan la misma o no se conoce el mapeo.
 */
export function revenueChannelNoticeFor(
  rows: readonly MappingRowLike[] | null | undefined,
): string | null {
  const channels = REVENUE_CHANNELS.flatMap(({ key, label }) => {
    const blocked = defaultAccountBlockedTextFor(rows, key);
    if (blocked) return [{ label, account: blocked, id: blocked }];
    const hint = inheritedHintFor(rows, key);
    return hint
      ? [{ label, account: accountCodeNameLabel(hint.code, hint.name), id: hint.code }]
      : [];
  });
  if (new Set(channels.map((c) => c.id)).size < 2) return null;
  const detail = channels.map((c) => `${c.label} (${c.account})`).join('; ');
  return `Si la dejas vacía, la cuenta cambia según el canal: ${detail}. Puedes igualarlas en Mapeos.`;
}

/**
 * «Por defecto: 519595 · Otros» o, sin mapeo conocido, «Por defecto».
 * `blockedText` (`defaultAccountBlockedTextFor`) manda sobre la cuenta.
 */
export function defaultAccountLabel(
  hint: AccountHint | null | undefined,
  blockedText: string | null = null,
): string {
  if (blockedText) return `Por defecto: ${blockedText}`;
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
