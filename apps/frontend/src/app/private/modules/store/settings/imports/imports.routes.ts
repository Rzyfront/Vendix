import type { Routes } from '@angular/router';

import { ModuleTabsShellComponent } from '../../../../../shared/components/module-tabs-shell/module-tabs-shell.component';
import type { ModuleTab } from '../../../../../shared/components/module-tabs-shell/module-tab.model';

/** Absolute base path of the universal importer (ODD §10.1). */
export const IMPORTS_BASE_ROUTE = '/admin/settings/imports';

/** The two importer tabs, in order. Routes are absolute (shell contract). */
export const IMPORTS_TABS: readonly ModuleTab[] = [
  {
    id: 'new',
    label: 'Nueva importación',
    shortLabel: 'Nueva',
    icon: 'upload',
    route: `${IMPORTS_BASE_ROUTE}/new`,
  },
  {
    id: 'history',
    label: 'Historial',
    icon: 'history',
    route: `${IMPORTS_BASE_ROUTE}/history`,
  },
];

/**
 * `/admin/settings/imports` — shell of the universal importer (T0.2).
 *
 * F0 only ships the frame: «Nueva importación» is a placeholder until the
 * upload flow lands (f1-11+), and «Historial» temporarily reuses the bulk
 * upload history page (replaced by the importer history in f1-20).
 */
export const IMPORTS_ROUTES: Routes = [
  {
    path: '',
    component: ModuleTabsShellComponent,
    data: {
      moduleTitle: 'Importador',
      moduleIcon: 'upload',
      moduleBackRoute: '/admin/settings/general',
      moduleTabs: IMPORTS_TABS,
    },
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'new' },
      {
        path: 'new',
        title: 'Nueva importación - Vendix',
        loadComponent: () =>
          import('./pages/new-import-placeholder.component').then(
            (c) => c.NewImportPlaceholderComponent,
          ),
      },
      {
        path: 'history',
        title: 'Historial de importaciones - Vendix',
        // The shell already renders the sticky header with the tabs.
        data: { embedded: true },
        loadComponent: () =>
          import('../../bulk-uploads/pages/bulk-upload-history-page.component').then(
            (c) => c.BulkUploadHistoryPageComponent,
          ),
      },
    ],
  },
];
