import { inject } from '@angular/core';
import { CanActivateChildFn, Router } from '@angular/router';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { PANEL_UI_NO_ACCESS_ROUTE } from '../../../core/services/menu-filter.service';
import { ModuleTab, canOpenModuleTab } from './module-tab.model';

/**
 * S8.3 (F3-R5): a tab of a `ModuleTabsShellComponent` that declares
 * `permission` only opens for the owner or a role holding it, by click and by
 * URL. A tab the role cannot open sends it to the first tab it can; with none,
 * to «No tienes acceso a esta sección». Set on the shell route as
 * `canActivateChild`, next to its `moduleTabs` data.
 */
export const moduleTabPermissionGuard: CanActivateChildFn = (childRoute, state) => {
  const authFacade = inject(AuthFacade);
  const router = inject(Router);
  const shellData = childRoute.parent?.data ?? {};
  const tabs = (shellData['moduleTabs'] as ModuleTab[] | undefined) ?? [];
  const path = state.url.split(/[?#]/)[0];
  const tab = tabs.find((candidate) => {
    const route = typeof candidate.route === 'string' ? candidate.route : '';
    return route && (path === route || path.startsWith(`${route}/`));
  });
  if (!tab || canOpenModuleTab(tab, authFacade)) return true;

  const fallback = tabs.find(
    (candidate) => typeof candidate.route === 'string' && canOpenModuleTab(candidate, authFacade),
  );
  if (fallback && typeof fallback.route === 'string') {
    return router.createUrlTree([fallback.route]);
  }
  const section = (shellData['moduleTitle'] as string | undefined) ?? null;
  void router.navigateByUrl(PANEL_UI_NO_ACCESS_ROUTE, { state: { section } });
  return false;
};
