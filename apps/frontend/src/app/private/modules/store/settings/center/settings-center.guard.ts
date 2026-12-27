import { inject } from '@angular/core';
import { type CanActivateFn, Router } from '@angular/router';

import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { SETTINGS_CENTER_ROUTE } from './settings-center.constant';
import { SettingsCenterService } from './settings-center.service';

/**
 * Opens Configuración only to whoever has something in it, and each section
 * only when it shows for that person. `/admin/configuracion` belongs to no
 * panel_ui key, so `panelUiGuard` cannot decide it.
 */
export const settingsCenterGuard: CanActivateFn = async (route) => {
  const center = inject(SettingsCenterService);
  const menuFilter = inject(MenuFilterService);
  const router = inject(Router);
  const toast = inject(ToastService);
  await inject(AccessGateService).ensureLoaded('STORE_ADMIN');

  const { sections } = await center.loadAccess();
  if (!sections.length) {
    toast.info('No tienes acceso a Configuración. Pídeselo a tu administrador.');
    return router.createUrlTree([menuFilter.firstActiveModuleRoute(menuFilter.currentMenuTree())]);
  }
  const sectionId = route.paramMap.get('section') ?? (route.data['section'] as string | undefined);
  if (sectionId && !sections.some((section) => section.id === sectionId)) {
    return router.createUrlTree([SETTINGS_CENTER_ROUTE]);
  }
  return true;
};
