import { Routes } from '@angular/router';
import type { AccountingSubTab } from '../../store/accounting/components/sub-tabs-shell/sub-tabs-shell.component';

// Org Cartera is a standalone module of the Fiscal group (QUI-1113). It reuses
// the accounting sub-tabs shell and the existing org accounting pages.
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

export const orgCarteraRoutes: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('../../store/accounting/components/sub-tabs-shell/sub-tabs-shell.component').then(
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
          import('../accounting/pages/cartera-dashboard/cartera-dashboard.component').then(
            (c) => c.OrgCarteraDashboardComponent,
          ),
      },
      {
        path: 'receivables',
        loadComponent: () =>
          import('../accounting/pages/receivables/receivables.component').then(
            (c) => c.OrgReceivablesComponent,
          ),
      },
      {
        path: 'payables',
        loadComponent: () =>
          import('../accounting/pages/payables/payables.component').then(
            (c) => c.OrgPayablesComponent,
          ),
      },
      {
        path: 'aging',
        loadComponent: () =>
          import('../accounting/pages/aging/aging.component').then(
            (c) => c.OrgAgingComponent,
          ),
      },
    ],
  },
];
