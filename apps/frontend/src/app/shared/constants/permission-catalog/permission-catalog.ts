import { ORGANIZATION_PERMISSION_THEMES } from './organization-permissions';
import type { PermissionEntry, PermissionModuleKey, PermissionTheme } from './permission-catalog.types';
import { PLATFORM_PERMISSION_THEMES } from './platform-permissions';
import { STORE_PERMISSION_THEMES } from './store-permissions';

/**
 * QUI-1393 · The only place that says, for EVERY permission, its module, theme,
 * clear name, search words, whether it is view only and whether it is
 * sensitive. It never decides who may do what: that is the backend.
 *
 * `permission-catalog.guard.spec.ts` (backend) fails when a permission of the
 * seed is missing here. How to classify one: skill `vendix-permissions`.
 */
export const PERMISSION_THEMES: readonly PermissionTheme[] = [
  ...STORE_PERMISSION_THEMES,
  ...ORGANIZATION_PERMISSION_THEMES,
  ...PLATFORM_PERMISSION_THEMES,
];

export interface PermissionPlace {
  readonly entry: PermissionEntry;
  readonly module: PermissionModuleKey;
  readonly theme: string;
}

export const PERMISSION_CATALOG: ReadonlyMap<string, PermissionPlace> = new Map(
  PERMISSION_THEMES.flatMap(({ module, theme, permissions }) =>
    permissions.map((entry) => [entry.name, { entry, module, theme }] as const),
  ),
);
