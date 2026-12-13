/**
 * Search and filter rules shared by the chart of accounts (PUC) and the
 * account mappings screens, in store and organization. Pure functions: the
 * whole PUC fits in memory, so everything runs on the client.
 */

// ── Text matching ────────────────────────────────────────────────────

import { normalizeText } from '../../../../../../shared/utils/highlight-parts';

export { highlightParts, normalizeText } from '../../../../../../shared/utils/highlight-parts';
export type { HighlightPart } from '../../../../../../shared/utils/highlight-parts';

// ── PUC classes ──────────────────────────────────────────────────────

/** Colombian PUC classes (first digit of the code). */
export const PUC_CLASS_LABELS: Record<string, string> = {
  '1': 'Activo',
  '2': 'Pasivo',
  '3': 'Patrimonio',
  '4': 'Ingresos',
  '5': 'Gastos',
  '6': 'Costos de ventas',
  '7': 'Costos de producción',
  '8': 'Cuentas de orden deudoras',
  '9': 'Cuentas de orden acreedoras',
};

export function pucClassOf(code: string | null | undefined): string {
  const first = String(code ?? '').trim().charAt(0);
  return /\d/.test(first) ? first : '';
}

export function pucClassLabel(digit: string): string {
  return PUC_CLASS_LABELS[digit] ? `${digit} · ${PUC_CLASS_LABELS[digit]}` : digit;
}

// ── Chart of accounts tree ──────────────────────────────────────────

export interface PucAccountLike {
  id: number;
  code: string;
  name: string;
  parent_id?: number | null;
  nature?: string | null;
  is_active?: boolean;
  accepts_entries?: boolean;
  has_movements?: boolean;
}

export type PucNode<T extends PucAccountLike> = T & { children: PucNode<T>[] };

/**
 * Builds the hierarchy from the flat list (`parent_id`). An account whose
 * parent is not in the list becomes a root, so a partial list still renders.
 */
export function buildAccountTree<T extends PucAccountLike>(rows: T[]): PucNode<T>[] {
  const nodes = new Map<number, PucNode<T>>();
  for (const row of rows) nodes.set(row.id, { ...row, children: [] });
  const roots: PucNode<T>[] = [];
  for (const node of nodes.values()) {
    const parent = node.parent_id != null ? nodes.get(node.parent_id) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const byCode = (a: PucNode<T>, b: PucNode<T>) =>
    a.code.localeCompare(b.code, 'es', { numeric: true });
  const sort = (list: PucNode<T>[]) => {
    list.sort(byCode);
    for (const node of list) sort(node.children);
  };
  sort(roots);
  return roots;
}

export interface PucCriteria {
  search?: string;
  /** PUC class, one digit. */
  class_code?: string;
  /** PUC group, two digits. */
  group_code?: string;
  nature?: '' | 'debit' | 'credit';
  status?: '' | 'active' | 'inactive';
  accepts_entries?: '' | 'yes' | 'no';
  movements?: '' | 'with' | 'without';
}

export function hasPucCriteria(criteria: PucCriteria): boolean {
  return Object.values(criteria).some((value) => !!String(value ?? '').trim());
}

function hasPucAttributeFilters(criteria: PucCriteria): boolean {
  const { search: _search, ...rest } = criteria;
  return hasPucCriteria(rest);
}

export function accountMatchesPuc(account: PucAccountLike, criteria: PucCriteria): boolean {
  const code = String(account.code ?? '');
  if (criteria.class_code && !code.startsWith(criteria.class_code)) return false;
  if (criteria.group_code && !code.startsWith(criteria.group_code)) return false;
  if (criteria.nature && account.nature !== criteria.nature) return false;
  if (criteria.status === 'active' && account.is_active === false) return false;
  if (criteria.status === 'inactive' && account.is_active !== false) return false;
  if (criteria.accepts_entries === 'yes' && !account.accepts_entries) return false;
  if (criteria.accepts_entries === 'no' && account.accepts_entries) return false;
  if (criteria.movements === 'with' && !account.has_movements) return false;
  if (criteria.movements === 'without' && account.has_movements) return false;
  const search = normalizeText(criteria.search);
  if (search) {
    return normalizeText(code).includes(search) || normalizeText(account.name).includes(search);
  }
  return true;
}

export interface PucFilterResult<T extends PucAccountLike> {
  nodes: PucNode<T>[];
  /** Ancestors to open so every match is visible. */
  expand_ids: Set<number>;
  match_count: number;
}

/**
 * Keeps every matching account plus the ancestors needed to reach it, and
 * reports which ancestors to open. With only a text search, an account that
 * matches keeps its whole branch (collapsed) so it can still be explored; with
 * attribute filters only matching descendants stay.
 */
export function filterAccountTree<T extends PucAccountLike>(
  tree: PucNode<T>[],
  criteria: PucCriteria,
): PucFilterResult<T> {
  const expand_ids = new Set<number>();
  if (!hasPucCriteria(criteria)) {
    return { nodes: tree, expand_ids, match_count: countNodes(tree) };
  }
  const strict = hasPucAttributeFilters(criteria);
  let match_count = 0;

  const walk = (nodes: PucNode<T>[]): PucNode<T>[] => {
    const kept: PucNode<T>[] = [];
    for (const node of nodes) {
      const children = walk(node.children);
      const matches = accountMatchesPuc(node, criteria);
      if (matches) match_count++;
      if (children.length > 0) {
        expand_ids.add(node.id);
        kept.push({ ...node, children });
      } else if (matches) {
        kept.push({ ...node, children: strict ? [] : node.children });
      }
    }
    return kept;
  };

  return { nodes: walk(tree), expand_ids, match_count };
}

export function countNodes<T extends PucAccountLike>(tree: PucNode<T>[]): number {
  return tree.reduce((total, node) => total + 1 + countNodes(node.children), 0);
}

export function collectParentIds<T extends PucAccountLike>(tree: PucNode<T>[]): Set<number> {
  const ids = new Set<number>();
  const walk = (nodes: PucNode<T>[]) => {
    for (const node of nodes) {
      if (node.children.length > 0) {
        ids.add(node.id);
        walk(node.children);
      }
    }
  };
  walk(tree);
  return ids;
}

// ── Account mappings ─────────────────────────────────────────────────

/** Same values as the backend `MappingAccountStatus` (resolver decision). */
export type MappingAccountStatus =
  | 'ok'
  | 'equivalent'
  | 'meaning_mismatch'
  | 'missing'
  | 'inactive'
  | 'not_postable';

export interface MappingLike {
  mapping_key: string;
  account_code?: string | null;
  account_id?: number | null;
  description?: string | null;
  source?: 'store' | 'organization' | 'default';
  /** Who chose the account: the person or the system (default/proposal). */
  origin?: 'user' | 'system';
  account_status?: MappingAccountStatus;
  /** Name of the account in the store's plan for the row's code. */
  plan_account_name?: string | null;
  /** Name stored on the row by organization/store payloads (plan name for the code). */
  account_name?: string | null;
  /** Account the posting engine really uses when it is an equivalent. */
  effective_account_id?: number | null;
  effective_account_code?: string | null;
  effective_account_name?: string | null;
  /** Spanish reason sent by the backend when the row cannot be used as is. */
  reason_text?: string | null;
  /**
   * Suspense account the engine uses for this row in this plan (backend
   * preview, r1 H5). `null` = the plan has no place for it: the entries stay
   * pending. Absent = not resolved (e.g. system templates).
   */
  suspense_account_code?: string | null;
  suspense_account_name?: string | null;
  is_system_default?: boolean;
  /**
   * Receivable/payable member keys use the same account as the canonical key
   * and are edited there: `follows_key` is that key, `follows_label` its name.
   */
  follows_key?: string | null;
  follows_label?: string | null;
  /** Legacy separation: the account the merchant had saved on this key. */
  follows_notice?: string | null;
}

/**
 * One line for a row that follows another concept's account (read-only),
 * plus the notice when the merchant had saved another account on it.
 */
export function followsLineText(
  row: Pick<MappingLike, 'follows_key' | 'follows_label' | 'follows_notice'>,
): string | null {
  if (!row.follows_key) return null;
  if (row.follows_notice) return row.follows_notice;
  return `Usa la misma cuenta que «${row.follows_label || row.follows_key}»; cámbiala allí.`;
}

/**
 * Suffix that tells the person what the engine does with a red row, with the
 * suspense account the backend resolved for this plan (r1 H5): never a fixed
 * code the engine might not use.
 */
export function suspenseConsequence(row: MappingLike, options: MappingStatusOptions = {}): string {
  // A read-only screen cannot pick an account: it states what happens, not what to do.
  const until = options.readOnly ? 'Mientras no tenga una cuenta válida' : 'Mientras no elijas una';
  if (row.suspense_account_code) {
    const name = row.suspense_account_name || 'Partidas por Clasificar';
    return `${until}, los asientos de este concepto van a ${name} (${row.suspense_account_code}).`;
  }
  if (row.suspense_account_code === null) {
    return `Tu plan no tiene dónde crear la cuenta transitoria Partidas por Clasificar (2895 «Diversos» bajo 28): ${until.charAt(0).toLowerCase()}${until.slice(1)}, los asientos de este concepto quedan pendientes en Contabilidad.`;
  }
  return `${until}, los asientos de este concepto van a la cuenta transitoria Partidas por Clasificar de tu plan.`;
}

/**
 * `readOnly`: the screen only shows the state (organization Mapeos); the
 * texts then never ask the person to choose an account there.
 */
export interface MappingStatusOptions {
  readOnly?: boolean;
}

/**
 * r3 H10.5 — where the entries of a concept without a usable account go, for
 * texts that speak about the whole plan (the wizard step): the suspense
 * account the backend resolved, or the pending tray when the plan has no
 * place for it. Every row of one response carries the same preview.
 */
export function suspenseDestinationText(rows: readonly MappingLike[]): string {
  const previewed = rows.filter((r) => r.suspense_account_code !== undefined);
  const named = previewed.find((r) => !!r.suspense_account_code);
  if (named) {
    return `van a ${named.suspense_account_name || 'Partidas por Clasificar'} (${named.suspense_account_code})`;
  }
  if (previewed.length > 0) {
    return 'quedan pendientes en Contabilidad, porque tu plan no tiene dónde crear la cuenta transitoria Partidas por Clasificar (2895 «Diversos» bajo 28)';
  }
  return 'van a la cuenta transitoria Partidas por Clasificar de tu plan';
}

/**
 * r2 H6 — the one-line notice of the Contabilidad module, saying exactly what
 * the engine does with the blocking concepts (same rule as
 * `suspenseConsequence`): they post to the suspense account, or, when the plan
 * has no place for it, they wait in the pending tray. Null (no notice) when
 * nothing blocks. r15 H10: a plan with another numbering (no row resolves to an
 * account) still shows it: everything goes to the suspense account.
 */
export function suspenseNoticeText(
  rows: readonly MappingLike[],
  options: MappingStatusOptions = {},
): string | null {
  // r14 H12: a member that follows its canonical key inherits its red; only the
  // canonical row counts (same figure as the wizard).
  const blocking = rows.filter(
    (r) => !r.follows_key && isBlockingMappingStatus(r.account_status),
  );
  const n = blocking.length;
  if (n === 0) return null;
  // r14 H8: a read-only screen (consolidated organization) cannot pick an account.
  const action = (plural: boolean) =>
    options.readOnly
      ? `${plural ? 'se cambian' : 'se cambia'} en el asistente fiscal de la organización`
      : plural
        ? 'elige sus cuentas en Mapeos'
        : 'elige su cuenta en Mapeos';
  if (blocking.every((r) => r.suspense_account_code === null)) {
    return n === 1
      ? `1 concepto sin cuenta válida deja sus asientos pendientes: ${action(false)}`
      : `${n} conceptos sin cuenta válida dejan sus asientos pendientes: ${action(true)}`;
  }
  const name =
    blocking.find((r) => r.suspense_account_name)?.suspense_account_name ||
    'Partidas por Clasificar';
  return n === 1
    ? `1 concepto usa ${name}: ${action(false)}`
    : `${n} conceptos usan ${name}: ${action(true)}`;
}

/**
 * r14 H7 — the name shown next to a row's code: the account's name in the
 * plan when it exists there (never the Vendix catalog name of a default row).
 */
export function mappingPlanName(row: {
  plan_account_name?: string | null;
  account_name?: string | null;
  description?: string | null;
}): string {
  return row.plan_account_name || row.account_name || row.description || '';
}

/**
 * r14 H12 — concepts that count as a problem on screen: the canonical rows
 * only. A member that follows its canonical key inherits its state.
 */
export function countsAsProblem(row: Pick<MappingLike, 'follows_key'>): boolean {
  return !row.follows_key;
}

/** What the person sees per row. `equivalent` counts as usable (`ok`). */
export type MappingRowState = 'unassigned' | 'invalid' | 'ok';

const BLOCKING_STATUSES: MappingAccountStatus[] = [
  'meaning_mismatch',
  'inactive',
  'not_postable',
  'missing',
];

export function isBlockingMappingStatus(status: MappingAccountStatus | undefined): boolean {
  return !!status && BLOCKING_STATUSES.includes(status);
}

/**
 * r3 H1/H10 — the row state comes from the backend decision
 * (`account_status`), never from whether the system code exists in the plan
 * (`account_id`): an `equivalent` row whose system code is missing posts to
 * its equivalent (`ok`), and a `missing` row posts to the suspense account or
 * waits in the tray (`invalid`, red). Only a row without any decision (a
 * payload with no plan to decide against) and no account is `unassigned`.
 */
export function mappingRowState(row: MappingLike): MappingRowState {
  if (isBlockingMappingStatus(row.account_status)) return 'invalid';
  if (row.account_status) return 'ok';
  // No backend decision: never green. The row stays neutral until the plan
  // verdict arrives.
  return 'unassigned';
}

/**
 * Border colour of a row that cannot be used: red when the engine cannot post
 * to the configured account (suspense account or pending tray), amber when
 * the row has no account and no decision yet.
 */
export function mappingRowTone(row: MappingLike): 'error' | 'warning' | null {
  const state = mappingRowState(row);
  if (state === 'ok') return null;
  return state === 'unassigned' ? 'warning' : 'error';
}

/** Short reason shown on an invalid row, with what the engine will do. */
export function mappingProblemLabel(row: MappingLike, options: MappingStatusOptions = {}): string | null {
  const state = mappingRowState(row);
  if (state === 'unassigned') {
    return row.account_id == null
      ? 'Sin cuenta en el plan de cuentas'
      : 'Pendiente de verificar contra tu plan de cuentas';
  }
  if (state === 'ok') return null;
  let reason = row.reason_text
    ? asSentence(row.reason_text)
    : mappingFallbackReason(row);
  if (options.readOnly) {
    reason = reason.replace(/\s*Elige una subcuenta( auxiliar)?[^.]*\.$/, '');
  }
  return `${reason} ${suspenseConsequence(row, options)}`;
}

/**
 * The backend reason (`meaningMismatchText`) is a clause in lower case
 * without a final stop, so it can also follow «Requiere tu elección:». Shown
 * alone, before the consequence, it must read as a sentence (r8 H7).
 */
export function asSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;
  const capital = trimmed.charAt(0).toLocaleUpperCase('es') + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

function mappingFallbackReason(row: MappingLike): string {
  switch (row.account_status) {
    case 'inactive':
      return 'La cuenta está inactiva.';
    case 'not_postable':
      return 'Es una cuenta de agrupación: solo suma a sus subcuentas. Elige una subcuenta auxiliar que acepte movimientos.';
    case 'missing':
      return 'La cuenta no existe en el plan de cuentas.';
    default:
      return `En tu plan, ${row.account_code ?? 'esta cuenta'} es «${row.plan_account_name ?? 'otra cuenta'}»: no corresponde a este concepto. Elige una subcuenta.`;
  }
}

export interface MappingStatusLine {
  tone: 'success' | 'info' | 'error' | 'warning';
  text: string;
  /** r9 H8: a change not saved yet (clock icon, never a verdict). */
  pending?: boolean;
}

/**
 * The single line under each row: exactly what the posting engine does with
 * the concept (same decision the backend resolver returns).
 */
/** r5 H7 — a row edited on screen but not saved yet: neutral, no verdict. */
export const UNSAVED_MAPPING_LINE: MappingStatusLine = {
  tone: 'info',
  text: 'Cambio sin guardar: se aplicará al guardar',
  pending: true,
};

/**
 * The one line under a Mapeos row. `pending_account_id` = the account picked
 * on screen and not saved yet: the server's verdict is about the saved
 * account, so the row says it will apply on save instead of repeating it.
 */
export function mappingStatusLine(
  row: MappingLike,
  pending_account_id?: number | string | null,
  options: MappingStatusOptions = {},
): MappingStatusLine | null {
  // r14 H4: on an equivalent row the account on screen is the effective one.
  const shown_id =
    row.account_status === 'equivalent' && row.effective_account_id != null
      ? row.effective_account_id
      : row.account_id;
  if (
    pending_account_id != null &&
    pending_account_id !== '' &&
    Number(pending_account_id) !== Number(shown_id)
  ) {
    return UNSAVED_MAPPING_LINE;
  }
  if (row.account_status === 'equivalent') {
    return {
      tone: 'info',
      text: `Usamos ${row.effective_account_code ?? ''} «${row.effective_account_name ?? ''}», equivalente a la cuenta del sistema`,
    };
  }
  const problem = mappingProblemLabel(row, options);
  if (problem) return { tone: mappingRowState(row) === 'unassigned' ? 'warning' : 'error', text: problem };
  if (mappingRowState(row) !== 'ok' || row.account_id == null) return null;
  const is_system = row.origin ? row.origin === 'system' : row.source === 'default' || !!row.is_system_default;
  return { tone: 'success', text: is_system ? 'Cuenta del sistema' : 'Elegida por ti' };
}

export interface MappingCriteria {
  search?: string;
  group?: string;
  state?: '' | MappingRowState;
  class_code?: string;
}

export function hasMappingCriteria(criteria: MappingCriteria): boolean {
  return Object.values(criteria).some((value) => !!String(value ?? '').trim());
}

export function mappingMatches(
  row: MappingLike,
  criteria: MappingCriteria,
  texts: { concept: string; group_label: string; group_key: string },
): boolean {
  if (criteria.group && texts.group_key !== criteria.group) return false;
  if (criteria.state && mappingRowState(row) !== criteria.state) return false;
  // r14 H12: the problem filters list what the counts count (canonical rows).
  if (criteria.state && criteria.state !== 'ok' && !countsAsProblem(row)) return false;
  // r15 H8: the class filters by the code the row shows (the equivalent's, when used).
  const shown_code =
    row.account_status === 'equivalent' && row.effective_account_code
      ? row.effective_account_code
      : row.account_code;
  if (criteria.class_code && pucClassOf(shown_code) !== criteria.class_code) return false;
  const search = normalizeText(criteria.search);
  if (!search) return true;
  // r15 H8: also search what the row shows (effective account and plan name).
  return [
    texts.concept,
    texts.group_label,
    row.account_code,
    row.description,
    shown_code,
    row.effective_account_code,
    row.effective_account_name,
    row.plan_account_name,
    row.account_name,
  ].some((value) => normalizeText(value).includes(search));
}

// ── Session memory ───────────────────────────────────────────────────

const SESSION_PREFIX = 'vendix:accounting-finder:';

/** Filters survive leaving and coming back to the screen within the session. */
export function readSessionFilters<T extends object>(key: string, fallback: T): T {
  try {
    const raw = globalThis.sessionStorage?.getItem(SESSION_PREFIX + key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? { ...fallback, ...parsed } : fallback;
  } catch {
    return fallback;
  }
}

export function writeSessionFilters(key: string, value: object): void {
  try {
    globalThis.sessionStorage?.setItem(SESSION_PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: filters just won't be remembered.
  }
}
