import { Injectable, inject } from '@angular/core';
import {
  CanActivate,
  ActivatedRouteSnapshot,
  RouterStateSnapshot,
  Router,
  UrlTree,
} from '@angular/router';
import { Observable, of } from 'rxjs';
import { ConfigFacade } from '../store/config/config.facade';
import { AI_CONNECT_PATH } from '../utils/ai-connect-intent';
import { PlanIntentRedirectService } from '../services/plan-intent-redirect.service';

/**
 * Guard that restricts access to LANDING app types only.
 *
 * Auth routes (/auth/login, /auth/register, etc.) should only be accessible
 * from LANDING contexts (VENDIX_LANDING, ORG_LANDING, STORE_LANDING).
 *
 * EXCEPTION: verify-email route is allowed from ALL app types (ADMIN included)
 * because email verification links can be clicked from any context. Same for
 * «conectar una IA» (QUI-1385): it needs the panel session that is already open.
 *
 * For ADMIN and ECOMMERCE app types, users are redirected to '/'.
 */
@Injectable({
  providedIn: 'root',
})
export class LandingOnlyGuard implements CanActivate {
  private configFacade = inject(ConfigFacade);
  private router = inject(Router);
  private planIntentRedirect = inject(PlanIntentRedirectService);

  private readonly ALLOWED_APP_TYPES = [
    'VENDIX_LANDING',
    'ORG_LANDING',
    'STORE_LANDING',
    // Apps · inicio de tienda: the store's `{tienda}-store` entry page, a
    // landing context like STORE_LANDING (its button opens this login).
    'STORE_HOME',
  ];

  // Routes that are allowed from ANY app type (including ADMIN)
  private readonly ALWAYS_ALLOWED_ROUTES = [
    '/auth/verify-email',
    `${AI_CONNECT_PATH}/`,
  ];

  canActivate(
    route: ActivatedRouteSnapshot,
    state: RouterStateSnapshot,
  ): Observable<boolean | UrlTree> {
    const appConfig = this.configFacade.getCurrentConfig();
    const environment = appConfig?.domainConfig?.environment;

    // If no config yet, allow access (will be handled by other guards/redirects)
    if (!environment) {
      return of(true);
    }

    // Check if route is in the always-allowed list (e.g., verify-email)
    const isAlwaysAllowed = this.ALWAYS_ALLOWED_ROUTES.some((route) =>
      state.url.startsWith(route),
    );
    if (isAlwaysAllowed) {
      return of(true);
    }

    // Check if current app type is a LANDING type
    if (this.ALLOWED_APP_TYPES.includes(environment)) {
      return of(true);
    }

    // Plan reminder e-mail (`/auth/login?plan=&cycle=`) opened with an admin
    // session already open: keep the plan so the panel opens its checkout.
    if (state.url.startsWith('/auth/login')) {
      this.planIntentRedirect.resumeFromLink(route.queryParamMap);
    }

    // Not a LANDING app type - redirect to home
    return of(this.router.createUrlTree(['/']));
  }
}
