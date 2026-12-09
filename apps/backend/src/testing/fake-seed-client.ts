/**
 * In-memory client for `seedPermissionsAndRoles` and the role seeds: records
 * which permissions each role receives so a spec can run the REAL seed and
 * assert grants (platform-crm, QUI-771, QUI-1199 templates).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the fake mirrors only the Prisma calls the seed makes */
type Row = Record<string, any>;

export function fakeSeedClient(initial: { organizations?: Row[] } = {}) {
  const permissions: Row[] = [];
  const roles: Row[] = [];
  const organizations: Row[] = [...(initial.organizations ?? [])];
  const grants = new Map<number, Set<number>>();
  let nextPermissionId = 1;
  let nextRoleId = 1;

  const client = {
    organizations: {
      findFirst: jest.fn(async ({ where }: Row) =>
        organizations.find((o) => o.is_platform === where.is_platform) ?? null,
      ),
    },
    permissions: {
      findUnique: jest.fn(async ({ where }: Row) => {
        const row = permissions.find((p) => p.name === where.name);
        return row ? { id: row.id } : null;
      }),
      create: jest.fn(async ({ data }: Row) => {
        const row = { ...data, id: nextPermissionId++, status: 'active' };
        permissions.push(row);
        return row;
      }),
      findMany: jest.fn(async (args: Row = {}) => {
        const names: string[] | undefined = args.where?.name?.in;
        return permissions
          .filter((p) => !names || names.includes(p.name))
          .map((p) => ({ ...p }));
      }),
    },
    roles: {
      findFirst: jest.fn(async ({ where }: Row) =>
        roles.find(
          (r) =>
            r.name === where.name &&
            (r.organization_id ?? null) === (where.organization_id ?? null) &&
            (where.store_id === undefined ||
              (r.store_id ?? null) === where.store_id),
        ) ?? null,
      ),
      findMany: jest.fn(async ({ where }: Row = {}) =>
        roles
          .filter((r) => where?.name?.not === undefined || r.name !== where.name.not)
          .map((r) => ({ id: r.id, name: r.name })),
      ),
      create: jest.fn(async ({ data }: Row) => {
        const row = { ...data, id: nextRoleId++ };
        roles.push(row);
        return row;
      }),
    },
    role_permissions: {
      createMany: jest.fn(async ({ data }: Row) => {
        let count = 0;
        for (const { role_id, permission_id } of data as Row[]) {
          const set = grants.get(role_id) ?? new Set<number>();
          if (!set.has(permission_id)) count++;
          set.add(permission_id);
          grants.set(role_id, set);
        }
        return { count };
      }),
      findMany: jest.fn(async ({ where }: Row) =>
        [...(grants.get(where.role_id) ?? [])].map((permission_id) => ({
          permissions: { name: permissions.find((p) => p.id === permission_id)?.name as string },
        })),
      ),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
  };

  const permissionNamesOf = (roleName: string, organization_id: number | null = null) => {
    const role = roles.find(
      (r) => r.name === roleName && (r.organization_id ?? null) === organization_id,
    );
    if (!role) throw new Error(`role ${roleName} not seeded`);
    const ids = grants.get(role.id) ?? new Set<number>();
    return permissions.filter((p) => ids.has(p.id)).map((p) => p.name as string);
  };

  return { client, permissions, roles, organizations, grants, permissionNamesOf };
}
