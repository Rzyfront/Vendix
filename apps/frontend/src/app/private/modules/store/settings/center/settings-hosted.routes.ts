import { inject } from '@angular/core';
import type { Routes } from '@angular/router';

import { manageUsersGuard } from '../../../../../core/guards/manage-users.guard';
import { aiAgentsSettingsGuard } from '../../../../../core/guards/vexi-settings.guard';
import { GeneralSettingsStore } from '../general/services/general-settings.store';
import type { SettingsFieldsGroup } from './settings-fields';
import { settingsLeaveGuard } from './settings-leave.guard';
import { settingsTabGuard } from './settings-tab.guard';

/** The page of a tab, with the guards of every page of Configuración. */
const page = (route: Routes[number]): Routes[number] => ({
  ...route,
  canActivate: [settingsTabGuard, ...(route.canActivate ?? [])],
  canDeactivate: [settingsLeaveGuard, ...(route.canDeactivate ?? [])],
});

/** A tab that is only a list of fields (`settings-fields.ts`). */
const fields = (path: SettingsFieldsGroup): Routes[number] =>
  page({
    path,
    data: { fields: path },
    loadComponent: () => import('./editors/fields.editor').then((c) => c.FieldsEditor),
  });

/** The notice list of General: each notice is saved on its own. */
const notices = (path: string, audience: 'admin' | 'customer'): Routes[number] =>
  page({
    path,
    data: { audience },
    providers: [GeneralSettingsStore],
    canDeactivate: [() => inject(GeneralSettingsStore).confirmDiscardFlowDrafts()],
    loadComponent: () => import('./editors/notices.editor').then((c) => c.NoticesEditor),
  });

/**
 * QUI-1228 · The editors that open inside Configuración, one path per `hosted`
 * tab of the catalog. General and the modules (P8) keep their own screens: both
 * save the same data, and the pages of a module are its same component.
 */
export const SETTINGS_HOSTED_ROUTES: Routes = [
  { path: '', pathMatch: 'full', canActivate: [settingsTabGuard], children: [] },
  // Negocio
  page({
    path: 'datos',
    loadComponent: () => import('./editors/store-data.editor').then((c) => c.StoreDataEditor),
  }),
  page({
    path: 'horarios',
    loadComponent: () => import('./editors/hours.editor').then((c) => c.HoursEditor),
  }),
  page({
    path: 'marca',
    loadComponent: () => import('./editors/brand.editor').then((c) => c.BrandEditor),
  }),
  page({
    path: 'panel-principal',
    loadComponent: () => import('./editors/home-panel.editor').then((c) => c.HomePanelEditor),
  }),
  // Equipo y acceso
  page({
    path: 'asistencia',
    loadComponent: () => import('./editors/attendance.editor').then((c) => c.AttendanceEditor),
  }),
  page({
    path: 'modulos',
    loadComponent: () => import('./editors/modules.editor').then((c) => c.ModulesEditor),
  }),
  fields('modulo-apps'),
  // Notificaciones
  notices('avisos-equipo', 'admin'),
  notices('avisos-clientes', 'customer'),
  page({
    path: 'preferencias-avisos',
    loadComponent: () => import('./editors/notice-preferences.editor').then((c) => c.NoticePreferencesEditor),
  }),
  // Ventas y POS
  page({
    path: 'punto-venta',
    loadComponent: () => import('./editors/point-of-sale.editor').then((c) => c.PointOfSaleEditor),
  }),
  fields('propinas'),
  fields('cola-virtual'),
  fields('promociones'),
  page({
    path: 'credito',
    loadComponent: () => import('./editors/credit-reminders.editor').then((c) => c.CreditRemindersEditor),
  }),
  page({
    path: 'pedidos-programados',
    loadComponent: () => import('./editors/scheduled-orders.editor').then((c) => c.ScheduledOrdersEditor),
  }),
  page({
    path: 'recibos',
    loadComponent: () => import('./editors/receipts.editor').then((c) => c.ReceiptsEditor),
  }),
  fields('tiempos-pedido'),
  // Reglas de caja
  page({
    path: 'reglas-caja',
    loadComponent: () => import('./editors/cash-rules.editor').then((c) => c.CashRulesEditor),
  }),
  // Facturación e impuestos
  fields('emision'),
  page({
    path: 'servicios-exentos',
    loadComponent: () => import('./editors/vat-exempt.editor').then((c) => c.VatExemptEditor),
  }),
  // Inventario y compras
  fields('existencias'),
  fields('costeo'),
  page({
    path: 'compras',
    loadComponent: () => import('./editors/purchases.editor').then((c) => c.PurchasesEditor),
  }),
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
  fields('transferencias'),
  page({
    path: 'avisos-pago',
    loadComponent: () => import('./editors/reported-payments.editor').then((c) => c.ReportedPaymentsEditor),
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
  // Conectores
  page({
    path: 'conexiones',
    loadComponent: () =>
      import('../../integrations/connectors/connectors.component').then((c) => c.ConnectorsComponent),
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
    path: 'impresoras',
    loadComponent: () =>
      import('../../tools/vendix-print/vendix-print.page').then((c) => c.VendixPrintPage),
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
    path: 'voz',
    canActivate: [aiAgentsSettingsGuard],
    loadComponent: () => import('./editors/voice.editor').then((c) => c.VoiceEditor),
  }),
  page({
    path: 'cargas',
    // The single history of the importer and the template loads (u5-05, K16).
    loadComponent: () =>
      import('../imports/pages/history/history-page.component').then((c) => c.ImportHistoryPageComponent),
  }),
  page({
    path: 'papelera',
    loadComponent: () => import('../trash/trash-page.component').then((c) => c.TrashPageComponent),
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
