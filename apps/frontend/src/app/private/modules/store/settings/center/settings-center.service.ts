import { Injectable, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import { STORE_ADMIN_MENU_ITEMS } from '../../../../layouts/store-admin/store-admin-menu-items';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import type { MenuItem } from '../../../../../shared/components/sidebar/sidebar.component';
import { SETTINGS_CENTER_ROUTE } from './settings-center.constant';
import {
  TEMPLATES_LEGACY_PANEL_PATHS,
  TEMPLATES_READ_PERMISSIONS,
} from '../../../../../shared/constants/templates-module.constant';
import {
  SETTINGS_ENTRIES,
  SETTINGS_SECTIONS,
  type SettingEntry,
  type SettingsGroupDef,
  type SettingsSectionDef,
} from './settings-catalog';

const SETTINGS_PANEL_KEY = 'settings';

/** What the logged-in person can open in Configuración. */
export interface SettingsAccess {
  /** Sections with at least one open group, each with only its open groups. */
  readonly sections: readonly SettingsSectionDef[];
  /** Settings the search may show. */
  readonly entries: readonly SettingEntry[];
}

const NO_ACCESS: SettingsAccess = { sections: [], entries: [] };

function routesOf(items: readonly MenuItem[]): string[] {
  return items.flatMap((item) => [
    ...(item.route && !item._locked ? [item.route] : []),
    ...routesOf(item.children ?? []),
  ]);
}

/**
 * QUI-1228 · Who sees what in Configuración.
 *
 * It adds no access rule of its own: a setting shows when the sidebar entry it
 * lives behind is available (`MenuFilterService.availableTree$`: panel_ui,
 * industry, permissions, fiscal scope…; what the person hid in «Mi panel» does
 * not count, because hiding takes no access away) and its link would pass the URL guards. The
 * Configuración group itself must be open with something of its own; without it
 * nothing shows, not even links to modules the person does have. A `standalone`
 * group (Impresoras) opens on its own, but does not open the rest.
 */
@Injectable({ providedIn: 'root' })
export class SettingsCenterService {
  private readonly menuFilter = inject(MenuFilterService);
  private readonly authFacade = inject(AuthFacade);

  private readonly menu$ = this.menuFilter.availableTree$([...STORE_ADMIN_MENU_ITEMS]);
  private readonly menu = toSignal(this.menu$, { initialValue: null });

  readonly access = computed<SettingsAccess>(() => {
    const menu = this.menu();
    return menu ? this.resolve(menu) : NO_ACCESS;
  });
  readonly sections = computed(() => this.access().sections);
  readonly entries = computed(() => this.access().entries);

  /** For the guards, which run before the signals have a value. */
  async loadAccess(): Promise<SettingsAccess> {
    return this.resolve(await firstValueFrom(this.menu$));
  }

  private resolve(menu: readonly MenuItem[]): SettingsAccess {
    const own = new Set(
      routesOf(menu.find((item) => item.panelUiKey === SETTINGS_PANEL_KEY)?.children ?? []),
    );
    const visible = new Set(routesOf(menu));
    const all = SETTINGS_SECTIONS.flatMap((section) => section.groups).filter(
      (group) => visible.has(group.menu) && this.groupOpens(group),
    );
    const ownPages = all.filter((group) => own.has(group.menu) && !group.searchOnly);
    if (!ownPages.length) return NO_ACCESS;
    const open = new Set(ownPages.every((group) => group.standalone) ? ownPages : all);
    const placed = new Map([...open].map((group) => [group, this.gather(group, visible)]));

    return {
      sections: SETTINGS_SECTIONS.map((section) => {
        const groups = section.groups
          .filter((group) => open.has(group) && !group.searchOnly)
          .map((group) => placed.get(group) ?? group);
        const names = groups.filter((group) => group.namesSection).map((group) => group.label);
        return { ...section, groups, hint: names.join(' · ') || section.hint };
      }).filter((section) => section.groups.length > 0),
      entries: SETTINGS_ENTRIES.filter((entry) => open.has(entry.group)).map((entry) => ({
        ...entry,
        group: placed.get(entry.group) ?? entry.group,
      })),
    };
  }

  /** The same settings in the screen that gathers them, when the person can open it too. */
  private gather(group: SettingsGroupDef, visible: ReadonlySet<string>): SettingsGroupDef {
    const place = group.gathered;
    return place &&
      visible.has(place.menu) &&
      this.holdsAny(place.permissionAnyOf) &&
      this.menuFilter.canOpenFiscalRoute(place.route, 'store')
      ? { ...group, route: place.route }
      : group;
  }

  private holdsAny(permissions: readonly string[]): boolean {
    return (
      this.authFacade.isOwner() || permissions.some((permission) => this.authFacade.hasPermission(permission))
    );
  }

  private groupOpens(group: SettingsGroupDef): boolean {
    const isOwner = this.authFacade.isOwner();
    if (group.ownerOnly && !isOwner) return false;
    if (group.industry === 'restaurant' && !this.authFacade.isRestaurant()) return false;
    if (group.paperKitchen) {
      const mode = this.authFacade.storeSettings()?.restaurant?.kitchen_mode;
      if (mode !== 'physical' && mode !== 'hybrid') return false;
    }
    if (group.industry === 'hospitality' && !this.authFacade.isHospitality()) return false;
    if (group.industry === 'gym' && !this.authFacade.isGym()) return false;
    if (
      group.industryModule &&
      ![group.industryModule].flat().some((key) => this.menuFilter.industryAllowsModule(key))
    ) {
      return false;
    }
    if (group.openModule && !this.menuFilter.openAnyOfKeys([group.openModule]).length) return false;
    if (group.permissionAnyOf && !this.holdsAny(group.permissionAnyOf)) return false;
    if (
      group.templates &&
      !(
        this.menuFilter.isPanelPathVisible(TEMPLATES_LEGACY_PANEL_PATHS[group.templates]) &&
        this.holdsAny(TEMPLATES_READ_PERMISSIONS[group.templates])
      )
    ) {
      return false;
    }
    // Same layers as `panelUiGuard`, so no link bounces the person.
    // An editor inside Configuración answers to the entry it came from.
    const route = group.route.startsWith(SETTINGS_CENTER_ROUTE) ? group.menu : group.route;
    return this.menuFilter.canOpenFiscalRoute(route, 'store');
  }
}
