import { inject } from '@angular/core';
import { Router, type Route } from '@angular/router';

import { IMPORTS_HISTORY_ROUTE } from './constants/import-return';

/**
 * Legacy `/admin/settings/bulk-uploads` → importer history, so saved links and
 * old notifications keep working. It lives among the `settings` children, next
 * to the `imports` route. Kept apart from `imports.routes.ts` so the eager
 * store-admin routes do not pull the importer shell.
 *
 * A guard and not `redirectTo`: redirects run before the guards, and the
 * `settings` guard (QUI-1228) must first take whoever can open the new
 * Configuración to «Datos › Historial de cargas», which hosts this same history.
 */
export const BULK_UPLOADS_LEGACY_REDIRECT: Route = {
  path: 'bulk-uploads',
  pathMatch: 'full',
  canActivate: [() => inject(Router).parseUrl(IMPORTS_HISTORY_ROUTE)],
  children: [],
};
