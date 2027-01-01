/**
 * PLAN_MODULES — commercial plan lines, the plan switches, the sale-flow
 * decision and the paywall copy.
 *
 * QUI-1092: NO plan hides or blocks a module any more. The module matrix
 * (`plan_module_rules`, `PLAN_MATRIX`, the API route map and the backend
 * `PlanAccessGuard`) is retired: every module is open on every plan; what a
 * store sees still depends on its industries and its own configuration.
 * Plans differ ONLY by switches of the plan (`PLAN_SWITCH_KEYS`), columns of
 * `subscription_plans` editable from Super Admin → Planes. A switch that is
 * off keeps the feature visible: using it answers
 * `403 PLAN_MODULE_NOT_INCLUDED` with `reason` = the feature, and the panel
 * opens the upgrade paywall with the plans that include it.
 *
 * Canonical source. Same pattern as `module-industries.ts`: it lives in
 * `libs/shared-types` and is copied BYTE FOR BYTE to the two runtimes, because
 * no executable package is shared between Nest and Angular:
 *
 *   - apps/backend/src/common/access/plan-modules.ts
 *   - apps/frontend/src/app/shared/constants/plan-modules.ts
 *
 * `apps/backend/src/common/access/plan-modules.parity.spec.ts` fails if any
 * copy drifts. Edit this file, then copy it over both mirrors.
 *
 * Pure data + pure functions: no imports, no runtime dependencies.
 */

// ── Plan switches (QUI-680b, QUI-1092) ────────────────────────────────────

/**
 * Switches that tell plans apart, as the access gate exposes them
 * (`plan.switches`). The names are a contract (frontend access gate,
 * QUI-1094): never rename them.
 *   - `electronic_emission_enabled`: column; emission of electronic documents
 *     and electronic payroll (QUI-680b). Tri-state: `null` never restricts.
 *   - `ai_workflow_nodes_enabled`: NOT a column. Derived from the existing
 *     `subscription_plans.feature_matrix` key
 *     `flujos-automatizados-impulsados-con-ia` (`AI_WORKFLOWS_FEATURE_KEY`,
 *     see `aiWorkflowNodesFromFeatureMatrix`). Governs the AI nodes in
 *     workflows (LLM, audio transcription, voice, decision/classification
 *     models) AND Vex in the workflow editor.
 *   - `vex_editor_enabled`: column; Vex in the design editors: apps, pages
 *     and the workflow editor. «Diseñar con Vex» in workflows needs BOTH
 *     this switch and `ai_workflow_nodes_enabled` (QUI-1094).
 *   - `auto_accounting_enabled`: column; automatic journal entries of the
 *     business flows (sales, production, payments...). Manual accounting is
 *     never affected.
 *   - `auto_payment_validation_enabled`: column; automatic validation of
 *     payments with AI (QUI-1522). STRICT: only `true` grants it; `false`,
 *     `null` or a plan that cannot be resolved do not.
 */
export const PLAN_SWITCH_KEYS = [
  'electronic_emission_enabled',
  'ai_workflow_nodes_enabled',
  'vex_editor_enabled',
  'auto_accounting_enabled',
  'auto_payment_validation_enabled',
] as const;

export type PlanSwitchKey = (typeof PLAN_SWITCH_KEYS)[number];

/** Value of every switch of a plan; `null` = not defined, never restricts. */
export type PlanSwitches = Record<PlanSwitchKey, boolean | null>;

/** Features gated by a QUI-1092 switch (emission keeps its own gate). */
export type PlanFeature =
  | 'ai_workflow_nodes'
  | 'vex_editor'
  | 'auto_accounting'
  | 'auto_payment_validation';

export const PLAN_FEATURE_SWITCH: Readonly<Record<PlanFeature, PlanSwitchKey>> = {
  ai_workflow_nodes: 'ai_workflow_nodes_enabled',
  vex_editor: 'vex_editor_enabled',
  auto_accounting: 'auto_accounting_enabled',
  auto_payment_validation: 'auto_payment_validation_enabled',
};

/**
 * Existing `feature_matrix` key «Flujos Automatizados impulsados con IA»: the
 * single source of truth of `ai_workflow_nodes_enabled` (no column).
 */
export const AI_WORKFLOWS_FEATURE_KEY = 'flujos-automatizados-impulsados-con-ia';

/**
 * `ai_workflow_nodes_enabled` of a plan, read from its `feature_matrix`.
 *
 *   - The key is present (canonical array `[{ key, enabled }]` or the legacy
 *     object shape `{ [key]: boolean | { enabled } }`): `enabled === true`.
 *   - The key is absent and the plan belongs to a commercial line
 *     (`planLineForCode`): the ticket default of the line, «on only in IA
 *     Business» (`true` for the IA Business line, `false` for the others).
 *     IA Business carries the key; this only keeps a copy without it from
 *     losing what it has today.
 *   - The key is absent on any other plan (trial `trial-default`,
 *     `acceso-exclusivo*`, promotional, legacy): `null`, never restricts.
 *     The old module matrix never restricted those plans, so no new block is
 *     added to what already works. Super Admin can still restrict one by
 *     adding the key with `enabled: false`.
 */
export function aiWorkflowNodesFromFeatureMatrix(
  featureMatrix: unknown,
  planCode: string | null | undefined,
): boolean | null {
  const declared = featureMatrixValue(featureMatrix, AI_WORKFLOWS_FEATURE_KEY);
  if (declared !== undefined) return declared;
  const line = planLineForCode(planCode);
  return line ? line.id === 'ia_business' : null;
}

/** `true`/`false` when `key` is declared in the matrix, else `undefined`. */
function featureMatrixValue(matrix: unknown, key: string): boolean | undefined {
  if (Array.isArray(matrix)) {
    const item = matrix.find(
      (entry) =>
        !!entry && typeof entry === 'object' && (entry as { key?: unknown }).key === key,
    ) as { enabled?: unknown } | undefined;
    return item ? item.enabled === true : undefined;
  }
  if (matrix && typeof matrix === 'object' && key in matrix) {
    const value = (matrix as Record<string, unknown>)[key];
    if (value && typeof value === 'object') {
      return (value as { enabled?: unknown }).enabled === true;
    }
    return value === true;
  }
  return undefined;
}

// ── Module families (paywall copy only) ───────────────────────────────────

export const INVOICING_KEYS: readonly string[] = [
  'invoicing',
  'invoicing_invoices',
  'invoicing_resolutions',
  'invoicing_dian_config',
];

export const ACCOUNTING_KEYS: readonly string[] = [
  'accounting',
  'accounting_journal_entries',
  'accounting_chart_of_accounts',
  'accounting_fiscal_periods',
  'accounting_account_mappings',
  'accounting_flows_dashboard',
  'accounting_withholding_tax',
  'accounting_exogenous',
  'reports_accounting',
];

export const TAXES_KEYS: readonly string[] = ['taxes', 'taxes_ica'];

export const CARTERA_KEYS: readonly string[] = [
  'cartera_dashboard',
  'cartera_receivables',
  'cartera_payables',
  'cartera_aging',
];

export const PAYROLL_KEYS: readonly string[] = [
  'payroll',
  'payroll_employees',
  'payroll_runs',
  'payroll_settlements',
  'payroll_novelties',
  'payroll_advances',
  'payroll_pila',
  'payroll_settings',
  'reports_payroll',
];

export const FISCAL_KEYS: readonly string[] = [
  'fiscal_operations',
  'fiscal_dashboard',
  'fiscal_obligations',
  'fiscal_declarations',
  'fiscal_close',
  'fiscal_audit',
  'fiscal_rules',
];

// ── Commercial lines (seed and catalog grouping, never access) ────────────

export type PlanLineId = 'impulsa' | 'emprendedor' | 'empresarial' | 'ia_business';

export interface PlanLine {
  id: PlanLineId;
  name: string;
  /**
   * `subscription_plans.code` prefixes of the line. Monthly, quarterly and
   * annual variants share the prefix.
   */
  code_prefixes: readonly string[];
}

export const PLAN_LINES: readonly PlanLine[] = [
  { id: 'impulsa', name: 'Vendix Impulsa', code_prefixes: ['vendix-impulsa'] },
  { id: 'emprendedor', name: 'Emprendedor', code_prefixes: ['emprendedor-pro'] },
  { id: 'empresarial', name: 'Empresarial Pro', code_prefixes: ['empresarial-pro'] },
  { id: 'ia_business', name: 'IA Business', code_prefixes: ['ia-business'] },
];

/** Line of a plan code, or `null` when the plan belongs to no line. */
export function planLineForCode(code: string | null | undefined): PlanLine | null {
  if (!code) return null;
  const normalized = code.toLowerCase();
  return (
    PLAN_LINES.find((line) =>
      line.code_prefixes.some((prefix) => normalized.startsWith(prefix)),
    ) ?? null
  );
}

// ── Sale flow: the paywall never interrupts a sale ────────────────────────

/**
 * API prefixes a sale calls between opening the cart and closing the payment
 * (POS, «Cobrar» on an order, storefront checkout) under the invoicing,
 * withholding and fiscal APIs. Full sale path inventory:
 * docs/access/venta-endpoints.md.
 *
 * No plan blocks a module (QUI-1092), but the plan may still refuse to EMIT
 * (`electronic_emission_enabled`). `isSaleFlow` is the single place that
 * decides "this is a sale": while it holds, the frontend interceptor never
 * opens the paywall over a running sale. `plan-modules.sale-flow.spec.ts`
 * fails if the POS or the checkout calls an endpoint that is missing.
 */
export const SALE_FLOW_API_PREFIXES: readonly string[] = [
  // Cart: withholding the customer suffers, previewed on every cart change.
  '/api/store/withholding-tax/preview',
  // POS fiscal status (polling after payment) and its retry emission.
  '/api/store/invoicing/pos',
  // POS holder warning: emission status on mount, holder check per customer.
  '/api/store/invoicing/dian-config/emission-status',
  '/api/store/invoicing/holder-check',
  // POS confirmation modal lists the DIAN configs: GET of the list only. Kept
  // as a sale-flow entry so the POS never depends on the plan layer; writes on
  // `invoicing/dian-config` are open on every plan (QUI-680, QUI-1092).
  'GET /api/store/invoicing/dian-config$',
  // Order detail «Cobrar»: UVT threshold on mount, invoice notes after paying,
  // «Facturar» and the invoice PDF.
  '/api/store/invoicing/uvt-threshold',
  '/api/store/invoicing/orders/:id/emit',
  '/api/store/invoicing/:id/notes',
  '/api/store/invoicing/:id/pdf$',
  // POS split bill: invoice per financial account.
  '/api/store/invoicing/financial-accounts/:id/emit',
];

/**
 * Panel and storefront routes where a sale is in progress (cart open, payment
 * running). While the user is on one of them the frontend never opens the
 * paywall, whatever endpoint answered `PLAN_MODULE_NOT_INCLUDED`.
 */
export const SALE_FLOW_UI_ROUTES: readonly string[] = [
  '/admin/pos',
  '/admin/orders/:id',
  '/cart',
  '/checkout',
];

function normalizePath(raw: string | null | undefined): string {
  if (!raw) return '';
  // Query and hash go first: nothing in them may change the path decision.
  let path = String(raw).split('?')[0].split('#')[0];
  // Absolute URL (frontend `environment.apiUrl`): keep only the pathname. The
  // scheme counts only at the very start.
  const absolute = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(path);
  if (absolute) path = path.slice(absolute[0].length) || '/';
  return path.replace(/\/+$/, '').toLowerCase();
}

/**
 * Whole-segment prefix match. In a pattern, `:id` matches one numeric segment
 * and a trailing `$` makes the match exact (no sub-paths). An entry may start
 * with an HTTP method (`GET /api/...`): it then matches only that method, and
 * never when the caller does not say which method it is.
 */
function matchesEntry(
  path: string,
  entry: string,
  method?: string | null,
): boolean {
  const space = entry.indexOf(' ');
  if (space < 0) return matchesPrefix(path, entry);
  if (!method || method.toUpperCase() !== entry.slice(0, space)) return false;
  return matchesPrefix(path, entry.slice(space + 1));
}

function matchesPrefix(path: string, prefix: string): boolean {
  if (!prefix.includes(':') && !prefix.endsWith('$')) {
    return path === prefix || path.startsWith(`${prefix}/`);
  }
  const exact = prefix.endsWith('$');
  const wanted = (exact ? prefix.slice(0, -1) : prefix).split('/');
  const actual = path.split('/');
  if (exact ? actual.length !== wanted.length : actual.length < wanted.length) {
    return false;
  }
  return wanted.every((segment, i) =>
    segment === ':id' ? /^\d+$/.test(actual[i]) : segment === actual[i],
  );
}

/**
 * THE decision "this request belongs to a sale". True when the API path is a
 * sale endpoint, or when the UI route is a screen where a sale is in progress.
 * Accepts absolute URLs (`https://host/api/...`) and strips query and hash.
 * Pass `method` for API calls: some sale entries are bound to one method.
 */
export function isSaleFlow(context: {
  apiPath?: string | null;
  method?: string | null;
  uiRoute?: string | null;
}): boolean {
  const apiPath = normalizePath(context.apiPath);
  if (
    apiPath &&
    SALE_FLOW_API_PREFIXES.some((entry) => matchesEntry(apiPath, entry, context.method))
  ) {
    return true;
  }
  const uiRoute = normalizePath(context.uiRoute);
  return (
    !!uiRoute && SALE_FLOW_UI_ROUTES.some((prefix) => matchesPrefix(uiRoute, prefix))
  );
}

// ── Paywall copy ──────────────────────────────────────────────────────────

export interface PlanModuleFamily {
  id: string;
  name: string;
  /** One line of value, shown under the name in the paywall. */
  value: string;
  keys: readonly string[];
}

export const PLAN_MODULE_FAMILIES: readonly PlanModuleFamily[] = [
  {
    id: 'invoicing',
    name: 'Facturación electrónica',
    value: 'Emite facturas electrónicas válidas ante la DIAN sin límite.',
    keys: INVOICING_KEYS,
  },
  {
    id: 'accounting',
    name: 'Contabilidad automatizada',
    value: 'Cada venta, compra y pago se contabiliza solo, con tus reportes al día.',
    keys: [...ACCOUNTING_KEYS, ...TAXES_KEYS],
  },
  {
    id: 'cartera',
    name: 'Cartera',
    value: 'Controla cuentas por cobrar y por pagar con su vencimiento.',
    keys: CARTERA_KEYS,
  },
  {
    id: 'payroll',
    name: 'Nómina',
    value: 'Liquida nómina, prestaciones y PILA de tu equipo.',
    keys: PAYROLL_KEYS,
  },
  {
    id: 'fiscal',
    name: 'Operación fiscal',
    value: 'Calendario de obligaciones, declaraciones y cierre fiscal en un solo lugar.',
    keys: FISCAL_KEYS,
  },
  {
    id: 'ai_workflow_nodes',
    name: 'Flujos automatizados impulsados con IA',
    value: 'Pasos de IA en tus flujos (LLM, transcripción de audio, voz y modelos de decisión) y Vex en el editor de flujos.',
    keys: ['ai_workflow_nodes'],
  },
  {
    id: 'vex_editor',
    name: 'Vex en los editores de diseño',
    value: 'Diseña tus apps, tus páginas y tus flujos conversando con Vex.',
    keys: ['vex_editor'],
  },
  {
    id: 'auto_accounting',
    name: 'Contabilidad automática',
    value: 'Cada venta, compra, pago y producción genera su asiento contable sin que lo registres a mano.',
    keys: ['auto_accounting'],
  },
  {
    id: 'auto_payment_validation',
    name: 'Validación automática de pagos con IA',
    value: 'Vendix compara cada transferencia con el aviso del banco, revisa el comprobante con IA y valida el pago solo.',
    keys: ['auto_payment_validation'],
  },
];

/** Paywall family of a key or feature; `null` for keys outside the copy. */
export function planModuleFamily(key: string): PlanModuleFamily | null {
  return PLAN_MODULE_FAMILIES.find((family) => family.keys.includes(key)) ?? null;
}
