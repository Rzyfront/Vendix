import { createSelector, createFeatureSelector } from '@ngrx/store';
import { AuthState } from './auth.reducer';
import {
  resolveOrganizationPublicHostname,
  resolveStorePublicHostname,
} from './public-link-domain.util';
import {
  FiscalArea,
  FiscalStatusBlock,
  fiscalAreaHasPendingSignal,
  FISCAL_AREAS,
  resolveFiscalScope,
  type FiscalScopeSource,
} from '../../models/fiscal-status.model';

export const selectAuthState = createFeatureSelector<AuthState>('auth');

export const selectUser = createSelector(
  selectAuthState,
  (state: AuthState) => state.user,
);

export const selectUserSettings = createSelector(
  selectAuthState,
  (state: AuthState) => state.user_settings,
);

export const selectStoreSettings = createSelector(
  selectAuthState,
  (state: AuthState) => state.store_settings,
);

export const selectOrganizationSettings = createSelector(
  selectUser,
  (user: any) =>
    user?.organizations?.organization_settings?.settings ||
    user?.store?.organizations?.organization_settings?.settings ||
    null,
);

export const selectPermissions = createSelector(
  selectAuthState,
  (state: AuthState) => state.permissions,
);

export const selectRoles = createSelector(
  selectAuthState,
  (state: AuthState) => state.roles,
);

export const selectTokens = createSelector(
  selectAuthState,
  (state: AuthState) => state.tokens,
);

export const selectAccessToken = createSelector(
  selectTokens,
  (tokens: any) => tokens?.access_token || null,
);

export const selectRefreshToken = createSelector(
  selectTokens,
  (tokens: any) => tokens?.refresh_token || null,
);

export const selectIsAuthenticated = createSelector(
  selectUser,
  (user: any) => !!user,
);

export const selectAuthLoading = createSelector(
  selectAuthState,
  (state: AuthState) => state.loading,
);

export const selectAuthError = createSelector(
  selectAuthState,
  (state: AuthState) => state.error,
);

export const selectPasswordResetEmailSent = createSelector(
  selectAuthState,
  (state: AuthState) => state.password_reset_email_sent,
);

export const selectUserRole = createSelector(selectUser, (user: any) => {
  // Handle both role (string) and roles (array) formats
  if (user?.role) {
    return user.role;
  }
  if (user?.roles && Array.isArray(user.roles) && user.roles.length > 0) {
    // Return the first role or the highest priority role
    return user.roles[0];
  }
  // Handle user_roles structure from backend
  if (
    user?.user_roles &&
    Array.isArray(user.user_roles) &&
    user.user_roles.length > 0
  ) {
    const firstRole = user.user_roles[0]?.roles?.name;
    return firstRole;
  }
  return null;
});

export const selectUserId = createSelector(
  selectUser,
  (user: any) => user?.id || null,
);

export const selectUserEmail = createSelector(
  selectUser,
  (user: any) => user?.email || null,
);

/**
 * Full name of the session user. The login payload is snake_case
 * (`first_name`/`last_name`); camelCase is kept for older persisted sessions.
 * Reading only camelCase made this always `null`, so the CRM "Nueva tarea" /
 * "Nueva oportunidad" modals preset the responsible as `Usuario #id`.
 */
export const selectUserName = createSelector(selectUser, (user: any) => {
  const first = user?.first_name ?? user?.firstName;
  const last = user?.last_name ?? user?.lastName;
  const full = [first, last].filter(Boolean).join(' ').trim();
  return full || user?.name || null;
});

export const selectIsAdmin = createSelector(
  selectUserRole,
  (role: string) =>
    role === 'super_admin' ||
    role === 'admin' ||
    role === 'SUPER_ADMIN' ||
    role === 'ADMIN',
);

export const selectIsOwner = createSelector(
  selectUserRole,
  (role: string) => role === 'owner' || role === 'OWNER',
);

export const selectIsManager = createSelector(
  selectUserRole,
  (role: string) => role === 'manager' || role === 'MANAGER',
);

export const selectIsEmployee = createSelector(
  selectUserRole,
  (role: string) =>
    role === 'employee' ||
    role === 'cashier' ||
    role === 'EMPLOYEE' ||
    role === 'CASHIER',
);

export const selectIsCustomer = createSelector(
  selectUserRole,
  (role: string) =>
    role === 'customer' ||
    role === 'viewer' ||
    role === 'CUSTOMER' ||
    role === 'VIEWER',
);

export const selectHasPermission = (permission: string) =>
  createSelector(selectPermissions, (permissions: string[]) =>
    permissions.includes(permission),
  );

export const selectHasAnyPermission = (permissions: string[]) =>
  createSelector(selectPermissions, (userPermissions: string[]) =>
    permissions.some((permission) => userPermissions.includes(permission)),
  );

export const selectHasRole = (role: string) =>
  createSelector(selectRoles, (roles: string[]) => roles.includes(role));

export const selectHasAnyRole = (roles: string[]) =>
  createSelector(selectRoles, (userRoles: string[]) =>
    roles.some((role) => userRoles.includes(role)),
  );

export const selectAuthInfo = createSelector(
  selectUser,
  selectIsAuthenticated,
  selectAuthLoading,
  selectPermissions,
  selectRoles,
  (
    user: any,
    isAuthenticated: boolean,
    loading: boolean,
    permissions: string[],
    roles: string[],
  ) => ({
    user,
    isAuthenticated,
    loading,
    permissions,
    roles,
  }),
);

export const selectUserOrganization = createSelector(
  selectUser,
  (user: any) => user?.organizations || null,
);

export const selectUserOrganizationName = createSelector(
  selectUserOrganization,
  (organization: any) => organization?.name || null,
);

export const selectUserOrganizationSlug = createSelector(
  selectUserOrganization,
  (organization: any) => organization?.slug || null,
);

// Organization onboarding selectors
export const selectOrganizationOnboarding = createSelector(
  selectUserOrganization,
  (organization: any) => organization?.onboarding || false,
);

export const selectNeedsOrganizationOnboarding = createSelector(
  selectOrganizationOnboarding,
  (onboarding: boolean) => !onboarding,
);

export const selectUserStore = createSelector(
  selectUser,
  (user: any) => user?.store || user?.stores || null,
);

export const selectUserStoreName = createSelector(
  selectUserStore,
  (store: any) => store?.name || null,
);

export const selectUserStoreSlug = createSelector(
  selectUserStore,
  (store: any) => store?.slug || null,
);

export const selectUserStoreType = createSelector(
  selectUserStore,
  (store: any) => store?.store_type || null,
);

/**
 * Snapshot of the store's `industries` array from the auth state's `user.store`
 * payload (login / env-switch response). The store object on the user may
 * not always include `industries` (the auth service builds `cleanStore`
 * with an explicit whitelist of fields — `industries` may be missing until
 * the auth service is updated to include it). The selector returns
 * `[]` in that case; `MenuFilterService` falls back to `['retail']`.
 *
 * This selector is only the snapshot fallback. The source of truth for
 * menu filtering is `store_settings.settings.general.industries` (read by
 * `MenuFilterService` via `storeSettings$`).
 */
export const selectUserIndustries = createSelector(
  selectUserStore,
  (store: any): string[] => {
    const industries = store?.industries;
    return Array.isArray(industries) ? industries : [];
  },
);

// Onboarding selectors
export const selectOnboardingCompleted = createSelector(
  selectAuthState,
  (state: AuthState) => state.onboarding_completed,
);

export const selectOnboardingCurrentStep = createSelector(
  selectAuthState,
  (state: AuthState) => state.onboarding_current_step,
);

export const selectOnboardingCompletedSteps = createSelector(
  selectAuthState,
  (state: AuthState) => state.onboarding_completed_steps,
);

export const selectNeedsOnboarding = createSelector(
  selectOnboardingCompleted,
  (onboardingCompleted: boolean) => !onboardingCompleted,
);

export const FISCAL_AREA_PANEL_UI_MAP: Record<FiscalArea, string[]> = {
  accounting: [
    'accounting',
    'accounting_journal_entries',
    'accounting_fiscal_periods',
    'accounting_chart_of_accounts',
    'accounting_reports',
    'accounting_account_mappings',
    'accounting_flows_dashboard',
    'cartera_dashboard',
    'cartera_receivables',
    'cartera_payables',
    'cartera_aging',
    'accounting_withholding_tax',
    'accounting_exogenous',
    'taxes_ica',
  ],
  payroll: [
    'payroll',
    'payroll_employees',
    'payroll_runs',
    'payroll_settlements',
    'payroll_advances',
    'payroll_settings',
  ],
  invoicing: [
    'invoicing',
    'invoicing_invoices',
    'invoicing_resolutions',
    'invoicing_dian_config',
  ],
};

/**
 * Fiscal keys of the areas that are not ACTIVE/LOCKED. Since F3 (R1, R3) the
 * fiscal state no longer hides modules of a store that owns its fiscal scope;
 * it only applies to the ORGANIZATION fiscal scope, unchanged until F3b
 * (DT-32). `FISCAL_AREA_PANEL_UI_MAP` and this helper go away after F3b.
 */
function getDisabledKeysByFiscalStatus(
  fiscalStatus: FiscalStatusBlock | null,
  organization: FiscalScopeSource | null,
): Set<string> {
  const disabled = new Set<string>();
  if (resolveFiscalScope(organization) !== 'ORGANIZATION') {
    return disabled;
  }
  for (const area of FISCAL_AREAS) {
    const state = fiscalStatus?.[area]?.state;
    if (state !== 'ACTIVE' && state !== 'LOCKED') {
      FISCAL_AREA_PANEL_UI_MAP[area].forEach((key) => disabled.add(key));
    }
  }
  return disabled;
}

export function resolveModuleEnabled(
  settings: any,
  moduleKey: 'accounting' | 'payroll' | 'invoicing',
  organizationSettings?: any,
): boolean {
  const fiscalStatus =
    organizationSettings?.fiscal_status || settings?.fiscal_status || null;
  const state = fiscalStatus?.[moduleKey]?.state;
  return state === 'ACTIVE' || state === 'LOCKED';
}

// Module flows selectors
export const selectModuleFlows = createSelector(
  selectStoreSettings,
  (storeSettings: any) => storeSettings?.module_flows || null,
);

export const selectFiscalStatus = createSelector(
  selectStoreSettings,
  selectOrganizationSettings,
  selectUserOrganization,
  (storeSettings: any, organizationSettings: any, organization: any) => {
    // F-198 (CP-pos-exclusive-tax-double-charge): el desempate debe ser el
    // mismo en pantalla y en papel. DT-17 (F3): un solo valor por defecto,
    // `resolveFiscalScope`. La columna es NOT NULL (default STORE), así que
    // el respaldo solo aplica a un payload sin `fiscal_scope`.
    const fiscalScope = resolveFiscalScope(organization);
    if (fiscalScope === 'ORGANIZATION') {
      return (organizationSettings?.fiscal_status || null) as FiscalStatusBlock | null;
    }
    return (storeSettings?.fiscal_status || null) as FiscalStatusBlock | null;
  },
);

// ────────────────────────────────────────────────────────────────────────
// F4 — Responsabilidad de IVA (gate "no responsable de IVA").
//
// Espejo EXACTO del helper backend `@common/helpers/vat-responsibility.helper`.
// Fuente: `fiscal_data` (scope-aware igual que `selectFiscalStatus`).
//   - tax_responsibilities incluye 'O-48'          ⇒ responsable (true)
//   - incluye 'O-49' SIN 'O-48'                     ⇒ NO responsable (false)
//   - fallback tax_regime COMUN/GRAN_CONTRIBUYENTE  ⇒ true; SIMPLIFICADO ⇒ false
//   - indeterminado                                 ⇒ false (fail-closed, 2026-08-21)
//
// Cambio de default (2026-08-21): la rama indeterminada pasó de `true` a
// `false`. Razón: el 100% de los tenants arrancan con el módulo fiscal
// apagado y sin responsabilidad declarada; tratarlos como responsables
// equivalía a permitir cobro de IVA sin estar facultados para facturar
// electrónicamente. Fail-closed. Para vender con IVA, el tenant debe
// declarar `tax_responsibilities: ['O-48']` o pasar por el wizard fiscal.
// ────────────────────────────────────────────────────────────────────────
const VAT_RESPONSIBLE_CODE = 'O-48';
const VAT_NOT_RESPONSIBLE_CODE = 'O-49';

/**
 * Resuelve si el comercio es responsable de IVA. Fuente ÚNICA de verdad en
 * frontend para el predicado. Espejo del helper backend
 * `apps/backend/src/common/helpers/vat-responsibility.helper.ts` (mismo
 * algoritmo rama por rama). Exportada para especar — no la invoques fuera
 * de los selectores de este módulo.
 */
export function resolveIsVatResponsible(fiscalData: any): boolean {
  const responsibilities: string[] = Array.isArray(
    fiscalData?.tax_responsibilities,
  )
    ? (fiscalData.tax_responsibilities as unknown[]).filter(
        (c): c is string => typeof c === 'string',
      )
    : [];

  if (responsibilities.includes(VAT_RESPONSIBLE_CODE)) return true; // O-48
  if (responsibilities.includes(VAT_NOT_RESPONSIBLE_CODE)) return false; // O-49 sin O-48

  const regime =
    typeof fiscalData?.tax_regime === 'string' ? fiscalData.tax_regime : undefined;
  if (regime === 'COMUN' || regime === 'GRAN_CONTRIBUYENTE') return true;
  if (regime === 'SIMPLIFICADO') return false;

  return false; // indeterminado ⇒ NO responsable (fail-closed, 2026-08-21)
}

/**
 * `fiscal_data` del comercio, resuelto por fiscal_scope (mismo criterio que
 * `selectFiscalStatus`): ORGANIZATION lee org settings, si no, store settings.
 */
export const selectFiscalData = createSelector(
  selectStoreSettings,
  selectOrganizationSettings,
  selectUserOrganization,
  (storeSettings: any, organizationSettings: any, organization: any) => {
    // F-198 / DT-17: mismo desempate que `selectFiscalStatus`.
    const fiscalScope = resolveFiscalScope(organization);
    if (fiscalScope === 'ORGANIZATION') {
      return organizationSettings?.fiscal_data || null;
    }
    return storeSettings?.fiscal_data || null;
  },
);

/** `true` cuando el comercio es responsable de IVA (o indeterminado). */
export const selectIsVatResponsible = createSelector(
  selectFiscalData,
  (fiscalData: any) => resolveIsVatResponsible(fiscalData),
);

/**
 * Predicado de bloqueo POSITIVO: `true` cuando el comercio es
 * explícitamente NO responsable de IVA o su estado fiscal es
 * indeterminado (fail-closed desde 2026-08-21). Sólo devuelve `false`
 * cuando hay una declaración de responsabilidad POSITIVA (O-48) o un
 * régimen que la implica (COMUN / GRAN_CONTRIBUYENTE).
 */
export const selectIsExplicitlyNotVatResponsible = createSelector(
  selectFiscalData,
  (fiscalData: any) => !resolveIsVatResponsible(fiscalData),
);

export const selectFiscalArea = (area: FiscalArea) =>
  createSelector(selectFiscalStatus, (status) => status?.[area] || null);

export const selectActiveFiscalAreas = createSelector(
  selectFiscalStatus,
  (status) =>
    FISCAL_AREAS.filter((area) => {
      const state = status?.[area]?.state;
      return state === 'ACTIVE' || state === 'LOCKED';
    }),
);

/**
 * Si el comercio puede imprimir un desglose de IVA (tiquete POS, pantalla de
 * cobro). Exige DOS hechos independientes:
 *   1. el área fiscal `invoicing` está activa (el desglose está respaldado por
 *      configuración fiscal real, no por defaults);
 *   2. el comercio no es explícitamente no responsable de IVA.
 *
 * La mitad estricta es el módulo activo. `selectIsVatResponsible` conserva su
 * default permisivo (indeterminado ⇒ responsable) porque ese mismo predicado
 * gobierna el enforcement de escritura (`assertCanChargeVat`) y el modal de
 * `FiscalGateService` vía `selectIsExplicitlyNotVatResponsible`: invertirlo
 * abriría el gate de IVA a todo comercio sin datos fiscales cargados.
 *
 * Un comercio que nunca inició el wizard fiscal tiene `invoicing` en INACTIVE,
 * y es eso lo que mantiene el desglose fuera de su papel.
 */
export const selectPrintsVatBreakdown = createSelector(
  selectActiveFiscalAreas,
  selectIsVatResponsible,
  (activeAreas: FiscalArea[], isVatResponsible: boolean) =>
    activeAreas.includes('invoicing') && isVatResponsible,
);

export const selectPendingObligations = createSelector(
  selectFiscalStatus,
  (status) =>
    FISCAL_AREAS.filter((area) =>
      fiscalAreaHasPendingSignal(area, status?.[area]),
    ),
);

export const selectIsModuleFlowEnabled = (module: 'accounting' | 'payroll' | 'invoicing') =>
  createSelector(
    selectStoreSettings,
    selectOrganizationSettings,
    (storeSettings: any, organizationSettings: any) =>
      resolveModuleEnabled(storeSettings, module, organizationSettings),
  );

// Panel UI selectors
export const selectPanelUiConfig = createSelector(
  selectUserSettings,
  (userSettings: any) => userSettings?.config?.panel_ui || {},
);

export const selectSelectedAppType = createSelector(
  selectUserSettings,
  (userSettings: any) => userSettings?.app_type || 'ORG_ADMIN',
);

export const selectCurrentAppPanelUi = createSelector(
  selectPanelUiConfig,
  selectSelectedAppType,
  (panelUi: any, appType: string) => {
    // Support both new format (nested by app type) and old format (direct)
    if (panelUi && panelUi[appType]) {
      return panelUi[appType];
    }
    // Fallback to old format for backward compatibility
    return panelUi || {};
  },
);

export const selectIsModuleVisible = (moduleKey: string) =>
  createSelector(
    selectCurrentAppPanelUi,
    selectUserOrganization,
    selectFiscalStatus,
    (panelUi: any, organization: any, fiscalStatus: FiscalStatusBlock | null) => {
      if (panelUi?.[moduleKey] !== true) return false;
      const disabledKeys = getDisabledKeysByFiscalStatus(fiscalStatus, organization);
      return !disabledKeys.has(moduleKey);
    },
  );

/**
 * Keys switched on in the user's panel_ui for the current app. F3 (R1, R3):
 * neither the plan nor the fiscal state removes keys for a store that owns its
 * fiscal scope; the role's and the store's panel_ui still decide.
 */
export const selectVisibleModules = createSelector(
  selectCurrentAppPanelUi,
  selectUserOrganization,
  selectFiscalStatus,
  (panelUi: any, organization: any, fiscalStatus: FiscalStatusBlock | null) => {
    if (!panelUi || typeof panelUi !== 'object') return [];
    const disabledKeys = getDisabledKeysByFiscalStatus(fiscalStatus, organization);
    return Object.entries(panelUi)
      .filter(([key, visible]) => visible === true && !disabledKeys.has(key))
      .map(([key]) => key);
  },
);

// Default Panel UI selectors (new module detection)
export const selectDefaultPanelUi = createSelector(
  selectAuthState,
  (state: AuthState) => state.default_panel_ui,
);

/**
 * Selector unificado que lee `config.new_keys` calculado por el backend.
 * Estructura: { ORG_ADMIN: string[], STORE_ADMIN: string[], ... }
 *
 * El backend ya filtra por rol privilegiado y considera `panel_ui_seen_keys`,
 * por lo que el frontend solo necesita consumir el resultado.
 */
export const selectNewKeysByAppType = createSelector(
  selectUserSettings,
  (userSettings: any): Record<string, string[]> => {
    const newKeys = userSettings?.config?.new_keys;
    if (!newKeys || typeof newKeys !== 'object') return {};
    return newKeys as Record<string, string[]>;
  },
);

export const selectNewModuleKeys = createSelector(
  selectNewKeysByAppType,
  selectSelectedAppType,
  (newKeysByApp: Record<string, string[]>, appType: string): string[] => {
    const keys = newKeysByApp?.[appType];
    return Array.isArray(keys) ? keys : [];
  },
);

// Only count new modules for editable app types (ORG_ADMIN, STORE_ADMIN)
// STORE_ECOMMERCE and VENDIX_LANDING are not editable in settings modal
const EDITABLE_APP_TYPES = ['ORG_ADMIN', 'STORE_ADMIN'];

export const selectAllNewModuleCount = createSelector(
  selectNewKeysByAppType,
  (newKeysByApp: Record<string, string[]>): number => {
    let count = 0;
    for (const appType of EDITABLE_APP_TYPES) {
      const keys = newKeysByApp?.[appType];
      if (Array.isArray(keys)) count += keys.length;
    }
    return count;
  },
);

export const selectHasNewModules = createSelector(
  selectAllNewModuleCount,
  (count: number) => count > 0,
);

// Domain settings selector (primary domain; used by POS invoice links, CRM
// preview and settings). Prioridad: 1) dominio de la tienda, 2) dominio de la
// organización. Since QUI-980 the auth payload also carries non-primary
// STORE_HOME/STORE_LANDING rows for the sidebar link, so only primaries count.
const firstPrimary = (domains: any[] | null | undefined): any =>
  (domains ?? []).find((d) => d?.is_primary !== false) ?? null;

export const selectUserDomainSettings = createSelector(
  selectUser,
  (user: any) =>
    firstPrimary(user?.store?.domain_settings) ??
    firstPrimary(user?.store?.organizations?.domain_settings) ??
    // ORG_ADMIN login: user.organizations directly
    firstPrimary(user?.organizations?.domain_settings),
);

// Domain hostname selector (convenience selector)
export const selectUserDomainHostname = createSelector(
  selectUserDomainSettings,
  (domainSettings: any) => domainSettings?.hostname || null,
);

// Sidebar link of the store admin panel: the active store's own STORE_HOME /
// STORE_LANDING. No fallback to organization domains, which may belong to
// another store; null falls back to the slug.
export const selectStorePublicLinkHostname = createSelector(
  selectUser,
  (user: any): string | null =>
    resolveStorePublicHostname(user?.store?.domain_settings),
);

// Sidebar link of the organization admin panel: the organization's own
// ORG_LANDING. Ignores `user.store`, which login fills with the main store
// even in organization context.
export const selectOrganizationPublicLinkHostname = createSelector(
  selectUser,
  (user: any): string | null =>
    resolveOrganizationPublicHostname(
      user?.organizations?.domain_settings ??
        user?.store?.organizations?.domain_settings,
    ),
);
