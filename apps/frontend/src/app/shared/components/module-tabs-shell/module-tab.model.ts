import { StickyHeaderTab } from '../sticky-header/sticky-header.component';

/**
 * A tab of `ModuleTabsShellComponent`. `permission` (S8.3): the backend
 * permission its screen reads with; without it the tab is not shown and its
 * URL does not open (`moduleTabPermissionGuard`). The owner sees every tab.
 *
 * QUI-1199: `permissionAnyOf` — the screen accepts any of these permissions
 * (the module one or the old one of the section). `panelUiPath` — the
 * sidebar path of the entry the tab replaces, one level per item (group,
 * entry) with its panel_ui keys (any of them): the tab shows only where that
 * entry would show (industry, store and user panel_ui, store type), for the
 * owner too, as in the sidebar.
 */
export interface ModuleTab extends StickyHeaderTab {
  permission?: string;
  permissionAnyOf?: readonly string[];
  panelUiPath?: readonly (readonly string[])[];
}

/** What the tab check reads from the auth facade and the menu filter. */
export interface ModuleTabAccess {
  isOwner(): boolean;
  hasPermission(permission: string): boolean;
  /** Sidebar verdict of an entry at this panel_ui path (`MenuFilterService`). */
  isPanelPathVisible?(path: readonly (readonly string[])[]): boolean;
}

export function canOpenModuleTab(tab: ModuleTab, access: ModuleTabAccess): boolean {
  if (tab.panelUiPath?.length && access.isPanelPathVisible?.(tab.panelUiPath) === false) {
    return false;
  }
  if (access.isOwner()) return true;
  if (tab.permission && !access.hasPermission(tab.permission)) return false;
  return !tab.permissionAnyOf?.length || tab.permissionAnyOf.some((p) => access.hasPermission(p));
}
