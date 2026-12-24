import type { Routes } from '@angular/router';

import { settingsCenterGuard } from './settings-center.guard';
import { SETTINGS_HOSTED_ROUTES } from './settings-hosted.routes';
import { settingsLeaveGuard } from './settings-leave.guard';

/**
 * QUI-1228 · `/admin/configuracion`: the list of sections, and one page per
 * section. Not linked from the menu until `SETTINGS_SECTIONS_MENU_ENABLED`.
 *
 * A section that gets its own editors declares its path before `:section`,
 * with `settingsCenterGuard`, `settingsLeaveGuard` and `data: { section: '<id>' }`.
 * An editor that also lives in its module is a page of `:section`
 * (`settings-hosted.routes.ts`).
 */
export const SETTINGS_CENTER_ROUTES: Routes = [
  {
    path: '',
    loadComponent: () =>
      import('./components/settings-center-shell.component').then((c) => c.SettingsCenterShellComponent),
    children: [
      {
        path: '',
        pathMatch: 'full',
        title: 'Configuración - Vendix',
        canActivate: [settingsCenterGuard],
        loadComponent: () => import('./pages/settings-home.page').then((c) => c.SettingsHomePage),
      },
      {
        path: 'comercio',
        title: 'Comercio electrónico - Vendix',
        data: { section: 'comercio' },
        canActivate: [settingsCenterGuard],
        canDeactivate: [settingsLeaveGuard],
        loadComponent: () => import('./pages/ecommerce-rules.page').then((c) => c.EcommerceRulesPage),
      },
      {
        path: ':section',
        title: 'Configuración - Vendix',
        canActivate: [settingsCenterGuard],
        // Each page asks before leaving with unsaved changes; asking here too would ask twice.
        children: SETTINGS_HOSTED_ROUTES,
        loadComponent: () => import('./pages/settings-section.page').then((c) => c.SettingsSectionPage),
      },
    ],
  },
];
