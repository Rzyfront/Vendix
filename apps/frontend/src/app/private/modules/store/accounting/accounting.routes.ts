import { Routes } from '@angular/router';
import { provideState } from '@ngrx/store';
import { provideEffects } from '@ngrx/effects';
import { accountingReducer } from './state/reducers/accounting.reducer';
import { AccountingEffects } from './state/effects/accounting.effects';
import type { AccountingSubTab } from './components/sub-tabs-shell/sub-tabs-shell.component';
import { newBankReconciliationMatch } from './components/bank-reconciliation/bank-reconciliation-v2.guard';

const CONFIGURATION_SUB_TABS: AccountingSubTab[] = [
  {
    id: 'mappings',
    label: 'Cuentas por tipo de movimiento',
    icon: 'arrow-left-right',
    route: '/admin/accounting/configuration/mappings',
  },
  {
    id: 'flows',
    label: 'Movimientos automáticos',
    icon: 'activity',
    route: '/admin/accounting/configuration/flows',
  },
];

// Retenciones used to nest its own Conceptos / Cálculos / Certificados row
// under this one (layer 5). They are now siblings here: configure (concepts,
// ICA rates), operate (calculated withholdings), report (certificates,
// exógena).
const TAXES_SUB_TABS: AccountingSubTab[] = [
  {
    id: 'withholding-concepts',
    label: 'Tipos de retención',
    icon: 'file-text',
    route: '/admin/accounting/taxes/withholding/concepts',
  },
  {
    id: 'withholding-calculations',
    label: 'Retenciones aplicadas',
    icon: 'calculator',
    route: '/admin/accounting/taxes/withholding/calculations',
  },
  {
    id: 'withholding-certificates',
    label: 'Certificados',
    icon: 'printer',
    route: '/admin/accounting/taxes/withholding/certificates',
  },
  {
    id: 'withholding-received-certificates',
    label: 'Certificados recibidos',
    icon: 'file-check',
    route: '/admin/accounting/taxes/withholding/received-certificates',
  },
  {
    id: 'ica',
    label: 'Tarifas de industria y comercio (ICA)',
    icon: 'landmark',
    route: '/admin/accounting/taxes/ica',
  },
  {
    id: 'exogenous',
    label: 'Reporte anual a la DIAN (exógena)',
    icon: 'file-spreadsheet',
    route: '/admin/accounting/taxes/exogenous',
  },
];

// Reportes — super-tab grouping the 4 legacy reports + the new subsidiary
// ledger (C4, Ola 3). Migrated to the same sub-tabs-shell pattern used by
// configuration/cartera/taxes so all 5 sub-views are actually reachable via
// visible tabs (the previous `ReportsComponent` was a bare router-outlet).
const REPORTS_SUB_TABS: AccountingSubTab[] = [
  {
    id: 'trial-balance',
    label: 'Cuadre de cuentas (balance de prueba)',
    icon: 'scale',
    route: '/admin/accounting/reports/trial-balance',
  },
  {
    id: 'balance-sheet',
    label: 'Balance General',
    icon: 'landmark',
    route: '/admin/accounting/reports/balance-sheet',
  },
  {
    id: 'income-statement',
    label: 'Estado de Resultados',
    icon: 'trending-up',
    route: '/admin/accounting/reports/income-statement',
  },
  {
    id: 'general-ledger',
    label: 'Saldos por cuenta (mayor)',
    icon: 'book',
    route: '/admin/accounting/reports/general-ledger',
  },
  {
    id: 'subsidiary-ledger',
    label: 'Detalle por cuenta (auxiliar)',
    icon: 'book-open',
    route: '/admin/accounting/reports/subsidiary-ledger',
  },
  {
    id: 'inventory-reconciliation',
    label: 'Conciliación Inventario',
    icon: 'scale',
    route: '/admin/accounting/reports/inventory-reconciliation',
  },
  {
    // FV0 · TV0.7: what Vex changed in fiscal/accounting data (P1 = A).
    id: 'vex-log',
    label: 'Registro de Vex',
    icon: 'bot',
    route: '/admin/accounting/reports/vex-log',
  },
];

export const accountingRoutes: Routes = [
  {
    path: '',
    providers: [
      provideState({ name: 'accounting', reducer: accountingReducer }),
      provideEffects(AccountingEffects),
    ],
    loadComponent: () =>
      import('./accounting.component').then((c) => c.AccountingComponent),
    children: [
      {
        path: '',
        redirectTo: 'chart-of-accounts',
        pathMatch: 'full',
      },
      {
        path: 'chart-of-accounts',
        loadComponent: () =>
          import('./components/chart-of-accounts/chart-of-accounts.component').then(
            (c) => c.ChartOfAccountsComponent,
          ),
      },
      {
        path: 'journal-entries',
        loadComponent: () =>
          import('./components/journal-entries/journal-entries.component').then(
            (c) => c.JournalEntriesComponent,
          ),
      },
      {
        path: 'fiscal-periods',
        loadComponent: () =>
          import('./components/fiscal-periods/fiscal-periods.component').then(
            (c) => c.FiscalPeriodsComponent,
          ),
      },
      // Configuración — super-tab grouping account mappings + accounting flows.
      {
        path: 'configuration',
        loadComponent: () =>
          import('./components/sub-tabs-shell/sub-tabs-shell.component').then(
            (c) => c.AccountingSubTabsShellComponent,
          ),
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
              import('./components/account-mappings/account-mappings.component').then(
                (c) => c.AccountMappingsComponent,
              ),
          },
          {
            path: 'flows',
            loadComponent: () =>
              import('./components/accounting-flows/accounting-flows.component').then(
                (c) => c.AccountingFlowsComponent,
              ),
          },
        ],
      },
      // Cartera moved to its own module (QUI-1113): keep old links working.
      { path: 'cartera', redirectTo: '/admin/cartera', pathMatch: 'full' },
      { path: 'cartera/:child', redirectTo: '/admin/cartera/:child' },
      // Retenciones y declaraciones — super-tab mounting the lazy tax sub-modules
      // (retenciones / exógena / tarifas ICA) without rewriting them.
      {
        path: 'taxes',
        loadComponent: () =>
          import('./components/sub-tabs-shell/sub-tabs-shell.component').then(
            (c) => c.AccountingSubTabsShellComponent,
          ),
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
            loadChildren: () =>
              import('../withholding-tax/withholding-tax.routes').then(
                (m) => m.withholdingTaxRoutes,
              ),
          },
          {
            path: 'exogenous',
            loadChildren: () =>
              import('../exogenous/exogenous.routes').then(
                (m) => m.exogenousRoutes,
              ),
          },
          {
            path: 'ica',
            loadChildren: () =>
              import('../taxes/ica/ica.routes').then((m) => m.icaRoutes),
          },
        ],
      },
      {
        path: 'bank-reconciliation',
        loadComponent: () =>
          import('./components/bank-reconciliation/bank-reconciliation.component').then(
            (c) => c.BankReconciliationComponent,
          ),
        children: [
          {
            path: '',
            loadComponent: () =>
              import('./components/bank-reconciliation/bank-accounts.component').then(
                (c) => c.BankAccountsComponent,
              ),
          },
          {
            path: 'reconciliations',
            loadComponent: () =>
              import('./components/bank-reconciliation/reconciliation-list.component').then(
                (c) => c.ReconciliationListComponent,
              ),
          },
          {
            // QUI-1330: detrás del interruptor por tienda; si está apagado, la
            // ruta siguiente abre la pantalla de siempre.
            path: 'reconciliations/:id',
            canMatch: [newBankReconciliationMatch],
            loadComponent: () =>
              import('./components/bank-reconciliation/reconciliation-review.component').then(
                (c) => c.ReconciliationReviewComponent,
              ),
          },
          {
            path: 'reconciliations/:id',
            loadComponent: () =>
              import('./components/bank-reconciliation/reconciliation-workspace.component').then(
                (c) => c.ReconciliationWorkspaceComponent,
              ),
          },
          {
            path: 'unassigned-payments',
            loadComponent: () =>
              import('./components/bank-reconciliation/unassigned-payments.component').then(
                (c) => c.UnassignedPaymentsComponent,
              ),
          },
        ],
      },
      {
        path: 'fixed-assets',
        loadComponent: () =>
          import('./components/fixed-assets/fixed-assets.component').then(
            (c) => c.FixedAssetsComponent,
          ),
      },
      {
        path: 'budgets',
        loadComponent: () =>
          import('./components/budgets/budgets.component').then(
            (c) => c.BudgetsComponent,
          ),
        children: [
          {
            path: '',
            loadComponent: () =>
              import('./components/budgets/budget-list/budget-list.component').then(
                (c) => c.BudgetListComponent,
              ),
          },
          {
            path: ':budgetId/editor',
            loadComponent: () =>
              import('./components/budgets/budget-editor/budget-editor.component').then(
                (c) => c.BudgetEditorComponent,
              ),
          },
          {
            path: ':budgetId/variance',
            loadComponent: () =>
              import('./components/budgets/budget-variance/budget-variance.component').then(
                (c) => c.BudgetVarianceComponent,
              ),
          },
        ],
      },
      // R2 / F9-R10: the consolidation is seen only from the organization
      // panel. Old links land on the store's journal entries.
      { path: 'consolidation', redirectTo: 'journal-entries', pathMatch: 'full' },
      { path: 'consolidation/:id', redirectTo: 'journal-entries', pathMatch: 'full' },
      {
        path: 'reports',
        loadComponent: () =>
          import('./components/sub-tabs-shell/sub-tabs-shell.component').then(
            (c) => c.AccountingSubTabsShellComponent,
          ),
        data: {
          subTabs: REPORTS_SUB_TABS,
          subTabsAriaLabel: 'Reportes contables',
        },
        children: [
          {
            path: '',
            redirectTo: 'trial-balance',
            pathMatch: 'full',
          },
          {
            path: 'trial-balance',
            loadComponent: () =>
              import('./components/reports/trial-balance/trial-balance.component').then(
                (c) => c.TrialBalanceComponent,
              ),
          },
          {
            path: 'balance-sheet',
            loadComponent: () =>
              import('./components/reports/balance-sheet/balance-sheet.component').then(
                (c) => c.BalanceSheetComponent,
              ),
          },
          {
            path: 'income-statement',
            loadComponent: () =>
              import('./components/reports/income-statement/income-statement.component').then(
                (c) => c.IncomeStatementComponent,
              ),
          },
          {
            path: 'general-ledger',
            loadComponent: () =>
              import('./components/reports/general-ledger/general-ledger.component').then(
                (c) => c.GeneralLedgerComponent,
              ),
          },
          {
            path: 'subsidiary-ledger',
            loadComponent: () =>
              import('./components/reports/subsidiary-ledger/subsidiary-ledger.component').then(
                (c) => c.SubsidiaryLedgerComponent,
              ),
          },
          {
            path: 'inventory-reconciliation',
            loadComponent: () =>
              import('./components/reports/inventory-reconciliation/inventory-reconciliation.component').then(
                (c) => c.InventoryReconciliationComponent,
              ),
          },
          {
            path: 'vex-log',
            loadComponent: () =>
              import('./components/reports/vex-fiscal-log/vex-fiscal-log.component').then(
                (c) => c.VexFiscalLogComponent,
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
        path: 'flows',
        redirectTo: 'configuration/flows',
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
