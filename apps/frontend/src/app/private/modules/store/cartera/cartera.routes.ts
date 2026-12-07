import { Routes } from '@angular/router';
import type { AccountingSubTab } from '../accounting/components/sub-tabs-shell/sub-tabs-shell.component';

// Cartera is a standalone Finanzas module (QUI-1113). It reuses the accounting
// sub-tabs shell and the existing components; only the mount point moved from
// `/admin/accounting/cartera`.
const CARTERA_SUB_TABS: AccountingSubTab[] = [
  {
    id: 'dashboard',
    label: 'Dashboard',
    icon: 'layout-dashboard',
    route: '/admin/cartera/dashboard',
  },
  {
    id: 'receivables',
    label: 'CxC',
    icon: 'arrow-down-circle',
    route: '/admin/cartera/receivables',
  },
  {
    id: 'payables',
    label: 'CxP',
    icon: 'arrow-up-circle',
    route: '/admin/cartera/payables',
  },
  {
    id: 'aging',
    label: 'Vencimientos',
    icon: 'clock',
    route: '/admin/cartera/aging',
  },
];

export const carteraRoutes: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('../accounting/components/sub-tabs-shell/sub-tabs-shell.component').then(
        (c) => c.AccountingSubTabsShellComponent,
      ),
    data: {
      subTabs: CARTERA_SUB_TABS,
      subTabsAriaLabel: 'Gestión de cartera',
      subTabsHeader: {
        title: 'Cartera',
        subtitle: 'Cuentas por cobrar, cuentas por pagar y vencimientos',
        icon: 'wallet',
      },
    },
    children: [
      { path: '', redirectTo: 'dashboard', pathMatch: 'full' },
      {
        path: 'dashboard',
        loadComponent: () =>
          import('../accounting/components/cartera-dashboard/cartera-dashboard.component').then(
            (c) => c.CarteraDashboardComponent,
          ),
      },
      {
        path: 'receivables',
        loadComponent: () =>
          import('../accounting/components/receivables/receivables.component').then(
            (c) => c.ReceivablesComponent,
          ),
      },
      {
        path: 'payables',
        loadComponent: () =>
          import('../accounting/components/payables/payables.component').then(
            (c) => c.PayablesComponent,
          ),
      },
      {
        path: 'aging',
        loadComponent: () =>
          import('../accounting/components/aging-report/aging-report.component').then(
            (c) => c.AgingReportComponent,
          ),
      },
    ],
  },
];
