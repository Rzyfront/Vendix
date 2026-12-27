import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Params, Router } from '@angular/router';
import { Location } from '@angular/common';
import { Observable, from, of } from 'rxjs';
import { catchError, map, switchMap } from 'rxjs/operators';
import { AuthFacade } from '../../core/store/auth/auth.facade';
import { AuthService } from './auth.service';
import { AppConfigService } from './app-config.service';
import { RouteManagerService } from './route-manager.service';
import { environment } from '../../../environments/environment';
import { resetStoreScopedCaches } from '../utils/store-scoped-cache';
import { ToastService } from '../../shared/components/toast/toast.service';
import { SessionLimitPromptService } from './session-limit-prompt.service';
import {
  SESSION_LIMIT_CODE,
  readOwnerSessionPrompt,
  sessionErrorCode,
} from '../utils/session-limit';
import { hasStoredHomeScreen } from '../utils/panel-session.util';

/**
 * Environments the panel can switch to. `API_PARTNER_ADMIN` is the partner app
 * of Vendix Factura API (S18): the backend only grants it to `API_PARTNER`
 * organizations and needs no store for it.
 */
export type SwitchTargetEnvironment =
  | 'STORE_ADMIN'
  | 'ORG_ADMIN'
  | 'API_PARTNER_ADMIN';

export interface SwitchEnvironmentRequest {
  target_environment: SwitchTargetEnvironment;
  store_slug?: string;
  /** QUI-1093: sesiones que el owner eligió cerrar para entrar a la tienda. */
  close_session_ids?: number[];
}

export interface SwitchEnvironmentData {
  user: any;
  tokens?: {
    access_token: string;
    refresh_token: string;
  };
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  user_settings?: any;
  store_settings?: any;
  default_panel_ui?: Record<string, Record<string, boolean>>;
  permissions: string[];
  roles: string[];
  updated_environment: string;
}

export interface SwitchEnvironmentResponse {
  success: boolean;
  message?: string;
  data?: any;
  /**
   * QUI-1093: la tienda alcanzó el tope de sesiones de su plan (bloqueo ya
   * avisado al usuario, o el owner canceló el cierre de sesiones).
   */
  session_limit?: boolean;
}

/** A store the person can enter from another environment. */
export interface EnterableStore {
  slug: string;
  name: string;
}

@Injectable({
  providedIn: 'root',
})
export class EnvironmentSwitchService {
  private readonly apiUrl = environment.apiUrl + '/auth';
  private http = inject(HttpClient);
  private authFacade = inject(AuthFacade);
  private authService = inject(AuthService);
  private appConfigService = inject(AppConfigService);
  private routeManager = inject(RouteManagerService);
  private router = inject(Router);
  private location = inject(Location);
  private toast = inject(ToastService);
  private sessionLimitPrompt = inject(SessionLimitPromptService);

  /** Active stores the server lets this person enter: all, or only the assigned ones. */
  listEnterableStores(): Observable<EnterableStore[]> {
    return this.http
      .get<{ data?: EnterableStore[] }>(`${this.apiUrl}/switch-environment/stores`)
      .pipe(map((response) => response.data ?? []));
  }

  switchToStore(
    storeSlug: string,
    closeSessionIds?: number[],
  ): Observable<SwitchEnvironmentResponse> {
    const request: SwitchEnvironmentRequest = {
      target_environment: 'STORE_ADMIN',
      store_slug: storeSlug,
      ...(closeSessionIds?.length ? { close_session_ids: closeSessionIds } : {}),
    };

    const current_token = this.authService.getToken();
    if (!current_token) {
      return of(this.createErrorResponse('No authentication token available'));
    }

    return this.http
      .post<SwitchEnvironmentResponse>(
        `${this.apiUrl}/switch-environment`,
        request,
      )
      .pipe(
        catchError((error) => {
          // QUI-1093 — tope de sesiones del plan: el owner elige qué sesión
          // cerrar y se repite el cambio; el resto ve el aviso y se queda.
          const prompt = readOwnerSessionPrompt(error);
          if (prompt) {
            return from(this.sessionLimitPrompt.chooseSessionsToClose(prompt)).pipe(
              switchMap((ids) =>
                ids?.length
                  ? this.switchToStore(storeSlug, ids)
                  : of<SwitchEnvironmentResponse>({
                      success: false,
                      message: prompt.message,
                      session_limit: true,
                    }),
              ),
            );
          }
          if (sessionErrorCode(error) === SESSION_LIMIT_CODE) {
            const message =
              error.error?.message ||
              'La tienda alcanzó el límite de usuarios conectados a la vez de su plan.';
            this.toast.error(message, 'Límite de sesiones');
            return of<SwitchEnvironmentResponse>({
              success: false,
              message,
              session_limit: true,
            });
          }
          return of(
            this.createErrorResponse(
              error.error?.message || 'Failed to switch environment',
            ),
          );
        }),
      );
  }

  switchToOrganization(): Observable<SwitchEnvironmentResponse> {
    return this.switchWithoutStore('ORG_ADMIN');
  }

  /** K11 — the partner app (no store involved, same request as the org panel). */
  switchToPartnerApp(): Observable<SwitchEnvironmentResponse> {
    return this.switchWithoutStore('API_PARTNER_ADMIN');
  }

  private switchWithoutStore(
    target_environment: 'ORG_ADMIN' | 'API_PARTNER_ADMIN',
  ): Observable<SwitchEnvironmentResponse> {
    const request: SwitchEnvironmentRequest = { target_environment };

    const current_token = this.authService.getToken();
    if (!current_token) {
      return of(this.createErrorResponse('No authentication token available'));
    }

    return this.http
      .post<SwitchEnvironmentResponse>(
        `${this.apiUrl}/switch-environment`,
        request,
      )
      .pipe(
        catchError((error) => {
          return of(
            this.createErrorResponse(
              error.error?.message || 'Failed to switch environment',
            ),
          );
        }),
      );
  }

  async performEnvironmentSwitch(
    targetEnvironment: SwitchTargetEnvironment,
    storeSlug?: string,
    /** Screen to open once switched; the environment's home by default. */
    redirectPath?: string,
    queryParams?: Params,
  ): Promise<boolean> {
    try {
      if (targetEnvironment === 'STORE_ADMIN' && !storeSlug) {
        throw new Error('Store slug is required for STORE_ADMIN environment');
      }

      let response: SwitchEnvironmentResponse | undefined;

      if (targetEnvironment === 'STORE_ADMIN' && storeSlug) {
        response = (await this.switchToStore(
          storeSlug,
        ).toPromise()) as SwitchEnvironmentResponse;
      } else if (targetEnvironment === 'ORG_ADMIN') {
        response =
          (await this.switchToOrganization().toPromise()) as SwitchEnvironmentResponse;
      } else if (targetEnvironment === 'API_PARTNER_ADMIN') {
        response =
          (await this.switchToPartnerApp().toPromise()) as SwitchEnvironmentResponse;
      } else {
        throw new Error('Invalid environment switch request');
      }

      // QUI-1093: el tope de sesiones ya se avisó (o el owner canceló): no
      // es un fallo del cambio, la persona se queda donde estaba.
      if (response?.session_limit) {
        return false;
      }

      const response_data = response.data || response;

      if (
        !response?.success ||
        (!response_data?.access_token && !response_data?.tokens)
      ) {
        throw new Error(response?.message || 'Invalid response from server');
      }

      const updated_environment =
        response_data.updated_environment || response_data.updatedEnvironment;
      response_data.updated_environment = updated_environment;

      const raw_tokens = response_data.tokens || {
        access_token: response_data.access_token,
        refresh_token: response_data.refresh_token,
        token_type: response_data.token_type,
        expires_in: response_data.expires_in,
      };

      const normalized_tokens = {
        accessToken:
          raw_tokens.accessToken ||
          raw_tokens.access_token ||
          response_data.access_token,
        refreshToken:
          raw_tokens.refreshToken ||
          raw_tokens.refresh_token ||
          response_data.refresh_token,
        tokenType:
          raw_tokens.tokenType ||
          raw_tokens.token_type ||
          response_data.token_type ||
          'Bearer',
        expiresIn:
          raw_tokens.expiresIn ||
          raw_tokens.expires_in ||
          response_data.expires_in ||
          3600,
      };

      const tokens_payload = {
        ...normalized_tokens,
        access_token: normalized_tokens.accessToken,
        refresh_token: normalized_tokens.refreshToken,
        token_type: normalized_tokens.tokenType,
        expires_in: normalized_tokens.expiresIn,
      };

      // QUI-981: desmontar el <router-outlet> ANTES de cambiar el token y no
      // volver a montarlo hasta que el router esté en las rutas del nuevo
      // entorno. Si se re-monta antes, reactiva el árbol de rutas anterior
      // (layout/página de organización) con el token nuevo → 403 en
      // /organization/* (y en /store/* en el sentido inverso).
      this.routeManager.suspendOutlet();
      let reloading = false;
      try {
        this.authFacade.restoreAuthState(
          response_data.user,
          tokens_payload,
          response_data.permissions || response_data.user?.permissions || [],
          response_data.roles || response_data.user?.roles || [],
          response_data.user_settings,
          response_data.store_settings,
          response_data.default_panel_ui,
        );

        // QUI-1021: the module-level caches hold the previous store's data
        // and outlive the page; the new environment must fetch its own.
        resetStoreScopedCaches();

        this.saveUnifiedAuthState(response_data, tokens_payload);

        // 8. Actualizar configuración y RUTAS (sin re-montar el outlet)
        await this.updateAppConfigAndRoutes(updated_environment);

        await this.waitForAuthStateSync();

        // 10. Navegar al dashboard del nuevo entorno
        reloading = !(await this.redirectToEnvironment(targetEnvironment, redirectPath, queryParams));
      } finally {
        // Con recarga completa en curso no se re-monta: la página se va.
        if (!reloading) this.routeManager.resumeOutlet();
      }

      return true;
    } catch (error) {
      console.error('❌ Environment switch failed:', error);
      throw error;
    }
  }

  private async waitForAuthStateSync(): Promise<void> {
    const TIMEOUT_MS = 3000;
    const CHECK_INTERVAL_MS = 100;
    const startTime = Date.now();

    return new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        const isAuthenticated = this.authFacade.isAuthenticated();

        if (isAuthenticated) {
          clearInterval(checkInterval);
          resolve();
          return;
        }

        if (Date.now() - startTime >= TIMEOUT_MS) {
          clearInterval(checkInterval);
          resolve();
        }
      }, CHECK_INTERVAL_MS);
    });
  }

  private saveUnifiedAuthState(
    response_data: any,
    normalized_tokens?: any,
  ): void {
    try {
      let tokens;
      if (normalized_tokens) {
        tokens = {
          ...normalized_tokens,
          accessToken:
            normalized_tokens.accessToken || normalized_tokens.access_token,
          refreshToken:
            normalized_tokens.refreshToken || normalized_tokens.refresh_token,
        };
      } else {
        const raw_tokens = response_data.tokens || {
          access_token: response_data.access_token,
          refresh_token: response_data.refresh_token,
          token_type: response_data.token_type || 'Bearer',
          expires_in: response_data.expires_in || 3600,
        };
        tokens = {
          accessToken: raw_tokens.access_token || raw_tokens.accessToken,
          refreshToken: raw_tokens.refresh_token || raw_tokens.refreshToken,
          tokenType: raw_tokens.token_type || 'Bearer',
          expiresIn: raw_tokens.expires_in || 3600,
        };
      }

      const unified_state = {
        user: response_data.user,
        user_settings: response_data.user_settings,
        store_settings: response_data.store_settings,
        default_panel_ui: response_data.default_panel_ui || null,
        tokens: {
          access_token: tokens.access_token || tokens.accessToken,
          refresh_token: tokens.refresh_token || tokens.refreshToken,
          token_type: tokens.token_type || tokens.tokenType || 'Bearer',
          expires_in: tokens.expires_in || tokens.expiresIn,
        },
        permissions:
          response_data.permissions || response_data.user?.permissions || [],
        roles: response_data.roles || response_data.user?.roles || [],
        environment: response_data.updated_environment,
        timestamp: Date.now(),
      };

      localStorage.setItem('vendix_auth_state', JSON.stringify(unified_state));
      localStorage.setItem(
        'vendix_user_environment',
        response_data.updated_environment,
      );
    } catch (error) {
      console.error('❌ Failed to save auth state to localStorage:', error);
    }
  }

  private async updateAppConfigAndRoutes(
    newEnvironment: string,
  ): Promise<void> {
    try {
      // 1. Forzar la recarga de la configuración desde los servicios
      const currentConfig = await this.appConfigService.setupConfig();

      // 2. Actualizar el entorno en el servicio de configuración
      const updatedConfig = this.appConfigService.updateEnvironmentForUser(
        currentConfig,
        newEnvironment,
      );

      // 3. ¡CRÍTICO! Actualizar las rutas en el Router inmediatamente. El
      // outlet sigue desmontado; performEnvironmentSwitch lo re-monta tras navegar.
      this.routeManager.replaceRoutes(updatedConfig);
    } catch (error) {
      console.error('❌ Failed to update AppConfig and Routes:', error);
    }
  }

  /**
   * Navega al dashboard del nuevo entorno. Devuelve `false` cuando cae a una
   * recarga completa (`window.location.href`), para no re-montar el outlet
   * sobre el árbol de rutas anterior mientras la página se va.
   */
  private async redirectToEnvironment(
    targetEnvironment: SwitchTargetEnvironment,
    redirectPath?: string,
    queryParams?: Params,
  ): Promise<boolean> {
    // The partner app has no dashboard: it starts on its merchants (S18).
    const redirect_path =
      redirectPath ??
      (targetEnvironment === 'API_PARTNER_ADMIN'
        ? '/admin/merchants'
        : targetEnvironment === 'STORE_ADMIN' && hasStoredHomeScreen()
          ? '/admin' // QUI-1395: la pantalla de inicio que eligió la persona.
          : '/admin/dashboard');
    // Full reload: the parameters must survive it too.
    const reload_url = queryParams
      ? `${redirect_path}?${new URLSearchParams(queryParams)}`
      : redirect_path;
    try {
      // Delay intencional para que la transición sea suave (600ms)
      // Esto da tiempo a que el spinner se vea y el estado de NgRx se asiente
      await new Promise((resolve) => setTimeout(resolve, 600));

      // Navegar a la nueva ruta
      const navigated = await this.router.navigate([redirect_path], {
        replaceUrl: true, // No crear historial de la transición
        ...(queryParams ? { queryParams } : {}),
      });

      if (!navigated) {
        window.location.href = reload_url;
        return false;
      }
      return true;
    } catch (error) {
      console.error('❌ Error redirecting to environment:', error);
      window.location.href = reload_url;
      return false;
    }
  }

  private createErrorResponse(message: string) {
    return {
      success: false,
      message,
    };
  }
}
