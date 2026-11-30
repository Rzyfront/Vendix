import { RequestContextService } from '@common/context/request-context.service';

/**
 * Named-permission check with the same rule as `PermissionsGuard`: a super
 * admin passes, anyone else needs the exact active permission name (the
 * request context already drops inactive rows).
 *
 * `permissions` defaults to the request context; dry-run handlers pass the
 * list they received in `BulkImportDryRunContext.permissions`.
 */
export function hasBulkImportPermission(
  permission: string,
  permissions?: readonly string[],
): boolean {
  const ctx = RequestContextService.getContext();
  if (ctx?.is_super_admin) return true;
  return (permissions ?? ctx?.permissions ?? []).includes(permission);
}
