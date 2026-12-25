import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../context/request-context.service';
import { CUSTOMER_ROLE_NAME } from './vendix-user.util';
import { buildActiveUserRolesWhere } from './role-scope.util';

/** Minimal Prisma surface the resolver needs (global or store client). */
export interface UserRolesReader {
  user_roles: {
    findMany(args: unknown): Promise<
      Array<{
        roles?: {
          role_permissions?: Array<{
            permissions?: { name?: string | null; status?: string | null } | null;
          }>;
        } | null;
      }>
    >;
  };
}

const ROLES_WITH_PERMISSIONS = {
  roles: { include: { role_permissions: { include: { permissions: true } } } },
} satisfies Prisma.user_rolesInclude;

export type ActiveUserRole = Prisma.user_rolesGetPayload<{
  include: typeof ROLES_WITH_PERMISSIONS;
}>;

/** Global Prisma surface: the roles query keeps its full row type. */
export interface ActiveUserRolesReader {
  user_roles: {
    findMany(args: {
      where: Prisma.user_rolesWhereInput;
      include: typeof ROLES_WITH_PERMISSIONS;
    }): PromiseLike<ActiveUserRole[]>;
  };
}

/**
 * Role assignments that count in a store: the store's own and the
 * organization-wide ones. Single query behind the session (`JwtStrategy`) and
 * every surface that answers for a person without one.
 */
export function loadActiveUserRoles(
  prisma: ActiveUserRolesReader,
  userId: number,
  storeId: number | null,
): PromiseLike<ActiveUserRole[]> {
  return prisma.user_roles.findMany({
    where: buildActiveUserRolesWhere(userId, storeId),
    include: ROLES_WITH_PERMISSIONS,
  });
}

/**
 * Permission rows as names. Inactive rows are dropped so a revoked grant never
 * satisfies a name check, same as `PermissionsGuard`.
 */
export function activePermissionNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((p) => {
      if (typeof p === 'string') return p;
      if (p && typeof p === 'object') {
        const row = p as { name?: unknown; status?: unknown };
        if (row.status !== undefined && row.status !== 'active') return '';
        return typeof row.name === 'string' ? row.name : '';
      }
      return '';
    })
    .filter((name): name is string => name.length > 0);
}

/**
 * Permission names a user really holds in a store. Same resolution the JWT
 * strategy does at login: role assignments valid in this store
 * (store-specific or organization-wide), then their ACTIVE permission rows.
 * Shared by the API key guard and the workflow actions executor so neither
 * grants a permission the user does not have.
 */
export async function resolveUserStorePermissions(
  prisma: UserRolesReader,
  userId: number,
  storeId: number,
): Promise<string[]> {
  const userRoles = await prisma.user_roles.findMany({
    where: buildActiveUserRolesWhere(userId, storeId),
    include: ROLES_WITH_PERMISSIONS,
  });
  const names = new Set<string>();
  for (const ur of userRoles) {
    for (const rp of ur.roles?.role_permissions ?? []) {
      const p = rp.permissions;
      if (p && p.status === 'active' && p.name) names.add(p.name);
    }
  }
  return [...names];
}

/** What {@link resolveStoreAccessContext} reads. */
export interface StoreAccessReader extends ActiveUserRolesReader {
  users: {
    findUnique(args: {
      where: { id: number };
      select: {
        email: true;
        state: true;
        locked_until: true;
        organization_id: true;
      };
    }): PromiseLike<{
      email: string;
      state: string;
      locked_until: Date | null;
      organization_id: number;
    } | null>;
  };
  stores: {
    findFirst(args: {
      where: Prisma.storesWhereInput;
      select: { id: true; organization_id: true };
    }): PromiseLike<{ id: number; organization_id: number } | null>;
  };
}

/**
 * The request context a person would have with a session open in that store,
 * for surfaces without one (WhatsApp de Vendix, QUI-1380). Read from the
 * database every time, never cached: a permission removed a second ago no
 * longer counts. `null` = no access (blocked or inactive person, closed store,
 * another organization, no link to the store or only a customer of it).
 *
 * Never carries `access_token` nor super admin: nothing here can replay an HTTP
 * request or reach beyond the store. Run it with `runIsolated`.
 */
export async function resolveStoreAccessContext(
  prisma: StoreAccessReader,
  userId: number,
  storeId: number,
  now = new Date(),
): Promise<RequestContext | null> {
  const [user, store, userRoles] = await Promise.all([
    prisma.users.findUnique({
      where: { id: userId },
      select: { email: true, state: true, locked_until: true, organization_id: true },
    }),
    prisma.stores.findFirst({
      where: { id: storeId, is_active: true, store_users: { some: { user_id: userId } } },
      select: { id: true, organization_id: true },
    }),
    loadActiveUserRoles(prisma, userId, storeId),
  ]);
  if (!user || user.state !== 'active') return null;
  if (user.locked_until && user.locked_until > now) return null;
  if (!store || store.organization_id !== user.organization_id) return null;

  const roles = [...new Set(userRoles.map((ur) => ur.roles?.name).filter((name): name is string => !!name))];
  if (!roles.some((name) => name !== CUSTOMER_ROLE_NAME)) return null;
  return {
    user_id: userId,
    organization_id: store.organization_id,
    store_id: store.id,
    app_type: 'STORE_ADMIN',
    roles,
    permissions: [
      ...new Set(
        activePermissionNames(
          userRoles.flatMap((ur) => ur.roles?.role_permissions.map((rp) => rp.permissions) ?? []),
        ),
      ),
    ],
    is_super_admin: false,
    is_owner: roles.includes('owner'),
    email: user.email,
  };
}
