import { inject } from '@angular/core';
import { type CanActivateFn, Router } from '@angular/router';

import { SETTINGS_CENTER_ROUTE } from './settings-center.constant';
import { SettingsCenterService } from './settings-center.service';
import {
  GROUP_QUERY_PARAM,
  SETTING_QUERY_PARAM,
  requestedTab,
  settingsTabRoute,
  settingsTabs,
} from './settings-link';

/**
 * Pages of a section. Without a page in the address, it opens the one of the
 * requested tab (or the first); a page the person cannot open, or of another
 * section, goes back to the section. `settingsCenterGuard` ran on the parent.
 */
export const settingsTabGuard: CanActivateFn = async (route) => {
  const center = inject(SettingsCenterService);
  const router = inject(Router);
  const sectionId = route.parent?.paramMap.get('section') ?? '';
  const { sections } = await center.loadAccess();
  const section = sections.find((candidate) => candidate.id === sectionId);
  if (!section) return router.createUrlTree([SETTINGS_CENTER_ROUTE]);

  const tabs = settingsTabs(section.groups);
  const page = route.routeConfig?.path;
  if (page) {
    return (
      tabs.some((tab) => tab.hosted && tab.id === page) ||
      router.createUrlTree([SETTINGS_CENTER_ROUTE, sectionId])
    );
  }
  const settingId = route.queryParamMap.get(SETTING_QUERY_PARAM);
  const tab = requestedTab(tabs, route.queryParamMap.get(GROUP_QUERY_PARAM), settingId);
  return tab?.hosted
    ? router.createUrlTree([settingsTabRoute(sectionId, tab.id)], {
        queryParams: settingId ? { [SETTING_QUERY_PARAM]: settingId } : {},
      })
    : true;
};
