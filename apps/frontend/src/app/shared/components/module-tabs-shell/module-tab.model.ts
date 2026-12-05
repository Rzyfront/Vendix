import { StickyHeaderTab } from '../sticky-header/sticky-header.component';

/**
 * A tab of `ModuleTabsShellComponent`. `permission` (S8.3): the backend
 * permission its screen reads with; without it the tab is not shown and its
 * URL does not open (`moduleTabPermissionGuard`). The owner sees every tab.
 */
export interface ModuleTab extends StickyHeaderTab {
  permission?: string;
}

/** What the tab check reads from the auth facade. */
export interface ModuleTabAccess {
  isOwner(): boolean;
  hasPermission(permission: string): boolean;
}

export function canOpenModuleTab(tab: ModuleTab, access: ModuleTabAccess): boolean {
  return !tab.permission || access.isOwner() || access.hasPermission(tab.permission);
}
