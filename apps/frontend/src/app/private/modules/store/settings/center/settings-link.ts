import type { SettingEntry, SettingsGroupDef, SettingsTabDef } from './settings-catalog';
import { SETTINGS_CENTER_ROUTE } from './settings-center.constant';

/** Query param with the open tab, so «Atrás» from a setting returns to it. */
export const GROUP_QUERY_PARAM = 'grupo';
/** Query param that names the setting to show, e.g. `?ajuste=registrar-propinas`. */
export const SETTING_QUERY_PARAM = 'ajuste';

export interface SettingsTab extends SettingsTabDef {
  /** It has its own page in Configuración, at `<section>/<id>`. */
  readonly hosted: boolean;
  readonly groups: readonly SettingsGroupDef[];
}

export interface SettingsLink {
  readonly route: string;
  readonly queryParams?: Readonly<Record<string, string>>;
  readonly fragment?: string;
}

export function settingsTabOf(group: SettingsGroupDef): SettingsTabDef {
  return group.tab ?? group;
}

/** The tabs of a section page, in the order its groups first name them. */
export function settingsTabs(groups: readonly SettingsGroupDef[]): SettingsTab[] {
  const tabs = new Map<string, SettingsGroupDef[]>();
  for (const group of groups) {
    const { id } = settingsTabOf(group);
    tabs.set(id, [...(tabs.get(id) ?? []), group]);
  }
  return [...tabs.values()].map((members) => {
    const { id, label } = settingsTabOf(members[0]);
    return { id, label, hosted: members[0].hosted === true, groups: members };
  });
}

/** The tab an address asks for: by `?grupo`, by the group of `?ajuste`, or the first. */
export function requestedTab(
  tabs: readonly SettingsTab[],
  tabId: string | null | undefined,
  settingId: string | null | undefined,
): SettingsTab | undefined {
  return (
    tabs.find((tab) => tab.id === tabId) ??
    tabs.find((tab) =>
      tab.groups.some((group) => group.settings.some((setting) => setting.id === settingId)),
    ) ??
    tabs[0]
  );
}

export function settingsTabRoute(sectionId: string, tabId: string): string {
  return `${SETTINGS_CENTER_ROUTE}/${sectionId}/${tabId}`;
}

/** Where a setting opens: on its row in Configuración, or in the screen of its module. */
export function settingLink({ id, sectionId, group }: SettingEntry): SettingsLink {
  const asked = { [SETTING_QUERY_PARAM]: id };
  if (group.hosted) {
    return { route: settingsTabRoute(sectionId, settingsTabOf(group).id), queryParams: asked };
  }
  const { route, queryParams, fragment } = group;
  // A section with its own page, like Comercio electrónico.
  return route.startsWith(SETTINGS_CENTER_ROUTE)
    ? { route, queryParams: { ...queryParams, ...asked }, fragment }
    : { route, queryParams, fragment };
}
