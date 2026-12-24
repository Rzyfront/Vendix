import type { Routes } from '@angular/router';

import { manageUsersGuard } from '../../../../../core/guards/manage-users.guard';
import { aiAgentsSettingsGuard } from '../../../../../core/guards/vexi-settings.guard';
import { settingsLeaveGuard } from './settings-leave.guard';
import { settingsTabGuard } from './settings-tab.guard';

/** The page of a tab: the same component as in its module, and the guards of its own route. */
const page = (route: Routes[number]): Routes[number] => ({
  ...route,
  canActivate: [settingsTabGuard, ...(route.canActivate ?? [])],
  canDeactivate: [settingsLeaveGuard],
});

/**
 * QUI-1228 (P8) · The editors that open inside Configuración, one path per
 * `hosted` tab of the catalog. The module keeps its own screen: both use the
 * same component and save the same data.
 */
export const SETTINGS_HOSTED_ROUTES: Routes = [
  { path: '', pathMatch: 'full', canActivate: [settingsTabGuard], children: [] },
  // Equipo y acceso · Seguridad
  page({
    path: 'usuarios',
    canActivate: [manageUsersGuard],
    loadChildren: () => import('./settings-users.routes').then((m) => m.SETTINGS_USERS_ROUTES),
  }),
  page({
    path: 'roles',
    loadComponent: () =>
      import('../roles/store-roles-settings.component').then((c) => c.StoreRolesSettingsComponent),
  }),
  page({
    path: 'seguridad',
    loadComponent: () =>
      import('../security/security-settings.component').then((c) => c.SecuritySettingsComponent),
  }),
  // Métodos de pago
  page({
    path: 'metodos-pago',
    loadComponent: () =>
      import('../payments/payments-settings.component').then((c) => c.PaymentsSettingsComponent),
  }),
  page({
    path: 'validacion-pagos',
    loadComponent: () =>
      import('../../payment-center/pages/payment-assistant-page/payment-assistant-page.component').then(
        (c) => c.PaymentAssistantPageComponent,
      ),
  }),
  // Facturación e impuestos
  page({
    path: 'dian',
    // The detail of a document type stays in Facturación.
    data: { axisDetailRoute: true, axisDetailBase: '/admin/invoicing/dian-config' },
    loadComponent: () =>
      import('../../invoicing/components/dian-config/dian-config.component').then((c) => c.DianConfigComponent),
  }),
  page({
    path: 'nomina',
    loadComponent: () =>
      import('../../payroll/components/payroll-settings/payroll-settings.component').then(
        (c) => c.PayrollSettingsComponent,
      ),
  }),
  page({
    path: 'contabilidad',
    loadChildren: () => import('./settings-accounting.routes').then((m) => m.SETTINGS_ACCOUNTING_ROUTES),
  }),
  // Comercio electrónico
  page({
    path: 'envios',
    loadComponent: () =>
      import('../shipping/pages/shipping-dashboard/shipping-dashboard.component').then(
        (c) => c.ShippingDashboardComponent,
      ),
  }),
  // Industria
  page({
    path: 'restaurante',
    loadComponent: () => import('./pages/industry/restaurant-industry.page').then((c) => c.RestaurantIndustryPage),
  }),
  page({
    path: 'hoteleria',
    loadComponent: () => import('./pages/industry/hospitality-industry.page').then((c) => c.HospitalityIndustryPage),
  }),
  page({
    path: 'gimnasio',
    loadComponent: () => import('./pages/industry/gym-industry.page').then((c) => c.GymIndustryPage),
  }),
  page({
    path: 'manufactura',
    loadComponent: () =>
      import('../../manufacturing/settings/pages/plant-settings-page/plant-settings-page.component').then(
        (c) => c.PlantSettingsPageComponent,
      ),
  }),
  page({
    path: 'reservas',
    loadComponent: () => import('./pages/industry/services-industry.page').then((c) => c.ServicesIndustryPage),
  }),
  page({
    path: 'despachos',
    loadComponent: () => import('./pages/industry/dispatch-industry.page').then((c) => c.DispatchIndustryPage),
  }),
  // Canales
  page({
    path: 'canales',
    loadComponent: () =>
      import('../../integrations/channels/channels.component').then((c) => c.ChannelsComponent),
  }),
  page({
    path: 'correo',
    loadComponent: () => import('./pages/inbox-email.page').then((c) => c.InboxEmailPage),
  }),
  // Plantillas
  page({
    path: 'plantillas-impresion',
    loadComponent: () =>
      import('../templates/print/print-templates-list.page').then((c) => c.PrintTemplatesListPage),
  }),
  page({
    path: 'plantillas-correo',
    loadComponent: () =>
      import('../templates/email/email-templates-list.page').then((c) => c.EmailTemplatesListPage),
  }),
  page({
    path: 'plantillas-whatsapp',
    loadComponent: () =>
      import('../templates/whatsapp/whatsapp-templates-list.page').then((c) => c.WhatsappTemplatesListPage),
  }),
  // Inteligencia artificial · Datos · Legal y dominios
  page({
    path: 'agentes',
    canActivate: [aiAgentsSettingsGuard],
    loadComponent: () =>
      import('../ai-agents/ai-agents-settings.component').then((c) => c.AiAgentsSettingsComponent),
  }),
  page({
    path: 'cargas',
    loadComponent: () =>
      import('../../bulk-uploads/pages/bulk-upload-history-page.component').then(
        (c) => c.BulkUploadHistoryPageComponent,
      ),
  }),
  page({
    path: 'documentos-legales',
    loadComponent: () =>
      import('../legal-documents/legal-documents.component').then((c) => c.LegalDocumentsComponent),
  }),
  page({
    path: 'dominios',
    loadComponent: () => import('../domains/store-domains.component').then((c) => c.StoreDomainsComponent),
  }),
  { path: '**', canActivate: [settingsTabGuard], children: [] },
];
