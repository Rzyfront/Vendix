import type { PendingItem } from './fiscal-pending.model';

export type FiscalArea = 'invoicing' | 'accounting' | 'payroll';
export type FiscalStatusState = 'INACTIVE' | 'WIP' | 'ACTIVE' | 'LOCKED';

export type FiscalWizardStepId =
  | 'area_selection'
  | 'legal_data'
  | 'dian_config'
  | 'puc'
  | 'accounting_period'
  | 'default_taxes'
  | 'accounting_mappings'
  | 'initial_inventory'
  | 'payroll_config'
  | 'validation';

export interface FiscalStatusWizardState {
  selected_areas: FiscalArea[];
  step_sequence: FiscalWizardStepId[];
  current_step: FiscalWizardStepId | null;
  completed_steps: FiscalWizardStepId[];
  step_refs: Record<string, unknown>;
  step_data: Record<string, unknown>;
  started_at: string | null;
  updated_at: string | null;
}

export interface FiscalDetectorSignals {
  revenue_over_uvt?: boolean;
  transaction_volume?: boolean;
  b2b_invoices?: boolean;
  legal_person?: boolean;
  active_employees?: boolean;
  score?: number;
  evaluated_at?: string;
}

export interface FiscalAreaStatus {
  state: FiscalStatusState;
  wizard: FiscalStatusWizardState;
  detector_signals: FiscalDetectorSignals;
  locked_reasons: string[];
  activated_at: string | null;
  locked_at: string | null;
  updated_at: string | null;
}

export type FiscalStatusBlock = Record<FiscalArea, FiscalAreaStatus>;

export interface FiscalStatusReadResult {
  organization_id: number;
  store_id: number | null;
  fiscal_scope: 'STORE' | 'ORGANIZATION';
  fiscal_status: FiscalStatusBlock;
  store_statuses?: Array<{
    store_id: number;
    store_name: string;
    fiscal_status: FiscalStatusBlock;
  }>;
  /** F5: `finalize` ya no falla por pasos faltantes: responde lo que queda pendiente. */
  pending?: PendingItem[];
}

export const FISCAL_AREAS: FiscalArea[] = [
  'invoicing',
  'accounting',
  'payroll',
];

export const FISCAL_AREA_LABELS: Record<FiscalArea, string> = {
  invoicing: 'Facturación',
  accounting: 'Contabilidad',
  payroll: 'Nómina',
};

export const FISCAL_STEP_LABELS: Record<FiscalWizardStepId, string> = {
  area_selection: 'Áreas',
  legal_data: 'Datos legales',
  dian_config: 'Facturación electrónica',
  puc: 'Catálogo de cuentas',
  accounting_period: 'Periodo fiscal',
  default_taxes: 'Impuestos de venta',
  accounting_mappings: 'Cuentas automáticas',
  initial_inventory: 'Inventario',
  payroll_config: 'Nómina',
  validation: 'Revisión final',
};

/**
 * Human label of a wizard step. Unknown keys (a newer backend) are humanized
 * (`tax_review` → «Tax review») so the raw snake_case key never reaches the UI.
 */
export function fiscalStepLabel(step: string): string {
  const known = FISCAL_STEP_LABELS[step as FiscalWizardStepId];
  if (known) return known;
  const words = step.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
}

export const REQUIRED_STEPS_BY_AREA: Record<FiscalArea, FiscalWizardStepId[]> =
  {
    invoicing: ['legal_data', 'dian_config', 'default_taxes', 'validation'],
    accounting: [
      'legal_data',
      'puc',
      'accounting_period',
      'default_taxes',
      'accounting_mappings',
      'initial_inventory',
      'validation',
    ],
    payroll: ['legal_data', 'payroll_config', 'validation'],
  };

export const FISCAL_STEP_ORDER: FiscalWizardStepId[] = [
  'area_selection',
  'legal_data',
  'default_taxes',
  'puc',
  'accounting_period',
  'dian_config',
  'accounting_mappings',
  'initial_inventory',
  'payroll_config',
  'validation',
];

export function buildFiscalWizardSequence(
  areas: readonly FiscalArea[],
): FiscalWizardStepId[] {
  const required = new Set<FiscalWizardStepId>(['area_selection']);
  areas.forEach((area) =>
    REQUIRED_STEPS_BY_AREA[area].forEach((step) => required.add(step)),
  );
  return FISCAL_STEP_ORDER.filter((step) => required.has(step));
}

export function fiscalAreaHasPendingSignal(
  area: FiscalArea,
  status: FiscalAreaStatus | undefined,
): boolean {
  if (!status || status.state === 'ACTIVE' || status.state === 'LOCKED') {
    return false;
  }
  const signals = status.detector_signals || {};
  if (area === 'payroll') return signals.active_employees === true;
  return [
    signals.revenue_over_uvt,
    signals.transaction_volume,
    signals.b2b_invoices,
    signals.legal_person,
  ].some(Boolean);
}

/**
 * C6 (Parte C): the fiscal setup is complete when at least one area is
 * ACTIVE/LOCKED, none is mid-wizard (WIP) and no INACTIVE area still carries a
 * pending detector signal. `null` (status not loaded) is never complete, so
 * the «Asistente fiscal» entry stays visible.
 */
export function isFiscalSetupComplete(
  status: FiscalStatusBlock | null | undefined,
): boolean {
  if (!status) return false;
  let hasDone = false;
  for (const area of FISCAL_AREAS) {
    const area_status = status[area];
    if (!area_status) continue;
    if (area_status.state === 'ACTIVE' || area_status.state === 'LOCKED') {
      hasDone = true;
    } else if (area_status.state === 'WIP') {
      return false;
    } else if (fiscalAreaHasPendingSignal(area, area_status)) {
      return false;
    }
  }
  return hasDone;
}

/**
 * Wizard stages already done for the active fiscal status: the union of every
 * area's `wizard.completed_steps` plus every required step of an area that is
 * already ACTIVE/LOCKED. An area can be activated outside the wizard (backfill,
 * the invoicing activation flow), so its activation implies its stages even
 * when `completed_steps` was never written.
 */
export function completedFiscalSteps(
  status: FiscalStatusBlock | null | undefined,
  activeAreas: readonly FiscalArea[],
): ReadonlySet<FiscalWizardStepId> {
  const done = new Set<FiscalWizardStepId>();
  FISCAL_AREAS.forEach((area) =>
    status?.[area]?.wizard?.completed_steps?.forEach((step) => done.add(step)),
  );
  activeAreas.forEach((area) =>
    REQUIRED_STEPS_BY_AREA[area].forEach((step) => done.add(step)),
  );
  return done;
}

/**
 * What a fiscal entry of the Finanzas group needs before it is shown and its
 * URL opens: a fiscal area ACTIVE/LOCKED (`'any'` = at least one), or one
 * wizard stage completed.
 */
export type FiscalStageRequirement =
  | { area: FiscalArea | 'any' }
  | { step: FiscalWizardStepId };

/**
 * API surface of the logged-in app: ORG_ADMIN talks to `/organization/*`,
 * every other app to `/store/*`. Decides both the fiscal-status URL and the
 * permission its backend guard checks, so they can never diverge.
 */
export type FiscalStatusScope = 'store' | 'organization';

export function fiscalStatusScopeFor(appType: string | null | undefined): FiscalStatusScope {
  return appType === 'ORG_ADMIN' ? 'organization' : 'store';
}

/**
 * Permission that lets a user configure fiscal management (run the wizard,
 * finalize an area) on each surface. They are NOT interchangeable: the store
 * endpoints check the store permission and the organization endpoints the
 * organization one, so a store admin holding only the organization permission
 * would get 403 from `/store/settings/fiscal-status`.
 */
export const FISCAL_MANAGEMENT_PERMISSION_BY_SCOPE: Readonly<Record<FiscalStatusScope, string>> = {
  store: 'store:settings:fiscal_status:write',
  organization: 'organization:settings:fiscal_status:write',
};

/** Fiscal management permission required in the given app. */
export function fiscalManagementPermissionFor(appType: string | null | undefined): string {
  return FISCAL_MANAGEMENT_PERMISSION_BY_SCOPE[fiscalStatusScopeFor(appType)];
}

/**
 * Roles trusted to manage fiscal setup without the explicit permission.
 * `fiscalManagementGuard` and `MenuFilterService` share it so the wizard route
 * and its sidebar entry never disagree.
 */
export const FISCAL_MANAGEMENT_TRUSTED_ROLES: readonly string[] = [
  'owner',
  'super_admin',
  'STORE_OWNER',
  'ORG_OWNER',
];

/** What `canManageFiscal` reads from the auth facade. */
export interface FiscalManagementAccess {
  hasAnyRole(roles: string[]): boolean;
  hasPermission(permission: string): boolean;
  selectedAppType(): string | null | undefined;
}

/**
 * "May manage fiscal setup in the current app": a trusted role or the fiscal
 * management permission of the app (store or organization, never
 * interchangeable). Single rule for `fiscalManagementGuard` (wizard route) and
 * the «Asistente fiscal» sidebar entry.
 */
export function canManageFiscal(access: FiscalManagementAccess): boolean {
  return (
    access.hasAnyRole([...FISCAL_MANAGEMENT_TRUSTED_ROLES]) ||
    access.hasPermission(fiscalManagementPermissionFor(access.selectedAppType()))
  );
}

/** Organization fields that decide its fiscal scope. */
export interface FiscalScopeSource {
  fiscal_scope?: string | null;
  operating_scope?: string | null;
  account_type?: string | null;
}

/**
 * DT-17: the one default of `fiscal_scope` in the frontend (selectors, facade
 * and menu filter). The column is NOT NULL (default STORE), so the fallbacks
 * only apply to a payload without it.
 */
export function resolveFiscalScope(
  organization: FiscalScopeSource | null | undefined,
): 'STORE' | 'ORGANIZATION' {
  const value =
    organization?.fiscal_scope ??
    organization?.operating_scope ??
    (organization?.account_type === 'MULTI_STORE_ORG' ? 'ORGANIZATION' : 'STORE');
  return value === 'ORGANIZATION' ? 'ORGANIZATION' : 'STORE';
}

/**
 * Placeholder for "may manage fiscal setup in the current app": resolved at
 * check time to `fiscalManagementPermissionFor(appType)` or a trusted role.
 */
export const FISCAL_MANAGEMENT_REQUIREMENT = { fiscalManagement: true } as const;

/**
 * One permission requirement of a fiscal setup screen: a literal permission or
 * the app-scoped fiscal management requirement. A screen's requirements must
 * ALL be satisfied.
 */
export type FiscalSetupRequirement = string | typeof FISCAL_MANAGEMENT_REQUIREMENT;

export interface FiscalStageRouteGate {
  /** Route of the sidebar leaf; it also gates every URL below it. */
  route: string;
  requires: FiscalStageRequirement;
  /**
   * URLs below `route` that configure the stage itself, so they must stay
   * reachable before it is complete (the wizard, the invoicing activation and
   * the screens the wizard sends the owner to).
   */
  setupRoutes?: string[];
  /**
   * What a non-owner needs to configure the stage: every requirement must be
   * met. Shared by the sidebar setup entry and its URLs, so the menu and
   * `panelUiGuard` never disagree.
   */
  setupPermissions?: readonly FiscalSetupRequirement[];
  /** Read-only surface a permissioned reader keeps while the stage is missing. */
  readFallback?: { permission: string; route: string };
}

/**
 * Single source of the "stage of the fiscal wizard → Finanzas entry" rule.
 * `MenuFilterService` applies it to the sidebar leaf with the same route and
 * `panelUiGuard` applies it to the URL, so an entry hidden from the menu does
 * not open by typing its route either. Gastos is deliberately absent: it is
 * always available.
 */
export const FISCAL_STAGE_ROUTE_GATES: readonly FiscalStageRouteGate[] = [
  {
    route: '/admin/fiscal',
    requires: { area: 'any' },
    setupRoutes: ['/admin/fiscal/wizard', '/admin/fiscal/activation'],
    // Same rule as `fiscalManagementGuard`, the guard of the wizard route.
    setupPermissions: [FISCAL_MANAGEMENT_REQUIREMENT],
  },
  { route: '/admin/taxes', requires: { step: 'default_taxes' } },
  {
    route: '/admin/invoicing',
    requires: { area: 'invoicing' },
    setupRoutes: [
      '/admin/invoicing/activation',
      '/admin/invoicing/dian-config',
      '/admin/invoicing/resolutions',
    ],
    // The activation screen saves through `invoicing:write` (dian-config) and
    // reads/finalizes the area through the fiscal status endpoints.
    setupPermissions: ['invoicing:write', FISCAL_MANAGEMENT_REQUIREMENT],
    readFallback: {
      permission: 'invoicing:received:read',
      route: '/admin/invoicing/received-documents',
    },
  },
  { route: '/admin/accounting', requires: { area: 'accounting' } },
  // Cartera left Contabilidad (QUI-1113) but keeps its accounting-area gate.
  { route: '/admin/cartera', requires: { area: 'accounting' } },
  { route: '/admin/payroll', requires: { area: 'payroll' } },
];

function isUnder(path: string, route: string): boolean {
  return path === route || path.startsWith(`${route}/`);
}

/** Gate whose route is the exact route of a sidebar leaf. */
export function fiscalStageGateForRoute(
  route: string | undefined,
): FiscalStageRouteGate | null {
  if (!route) return null;
  return FISCAL_STAGE_ROUTE_GATES.find((gate) => gate.route === route) ?? null;
}

/** Setup requirements of the gate on `route` (empty when it has none). */
export function fiscalSetupPermissionsFor(route: string): readonly FiscalSetupRequirement[] {
  return fiscalStageGateForRoute(route)?.setupPermissions ?? [];
}

/** Gate covering a URL (query and fragment ignored), or null. */
export function fiscalStageGateForUrl(url: string): FiscalStageRouteGate | null {
  const path = url.split(/[?#]/)[0];
  return FISCAL_STAGE_ROUTE_GATES.find((gate) => isUnder(path, gate.route)) ?? null;
}

/** True when the URL is one of the gate's setup screens. */
export function isFiscalStageSetupUrl(
  gate: FiscalStageRouteGate,
  url: string,
): boolean {
  const path = url.split(/[?#]/)[0];
  return (gate.setupRoutes ?? []).some((route) => isUnder(path, route));
}

/** True when the URL is inside the gate's read-only fallback surface. */
export function isFiscalStageReadFallbackUrl(
  gate: FiscalStageRouteGate,
  url: string,
): boolean {
  if (!gate.readFallback) return false;
  return isUnder(url.split(/[?#]/)[0], gate.readFallback.route);
}

export function isFiscalStageReady(
  requires: FiscalStageRequirement,
  activeAreas: readonly FiscalArea[],
  status: FiscalStatusBlock | null | undefined,
): boolean {
  if ('area' in requires) {
    return requires.area === 'any'
      ? activeAreas.length > 0
      : activeAreas.includes(requires.area);
  }
  return completedFiscalSteps(status, activeAreas).has(requires.step);
}
