import { Injectable, computed, inject } from '@angular/core';
import { Store } from '@ngrx/store';
import { Observable } from 'rxjs';
import { take } from 'rxjs/operators';
import { toSignal } from '@angular/core/rxjs-interop';
import * as AuthActions from './auth.actions';
import * as AuthSelectors from './auth.selectors';
import { AuthState } from './auth.reducer';
import { extractApiErrorMessage } from '../../utils/api-error-handler';
import { SessionService } from '../../services/session.service';
import type {
  OrganizationFiscalScope,
  OrganizationOperatingScope,
} from '../../models/organization.model';
import type { StartMenuPreference } from '../../utils/start-menu.util';
import { resolveFiscalScope, type FiscalArea } from '../../models/fiscal-status.model';

import type { HideablePanel, PanelOrder } from '../../../shared/constants/panel-order';
import { industriesSupportIngredients } from '../../../shared/constants/industry-modules.constant';
import { usesProductionDestinations } from '../../../shared/utils/production-site.util';

@Injectable({
  providedIn: 'root',
})
export class AuthFacade {
  private store = inject(Store<AuthState>);
  private sessionService = inject(SessionService);

  // ─── Observables (backward compatible) ────────────────────────────────────

  readonly user$ = this.store.select(AuthSelectors.selectUser);
  readonly userSettings$ = this.store.select(AuthSelectors.selectUserSettings);
  readonly tokens$ = this.store.select(AuthSelectors.selectTokens);
  readonly isAuthenticated$ = this.store.select(
    AuthSelectors.selectIsAuthenticated,
  );
  readonly loading$ = this.store.select(AuthSelectors.selectAuthLoading);
  readonly error$ = this.store.select(AuthSelectors.selectAuthError);

  // Role-based observables
  readonly userRole$ = this.store.select(AuthSelectors.selectUserRole);
  readonly userRoles$ = this.store.select(AuthSelectors.selectRoles);
  readonly userPermissions$ = this.store.select(
    AuthSelectors.selectPermissions,
  );
  readonly isAdmin$ = this.store.select(AuthSelectors.selectIsAdmin);
  readonly isOwner$ = this.store.select(AuthSelectors.selectIsOwner);
  readonly isManager$ = this.store.select(AuthSelectors.selectIsManager);
  readonly isEmployee$ = this.store.select(AuthSelectors.selectIsEmployee);
  readonly isCustomer$ = this.store.select(AuthSelectors.selectIsCustomer);

  // User info observables
  readonly userId$ = this.store.select(AuthSelectors.selectUserId);
  readonly userEmail$ = this.store.select(AuthSelectors.selectUserEmail);
  readonly userName$ = this.store.select(AuthSelectors.selectUserName);

  // Combined observables
  readonly authInfo$ = this.store.select(AuthSelectors.selectAuthInfo);

  // Onboarding observables
  readonly onboardingCompleted$ = this.store.select(
    AuthSelectors.selectOnboardingCompleted,
  );
  readonly onboardingCurrentStep$ = this.store.select(
    AuthSelectors.selectOnboardingCurrentStep,
  );
  readonly onboardingCompletedSteps$ = this.store.select(
    AuthSelectors.selectOnboardingCompletedSteps,
  );
  readonly needsOnboarding$ = this.store.select(
    AuthSelectors.selectNeedsOnboarding,
  );

  // Organization and Store observables
  readonly userOrganization$ = this.store.select(
    AuthSelectors.selectUserOrganization,
  );
  readonly userOrganizationName$ = this.store.select(
    AuthSelectors.selectUserOrganizationName,
  );
  readonly userOrganizationSlug$ = this.store.select(
    AuthSelectors.selectUserOrganizationSlug,
  );

  // Organization onboarding observables
  readonly organizationOnboarding$ = this.store.select(
    AuthSelectors.selectOrganizationOnboarding,
  );
  readonly needsOrganizationOnboarding$ = this.store.select(
    AuthSelectors.selectNeedsOrganizationOnboarding,
  );

  readonly userStore$ = this.store.select(AuthSelectors.selectUserStore);
  readonly userStoreName$ = this.store.select(
    AuthSelectors.selectUserStoreName,
  );
  readonly userStoreSlug$ = this.store.select(
    AuthSelectors.selectUserStoreSlug,
  );
  readonly userStoreType$ = this.store.select(
    AuthSelectors.selectUserStoreType,
  );
  readonly userIndustries$ = this.store.select(
    AuthSelectors.selectUserIndustries,
  );

  // Store settings observables
  readonly storeSettings$ = this.store.select(AuthSelectors.selectStoreSettings);
  readonly fiscalStatus$ = this.store.select(AuthSelectors.selectFiscalStatus);
  readonly activeFiscalAreas$ = this.store.select(
    AuthSelectors.selectActiveFiscalAreas,
  );
  readonly pendingFiscalObligations$ = this.store.select(
    AuthSelectors.selectPendingObligations,
  );
  // F4 — Responsabilidad de IVA (gate "no responsable de IVA").
  readonly fiscalData$ = this.store.select(AuthSelectors.selectFiscalData);
  readonly isVatResponsible$ = this.store.select(
    AuthSelectors.selectIsVatResponsible,
  );
  readonly isVatBlocked$ = this.store.select(
    AuthSelectors.selectIsExplicitlyNotVatResponsible,
  );
  readonly printsVatBreakdown$ = this.store.select(
    AuthSelectors.selectPrintsVatBreakdown,
  );

  // Panel UI observables
  readonly panelUiConfig$ = this.store.select(
    AuthSelectors.selectPanelUiConfig,
  );
  readonly selectedAppType$ = this.store.select(
    AuthSelectors.selectSelectedAppType,
  );
  readonly currentAppPanelUi$ = this.store.select(
    AuthSelectors.selectCurrentAppPanelUi,
  );
  readonly visibleModules$ = this.store.select(
    AuthSelectors.selectVisibleModules,
  );

  // New module detection observables
  readonly defaultPanelUi$ = this.store.select(
    AuthSelectors.selectDefaultPanelUi,
  );
  readonly hasNewModules$ = this.store.select(AuthSelectors.selectHasNewModules);
  readonly newModuleCount$ = this.store.select(
    AuthSelectors.selectAllNewModuleCount,
  );
  readonly newModuleKeys$ = this.store.select(
    AuthSelectors.selectNewModuleKeys,
  );

  // Domain settings observables
  readonly userDomainSettings$ = this.store.select(
    AuthSelectors.selectUserDomainSettings,
  );
  readonly userDomainHostname$ = this.store.select(
    AuthSelectors.selectUserDomainHostname,
  );
  // Sidebar header link (QUI-980): store home/landing, or organization landing.
  readonly storePublicLinkHostname$ = this.store.select(
    AuthSelectors.selectStorePublicLinkHostname,
  );
  readonly organizationPublicLinkHostname$ = this.store.select(
    AuthSelectors.selectOrganizationPublicLinkHostname,
  );

  // ─── Signal parallels (Angular 20 — backward compatible) ──────────────────
  // Consumers can migrate from `| async` / `take(1)` to these signals.
  // Naming: same as Observable but without the `$` suffix.

  readonly user = toSignal(this.user$, { initialValue: null as any });
  readonly userSettings = toSignal(this.userSettings$, { initialValue: null as any });
  readonly tokens = toSignal(this.tokens$, { initialValue: null as { access_token: string; refresh_token: string } | null });
  readonly isAuthenticated = toSignal(this.isAuthenticated$, { initialValue: false });
  readonly authLoading = toSignal(this.loading$, { initialValue: false });
  readonly authError = toSignal(this.error$, { initialValue: null });
  readonly passwordResetEmailSent = toSignal(
    this.store.select(AuthSelectors.selectPasswordResetEmailSent),
    { initialValue: false },
  );
  readonly userRole = toSignal(this.userRole$, { initialValue: null as string | null });
  readonly userRoles = toSignal(this.userRoles$, { initialValue: [] as string[] });
  readonly userPermissions = toSignal(this.userPermissions$, { initialValue: [] as string[] });
  readonly adminFlag = toSignal(this.isAdmin$, { initialValue: false });
  readonly ownerFlag = toSignal(this.isOwner$, { initialValue: false });
  readonly managerFlag = toSignal(this.isManager$, { initialValue: false });
  readonly employeeFlag = toSignal(this.isEmployee$, { initialValue: false });
  readonly customerFlag = toSignal(this.isCustomer$, { initialValue: false });
  readonly userId = toSignal(this.userId$, { initialValue: null as number | null });
  readonly userEmail = toSignal(this.userEmail$, { initialValue: null as string | null });
  readonly userName = toSignal(this.userName$, { initialValue: null as string | null });
  readonly authInfo = toSignal(this.authInfo$, { initialValue: null as any });
  readonly onboardingCompleted = toSignal(this.onboardingCompleted$, { initialValue: false });
  readonly onboardingCurrentStep = toSignal(this.onboardingCurrentStep$, { initialValue: undefined as string | undefined });
  readonly onboardingCompletedSteps = toSignal(this.onboardingCompletedSteps$, { initialValue: [] as string[] });
  readonly onboardingNeeded = toSignal(this.needsOnboarding$, { initialValue: false });
  readonly userOrganization = toSignal(this.userOrganization$, { initialValue: null as any });
  readonly userOrganizationName = toSignal(this.userOrganizationName$, { initialValue: null as string | null });
  readonly userOrganizationSlug = toSignal(this.userOrganizationSlug$, { initialValue: null as string | null });

  /**
   * Operating scope of the current user's organization.
   * Defaults to 'STORE' when the org payload is missing or has no scope set.
   * Drives org-level UI reactivity (menu filtering, scope-aware components).
   */
  readonly operatingScope = computed<OrganizationOperatingScope>(
    () => (this.userOrganization()?.operating_scope as OrganizationOperatingScope | undefined) ?? 'STORE',
  );
  /** DT-17: same default as the selectors and the menu filter. */
  readonly fiscalScope = computed<OrganizationFiscalScope>(() =>
    resolveFiscalScope(this.userOrganization()),
  );
  readonly organizationOnboarding = toSignal(this.organizationOnboarding$, { initialValue: null as any });
  readonly organizationOnboardingNeeded = toSignal(this.needsOrganizationOnboarding$, { initialValue: false });
  readonly userStore = toSignal(this.userStore$, { initialValue: null as any });
  readonly userStoreName = toSignal(this.userStoreName$, { initialValue: null as string | null });
  readonly userStoreSlug = toSignal(this.userStoreSlug$, { initialValue: null as string | null });
  readonly userStoreType = toSignal(this.userStoreType$, { initialValue: null as any });
  /**
   * Snapshot of the store's industries from the auth login response
   * (`user.store.industries`). Used by `MenuFilterService` as a fallback
   * for the case where `storeSettings$` has not loaded yet. The source
   * of truth is `store_settings.settings.general.industries`.
   * Initial value `[]` is required by `vendix-zoneless-signals` rules
   * for `toSignal` in facades.
   */
  readonly userIndustries = toSignal(this.userIndustries$, { initialValue: [] as string[] });
  /**
   * Capability resolver (Fase 0 consolidation): true if the active store
   * supports the `is_ingredient` product capacity. Source of truth is the
   * store settings cascade (settings → login → ['retail']); same priority
   * chain used by `isRestaurant` in product-create-page. Defaults to `false`
   * when the store has no industries loaded yet.
   */
  /**
   * Industrias de la tienda activa, resueltas por la cascada
   * `store_settings.general.industries` → respuesta de login → `[]`.
   *
   * Existe para que la cascada se escriba UNA vez. Estaba copiada literal en
   * `storeSupportsIngredients` y en `isRestaurant`, y una tercera copia era el
   * camino conocido a que dos predicados que deberían decidir lo mismo dejen de
   * hacerlo: basta que alguien arregle el orden de precedencia en una copia.
   *
   * El orden importa y no es intercambiable: los settings mandan porque son la
   * fuente de verdad; el login sólo cubre el hueco entre que la sesión abre y
   * que `storeSettings$` responde. Devolver `[]` en vez de `['retail']` es
   * deliberado — suponer una industria hace que una capacidad se ofrezca antes
   * de saber si aplica.
   */
  readonly storeIndustries = computed<string[]>(() => {
    const fromSettings = (this.storeSettings() as any)?.general?.industries as
      | string[]
      | undefined;
    const fromLogin = this.userIndustries();
    const industries =
      fromSettings ||
      (Array.isArray(fromLogin) ? fromLogin : null) ||
      [];
    return industries;
  });
  readonly storeSupportsIngredients = computed<boolean>(() => {
    return industriesSupportIngredients(this.storeIndustries());
  });
  /**
   * Capability resolver: true if the active store is a restaurant. Reads
   * the SAME industries cascade as `storeSupportsIngredients` (settings →
   * login → []) so the two stay in lockstep, and returns whether the list
   * includes `'restaurant'`. Source of truth is
   * `store_settings.settings.general.industries`. Defaults to `false` when
   * no industries are loaded yet.
   */
  readonly isRestaurant = computed<boolean>(() => {
    return this.storeIndustries().includes('restaurant');
  });
  /**
   * true si la tienda activa tiene la industria `service`: la única que ve
   * Estaciones de servicio, sus recordatorios y formularios de recepción. Espeja
   * `ServiceIndustryGuard` del backend, así la UI no llama endpoints que responden 403.
   */
  readonly isServiceIndustry = computed<boolean>(() => {
    return this.storeIndustries().includes('service');
  });
  /**
   * Capability resolver: true if the active store is a gym. Reads the SAME
   * industries cascade as `isRestaurant` (settings → login → []) so the two
   * stay in lockstep, and returns whether the list includes `'gym'`. Source
   * of truth is `store_settings.settings.general.industries`. Defaults to
   * `false` when no industries are loaded yet.
   */
  // T10 A2: delega en la misma cascada que `isRestaurant` (`storeIndustries`).
  // Antes reimplantaba la cascada `fromSettings || fromLogin || []` en línea
  // — mismo patrón del que A1 y A2 nos estan limpiando.
  readonly isGym = computed<boolean>(() =>
    this.storeIndustries().includes('gym'),
  );
  /** True if the active store includes `manufacturing` (same industries cascade). */
  readonly isManufacturing = computed<boolean>(() =>
    this.storeIndustries().includes('manufacturing'),
  );
  /**
   * The store routes producible sale lines to production (Stock / Producción
   * choice): restaurants (kitchen) and manufacturing (Planta). Mirrors the
   * backend `resolveLineDestinations` gate.
   */
  readonly usesProductionDestinations = computed<boolean>(() =>
    usesProductionDestinations(this.storeIndustries()),
  );
  /** True if the active store is a hotel (same industries cascade). */
  readonly isHospitality = computed<boolean>(() =>
    this.storeIndustries().includes('hospitality'),
  );
  readonly storeSettings = toSignal(this.storeSettings$, { initialValue: null as any });
  readonly fiscalStatus = toSignal(this.fiscalStatus$, { initialValue: null as any });
  readonly activeFiscalAreas = toSignal(this.activeFiscalAreas$, { initialValue: [] as FiscalArea[] });
  readonly pendingFiscalObligations = toSignal(this.pendingFiscalObligations$, { initialValue: [] as FiscalArea[] });
  // F4 — Responsabilidad de IVA. `isVatBlocked` = comercio explícitamente NO
  // responsable; indeterminado ⇒ initialValue `false` (no bloquea).
  readonly fiscalData = toSignal(this.fiscalData$, { initialValue: null as any });
  readonly isVatResponsible = toSignal(this.isVatResponsible$, { initialValue: true });
  readonly isVatBlocked = toSignal(this.isVatBlocked$, { initialValue: false });
  // `initialValue: false` es el inverso DELIBERADO de `isVatResponsible`: aquel
  // default sirve a un gate de bloqueo (no bloquear a quien no cargó datos),
  // este a una impresión. Un tiquete emitido antes de que NgRx rehidrate los
  // settings no debe imprimir un desglose de IVA que el comercio no puede
  // sustentar — el papel se va con el cliente y no se puede retractar.
  readonly printsVatBreakdown = toSignal(this.printsVatBreakdown$, { initialValue: false });
  readonly panelUiConfig = toSignal(this.panelUiConfig$, { initialValue: null as any });
  readonly selectedAppType = toSignal(this.selectedAppType$, { initialValue: null as any });
  readonly currentAppPanelUi = toSignal(this.currentAppPanelUi$, { initialValue: null as any });
  readonly visibleModules = toSignal(this.visibleModules$, { initialValue: [] as string[] });
  readonly defaultPanelUi = toSignal(this.defaultPanelUi$, { initialValue: null as any });
  readonly hasNewModules = toSignal(this.hasNewModules$, { initialValue: false });
  readonly newModuleCount = toSignal(this.newModuleCount$, { initialValue: 0 });
  readonly newModuleKeys = toSignal(this.newModuleKeys$, { initialValue: [] as string[] });
  readonly userDomainSettings = toSignal(this.userDomainSettings$, { initialValue: null as any });
  readonly userDomainHostname = toSignal(this.userDomainHostname$, { initialValue: null as string | null });

  // ─── Actions ──────────────────────────────────────────────────────────────

  login(
    email: string,
    password: string,
    store_slug?: string,
    organization_slug?: string,
    close_session_ids?: number[],
  ): void {
    this.store.dispatch(
      AuthActions.login({
        email,
        password,
        store_slug,
        organization_slug,
        ...(close_session_ids?.length ? { close_session_ids } : {}),
      }),
    );
  }

  loginCustomer(email: string, password: string, store_id: number): void {
    this.store.dispatch(
      AuthActions.loginCustomer({ email, password, store_id }),
    );
  }

  registerCustomer(data: {
    email: string;
    password?: string;
    first_name: string;
    last_name: string;
    store_id: number;
    phone?: string;
    document_type?: string;
    document_number?: string;
    contact_consent?: boolean;
    smart_ads_consent?: boolean;
  }): void {
    this.store.dispatch(AuthActions.registerCustomer(data));
  }

  /**
   * Cierra la sesión del usuario.
   * Usa SessionService para mostrar toast de éxito y coordinar el cierre limpio.
   */
  logout(options?: { redirect?: boolean }): void {
    // Usar SessionService para logout explícito con toast de éxito
    this.sessionService.terminateSession('explicit');
  }

  refreshToken(refresh_token: string): void {
    this.store.dispatch(AuthActions.refreshToken({ refresh_token }));
  }

  loadUser(): void {
    this.store.dispatch(AuthActions.loadUser());
  }

  refreshUser(): void {
    this.store.dispatch(AuthActions.refreshUser());
  }

  checkAuthStatus(): void {
    this.store.dispatch(AuthActions.checkAuthStatus());
  }

  clearAuthState(): void {
    this.store.dispatch(AuthActions.clearAuthState());
  }

  restoreAuthState(
    user: any,
    tokens: { access_token: string; refresh_token: string },
    permissions?: string[],
    roles?: string[],
    user_settings?: any,
    store_settings?: any,
    default_panel_ui?: Record<string, Record<string, boolean>>,
  ): void {
    this.store.dispatch(
      AuthActions.restoreAuthState({
        user,
        user_settings,
        store_settings,
        default_panel_ui,
        tokens,
        permissions,
        roles,
      }),
    );
  }

  forgotOwnerPassword(organization_slug: string | undefined, email: string): void {
    this.store.dispatch(
      AuthActions.forgotOwnerPassword({ organization_slug, email }),
    );
  }

  resetOwnerPassword(token: string, new_password: string): void {
    this.store.dispatch(
      AuthActions.resetOwnerPassword({ token, new_password }),
    );
  }

  forgotCustomerPassword(email: string, store_id: number): void {
    this.store.dispatch(
      AuthActions.forgotCustomerPassword({ email, store_id }),
    );
  }

  resetCustomerPassword(
    token: string,
    new_password: string,
    store_id?: number,
  ): void {
    this.store.dispatch(
      AuthActions.resetCustomerPassword({ token, new_password, store_id }),
    );
  }

  clearPasswordResetState(): void {
    this.store.dispatch(AuthActions.clearPasswordResetState());
  }

  verifyEmail(token: string): void {
    this.store.dispatch(AuthActions.verifyEmail({ token }));
  }

  resendVerification(email: string): void {
    this.store.dispatch(AuthActions.resendVerificationEmail({ email }));
  }

  // ─── Synchronous getters — powered by signals (no take(1) antipattern) ────

  getCurrentUser(): any {
    return this.user();
  }

  getUserSettings(): any {
    return this.userSettings();
  }

  getCurrentUserRole(): string | null {
    return this.userRole() ?? null;
  }

  isLoggedIn(): boolean {
    return this.isAuthenticated();
  }

  isAdmin(): boolean {
    return this.adminFlag();
  }

  isOwner(): boolean {
    return this.ownerFlag();
  }

  isLoading(): boolean {
    return this.authLoading();
  }

  getError(): string | null {
    const error = this.authError();
    if (error === null || error === undefined) {
      return null;
    } else if (typeof error === 'string') {
      return error;
    } else {
      // Handle NormalizedApiPayload by extracting the message
      return extractApiErrorMessage(error);
    }
  }

  setLoading(loading: boolean): void {
    this.store.dispatch(AuthActions.setLoading({ loading }));
  }

  setAuthError(error: string | null): void {
    this.store.dispatch(AuthActions.setError({ error }));
  }

  getTokens(): { access_token: string; refresh_token: string } | null {
    return this.tokens() ?? null;
  }

  // Permission methods
  hasPermission(permission: string): boolean {
    return this.userPermissions().includes(permission);
  }

  hasAnyPermission(permissions: string[]): boolean {
    const currentPermissions = this.userPermissions();
    return permissions.some((permission) => currentPermissions.includes(permission));
  }

  hasRole(role: string): boolean {
    return this.userRoles().includes(role);
  }

  hasAnyRole(roles: string[]): boolean {
    const currentRoles = this.userRoles();
    return roles.some((role) => currentRoles.includes(role));
  }

  /**
   * True si el usuario tiene el rol `carrier` (repartidor de la app interna
   * Vendix Repartos, app_type STORE_DELIVERY). Signal-derived — reactivo en
   * plantillas y consumible de forma síncrona por guards (`carrierGuard`).
   */
  readonly isCarrierFlag = computed(() => this.userRoles().includes('carrier'));

  /**
   * Getter síncrono para guards/servicios. Espeja `isCarrierFlag()`.
   */
  isCarrier(): boolean {
    return this.isCarrierFlag();
  }

  getPermissions(): string[] {
    return this.userPermissions();
  }

  getRoles(): string[] {
    return this.userRoles();
  }

  // Onboarding methods
  checkOnboardingStatus(): void {
    this.store.dispatch(AuthActions.checkOnboardingStatus());
  }

  setOnboardingCompleted(completed: boolean): void {
    this.store.dispatch(AuthActions.setOnboardingCompleted({ completed }));
  }

  // Synchronous onboarding getters
  isOnboardingCompleted(): boolean {
    return this.onboardingCompleted();
  }

  getOnboardingCurrentStep(): string | undefined {
    return this.onboardingCurrentStep();
  }

  getOnboardingCompletedSteps(): string[] {
    return this.onboardingCompletedSteps();
  }

  needsOnboarding(): boolean {
    return this.onboardingNeeded();
  }

  // Panel UI methods
  isModuleVisible(moduleKey: string): boolean {
    return this.visibleModules().includes(moduleKey);
  }

  getVisibleModules$(): Observable<string[]> {
    return this.visibleModules$;
  }

  /** `silent`: guarda sin el aviso «Configuración actualizada correctamente». */
  updateUserSettings(userSettings: any, options?: { silent?: boolean }): void {
    this.store.dispatch(
      AuthActions.updateUserSettings({
        user_settings: userSettings,
        silent: options?.silent,
      }),
    );
  }

  // Store settings methods
  updateStoreSettings(storeSettings: any): void {
    this.store.dispatch(
      AuthActions.updateStoreSettings({ store_settings: storeSettings }),
    );
  }

  /**
   * QUI-289 — refresca el logo de la tienda en el snapshot de auth tras un
   * guardado de Configuración, para que el sidebar y el header móvil lo
   * reflejen sin re-login. Espera la URL **firmada** que devuelve
   * `GET /store/settings`, no la clave S3 cruda del upload.
   */
  updateStoreLogo(logoUrl: string | null): void {
    this.store.dispatch(AuthActions.updateStoreLogo({ logo_url: logoUrl }));
  }

  /**
   * QUI-1003 — refresca el slug de la tienda en el snapshot de auth tras
   * editarlo, para que el sidebar y el cambio de entorno lo usen sin recargar.
   * Con `storeId` parcha esa tienda (la de la sesión y/o su entrada en
   * `user.stores`); sin él, la tienda de la sesión.
   */
  updateStoreSlug(slug: string, storeId?: number): void {
    this.store.dispatch(
      AuthActions.updateStoreSlug(
        storeId === undefined ? { slug } : { slug, store_id: storeId },
      ),
    );
  }

  patchFiscalStatus(fiscalStatus: any): void {
    const user = this.user();
    if (
      this.fiscalScope() === 'ORGANIZATION' &&
      user?.organizations?.organization_settings?.settings
    ) {
      this.store.dispatch(
        AuthActions.updateUser({
          user: {
            ...user,
            organizations: {
              ...user.organizations,
              organization_settings: {
                ...user.organizations.organization_settings,
                settings: {
                  ...user.organizations.organization_settings.settings,
                  fiscal_status: fiscalStatus,
                },
              },
            },
          },
        }),
      );
      return;
    }

    if (
      this.fiscalScope() === 'ORGANIZATION' &&
      user?.store?.organizations?.organization_settings?.settings
    ) {
      this.store.dispatch(
        AuthActions.updateUser({
          user: {
            ...user,
            store: {
              ...user.store,
              organizations: {
                ...user.store.organizations,
                organization_settings: {
                  ...user.store.organizations.organization_settings,
                  settings: {
                    ...user.store.organizations.organization_settings.settings,
                    fiscal_status: fiscalStatus,
                  },
                },
              },
            },
          },
        }),
      );
      return;
    }

    const storeSettings = this.storeSettings();
    if (storeSettings) {
      this.updateStoreSettings({
        ...storeSettings,
        fiscal_status: fiscalStatus,
      });
    }
  }

  getStoreSettings(): any {
    return this.storeSettings();
  }

  setDefaultPanelUi(default_panel_ui: Record<string, Record<string, boolean>>): void {
    this.store.dispatch(AuthActions.setDefaultPanelUi({ default_panel_ui }));
  }

  /** QUI-1395: pantalla de inicio y favoritos de la cuenta. */
  startMenuSynced(preference: StartMenuPreference): void {
    this.store.dispatch(AuthActions.startMenuSynced({ preference }));
  }

  /** QUI-1286: mapa de decisiones de banners guardado en la cuenta. */
  bannerDismissalsSynced(banner_dismissals: Record<string, unknown>): void {
    this.store.dispatch(AuthActions.bannerDismissalsSynced({ banner_dismissals }));
  }

  /** QUI-1392: orden propio del panel guardado en la cuenta (`null` = el de la tienda). */
  panelOrderSynced(panel_order: { STORE_ADMIN: PanelOrder } | null): void {
    this.store.dispatch(AuthActions.panelOrderSynced({ panel_order }));
  }

  /** QUI-1392: lo que la persona ocultó de su menú, guardado en la cuenta. */
  panelHiddenSynced(panel_hidden: Partial<Record<HideablePanel, PanelOrder>> | null): void {
    this.store.dispatch(AuthActions.panelHiddenSynced({ panel_hidden }));
  }

  /**
   * Marca keys del panel_ui como vistas — remueve el badge "Nuevo" de forma
   * persistente. Idempotente (puede llamarse múltiples veces).
   */
  markPanelUiSeen(keys: string[], app_type: string): void {
    this.store.dispatch(AuthActions.markPanelUiSeen({ keys, app_type }));
  }

  getUserId(): number | null {
    return this.userId() ?? null;
  }
}
