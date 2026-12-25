import { Injectable, inject, DestroyRef, PLATFORM_ID } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Title } from '@angular/platform-browser';
import { GuardsCheckEnd, Router, Routes } from '@angular/router';
import { Actions, ofType } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter, tap } from 'rxjs/operators';
import { ReplaySubject } from 'rxjs';
import { AppConfig } from './app-config.service';
import * as ConfigActions from '../store/config/config.actions';
import { AppType } from '../models/environment.enum';
import { syncGenericDocumentTitle } from '../utils/vendix-document-title.util';
import { LandingOnlyGuard } from '../guards/landing-only.guard';
import { withWhatsappSignupBridge } from '../../public/whatsapp-signup-bridge/whatsapp-signup-bridge.routes';

@Injectable({
  providedIn: 'root',
})
export class RouteManagerService {
  private router = inject(Router);
  private actions$ = inject(Actions);
  private store = inject(Store);
  private destroyRef = inject(DestroyRef);
  private title = inject(Title);
  private isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  /** Entorno de las rutas montadas; `null` mientras el dominio no se resuelva. */
  private environment: AppType | null = null;

  private routesConfigured = new ReplaySubject<boolean>(1);
  public routesConfigured$ = this.routesConfigured.asObservable();

  private initialized = false;

  constructor() {
    // Initialize the route manager.
    // Sin temporizador de arranque propio: el ÚNICO dueño del plazo de
    // arranque es el APP_INITIALIZER (`app.config.ts` → `initializeApp`), que
    // confirma con `/health` antes de despachar `initializeAppFailure` (gato).
    // Un segundo temporizador aquí mostraba el gato a los 5 s con el backend
    // vivo, saltándose la sonda.
    this.init();
  }

  /**
   * Initialize the route manager and start listening for configuration changes
   */
  init(): void {
    // Prevenir doble inicialización
    if (this.initialized) {
      return;
    }
    this.initialized = true;

    // Listen for app initialization SUCCESS
    this.actions$
      .pipe(
        ofType(ConfigActions.initializeAppSuccess),
        tap(({ config }) => this.configureDynamicRoutes(config)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();

    // Listen for app initialization FAILURE.
    // NO degradar a VENDIX_LANDING: el fallo debe quedar como fallo. El store
    // ya expone `resolutionError` (tipado) para que la UI muestre la pantalla
    // de error. Aquí solo configuramos rutas NEUTRAS (auth + catch-all, sin el
    // landing) para que el router no rompa y para liberar el APP_INITIALIZER.
    this.actions$
      .pipe(
        ofType(ConfigActions.initializeAppFailure),
        tap(() => {
          this.configureFallbackRoutes();
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();

    // Antes de activar la pantalla: las que ponen su propio título guardan el
    // anterior para restaurarlo al salir, y ese ya debe ser el correcto. Solo en
    // el navegador: el HTML del prerender conserva el título de su plantilla.
    if (this.isBrowser) {
      this.router.events
        .pipe(
          filter(
            (event): event is GuardsCheckEnd =>
              event instanceof GuardsCheckEnd && event.shouldActivate,
          ),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe((event) =>
          syncGenericDocumentTitle(this.title, this.environment, event.urlAfterRedirects),
        );
    }
  }

  /**
   * Configure dynamic routes based on the provided app configuration.
   * Public method to allow manual reconfiguration (e.g., during environment switch).
   */
  public configureDynamicRoutes(appConfig: AppConfig): void {
    // Si no tenemos config válida, fallback inmediato
    if (!appConfig || !appConfig.routes) {
      this.router.resetConfig(this.getFallbackRoutes());
      this.routesConfigured.next(true);
      return;
    }

    this.environment = appConfig.environment;
    const finalRoutes = this.buildFinalRoutes(appConfig);

    // Si es la inicialización (la app no está lista), hacerlo síncrono
    // para no romper el APP_INITIALIZER
    if (!this.initialized_complete) {
      this.router.resetConfig(finalRoutes);
      this.initialized_complete = true;
      this.routesConfigured.next(true);
    } else {
      // Si es un cambio en caliente (switch de entorno), poner loading y usar delay para fluidez
      this.routesConfigured.next(false);
      setTimeout(() => {
        this.router.resetConfig(finalRoutes);
        this.routesConfigured.next(true);
      }, 100);
    }
  }

  /**
   * Environment switch (QUI-981): unmount the root `<router-outlet>` (the app
   * shows its loading state) so the previous environment's components are
   * destroyed and cannot fire requests with the new environment's token.
   * Pair with `replaceRoutes()` + navigation and finish with `resumeOutlet()`.
   */
  public suspendOutlet(): void {
    this.routesConfigured.next(false);
  }

  /**
   * Swap the router config WITHOUT remounting the outlet. Remounting before the
   * router navigates re-activates the old route tree (e.g. the ORG_ADMIN layout
   * calling /organization/* with a STORE_ADMIN token → 403).
   */
  public replaceRoutes(appConfig: AppConfig): void {
    this.environment = appConfig?.environment ?? null;
    this.router.resetConfig(
      appConfig?.routes
        ? this.buildFinalRoutes(appConfig)
        : this.getFallbackRoutes(),
    );
  }

  /** Remount the root outlet once the router is on the new environment routes. */
  public resumeOutlet(): void {
    this.routesConfigured.next(true);
  }

  private initialized_complete = false;

  private buildFinalRoutes(appConfig: AppConfig): Routes {
    const staticAuthRoutes = this.getStaticAuthRoutes();
    // The WhatsApp signup bridge hangs off the main domain, not the app_type.
    const dynamicAppRoutes = withWhatsappSignupBridge(
      appConfig.routes,
      appConfig.domainConfig,
    );

    return [
      ...staticAuthRoutes,
      ...dynamicAppRoutes,
      // Catch-all route: redirect to home and show toast via component
      {
        path: '**',
        loadComponent: () =>
          import('../../shared/components/not-found-redirect/not-found-redirect.component').then(
            (c) => c.NotFoundRedirectComponent,
          ),
      },
    ];
  }

  private getStaticAuthRoutes(): Routes {
    return [
      {
        path: 'auth',
        canActivate: [LandingOnlyGuard],
        children: [
          {
            path: 'login',
            loadComponent: () =>
              import('../../public/auth/components/contextual-login/contextual-login.component').then(
                (c) => c.ContextualLoginComponent,
              ),
          },
          {
            path: 'register',
            loadComponent: () =>
              import('../../public/auth/components/register-owner/register-owner.component').then(
                (c) => c.RegisterOwnerComponent,
              ),
          },
          {
            path: 'forgot-owner-password',
            loadComponent: () =>
              import('../../public/auth/components/forgot-owner-password/forgot-owner-password').then(
                (c) => c.ForgotOwnerPasswordComponent,
              ),
          },
          {
            path: 'reset-owner-password',
            loadComponent: () =>
              import('../../public/auth/components/reset-owner-password/reset-owner-password').then(
                (c) => c.ResetOwnerPasswordComponent,
              ),
          },
          {
            path: 'verify-email',
            loadComponent: () =>
              import('../../public/auth/components/email-verification/email-verification.component').then(
                (c) => c.EmailVerificationComponent,
              ),
          },
          {
            path: 'conectar-ia/:uid',
            loadComponent: () =>
              import('../../public/auth/components/connect-ai/connect-ai.component').then(
                (c) => c.ConnectAiComponent,
              ),
          },
        ],
      },
    ];
  }

  /**
   * Rutas NEUTRAS de recuperación cuando la resolución falla o expira.
   *
   * CRÍTICO: NUNCA montan `VendixLandingComponent`. El landing de Vendix SOLO
   * debe montarse cuando la resolución devuelve app_type = VENDIX_LANDING
   * explícitamente (vía initializeAppSuccess → configureDynamicRoutes).
   *
   * Se limitan a las rutas de auth + una raíz vacía sin contenido y un
   * catch-all que redirige a ella, de modo que el router no rompa mientras la
   * UI (app.component) muestra el estado de error tipado sobre el outlet.
   */
  private getFallbackRoutes(): Routes {
    return [
      ...this.getStaticAuthRoutes(),
      { path: '', children: [] },
      { path: '**', redirectTo: '' },
    ];
  }

  /**
   * Configure neutral recovery routes when initialization fails or times out.
   * Called by the initializeAppFailure handler (and as a safety net). Does NOT
   * mount the Vendix landing.
   */
  configureFallbackRoutes(): void {
    this.router.resetConfig(this.getFallbackRoutes());
    this.routesConfigured.next(true);
  }

}
