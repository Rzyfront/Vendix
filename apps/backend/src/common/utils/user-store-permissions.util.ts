import { Prisma } from '@prisma/client';
import type { RequestContext } from '../context/request-context.service';
import type { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { CUSTOMER_ROLE_NAME } from './vendix-user.util';
import {
  activeUserRolesScopeSql,
  buildActiveUserRolesWhere,
} from './role-scope.util';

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

/** What the session needs of a permission row (`PermissionsGuard`). */
export interface SessionPermission {
  name: string;
  path: string;
  method: string;
  status: string;
}

/** Role assignment as the session carries it: without its permission rows. */
export interface SessionUserRole {
  id: number;
  user_id: number | null;
  role_id: number | null;
  store_id: number | null;
  roles: {
    id: number;
    name: string;
    description: string | null;
    is_system_role: boolean;
    organization_id: number | null;
    store_id: number | null;
    created_at: Date | null;
    updated_at: Date | null;
  } | null;
}

interface SessionRoleRow {
  id: number;
  user_id: number | null;
  role_id: number | null;
  store_id: number | null;
  r_id: number | null;
  r_name: string;
  r_description: string | null;
  r_is_system_role: boolean;
  r_organization_id: number | null;
  r_store_id: number | null;
  r_created_at: Date | null;
  r_updated_at: Date | null;
  /** `[name, path, method, status]` per granted permission. */
  permissions: Array<[string, string, string, string]> | null;
}

/** Global Prisma surface of {@link loadSessionAccess}. */
export type SessionAccessReader = Pick<GlobalPrismaService, '$queryRaw'>;

/**
 * Roles and permissions of the session, in ONE query (QUI-1396). Same rows as
 * {@link loadActiveUserRoles}, which runs on four chained queries and brings
 * every column of hundreds of permission rows; this runs on every request.
 *
 * Always read from the database: removing a permission counts on the next
 * request, so the result must never be cached between requests.
 */
export async function loadSessionAccess(
  prisma: SessionAccessReader,
  userId: number,
  storeId: number | null,
): Promise<{ userRoles: SessionUserRole[]; permissions: SessionPermission[] }> {
  const rows = await prisma.$queryRaw<SessionRoleRow[]>(Prisma.sql`
    SELECT ur.id, ur.user_id, ur.role_id, ur.store_id,
           r.id AS r_id, r.name AS r_name, r.description AS r_description,
           r.is_system_role AS r_is_system_role,
           r.organization_id AS r_organization_id, r.store_id AS r_store_id,
           r.created_at AS r_created_at, r.updated_at AS r_updated_at,
           (SELECT json_agg(json_build_array(p.name, p.path, p.method, p.status) ORDER BY rp.id)
              FROM role_permissions rp
              JOIN permissions p ON p.id = rp.permission_id
             WHERE rp.role_id = r.id) AS permissions
      FROM user_roles ur
      LEFT JOIN roles r ON r.id = ur.role_id
     WHERE ${activeUserRolesScopeSql(userId, storeId)}
     ORDER BY ur.id`);

  return {
    userRoles: rows.map((row) => ({
      id: row.id,
      user_id: row.user_id,
      role_id: row.role_id,
      store_id: row.store_id,
      roles:
        row.r_id === null
          ? null
          : {
              id: row.r_id,
              name: row.r_name,
              description: row.r_description,
              is_system_role: row.r_is_system_role,
              organization_id: row.r_organization_id,
              store_id: row.r_store_id,
              created_at: row.r_created_at,
              updated_at: row.r_updated_at,
            },
    })),
    permissions: rows.flatMap((row) =>
      (row.permissions ?? []).map(([name, path, method, status]) => ({
        name,
        path,
        method,
        status,
      })),
    ),
  };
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
export type StoreAccessReader = Pick<GlobalPrismaService, 'users' | 'stores' | 'user_roles'>;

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
    email: user.email ?? undefined,
  };
}
