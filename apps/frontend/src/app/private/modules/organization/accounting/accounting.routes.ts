import { Routes } from '@angular/router';
import type { AccountingSubTab } from '../../store/accounting/components/sub-tabs-shell/sub-tabs-shell.component';

// Org accounting mirrors the store accounting super-tab architecture
// (configuration / cartera / taxes with internal sub-navigation), reusing the
// standalone `AccountingSubTabsShellComponent` from the store module. The org
// module only declares sub-tabs for functions it actually implements — e.g.
// "configuration" has no "flows" sub-tab because the org scope has no
// accounting-flows page.

const CONFIGURATION_SUB_TABS: AccountingSubTab[] = [
  {
    id: 'mappings',
    label: 'Cuentas por tipo de movimiento',
    icon: 'arrow-left-right',
    route: '/admin/accounting/configuration/mappings',
  },
];

const TAXES_SUB_TABS: AccountingSubTab[] = [
  {
    id: 'withholding',
    // Not "Retenciones": on mobile the parent tab already reads like that. This
    // page holds concepts, calculations and certificates of retención en la
    // fuente, so the store's «Conceptos de retención» would be too narrow.
    label: 'Retención en la fuente',
    icon: 'percent',
    route: '/admin/accounting/taxes/withholding',
  },
  {
    id: 'exogenous',
    label: 'Reporte anual a la DIAN (exógena)',
    icon: 'file-spreadsheet',
    route: '/admin/accounting/taxes/exogenous',
  },
  {
    id: 'ica',
    label: 'Tarifas de industria y comercio (ICA)',
    icon: 'landmark',
    route: '/admin/accounting/taxes/ica',
  },
];

export const orgAccountingRoutes: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('./accounting.component').then((c) => c.OrgAccountingComponent),
    children: [
      {
        path: '',
        redirectTo: 'chart-of-accounts',
        pathMatch: 'full',
      },
      {
        path: 'chart-of-accounts',
        loadComponent: () =>
          import('./pages/chart-of-accounts/chart-of-accounts.component').then(
            (c) => c.OrgChartOfAccountsComponent,
          ),
      },
      {
        path: 'journal-entries',
        loadComponent: () =>
          import('./pages/journal-entries/journal-entries.component').then(
            (c) => c.OrgJournalEntriesComponent,
          ),
      },
      // F9: financial reports by establishment and consolidated.
      {
        path: 'reports',
        loadComponent: () =>
          import('./pages/reports/org-accounting-reports.component').then(
            (c) => c.OrgAccountingReportsComponent,
          ),
      },
      {
        path: 'fiscal-periods',
        loadComponent: () =>
          import('./pages/fiscal-periods/fiscal-periods.component').then(
            (c) => c.OrgFiscalPeriodsComponent,
          ),
      },
      // Consolidación — sesiones multi-tienda: listado + detalle (intercompañía
      // + reportes consolidados). El backend vive en
      // organization/accounting/consolidation (F9-R6) y resuelve la organización del contexto.
      {
        path: 'consolidation',
        loadComponent: () =>
          import(
            './pages/consolidation/consolidation-list.component'
          ).then((c) => c.OrgConsolidationListComponent),
      },
      {
        path: 'consolidation/:id',
        loadComponent: () =>
          import(
            './pages/consolidation/consolidation-detail.component'
          ).then((c) => c.OrgConsolidationDetailComponent),
      },
      // Configuración — super-tab; org scope only implements account mappings.
      {
        path: 'configuration',
        loadComponent: () =>
          import(
            '../../store/accounting/components/sub-tabs-shell/sub-tabs-shell.component'
          ).then((c) => c.AccountingSubTabsShellComponent),
        data: {
          subTabs: CONFIGURATION_SUB_TABS,
          subTabsAriaLabel: 'Contabilización automática',
        },
        children: [
          {
            path: '',
            redirectTo: 'mappings',
            pathMatch: 'full',
          },
          {
            path: 'mappings',
            loadComponent: () =>
              import('./pages/account-mappings/account-mappings.component').then(
                (c) => c.OrgAccountMappingsComponent,
              ),
          },
        ],
      },
      // Cartera moved to its own module (QUI-1113): keep old links working.
      { path: 'cartera', redirectTo: '/admin/cartera', pathMatch: 'full' },
      { path: 'cartera/:child', redirectTo: '/admin/cartera/:child' },
      // Retenciones y declaraciones — super-tab grouping retenciones / exógena / ICA.
      {
        path: 'taxes',
        loadComponent: () =>
          import(
            '../../store/accounting/components/sub-tabs-shell/sub-tabs-shell.component'
          ).then((c) => c.AccountingSubTabsShellComponent),
        data: {
          subTabs: TAXES_SUB_TABS,
          subTabsAriaLabel: 'Retenciones y declaraciones',
        },
        children: [
          {
            path: '',
            redirectTo: 'withholding',
            pathMatch: 'full',
          },
          {
            path: 'withholding',
            loadComponent: () =>
              import('./fiscal/withholding-tax/withholding-tax.component').then(
                (c) => c.OrgWithholdingTaxComponent,
              ),
          },
          {
            path: 'exogenous',
            loadComponent: () =>
              import('./fiscal/exogenous/exogenous.component').then(
                (c) => c.OrgExogenousComponent,
              ),
          },
          {
            path: 'ica',
            loadComponent: () =>
              import('./fiscal/ica/ica.component').then(
                (c) => c.OrgIcaComponent,
              ),
          },
        ],
      },
      // ── Legacy redirects ─────────────────────────────────────────────
      // Old flat tab routes were regrouped under the configuration /
      // cartera / taxes super-tabs. Keep redirects so bookmarks, sidebar
      // entries and deep links keep working.
      {
        path: 'account-mappings',
        redirectTo: 'configuration/mappings',
        pathMatch: 'full',
      },
      {
        path: 'receivables',
        redirectTo: '/admin/cartera/receivables',
        pathMatch: 'full',
      },
      {
        path: 'payables',
        redirectTo: '/admin/cartera/payables',
        pathMatch: 'full',
      },
      {
        path: 'aging',
        redirectTo: '/admin/cartera/aging',
        pathMatch: 'full',
      },
      {
        path: 'withholding-tax',
        redirectTo: 'taxes/withholding',
        pathMatch: 'full',
      },
      {
        path: 'exogenous',
        redirectTo: 'taxes/exogenous',
        pathMatch: 'full',
      },
      {
        path: 'ica',
        redirectTo: 'taxes/ica',
        pathMatch: 'full',
      },
    ],
  },
];
