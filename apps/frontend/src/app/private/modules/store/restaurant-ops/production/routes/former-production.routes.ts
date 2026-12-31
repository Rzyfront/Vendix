import { inject } from '@angular/core';
import { type RedirectFunction, Router, type Routes } from '@angular/router';

const KITCHEN = '/admin/manufacturing/kitchen';

const redirectTo =
  (path: (params: Record<string, string>) => string[]): RedirectFunction =>
  ({ params, queryParams }) =>
    inject(Router).createUrlTree(path(params), { queryParams });

/**
 * QUI-1532: `/admin/restaurant-ops/production/**` moved to «Producción». Saved
 * links and notifications keep opening the same screen, filters included.
 */
export const formerKitchenProductionRoutes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: redirectTo(() => ['/admin/manufacturing/orders']) },
  { path: 'day', redirectTo: redirectTo(() => [KITCHEN, 'day']) },
  { path: 'active', redirectTo: redirectTo(() => [KITCHEN, 'active']) },
  { path: 'new', redirectTo: redirectTo(() => [KITCHEN, 'new']) },
  { path: 'orders/:id', redirectTo: redirectTo(({ id }) => [KITCHEN, 'orders', id]) },
];
