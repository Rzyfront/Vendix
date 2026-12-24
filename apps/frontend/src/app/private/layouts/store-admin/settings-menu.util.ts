import type { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import { SETTINGS_CENTER_ROUTE } from '../../modules/store/settings/center/settings-center.constant';

/**
 * QUI-1228 · Turns «Configuración» into the entry that opens the sections modal.
 * Off until every section has its editors (unit cfg-fin): the sidebar keeps
 * today's group and its options.
 */
export const SETTINGS_SECTIONS_MENU_ENABLED = false;

/** The children stay in the tree: they still decide who sees what and where to land. */
export function applySettingsSectionsMenu(items: MenuItem[], enabled: boolean): MenuItem[] {
  if (!enabled) return items;
  return items.map((item) =>
    item.panelUiKey === 'settings' ? { ...item, sectionsRoute: SETTINGS_CENTER_ROUTE } : item,
  );
}
