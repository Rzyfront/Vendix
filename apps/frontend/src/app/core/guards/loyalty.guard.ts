import { inject } from '@angular/core';
import { CanActivateFn, Router, UrlTree } from '@angular/router';

import { AccessGateService } from '../services/access-gate.service';
import { MenuFilterService } from '../services/menu-filter.service';

/**
 * QUI-1492 · `/admin/marketing/loyalty` by direct link. Until Vendix opens the loyalty
 * card for the store the address behaves as if it did not exist, for the owner too.
 */
export const loyaltyGuard: CanActivateFn = async (): Promise<boolean | UrlTree> => {
  const gate = inject(AccessGateService);
  const menu = inject(MenuFilterService);
  const router = inject(Router);
  await gate.ensureLoaded('STORE_ADMIN');
  return (
    gate.loyaltyAvailable() ||
    router.parseUrl(menu.firstActiveModuleRoute(menu.currentMenuTree()))
  );
};
