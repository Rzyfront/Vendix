import { Injectable, inject } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { of } from 'rxjs';
import { map, mergeMap, concatMap, catchError, tap, withLatestFrom, filter } from 'rxjs/operators';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { AuthService } from '../../services/auth.service';
import { OnboardingWizardService } from '../../services/onboarding-wizard.service';
import { PlanIntentRedirectService } from '../../services/plan-intent-redirect.service';
import { TokenRefreshTimerService } from '../../services/token-refresh-timer.service';
import { ToastService } from '../../../shared/components/toast/toast.service';
import {
  extractApiErrorMessage,
  normalizeApiPayload,
} from '../../utils/api-error-handler';
import { NavigationService } from '../../services/navigation.service';
import { AppConfigService } from '../../services/app-config.service';
import { ConfigFacade } from '../config';
import { AuthFacade } from './auth.facade';
import { isTokenExpired } from '../persistence';
import { VENDIX_BRAND_COLORS } from '../../constants/vendix-brand-colors';
import { ThemeService } from '../../services/theme.service';
import { UiScaleService } from '../../services/ui-scale.service';
import { ReadingPreferencesService } from '../../services/reading-preferences.service';
import { ManifestService } from '../../services/manifest.service';
import {
  BrandingConfig,
  DomainConfig,
} from '../../models/domain-config.interface';
import { TenantFacade } from '../tenant';
import * as AuthActions from './auth.actions';
import * as ConfigActions from '../config/config.actions';
import { takeAiConnectRoute } from '../../utils/ai-connect-intent';
import { isPresentableApiMessage } from '../../utils/parse-api-error';

/** QUI-1044: shown when a password reset fails without a presentable backend message. */
export const RESET_PASSWORD_LINK_INVALID_MESSAGE =
  'El enlace no es válido o caducó. Pide uno nuevo.';

/**
 * QUI-1044: a reset answered 200 with `success: false` (legacy
 * `ResponseService.error`) is a failure: it must never show "Contraseña
 * restablecida con éxito." nor redirect, because the password did not change.
 */
function throwIfResetFailed(response: unknown): void {
  const body = response as { success?: unknown; message?: unknown } | null;
  if (body?.success === false) {
    throw new Error(
      isPresentableApiMessage(body.message)
        ? body.message
        : RESET_PASSWORD_LINK_INVALID_MESSAGE,
    );
  }
}

@Injectable()
export class AuthEffects {
  private actions$ = inject(Actions);
  private authService = inject(AuthService);
  private router = inject(Router);
  private toast = inject(ToastService);
  private navigationService = inject(NavigationService);
  private configFacade = inject(ConfigFacade);
  private authFacade = inject(AuthFacade);
  private appConfigService = inject(AppConfigService);
  private themeService = inject(ThemeService);
  private uiScaleService = inject(UiScaleService);
  private readingPreferences = inject(ReadingPreferencesService);
  private manifestService = inject(ManifestService);
  private onboardingWizardService = inject(OnboardingWizardService);
  private tokenRefreshTimer = inject(TokenRefreshTimerService);
  private planIntentRedirect = inject(PlanIntentRedirectService);
  private tenantFacade = inject(TenantFacade);
  private store = inject(Store);

  login$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.login),
      mergeMap(({ email, password, store_slug, organization_slug, close_session_ids }) =>
        this.authService
          .login({
            email,
            password,
            store_slug,
            organization_slug,
            ...(close_session_ids?.length ? { close_session_ids } : {}),
          })
          .pipe(
            map((response) => {
              if (!response.data) throw new Error('Invalid response data');
              const data = response.data as any;
              return AuthActions.loginSuccess({
                user: data.user,
                user_settings: data.user_settings,
                store_settings: data.store_settings,
                default_panel_ui: data.default_panel_ui,
                tokens: {
                  access_token: data.access_token,
                  refresh_token: data.refresh_token,
                },
                permissions: data.permissions || [],
                roles: data.user.roles || [],
                message: response.message,
                updated_environment: response.updatedEnvironment,
                expires_in: data.expires_in,
              });
            }),
            catchError((error) =>
              of(
                AuthActions.loginFailure({ error: normalizeApiPayload(error) }),
              ),
            ),
          ),
      ),
    ),
  );

  loginCustomer$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.loginCustomer),
      mergeMap((loginData) =>
        this.authService.loginCustomer(loginData).pipe(
          map((response) => {
            if (!response.data) throw new Error('Invalid response data');
            const data = response.data as any;
            return AuthActions.loginCustomerSuccess({
              user: data.user,
              user_settings: data.user_settings,
              store_settings: data.store_settings,
              default_panel_ui: data.default_panel_ui,
              tokens: {
                access_token: data.access_token,
                refresh_token: data.refresh_token,
              },
              permissions: data.permissions || [],
              roles: data.user.roles || [],
              message: response.message,
              updated_environment: response.updatedEnvironment,
              expires_in: data.expires_in,
            });
          }),
          catchError((error) =>
            of(
              AuthActions.loginCustomerFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );

  loginSuccess$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AuthActions.loginSuccess, AuthActions.loginCustomerSuccess),
        tap(async (action) => {
          const { roles, updated_environment, expires_in } = action;
          const user = (action as { user?: unknown }).user;
          const isOwnerLogin = action.type === AuthActions.loginSuccess.type;
          // CRITICAL: Clear the logout flag on successful login
          if (typeof localStorage !== 'undefined') {
            localStorage.removeItem('vendix_logged_out_recently');
          }

          // Start proactive token refresh timer
          if (expires_in && expires_in > 0) {
            this.tokenRefreshTimer.startTimer(expires_in);
          }

          // Estaba conectando una IA (QUI-1385): vuelve a esa pantalla.
          const aiConnectRoute = isOwnerLogin ? takeAiConnectRoute() : null;

          // NOTA: El toast de bienvenida lo muestra el componente de login (contextual-login)
          // para dar un mensaje más personalizado según el contexto
          try {
            const currentConfig = this.configFacade.getCurrentConfig();
            // Si no hay environment actualizado, asumimos que no hay cambio de entorno
            // Pero para customers, queremos que se queden donde estan si es STORE_ECOMMERCE

            if (!currentConfig || !updated_environment) {
              // Normal flow if no environment update is needed (e.g. standard login)
              // But we should check if we are in ecommerce and user is customer
              if (aiConnectRoute) {
                await this.router.navigateByUrl(aiConnectRoute, { replaceUrl: true });
                return;
              }
              if (isOwnerLogin) void this.planIntentRedirect.openAfterLogin(user);
              return;
            }

            // 1. Construir la nueva configuración con el entorno del usuario
            const newConfig = this.appConfigService.updateEnvironmentForUser(
              currentConfig,
              updated_environment,
            );

            // 2. Despachar la acción para que el store y los demás servicios (RouteManager) se actualicen
            this.store.dispatch(
              ConfigActions.initializeAppSuccess({ config: newConfig }),
            );

            // 3. Esperar para que el router procese las nuevas rutas
            await new Promise((resolve) => setTimeout(resolve, 150));

            if (aiConnectRoute) {
              await this.router.navigateByUrl(aiConnectRoute, { replaceUrl: true });
              return;
            }

            // 4. Calcular la ruta de destino usando la NUEVA configuración
            const targetRoute = this.navigationService.redirectAfterLogin(
              roles || [],
              newConfig.domainConfig,
            );

            // 5. Navegar
            await this.router.navigateByUrl(targetRoute, { replaceUrl: true });

            // S5: a login that does not go to onboarding opens the purchase of the
            // plan chosen before signing up (no-op without a plan intent).
            if (isOwnerLogin) void this.planIntentRedirect.openAfterLogin(user);
          } catch (error) {
            console.error(
              '[AuthEffects] Error during post-login redirection:',
              error,
            );
            await this.router.navigateByUrl('/');
          }
        }),
      ),
    { dispatch: false },
  );

  registerCustomer$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.registerCustomer),
      mergeMap(({ type, ...registerData }) =>
        this.authService.registerCustomer(registerData).pipe(
          map((response) => {
            // Handle the API envelope first. The backend returns
            // { success: false, message, statusCode, ... } on error
            // (no `data` field). Treat that as a failure so the
            // downstream message reaches the modal's error mapper
            // instead of being shadowed by a generic "Invalid response
            // data" fallback.
            if (response?.success === false) {
              throw new Error(
                response?.message ?? 'Error al registrar el cliente',
              );
            }
            if (!response?.data) {
              throw new Error('Invalid response data');
            }
            return AuthActions.registerCustomerSuccess({
              user: response.data.user,
              user_settings: response.data.user_settings,
              store_settings: response.data.store_settings,
              tokens: {
                access_token: response.data.access_token,
                refresh_token: response.data.refresh_token,
              },
              permissions: response.data.permissions || [],
              roles: response.data.user.roles || [],
              updated_environment: response.updatedEnvironment,
            });
          }),
          catchError((error) =>
            of(
              AuthActions.registerCustomerFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );

  registerCustomerSuccess$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AuthActions.registerCustomerSuccess),
        tap(() => {
          this.toast.success('Cuenta creada exitosamente');
        }),
      ),
    { dispatch: false },
  );

  // Check onboarding status after successful login
  checkOnboardingAfterLogin$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.loginSuccess),
      mergeMap(({ user }) => {
        // Check if organization has onboarding flag set to true
        const organizationOnboarding = user.organizations?.onboarding;
        const emailVerified = user.email_verified;
        const hasCompleteProfile = user.first_name && user.last_name;
        const hasOrganization = user.organizations && user.organizations.name;

        // Consider onboarding completed if organization.onboarding is true
        const onboardingCompleted =
          organizationOnboarding &&
          emailVerified &&
          hasCompleteProfile &&
          hasOrganization;

        return of(
          AuthActions.checkOnboardingStatusSuccess({
            onboardingCompleted,
            currentStep: onboardingCompleted ? 'completed' : 'organization',
            completedSteps: onboardingCompleted
              ? ['email', 'user', 'organization', 'store', 'app_config']
              : [],
          }),
        );
      }),
    ),
  );

  logout$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.logout),
      tap(({ redirect }) => this.authService.logout({ redirect })),
      map(({ redirect }) => AuthActions.logoutSuccess({ redirect })),
    ),
  );
  logoutSuccess$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AuthActions.logoutSuccess),
        tap(() => {
          // Stop the token refresh timer
          this.tokenRefreshTimer.stopTimer();

          // Clear store state
          this.store.dispatch(AuthActions.clearAuthState());

          // Limpiar localStorage
          if (typeof localStorage !== 'undefined') {
            const keysToRemove = [
              'vendix_auth_state',
              'vendix_user_environment',
            ];
            keysToRemove.forEach((key) => localStorage.removeItem(key));

            // Limpiar claves legacy
            const legacyKeysToRemove = [
              'access_token',
              'refresh_token',
              'vendix_user_info',
              'user_settings',
              'permissions',
              'roles',
            ];
            legacyKeysToRemove.forEach((key) => localStorage.removeItem(key));

            // Establecer bandera de logout reciente
            localStorage.setItem(
              'vendix_logged_out_recently',
              Date.now().toString(),
            );
          }

          // NOTA: La navegación y toast son manejados por SessionService
        }),
      ),
    { dispatch: false },
  );
  refreshToken$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.refreshToken),
      mergeMap(() =>
        this.authService.refreshToken().pipe(
          map((response) => {
            const accessToken =
              response.data?.access_token || response.access_token;
            const refreshToken =
              response.data?.refresh_token || response.refresh_token;
            if (!accessToken) throw new Error('Invalid token response');
            return AuthActions.refreshTokenSuccess({
              tokens: {
                access_token: accessToken,
                refresh_token:
                  refreshToken ||
                  this.authFacade.getTokens()?.refresh_token ||
                  '',
              },
              attendance_enabled: (response.data ?? response)?.attendance_enabled,
              panel_order: (response.data ?? response)?.panel_order,
              voice_mode: (response.data ?? response)?.voice_mode,
            });
          }),
          catchError((error) =>
            of(
              AuthActions.refreshTokenFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  loadUser$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.loadUser),
      map(() => {
        const user = this.authFacade.getCurrentUser();
        if (user) {
          return AuthActions.loadUserSuccess({ user });
        } else {
          return AuthActions.loadUserFailure({
            error: 'No user found in state',
          });
        }
      }),
    ),
  );

  refreshUser$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.refreshUser),
      mergeMap(() =>
        this.authService.getCurrentUser().pipe(
          map((response) => {
            const user = response?.data ?? response;
            if (!user) {
              return AuthActions.refreshUserFailure({
                error: 'Invalid response from /auth/me',
              });
            }
            return AuthActions.refreshUserSuccess({ user });
          }),
          catchError((error) =>
            of(
              AuthActions.refreshUserFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  checkAuthStatus$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.checkAuthStatus),
      map(() => {
        try {
          const authState = localStorage.getItem('vendix_auth_state');
          if (authState) {
            const parsedState = JSON.parse(authState);
            if (parsedState.user && parsedState.tokens?.access_token) {
              if (isTokenExpired(parsedState.tokens.access_token)) {
                localStorage.removeItem('vendix_auth_state');
                return AuthActions.clearAuthState();
              }
              return AuthActions.restoreAuthState({
                user: parsedState.user,
                user_settings: parsedState.user_settings,
                store_settings: parsedState.store_settings,
                tokens: parsedState.tokens,
                permissions: parsedState.permissions || [],
                roles: parsedState.roles || [],
              });
            }
          }
        } catch (error) {
          localStorage.removeItem('vendix_auth_state');
        }
        return AuthActions.clearAuthState();
      }),
    ),
  );
  forgotOwnerPassword$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.forgotOwnerPassword),
      mergeMap(({ organization_slug, email }) =>
        this.authService.forgotOwnerPassword(organization_slug, email).pipe(
          map(() => AuthActions.forgotOwnerPasswordSuccess()),
          catchError((error) =>
            of(
              AuthActions.forgotOwnerPasswordFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  resetOwnerPassword$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.resetOwnerPassword),
      mergeMap(({ token, new_password }) =>
        this.authService.resetOwnerPassword(token, new_password).pipe(
          map((response) => {
            throwIfResetFailed(response);
            return AuthActions.resetOwnerPasswordSuccess();
          }),
          catchError((error) =>
            of(
              AuthActions.resetOwnerPasswordFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  forgotCustomerPassword$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.forgotCustomerPassword),
      mergeMap(({ email, store_id }) =>
        this.authService.forgotCustomerPassword(email, store_id).pipe(
          map((res) =>
            AuthActions.forgotCustomerPasswordSuccess({
              message: res?.message,
            }),
          ),
          catchError((error) =>
            of(
              AuthActions.forgotCustomerPasswordFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  resetCustomerPassword$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.resetCustomerPassword),
      mergeMap(({ token, new_password, store_id }) =>
        this.authService
          .resetCustomerPassword(token, new_password, store_id)
          .pipe(
          map((response) => {
            // The backend now answers 4xx (QUI-1044); a 200 with
            // `success: false` is still treated as a failure so the page shows
            // the error and does NOT navigate away.
            throwIfResetFailed(response);
            return AuthActions.resetCustomerPasswordSuccess();
          }),
          catchError((error) =>
            of(
              AuthActions.resetCustomerPasswordFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  verifyEmail$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.verifyEmail),
      mergeMap(({ token }) =>
        this.authService.verifyEmail(token).pipe(
          map(() => AuthActions.verifyEmailSuccess()),
          catchError((error) =>
            of(
              AuthActions.verifyEmailFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  resendVerificationEmail$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.resendVerificationEmail),
      mergeMap(({ email }) =>
        this.authService.resendVerification(email).pipe(
          map(() => AuthActions.resendVerificationEmailSuccess()),
          catchError((error) =>
            of(
              AuthActions.resendVerificationEmailFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );

  checkOnboardingStatus$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.checkOnboardingStatus),
      mergeMap(() => {
        // Use onboarding wizard service to check status
        return this.onboardingWizardService.getWizardStatus().pipe(
          map((response) => {
            if (response.success && response.data) {
              return AuthActions.checkOnboardingStatusSuccess({
                onboardingCompleted: response.data.onboarding_completed,
                currentStep: response.data.current_step,
                completedSteps: response.data.completed_steps || [],
              });
            } else {
              return AuthActions.checkOnboardingStatusFailure({
                error: 'Invalid response',
              });
            }
          }),
          catchError((error) =>
            of(
              AuthActions.checkOnboardingStatusFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        );
      }),
    ),
  );
  failureToast$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          AuthActions.forgotOwnerPasswordFailure,
          AuthActions.resetOwnerPasswordFailure,
          AuthActions.forgotCustomerPasswordFailure,
          AuthActions.resetCustomerPasswordFailure,
          AuthActions.verifyEmailFailure,
          AuthActions.resendVerificationEmailFailure,
        ),
        tap(({ error }) => {
          const errorMessage =
            typeof error === 'string' ? error : extractApiErrorMessage(error);
          this.toast.error(errorMessage, 'Error');
        }),
      ),
    { dispatch: false },
  );

  // Update User Settings
  updateUserSettings$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.updateUserSettings),
      // En orden: el PUT reemplaza `config` entero, así que el último gana
      // (p. ej. varios guardados del tamaño desde el menú, QUI-1229).
      concatMap(({ user_settings, silent }) =>
        this.authService.updateSettings(user_settings).pipe(
          map((response) => {
            if (response.success && response.data) {
              return AuthActions.updateUserSettingsSuccess({
                user_settings: response.data,
                silent,
              });
            }
            return AuthActions.updateUserSettingsFailure({
              error: 'Invalid response from server',
            });
          }),
          catchError((error) =>
            of(
              AuthActions.updateUserSettingsFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );

  updateUserSettingsSuccess$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AuthActions.updateUserSettingsSuccess),
        tap(({ silent }) => {
          // Preferencias de UI (p. ej. «Mostrar canceladas») se guardan sin aviso.
          if (silent) return;
          this.toast.success('Configuración actualizada correctamente');
        }),
      ),
    { dispatch: false },
  );

  updateUserSettingsFailure$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AuthActions.updateUserSettingsFailure),
        tap(({ error }) => {
          // QUI-1229: el tamaño en vista previa no se guardó; vuelve al anterior.
          this.uiScaleService.cancelPreview();
          const errorMessage =
            typeof error === 'string' ? error : extractApiErrorMessage(error);
          this.toast.error(errorMessage, 'Error al actualizar configuración');
        }),
      ),
    { dispatch: false },
  );

  // Mark Panel UI Seen — silent, idempotente, sin toasts
  markPanelUiSeen$ = createEffect(() =>
    this.actions$.pipe(
      ofType(AuthActions.markPanelUiSeen),
      mergeMap(({ keys, app_type }) =>
        this.authService.markPanelUiSeen(keys, app_type).pipe(
          map((response: any) => {
            if (response?.success && response.data?.config) {
              return AuthActions.markPanelUiSeenSuccess({
                config: response.data.config,
              });
            }
            return AuthActions.markPanelUiSeenFailure({
              error: 'Invalid response from server',
            });
          }),
          catchError((error) =>
            of(
              AuthActions.markPanelUiSeenFailure({
                error: normalizeApiPayload(error),
              }),
            ),
          ),
        ),
      ),
    ),
  );

  updateStoreSettingsSuccess$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(AuthActions.updateStoreSettingsSuccess),
        tap(() => {
          this.toast.success('Ajustes guardados');
        }),
      ),
    { dispatch: false },
  );

  // 🔥 Apply Theme — dos ejes: modo (light/dark/system) + estilo (preset)
  applyThemeEffect$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          AuthActions.loginSuccess,
          AuthActions.loginCustomerSuccess,
          AuthActions.restoreAuthState,
          AuthActions.updateUserSettingsSuccess,
        ),
        tap((action: any) => {
          // Defaults: modo 'light' (no sorprender al usuario con dark tras migrar),
          // estilo 'default' (sin tinte de superficies).
          let mode: 'light' | 'dark' | 'system' = 'light';
          let preset: 'default' | 'aura' | 'monocromo' | 'glass' = 'default';
          let uiScale: unknown;

          if (action.user_settings) {
            const prefs =
              action.user_settings.config?.preferences ||
              action.user_settings.preferences;
            // Eje modo (nuevo). Legacy sin theme_mode → 'light'.
            if (prefs?.theme_mode === 'dark' || prefs?.theme_mode === 'system') {
              mode = prefs.theme_mode;
            }
            // Eje estilo. Acepta strings legacy ('aura'|'monocromo'|'glass').
            if (prefs?.theme) {
              preset = prefs.theme as any;
            }
            uiScale = prefs?.ui_scale;
          }

          this.themeService.applyThemePreferences(mode, preset);
          this.uiScaleService.setSaved(uiScale);
          this.readingPreferences.setSaved(action.user_settings?.config?.reading);
        }),
      ),
    { dispatch: false },
  );

  // Apply branding colors from store_settings on login, restore, or settings update
  // Only applies on non-Vendix domains (custom domains use their own branding)
  applyBrandingFromStoreSettings$ = createEffect(
    () =>
      this.actions$.pipe(
        ofType(
          AuthActions.updateStoreSettingsSuccess,
          AuthActions.loginSuccess,
          AuthActions.loginCustomerSuccess,
          AuthActions.restoreAuthState,
        ),
        withLatestFrom(
          this.tenantFacade.isVendixDomain$,
          this.tenantFacade.domainConfig$,
        ),
        filter(([_, isVendixDomain]) => !isVendixDomain),
        tap(([action, , domainConfig]) => {
          const storeSettings = (action as any).store_settings;
          if (!storeSettings?.app) return;

          const app = storeSettings.app;
          // Fondo y textos con los que cargó el dominio: los mismos que tras recargar.
          const loaded = domainConfig?.customConfig?.branding;
          this.themeService.applyBranding({
            logo: { url: app.logo_url || '', alt: app.name || 'Store' },
            colors: {
              primary: app.primary_color,
              secondary: app.secondary_color,
              accent: app.accent_color || VENDIX_BRAND_COLORS.accent,
              background: loaded?.background_color || VENDIX_BRAND_COLORS.background,
              surface: loaded?.surface_color || VENDIX_BRAND_COLORS.surface,
              text: {
                primary: loaded?.text_color || VENDIX_BRAND_COLORS.text,
                secondary: loaded?.text_secondary_color || VENDIX_BRAND_COLORS.textSecondary,
                muted: loaded?.text_muted_color || VENDIX_BRAND_COLORS.textMuted,
              },
            },
            fonts: { primary: 'Inter' },
            favicon: app.favicon_url,
          });

          // Refresca el Web App Manifest con el branding del tenant post-login,
          // fusionando los campos de store_settings.app sobre el DomainConfig actual.
          if (domainConfig) {
            const brandedConfig: DomainConfig = {
              ...domainConfig,
              store_name: domainConfig.store_name || app.name,
              customConfig: {
                ...domainConfig.customConfig,
                branding: {
                  ...domainConfig.customConfig?.branding,
                  name: app.name ?? domainConfig.customConfig?.branding?.name,
                  primary_color:
                    app.primary_color ??
                    domainConfig.customConfig?.branding?.primary_color,
                  logo_url:
                    app.logo_url ??
                    domainConfig.customConfig?.branding?.logo_url,
                  favicon_url:
                    app.favicon_url ??
                    domainConfig.customConfig?.branding?.favicon_url,
                } as BrandingConfig,
              },
            };
            this.manifestService.applyManifest(brandedConfig);
          }
        }),
      ),
    { dispatch: false },
  );
}
