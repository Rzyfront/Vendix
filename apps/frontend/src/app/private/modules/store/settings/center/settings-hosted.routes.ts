import { inject } from '@angular/core';
import type { Routes } from '@angular/router';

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
 * tab of the catalog. General keeps its own screens: both save the same data.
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
  { path: '**', canActivate: [settingsTabGuard], children: [] },
];
