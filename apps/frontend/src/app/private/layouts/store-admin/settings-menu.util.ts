import type { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import { SETTINGS_CENTER_ROUTE } from '../../modules/store/settings/center/settings-center.constant';

/** An open import or its comparison with the old system: `new` and `history` are already entries, and the archive of the old system has its own link. */
const OPEN_IMPORT = /^\/admin\/settings\/imports\/(?!(?:new|history|archive)$)[^/]+(?:\/reconciliation)?$/;

/**
 * QUI-1228 · «Configuración» opens the sections modal instead of unfolding. Its
 * children stay in the tree: they still decide who sees what and where to land.
 */
export function applySettingsSectionsMenu(items: MenuItem[]): MenuItem[] {
  return items.map((item) =>
    item.panelUiKey === 'settings' ? { ...item, sectionsRoute: SETTINGS_CENTER_ROUTE, sectionsActiveOn: OPEN_IMPORT } : item,
  );
}
