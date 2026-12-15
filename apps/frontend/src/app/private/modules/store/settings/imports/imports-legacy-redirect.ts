import type { Route } from '@angular/router';

/**
 * Legacy `/admin/settings/bulk-uploads` → importer history, so saved links and
 * old notifications keep working. Relative: it lives among the `settings`
 * children, next to the `imports` route. Kept apart from `imports.routes.ts`
 * so the eager store-admin routes do not pull the importer shell.
 */
export const BULK_UPLOADS_LEGACY_REDIRECT: Route = {
  path: 'bulk-uploads',
  pathMatch: 'full',
  redirectTo: 'imports/history',
};
