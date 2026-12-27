import { DOCUMENT, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRouteSnapshot, NavigationEnd, Route, Router } from '@angular/router';
import { filter } from 'rxjs';
import { ThemeService } from '../services/theme.service';
import { vendixLandingPublicRoutes } from '../../routes/public/vendix_landing.public.routes';

/** `resetConfig()` copia los objetos de ruta; el cargador es lo que conserva identidad. */
const loaderOf = (route: Route | null) => route?.loadComponent ?? route?.loadChildren;
const MARKETING_LOADERS = new Set(vendixLandingPublicRoutes.map(loaderOf).filter(Boolean));

/** ¿La ruta activa es una página comercial de Vendix (portada, precios, sectores…)? */
export function isMarketingSurface(root: ActivatedRouteSnapshot): boolean {
  return MARKETING_LOADERS.has(loaderOf(root.firstChild?.routeConfig ?? null));
}

/**
 * QUI-1340: marca `<html data-ui-marketing>` mientras se ve una página comercial.
 * `src/styles/ui-volume.scss` la usa para dejarlas fuera del rediseño del panel.
 */
export function trackMarketingSurface(): void {
  const router = inject(Router);
  const html = inject(DOCUMENT).documentElement;
  const theme = inject(ThemeService);
  router.events
    .pipe(
      filter((event) => event instanceof NavigationEnd),
      takeUntilDestroyed(),
    )
    .subscribe(() => {
      const before = html.hasAttribute('data-ui-marketing');
      const now = isMarketingSurface(router.routerState.snapshot.root);
      html.toggleAttribute('data-ui-marketing', now);
      if (now !== before) theme.repaintSurface();
    });
}
