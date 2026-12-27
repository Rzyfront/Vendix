import { Routes } from '@angular/router';
import { AuthGuard } from '../../core/guards/auth.guard';
import { fiscalManagementGuard } from '../../core/guards/fiscal-management.guard';
import { onboardingGuard } from '../../core/guards/onboarding.guard';
import {
  MY_PROFILE_ROUTE,
  legacyMyProfileLinkGuard,
} from '../../shared/components/my-profile/my-profile.routes';
import { orgPanelUiGuard } from '../../core/guards/panel-ui.guard';
import { provideOrgTaxesApi } from '../../private/modules/store/taxes/services/taxes-api.config';

export const orgAdminRoutes: Routes = [
  {
    path: 'admin',
    loadComponent: () =>
      import('../../private/layouts/organization-admin/organization-admin-layout.component').then(
        (c) => c.OrganizationAdminLayoutComponent,
      ),
    canActivate: [AuthGuard, onboardingGuard],
    // canActivateChild re-runs onboardingGuard on EVERY child navigation
    // (including sibling→sibling SPA nav where the parent `admin` stays
    // mounted and its canActivate would NOT re-fire). This is what makes the
    // owner onboarding truly unavoidable, not just on hard reload.
    // orgPanelUiGuard (apps-f4 S5): access gate + ORG_ADMIN panel_ui ceiling.
    // Audit mode: it only records; it blocks only with the global flag on.
    canActivateChild: [legacyMyProfileLinkGuard, onboardingGuard, orgPanelUiGuard],
    children: [
      {
        path: '',
        pathMatch: 'full',
        redirectTo: 'dashboard',
      },
      MY_PROFILE_ROUTE,
      // Owner onboarding host — gated by `onboardingGuard` on the `admin`
      // root. Only an OWNER with `organizations.onboarding !== true` ever
      // resolves here; everyone else is bounced to the dashboard.
      {
        path: 'onboarding',
        loadComponent: () =>
          import('../../private/pages/onboarding/onboarding-page.component').then(
            (m) => m.OnboardingPageComponent,
          ),
      },
      {
        path: 'dashboard',
        loadComponent: () =>
          import('../../private/modules/organization/dashboard/dashboard.component').then(
            (c) => c.DashboardComponent,
          ),
      },
      {
        path: 'stores',
        loadComponent: () =>
          import('../../private/modules/organization/stores/stores.component').then(
            (c) => c.StoresComponent,
          ),
      },
      // PQR oversight (Peticiones / Quejas / Reclamos) — aggregated across
      // all stores in the requesting org. Org-admin sees the consolidated
      // view; per-store response work happens at the store-admin level.
      {
        path: 'support/pqrs',
        loadComponent: () =>
          import(
            '../../private/modules/organization/support/pqrs.component'
          ).then((c) => c.OrgAdminPqrsComponent),
      },
      {
        path: 'users',
        children: [
          {
            path: '',
            pathMatch: 'full',
            loadComponent: () =>
              import('../../private/modules/organization/users/users.component').then(
                (c) => c.UsersComponent,
              ),
          },
        ],
      },
      {
        path: 'orders',
        children: [
          {
            path: '',
            pathMatch: 'full',
            loadComponent: () =>
              import('../../private/modules/organization/orders/orders-list.component').then(
                (c) => c.OrdersListComponent,
              ),
          },
          {
            path: ':id',
            loadComponent: () =>
              import('../../private/modules/organization/orders/components/order-details.component').then(
                (c) => c.OrderDetailsComponent,
              ),
          },
        ],
      },
      {
        path: 'audit',
        loadChildren: () =>
          import('../../private/modules/organization/audit/audit.routes').then(
            (m) => m.AuditRoutingModule,
          ),
      },
      {
        path: 'config',
        loadChildren: () =>
          import('../../private/modules/organization/config/config.routes').then(
            (m) => m.ConfigRoutingModule,
          ),
      },
      {
        path: 'domains',
        loadComponent: () =>
          import('../../private/modules/organization/domains/domains.component').then(
            (c) => c.DomainsComponent,
          ),
      },
      {
        path: 'roles',
        loadComponent: () =>
          import('../../private/modules/organization/roles/roles.component').then(
            (c) => c.RolesComponent,
          ),
      },
      // Accounting Routes — ORG_ADMIN consolidated read-only views
      // (Phase 5 operating_scope consolidation). Consumes
      // /api/organization/accounting/* endpoints.
      {
        path: 'accounting',
        loadChildren: () =>
          import('../../private/modules/organization/accounting/accounting.routes').then(
            (m) => m.orgAccountingRoutes,
          ),
      },
      // Cartera Routes — own Fiscal-group module (formerly accounting/cartera)
      {
        path: 'cartera',
        loadChildren: () =>
          import('../../private/modules/organization/cartera/cartera.routes').then(
            (m) => m.orgCarteraRoutes,
          ),
      },
      // Inventory Routes — ORG_ADMIN consolidated read-only views
      {
        path: 'inventory',
        loadChildren: () =>
          import('../../private/modules/organization/inventory/inventory.routes').then(
            (m) => m.orgInventoryRoutes,
          ),
      },
      // Reports Routes — ORG_ADMIN consolidated reports
      {
        path: 'reports',
        loadChildren: () =>
          import('../../private/modules/organization/reports/reports.routes').then(
            (m) => m.orgReportsRoutes,
          ),
      },
      {
        path: 'fiscal',
        data: { fiscalApiScope: 'organization' },
        loadChildren: () =>
          import('../../private/modules/fiscal-operations/fiscal-operations.routes').then(
            (m) => m.fiscalOperationsRoutes,
          ),
      },
      // F6-R4/F6-R8 (I-04, read): Impuestos de venta of the organization. Same screen as
      // the store, on `organization/taxes`, read-only until F7c. Stable target
      // of the store's «Ir a la configuración de la organización» link.
      {
        path: 'taxes',
        providers: [...provideOrgTaxesApi()],
        loadComponent: () =>
          import(
            '../../private/modules/store/taxes/pages/taxes-list-page/taxes-list-page.component'
          ).then((c) => c.TaxesListPageComponent),
      },
      // Purchase Orders — ORG_ADMIN CRUD
      {
        path: 'purchase-orders',
        loadChildren: () =>
          import('../../private/modules/organization/purchase-orders/purchase-orders.routes').then(
            (m) => m.orgPurchaseOrdersRoutes,
          ),
      },
      // Invoicing Routes — ORG_ADMIN read-only fiscal supervision
      {
        path: 'invoicing',
        loadChildren: () =>
          import('../../private/modules/organization/invoicing/invoicing.routes').then(
            (m) => m.orgInvoicingRoutes,
          ),
      },
      // Payroll Routes — ORG_ADMIN read-only fiscal supervision
      {
        path: 'payroll',
        loadChildren: () =>
          import('../../private/modules/organization/payroll/payroll.routes').then(
            (m) => m.orgPayrollRoutes,
          ),
      },
      // Subscriptions Routes
      {
        path: 'subscriptions',
        loadChildren: () =>
          import('../../private/modules/organization/subscriptions/subscriptions.routes').then(
            (m) => m.default,
          ),
      },
      // Operating-scope wizard (settings → modo operativo).
      // Phase 4 — operating_scope consolidation. ORG_ADMIN only.
      {
        path: 'settings/operating-scope',
        loadComponent: () =>
          import(
            '../../private/modules/organization/settings/operating-scope/operating-scope.component'
          ).then((c) => c.OperatingScopeComponent),
      },
      {
        path: 'settings/fiscal-scope',
        loadComponent: () =>
          import(
            '../../private/modules/organization/settings/fiscal-scope/fiscal-scope.component'
          ).then((c) => c.FiscalScopeComponent),
      },
      {
        path: 'settings/fiscal/wizard',
        redirectTo: '/admin/fiscal/wizard',
        pathMatch: 'full',
      },
      {
        path: 'settings/fiscal',
        redirectTo: '/admin/fiscal',
        pathMatch: 'full',
      },
    ],
  },
];
