import { Routes } from '@angular/router';
import { AuthGuard } from '../../core/guards/auth.guard';
import {
  MY_PROFILE_ROUTE,
  legacyMyProfileLinkGuard,
} from '../../shared/components/my-profile/my-profile.routes';

export const superAdminRoutes: Routes = [
  {
    path: 'super-admin',
    loadComponent: () =>
      import(
        '../../private/layouts/super-admin/super-admin-layout.component'
      ).then((c) => c.SuperAdminLayoutComponent),
    canActivate: [AuthGuard], // O un guardia específico para Super Admin
    canActivateChild: [legacyMyProfileLinkGuard],
    children: [
      {
        path: '',
        pathMatch: 'full',
        redirectTo: 'dashboard',
      },
      MY_PROFILE_ROUTE,
      {
        path: 'dashboard',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/dashboard/dashboard.component'
          ).then((c) => c.DashboardComponent),
      },
      {
        // Directorio + ficha de tenant (`organizations/:organizationId/...`).
        path: 'organizations',
        loadChildren: () =>
          import(
            '../../private/modules/super-admin/organizations/organizations.routes'
          ).then((m) => m.ORGANIZATIONS_ROUTES),
      },
      {
        path: 'users',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/users/users.component'
          ).then((c) => c.UsersComponent),
      },
      {
        path: 'roles',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/roles/roles.component'
          ).then((c) => c.RolesComponent),
      },
      {
        path: 'payment-methods',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/payment-methods/payment-methods.component'
          ).then((c) => c.PaymentMethodsComponent),
      },
      {
        // Directorio + ficha de tenant (`stores/:storeId/...`).
        path: 'stores',
        loadChildren: () =>
          import(
            '../../private/modules/super-admin/stores/stores.routes'
          ).then((m) => m.STORES_ROUTES),
      },
      {
        path: 'audit',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/audit/audit.component'
          ).then((c) => c.AuditComponent),
      },
      {
        path: 'domains',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/domains/domains.component'
          ).then((c) => c.DomainsComponent),
      },
      {
        path: 'currencies',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/currencies/currencies.component'
          ).then((c) => c.CurrenciesComponent),
      },
      {
        path: 'system/ai-engine',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/ai-engine/ai-engine.component'
          ).then((c) => c.AIEngineComponent),
      },
      {
        path: 'system/integrations/meta-whatsapp',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/integrations/meta-whatsapp/meta-whatsapp-config.component'
          ).then((c) => c.MetaWhatsappConfigComponent),
      },
      {
        path: 'system/integrations/vendix-whatsapp',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/integrations/vendix-whatsapp/vendix-whatsapp-admin.component'
          ).then((c) => c.VendixWhatsappAdminComponent),
      },
      {
        path: 'system/integrations/mcp',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/integrations/mcp/mcp-admin.component'
          ).then((c) => c.McpAdminComponent),
      },
      {
        path: 'system/loyalty',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/loyalty/loyalty-admin.component'
          ).then((c) => c.LoyaltyAdminComponent),
      },
      {
        path: 'system/integrations/messaging-prices',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/integrations/messaging-prices/messaging-prices.component'
          ).then((c) => c.MessagingPricesComponent),
      },
      {
        path: 'system/templates',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/templates/templates.component'
          ).then((c) => c.TemplatesComponent),
      },
      {
        path: 'settings/shipping',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/shipping/shipping.component'
          ).then((c) => c.ShippingLayoutComponent),
      },
      {
        path: 'legal-documents',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/legal-documents/legal-documents.component'
          ).then((c) => c.LegalDocumentsComponent),
      },
      {
        path: 'help-center',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/help-center/help-center-admin.component'
          ).then((c) => c.HelpCenterAdminComponent),
      },
      {
        path: 'help-center/articles/new',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/help-center/pages/article-form/article-form.component'
          ).then((c) => c.ArticleFormComponent),
      },
      {
        path: 'help-center/articles/:id/edit',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/help-center/pages/article-form/article-form.component'
          ).then((c) => c.ArticleFormComponent),
      },
      {
        // QUI-1503: antes de `learning-routes`, que lee el resto como el id de una ruta.
        path: 'learning-routes/questions',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/learning-routes/questions/learning-inbox.page'
          ).then((c) => c.LearningInboxPage),
      },
      {
        path: 'video-library',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/video-library/video-library-admin.component'
          ).then((c) => c.VideoLibraryAdminComponent),
      },
      {
        path: 'video-library/new',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/video-library/pages/video-form/video-form.component'
          ).then((c) => c.VideoFormComponent),
      },
      {
        path: 'video-library/:id/edit',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/video-library/pages/video-form/video-form.component'
          ).then((c) => c.VideoFormComponent),
      },
      {
        // Rutas de aprendizaje: lista y editor (`learning-routes/:id`).
        path: 'learning-routes',
        loadChildren: () =>
          import(
            '../../private/modules/super-admin/learning-routes/learning-routes.routes'
          ).then((m) => m.LEARNING_ROUTES_ADMIN_ROUTES),
      },
      {
        path: 'monitoring',
        loadChildren: () =>
          import(
            '../../private/modules/super-admin/monitoring/monitoring.routes'
          ).then((m) => m.MONITORING_ROUTES),
      },
      {
        path: 'workflows-ops',
        loadChildren: () =>
          import(
            '../../private/modules/super-admin/workflows-ops/workflows-ops.routes'
          ).then((m) => m.WORKFLOWS_OPS_ROUTES),
      },
      {
        path: 'billing',
        redirectTo: 'subscriptions',
        pathMatch: 'full',
      },
      {
        path: 'support',
        loadChildren: () =>
          import('../../private/modules/super-admin/support/support.routes').then(
            (m) => m.SUPPORT_ROUTES
          ),
      },
      {
        path: 'system/backups',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/backups/backups.component'
          ).then((c) => c.BackupsComponent),
      },
      {
        path: 'system/payroll-defaults',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/payroll-defaults/payroll-defaults.component'
          ).then((c) => c.PayrollDefaultsComponent),
      },
      {
        path: 'system/settings-sync',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/settings-sync/settings-sync.component'
          ).then((c) => c.SuperAdminSettingsSyncComponent),
      },
      {
        path: 'system/notification-sounds',
        loadComponent: () =>
          import(
            '../../private/modules/super-admin/notification-sounds/notification-sounds-page.component'
          ).then((c) => c.NotificationSoundsPageComponent),
      },
      {
        path: 'subscriptions',
        loadChildren: () =>
          import(
            '../../private/modules/super-admin/subscriptions/subscriptions.routes'
          ).then((m) => m.SUBSCRIPTIONS_ROUTES),
      },
      {
        path: 'fiscal',
        loadChildren: () =>
          import(
            '../../private/modules/super-admin/fiscal/fiscal.routes'
          ).then((m) => m.FISCAL_ROUTES),
      },
    ],
  },
];
