import {
  RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

/**
 * QUI-1013 fase 2 — which plants the current user may see and work.
 *
 * - Owner / admin (roles `owner`, `admin`, `super_admin`, or the context flags)
 *   see every plant, even when they have assignments.
 * - A user WITHOUT rows in `manufacturing_plant_users` sees every plant: the
 *   behaviour before assignments existed, so nobody gets locked out.
 * - A user WITH rows only sees and works the orders and sessions of those
 *   plants. The filter is applied in the services, never only in the UI.
 * - Without a user in context (scheduled jobs, listeners) nothing is filtered.
 *
 * Takes the Prisma client to use, like `plant-resolution.util`, so the
 * production module can call it without importing the manufacturing module.
 */

/**
 * Owner / admin roles: always see every plant, are the only ones who assign
 * people to plants, and may close another user's production session. The ONE
 * list for manufacturing and production (QUI-1013 r1).
 */
export const PRIVILEGED_ROLES: readonly string[] = ['owner', 'admin', 'super_admin'];

export type PlantAccess =
  | { restricted: false }
  | { restricted: true; plantIds: number[] };

export const UNRESTRICTED_PLANT_ACCESS: PlantAccess = { restricted: false };

/** Minimal client shape: a scoped service, the base client or a transaction. */
export interface PlantAccessReader {
  manufacturing_plant_users: {
    findMany(args: {
      where: { store_id: number; user_id: number };
      select: { plant_id: true };
    }): Promise<Array<{ plant_id: number }>>;
  };
}

type AccessContext = Pick<
  RequestContext,
  'user_id' | 'store_id' | 'roles' | 'is_super_admin' | 'is_owner'
>;

/** Owner / admin (role or context flag): see {@link PRIVILEGED_ROLES}. */
export function isPrivilegedCaller(
  ctx: Partial<AccessContext> | null | undefined = RequestContextService.getContext(),
): boolean {
  if (ctx?.is_super_admin || ctx?.is_owner) return true;
  return (ctx?.roles ?? []).some((role) => PRIVILEGED_ROLES.includes(role));
}

/** `true` when the context sees every plant without reading assignments. */
export function isPlantAccessUnrestricted(
  ctx: Partial<AccessContext> | null | undefined,
): boolean {
  if (!ctx?.user_id || !ctx.store_id) return true;
  return isPrivilegedCaller(ctx);
}

/** Plant access of the current request user (see the rules above). */
export async function resolvePlantAccess(
  db: PlantAccessReader,
  ctx: Partial<AccessContext> | null | undefined = RequestContextService.getContext(),
): Promise<PlantAccess> {
  if (isPlantAccessUnrestricted(ctx)) return UNRESTRICTED_PLANT_ACCESS;
  const rows = await db.manufacturing_plant_users.findMany({
    where: { store_id: ctx!.store_id!, user_id: ctx!.user_id! },
    select: { plant_id: true },
  });
  if (rows.length === 0) return UNRESTRICTED_PLANT_ACCESS;
  const plantIds = [...new Set(rows.map((r) => r.plant_id))].sort((a, b) => a - b);
  return { restricted: true, plantIds };
}

/**
 * Whether the user may see/work a plant. A restricted user never reaches an
 * order or session without a plant: it is not one of «their» plants.
 */
export function canAccessPlant(access: PlantAccess, plantId: number | null | undefined): boolean {
  if (!access.restricted) return true;
  return plantId != null && access.plantIds.includes(plantId);
}

/** Throws `MFG_PLANT_ACCESS_DENIED` (403) when the plant is not one of the user's. */
export function assertPlantAccess(access: PlantAccess, plantId: number | null | undefined): void {
  if (!canAccessPlant(access, plantId)) {
    throw new VendixHttpException(ErrorCodes.MFG_PLANT_ACCESS_DENIED);
  }
}

type PlantIdFilter = { in: number[] };

/** `where` fragment that keeps only the user's plants (`{}` when unrestricted). */
export function plantAccessWhere(
  access: PlantAccess,
  field?: 'plant_id',
): { plant_id?: PlantIdFilter };
export function plantAccessWhere(access: PlantAccess, field: 'id'): { id?: PlantIdFilter };
export function plantAccessWhere(
  access: PlantAccess,
  field: 'plant_id' | 'id' = 'plant_id',
): Partial<Record<'plant_id' | 'id', PlantIdFilter>> {
  if (!access.restricted) return {};
  return field === 'id' ? { id: { in: access.plantIds } } : { plant_id: { in: access.plantIds } };
}
