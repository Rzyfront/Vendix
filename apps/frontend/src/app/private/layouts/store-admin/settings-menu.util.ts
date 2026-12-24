import type { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import { SETTINGS_CENTER_ROUTE } from '../../modules/store/settings/center/settings-center.constant';

/**
 * QUI-1228 · «Configuración» opens the sections modal instead of unfolding. Its
 * children stay in the tree: they still decide who sees what and where to land.
 */
export function applySettingsSectionsMenu(items: MenuItem[]): MenuItem[] {
  return items.map((item) =>
    item.panelUiKey === 'settings' ? { ...item, sectionsRoute: SETTINGS_CENTER_ROUTE } : item,
  );
}
