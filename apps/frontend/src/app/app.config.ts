import {
  ApplicationConfig,
  EnvironmentProviders,
  Provider,
  provideZonelessChangeDetection,
  APP_INITIALIZER,
  ErrorHandler,
  isDevMode,
} from '@angular/core';
import { UrlHandlingStrategy, provideRouter } from '@angular/router';
import { MesaUrlStrategy } from './core/routing/mesa-url.strategy';
import { provideClientHydration } from '@angular/platform-browser';
import {
  provideHttpClient,
  withFetch,
  withInterceptors,
} from '@angular/common/http';
import { provideStore, Store, provideState } from '@ngrx/store';
import { provideEffects } from '@ngrx/effects';
import { provideStoreDevtools } from '@ngrx/store-devtools';
import { firstValueFrom, timeout, catchError, filter, from, map } from 'rxjs';
import { environment } from '../environments/environment';
import {
  isBackendReachable,
  settleSlowAppInit,
} from './core/utils/backend-availability.util';
import { authInterceptorFn } from './core/interceptors/auth.interceptor';
import { subscriptionPaywallInterceptor } from './core/interceptors/subscription-paywall.interceptor';
import { fiscalGateInterceptor } from './core/interceptors/fiscal-gate.interceptor';
import { approvalGateInterceptor } from './core/interceptors/approval-gate.interceptor';
import { errorSafetyInterceptor } from './core/interceptors/error-safety.interceptor';
import { cacheBustingInterceptor } from './core/interceptors/cache-busting.interceptor';
import { imageSizesInterceptor } from './core/interceptors/image-sizes.interceptor';
import { tenantStoreIdInterceptor } from './core/interceptors/tenant-store-id.interceptor';
import { chargedHereInterceptor } from './core/interceptors/charged-here.interceptor';
import { unsavedWorkInterceptor } from './core/app-update/unsaved-work.interceptor';
import { AppUpdateErrorHandler } from './core/app-update/app-update-error-handler';
import { RouteManagerService } from './core/services/route-manager.service';
import { captureSignupAttribution } from './core/utils/signup-attribution';
import { tenantReducer, TenantEffects } from './core/store/tenant';
import { authReducer, AuthEffects } from './core/store/auth';
import { configReducer } from './core/store/config/config.reducer';
import { ConfigEffects } from './core/store/config/config.effects';
import {
  notificationsReducer,
  NotificationsEffects,
} from './core/store/notifications';
import { vexiReducer } from './core/store/vexi/vexi.reducer';
import { VexiEffects } from './core/store/vexi/vexi.effects';
import { subscriptionReducer, SubscriptionEffects } from './core/store/subscription';
import { hydrateAuthState } from './core/store/persistence';
import * as ConfigActions from './core/store/config/config.actions';
import { ThemeService } from './core/services/theme.service';
import { ToastService } from './shared/components/toast/toast.service';

import { routes } from './app.routes';

// Plazo de arranque (10 s). ÚNICO temporizador de arranque de la app: al
// vencer se confirma con /health antes de despachar initializeAppFailure (el
// gato). RouteManagerService ya no tiene un temporizador propio.
export const APP_INIT_TIMEOUT_MS = 10000;

// Factory para el APP_INITIALIZER
export function initializeApp(
  store: Store,
  routeManager: RouteManagerService,
): () => Promise<boolean> {
  return () => {
    // SSR: routes are already configured by the server APP_INITIALIZER — skip
    if (typeof window === 'undefined') {
      return Promise.resolve(true);
    }

    // OPS-37: remember where the visit came from (commercial host only), so
    // a later signup can send it. Never blocks the boot.
    try {
      captureSignupAttribution(window);
    } catch {
      /* attribution is best-effort */
    }

    store.dispatch(ConfigActions.initializeApp());

    // Add timeout to prevent infinite blocking
    // CRITICAL: Wait specifically for routes to be TRUE
    return firstValueFrom(
      routeManager.routesConfigured$.pipe(
        filter((configured) => configured === true),
        timeout(APP_INIT_TIMEOUT_MS),
        map(() => true),
        catchError((error) => {
          console.warn(
            '[APP_INITIALIZER] Slow init, confirming backend health:',
            error,
          );
          // NO degradar a VENDIX_LANDING. Un arranque lento NO es un backend
          // caído: se confirma con /health antes de mostrar el gato global
          // (fallo transitorio tipado: el handler de initializeAppFailure
          // configura rutas neutras y la UI ofrece reintentar). Con el
          // backend vivo reintenta la resolución y sigue en el splash.
          return from(
            settleSlowAppInit({
              routesConfigured$: routeManager.routesConfigured$,
              probeBackend: () => isBackendReachable(environment.apiUrl),
              onFailure: () =>
                store.dispatch(
                  ConfigActions.initializeAppFailure({
                    error: { kind: 'transient' },
                  }),
                ),
              // Backend vivo pero la resolución no llega: reintentarla (sigue
              // el splash) en vez de mostrar un gato falso.
              onRetry: () => store.dispatch(ConfigActions.retryResolution()),
            }),
          );
        }),
      ),
    );
  };
}

/**
 * SEO-TECH-11: proveedores comunes a las dos entradas del navegador. El arranque
 * normal (`appConfig`) les suma su router, la hidratación y el APP_INITIALIZER que
 * espera la resolución de dominio; el arranque comercial de la portada
 * (`marketing-client.config.ts`) les suma un router mínimo y la hidratación, sin
 * esperar al dominio.
 */
export const baseAppProviders: Array<Provider | EnvironmentProviders> = [
    provideZonelessChangeDetection(),
    provideHttpClient(
      withFetch(),
      // Order matters: auth runs first (handles 401 + token refresh) and
      // the paywall interceptor runs last so it can react to the final
      // 402/403 response after retries. cacheBusting runs after auth to
      // avoid stripping the Authorization header on cache-bust clones.
      withInterceptors([
        // QUI-1332 — cuenta lo que se está guardando (incluye el reintento tras renovar el token).
        unsavedWorkInterceptor,
        authInterceptorFn,
        // M1 — Adds x-store-id to every API request so the backend can
        // resolve the tenant store context without depending on the Host
        // header (which the dev frontend strips by pointing at api.vendix.com).
        tenantStoreIdInterceptor,
        cacheBustingInterceptor,
        // QUI-1465 — recuerda qué órdenes cobró este equipo, para anunciar aquí su pago.
        chargedHereInterceptor,
        // Tamaños livianos de las fotos del panel, el POS y las páginas públicas.
        imageSizesInterceptor,
        subscriptionPaywallInterceptor,
        // F4 — abre el gate "no responsable de IVA" ante FISCAL_VAT_NOT_RESPONSIBLE_001.
        fiscalGateInterceptor,
        // P1.3 — avisa (warning) cuando el candado de aprobación retiene una operación.
        approvalGateInterceptor,
        // FQ2 — red de seguridad: normaliza 5xx, estado 0 y Blob con JSON; no muestra toasts.
        errorSafetyInterceptor,
      ]),
    ),

    // NgRx Store Configuration
    provideStore(
      {},
      {
        runtimeChecks: {
          strictStateImmutability: true,
          strictActionImmutability: true,
          strictStateSerializability: false,
          strictActionSerializability: false,
          strictActionWithinNgZone: false, // Disabled for Zoneless migration
          strictActionTypeUniqueness: true,
        },
      },
    ),
    provideState('tenant', tenantReducer),
    provideState('auth', authReducer, { initialState: hydrateAuthState() }),
    provideState('config', configReducer),
    provideState('notifications', notificationsReducer),
    provideState('vexi', vexiReducer),
    provideState('subscription', subscriptionReducer),
    provideEffects([TenantEffects, AuthEffects, ConfigEffects, NotificationsEffects, VexiEffects, SubscriptionEffects]),
    provideStoreDevtools({
      maxAge: 25,
      logOnly: !isDevMode(),
      autoPause: true,
      trace: false,
      traceLimit: 75,
    }),

    ThemeService,
    ToastService,
];

export const appConfig: ApplicationConfig = {
  providers: [
    provideRouter(routes),
    // La mesa del QR vive en la dirección (`?mesa=`) mientras dura la visita.
    { provide: UrlHandlingStrategy, useExisting: MesaUrlStrategy },
    provideClientHydration(),
    { provide: ErrorHandler, useClass: AppUpdateErrorHandler },
    ...baseAppProviders,
    {
      provide: APP_INITIALIZER,
      useFactory: initializeApp,
      deps: [Store, RouteManagerService],
      multi: true,
    },
  ],
};
