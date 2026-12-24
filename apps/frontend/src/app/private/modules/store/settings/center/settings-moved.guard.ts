import { inject } from '@angular/core';
import { type CanActivateChildFn, Router, type UrlTree } from '@angular/router';

import { AccessGateService } from '../../../../../core/services/access-gate.service';
import type { SettingsGroupDef, SettingsSectionDef } from './settings-catalog';
import { SETTINGS_CENTER_ROUTE } from './settings-center.constant';
import { SettingsCenterService } from './settings-center.service';
import { SETTING_QUERY_PARAM, settingsTabOf, settingsTabRoute } from './settings-link';

const GENERAL = '/admin/settings/general';

/** Also «Despacho › Métodos de envío», which stays in its module (P8). */
const STAYS: ReadonlySet<string> = new Set(['/admin/settings/shipping']);

/** Where a screen of General with several places opens when the address names none. */
const MAIN_GROUP: Readonly<Record<string, string>> = {
  [`${GENERAL}/venta`]: 'punto-venta',
  [`${GENERAL}/logistica`]: 'existencias',
};

interface Place {
  readonly section: SettingsSectionDef;
  readonly group: SettingsGroupDef;
}

/**
 * QUI-1228 (P10) · The new address of an old one of `/admin/settings`, or `null`
 * when it stays: details, module screens, and whoever cannot open the new place,
 * who keeps the screen of always. `sections` are those the person can open.
 * `?ajuste` names one setting, for places that share a screen and a fragment.
 */
export function movedSettingsUrl(
  url: UrlTree,
  sections: readonly SettingsSectionDef[],
  router: Router,
): UrlTree | null {
  const path = `/${url.root.children['primary']?.segments.map((segment) => segment.path).join('/') ?? ''}`;
  if (STAYS.has(path)) return null;
  const { fragment, queryParams } = url;

  const places: Place[] = sections.flatMap((section) =>
    section.groups
      .filter((group) => group.hosted && group.route === path)
      .map((group) => ({ section, group })),
  );
  const asked = queryParams[SETTING_QUERY_PARAM];
  const byName = places.find(({ group }) => !!asked && group.settings.some(({ id }) => id === asked));
  const named =
    byName ??
    places.find(({ group }) => !!fragment && group.fragment === fragment) ??
    places.find(
      ({ group }) =>
        group.queryParams &&
        Object.entries(group.queryParams).every(([key, value]) => queryParams[key] === value),
    );
  const place = named ?? places.find(({ group }) => group.id === MAIN_GROUP[path]) ?? places[0];

  if (!place) {
    // A screen of General whose settings are all closed to this person or store.
    const inGeneral = path.startsWith(`${GENERAL}/`);
    return inGeneral && sections.some(({ groups }) => groups.some(({ menu }) => menu === GENERAL))
      ? router.createUrlTree([SETTINGS_CENTER_ROUTE])
      : null;
  }

  const { section, group } = place;
  const tab = settingsTabOf(group).id;
  // In a tab with several groups, the address must still say which one it asked for.
  const shared = section.groups.filter((other) => settingsTabOf(other).id === tab).length > 1;
  return router.createUrlTree([settingsTabRoute(section.id, tab)], {
    queryParams:
      named && !byName && shared ? { ...queryParams, [SETTING_QUERY_PARAM]: group.settings[0].id } : queryParams,
    fragment: fragment ?? undefined,
  });
}

/** Sends every old address of Configuración to its new place, without a notice. */
export const settingsMovedGuard: CanActivateChildFn = async (_route, state) => {
  const center = inject(SettingsCenterService);
  const router = inject(Router);
  await inject(AccessGateService).ensureLoaded('STORE_ADMIN');
  const { sections } = await center.loadAccess();
  return movedSettingsUrl(router.parseUrl(state.url), sections, router) ?? true;
};
