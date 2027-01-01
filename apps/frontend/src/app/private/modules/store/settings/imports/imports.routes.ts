import type { Routes } from '@angular/router';

import { IMPORT_ENABLED_SCOPE } from '../../../../../shared/constants/import-decisions';
import { IMPORT_COMMON_COPY } from './constants/copy/common';
import { ImportsShellComponent } from './pages/imports-shell/imports-shell.component';

export { IMPORTS_BASE_ROUTE, IMPORTS_HISTORY_ROUTE } from './constants/import-return';
export { IMPORTS_TABS } from './pages/imports-shell/imports-shell.component';

/**
 * `/admin/settings/imports` — «Importación inteligente» (ODD §14.2, §14.11).
 *
 * `new` and `:public_id` paint the same run shell (Subir before the import
 * exists; any state after); the steps are not routes. Each screen unit
 * replaces the one-line stub its route or step loads. Mounted in
 * `store_admin.routes.ts` since B1 (u5-05, §18.4).
 */
export const IMPORTS_ROUTES: Routes = [
  {
    path: '',
    component: ImportsShellComponent,
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'new' },
      {
        path: 'new',
        title: IMPORT_COMMON_COPY.pageTitleNew,
        loadComponent: () =>
          import('./pages/run/run-shell/run-shell.component').then((c) => c.RunShellComponent),
      },
      {
        path: 'history',
        title: IMPORT_COMMON_COPY.pageTitleHistory,
        loadComponent: () =>
          import('./pages/history/history-page.component').then((c) => c.ImportHistoryPageComponent),
      },
      {
        path: 'archive',
        title: IMPORT_COMMON_COPY.pageTitleArchive,
        loadComponent: () =>
          import('./pages/archive/archive-page.component').then((c) => c.ImportArchivePageComponent),
      },
      {
        // With the report off the address does not exist (u6-13).
        path: ':public_id/reconciliation',
        title: IMPORT_COMMON_COPY.pageTitleRun,
        canMatch: [() => IMPORT_ENABLED_SCOPE.reconciliation],
        loadComponent: () =>
          import('./pages/run/reconciliation/reconciliation-page.component').then((c) => c.ReconciliationPageComponent),
      },
      {
        path: ':public_id',
        title: IMPORT_COMMON_COPY.pageTitleRun,
        loadComponent: () =>
          import('./pages/run/run-shell/run-shell.component').then((c) => c.RunShellComponent),
      },
    ],
  },
];
