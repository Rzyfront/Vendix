import { Injectable, inject } from '@angular/core';
import {
  CanActivate,
  ActivatedRouteSnapshot,
  RouterStateSnapshot,
  Router,
  UrlTree,
} from '@angular/router';
import { Observable, of } from 'rxjs';
import { AuthFacade } from '../store/auth/auth.facade';
import { ConfigFacade } from '../store/config/config.facade';
import { ToastService } from '../../shared/components/toast/toast.service';
import { SessionService } from '../services/session.service';

/**
 * K1/K2 — shown when a partner account (Vendix Factura API) reaches the
 * organization panel: its login always opens the partner app.
 */
export const PARTNER_ACCOUNT_ORG_PANEL_BLOCKED =
  'Tu cuenta de aliado se abre en el panel de aliado. Inicia sesión de nuevo para entrar.';

@Injectable({
  providedIn: 'root',
})
export class AuthGuard implements CanActivate {
  private authFacade = inject(AuthFacade);
  private configFacade = inject(ConfigFacade);
  private router = inject(Router);
  private toastService = inject(ToastService);
  private sessionService = inject(SessionService);

  canActivate(
    route: ActivatedRouteSnapshot,
    state: RouterStateSnapshot,
  ): Observable<boolean | UrlTree> {
    const path = state.url;

    // Si la sesión se está terminando, permitir navegación sin restricciones
    // para que el usuario pueda ser redirigido limpiamente
    if (this.sessionService.isTerminating()) {
      return of(true);
    }

    // 1. Check if route is public (no auth required)
    if (this.isPublicRoute(path)) {
      return of(true);
    }

    // 2. Check localStorage flag first for immediate logout detection
    if (this.wasRecentlyLoggedOut()) {
      // Solo mostrar toast si NO estamos en proceso de logout
      if (!this.sessionService.shouldSuppressNotifications()) {
        this.toastService.warning(
          'Debes iniciar sesión para acceder a esta página',
        );
      }
      return of(this.router.createUrlTree(['/auth/login']));
    }

    // 3. Check if authenticated
    const isAuthenticated = this.authFacade.isAuthenticated();
    if (!isAuthenticated) {
      // Solo mostrar toast si NO estamos en proceso de logout
      if (!this.sessionService.shouldSuppressNotifications()) {
        this.toastService.warning(
          'Debes iniciar sesión para acceder a esta página',
        );
      }
      return of(this.router.createUrlTree(['/auth/login']));
    }

    // 4. K1/K2 — a partner account never uses the organization panel (e.g. a
    // stored environment edited by hand). Its login always opens the partner
    // app, so the session is closed instead of bouncing between panel routes.
    if (this.isPartnerAccountInOrgPanel(path)) {
      this.toastService.error(PARTNER_ACCOUNT_ORG_PANEL_BLOCKED);
      this.authFacade.logout();
      return of(this.router.createUrlTree(['/auth/login']));
    }

    // 5. Check role-based permissions
    const hasPermission = this.hasRolePermission(path);
    if (!hasPermission) {
      // Solo mostrar toast si NO estamos en proceso de logout
      if (!this.sessionService.shouldSuppressNotifications()) {
        this.toastService.error(
          'No tienes permisos para acceder a esta página',
        );
      }
      return of(this.getDashboardUrl());
    }

    return of(true);
  }

  /**
   * Check if a route is public (doesn't require authentication)
   */
  private isPublicRoute(path: string): boolean {
    // Rutas exactas que son públicas
    const exactPublicRoutes = ['/', ''];
    if (exactPublicRoutes.includes(path)) {
      return true;
    }

    // Prefijos de rutas públicas
    const publicPrefixes = [
      '/auth/', // Todas las rutas de autenticación
      '/landing', // Landing pages
      '/home', // Home público
      '/catalog', // Catálogo público
      '/product/', // Detalle de producto
      '/cart', // Carrito
      '/checkout', // Checkout
    ];

    return publicPrefixes.some((prefix) => path.startsWith(prefix));
  }

  /** True for an `API_PARTNER` organization inside the ORG_ADMIN panel. */
  private isPartnerAccountInOrgPanel(path: string): boolean {
    if (!path.startsWith('/admin') && !path.startsWith('/store')) return false;
    const env = this.configFacade.getCurrentConfig()?.domainConfig?.environment;
    if (env !== 'ORG_ADMIN') return false;
    const user = this.authFacade.getCurrentUser();
    return user?.organizations?.account_type === 'API_PARTNER';
  }

  /**
   * Check if the user has the required role for the route
   */
  private hasRolePermission(path: string): boolean {
    // Account routes - accessible to any authenticated user
    if (path.startsWith('/account')) {
      return true;
    }

    const userRoles = this.authFacade.getRoles();

    // Si no hay roles, denegar acceso a rutas protegidas
    if (!userRoles || userRoles.length === 0) {
      return false;
    }

    // Super admin routes - solo super_admin
    if (path.startsWith('/superadmin')) {
      return userRoles.includes('super_admin');
    }

    // Carrier delivery app (Vendix Repartos) - solo rol carrier.
    // Defensa en profundidad; el punto de restricción principal es carrierGuard.
    if (path.startsWith('/repartos')) {
      return userRoles.includes('carrier');
    }

    // Carrier-only: confinado a /repartos (+ /account, ya resuelto arriba).
    // Un intento de forzar /admin, /store o /superadmin se deniega y el guard
    // lo rebota a /repartos vía getDashboardUrl(). Un usuario híbrido
    // admin+carrier NO se ve afectado (mantiene su acceso admin).
    const ADMIN_TYPE_ROLES = [
      'super_admin',
      'admin',
      'owner',
      'manager',
      'supervisor',
      'employee',
      'cashier',
      'fiscal_supervisor',
      'accountant',
    ];
    const isCarrierOnly =
      userRoles.includes('carrier') &&
      !userRoles.some((r) => ADMIN_TYPE_ROLES.includes(r));
    if (isCarrierOnly) {
      return false;
    }

    // Admin & Store routes
    if (path.startsWith('/admin') || path.startsWith('/store')) {
      const env =
        this.configFacade.getCurrentConfig()?.domainConfig?.environment;

      // ORG_ADMIN and the partner app (API_PARTNER_ADMIN): only owner and admin
      if (env === 'ORG_ADMIN' || env === 'API_PARTNER_ADMIN') {
        return userRoles.some((r) =>
          ['super_admin', 'admin', 'owner'].includes(r),
        );
      }

      // STORE_ADMIN: any role except customer (panel_ui handles granular visibility)
      //
      // A.4: la visibilidad granular la filtra ahora TAMBIÉN `panelUiGuard`
      // (aplicado después de este guard en `store_admin.routes.ts`): un usuario
      // con permisos pero `panel_ui[x]=false` que teclee la URL directa es
      // redirigido al primer módulo activo. Este guard solo resuelve la
      // autenticación + rol base; `panel_ui` sigue siendo UX (no autorización)
      // y las APIs permanecen protegidas por permisos/guards del backend.
      return !userRoles.includes('customer');
    }

    // Por defecto, permitir si está autenticado
    return true;
  }

  /**
   * Get the appropriate dashboard URL based on user roles
   */
  private getDashboardUrl(): UrlTree {
    const userRoles = this.authFacade.getRoles();

    if (userRoles.includes('super_admin')) {
      return this.router.createUrlTree(['/superadmin/dashboard']);
    }

    // Carrier-only users land in the delivery app (Vendix Repartos).
    // A hybrid admin+carrier user still resolves to the admin dashboard below.
    if (
      userRoles.includes('carrier') &&
      !userRoles.some((r) =>
        [
          'super_admin',
          'admin',
          'owner',
          'manager',
          'supervisor',
          'employee',
          'cashier',
          'fiscal_supervisor',
          'accountant',
        ].includes(r),
      )
    ) {
      return this.router.createUrlTree(['/repartos']);
    }

    // Any non-customer role goes to admin dashboard (custom roles included)
    if (!userRoles.includes('customer')) {
      return this.router.createUrlTree(['/admin/dashboard']);
    }

    return this.router.createUrlTree(['/']);
  }

  /**
   * Check if the user was recently logged out to prevent stale state navigation
   */
  private wasRecentlyLoggedOut(): boolean {
    if (typeof localStorage === 'undefined') return false;

    const loggedOutRecently = localStorage.getItem(
      'vendix_logged_out_recently',
    );
    if (loggedOutRecently) {
      const logoutTime = parseInt(loggedOutRecently, 10);
      const currentTime = Date.now();
      // Consider "recently logged out" within 5 minutes
      if (currentTime - logoutTime < 5 * 60 * 1000) {
        return true;
      }
    }
    return false;
  }
}
