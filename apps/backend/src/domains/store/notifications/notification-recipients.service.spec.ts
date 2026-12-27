import { NotificationRecipientsService, STORE_ADMIN_ROLE_NAMES } from './notification-recipients.service';

const STORE_ID = 10;
const ORG_ID = 1;

type Assignment = { store_id: number | null; roles: { name: string } | null };

function user(
  id: number,
  overrides: Partial<{
    state: string;
    email: string | null;
    organization_id: number;
    user_roles: Assignment[];
  }> = {},
) {
  return {
    user: {
      id,
      state: 'active',
      email: `u${id}@tienda.co`,
      first_name: `U${id}`,
      organization_id: ORG_ID,
      user_roles: [{ store_id: null, roles: { name: 'employee' } }],
      ...overrides,
    },
  };
}

function build(links: ReturnType<typeof user>[], store: unknown = { organization_id: ORG_ID }) {
  const storeUsersFindMany = jest.fn().mockResolvedValue(links);
  const prisma = {
    stores: { findUnique: jest.fn().mockResolvedValue(store) },
    store_users: { findMany: storeUsersFindMany },
  } as any;
  return { service: new NotificationRecipientsService(prisma), storeUsersFindMany };
}

describe('NotificationRecipientsService.classify', () => {
  it('solo busca vínculos de ESA tienda (aislamiento por tienda)', async () => {
    const { service, storeUsersFindMany } = build([user(1)]);
    await service.classify(STORE_ID, [1, 2]);
    expect(storeUsersFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { store_id: STORE_ID, user_id: { in: [1, 2] } },
      }),
    );
  });

  it('personal activo de la tienda es staff, con su correo', async () => {
    const { service } = build([user(1)]);
    const result = await service.classify(STORE_ID, [1]);
    expect(result.get(1)).toEqual({
      user_id: 1,
      kind: 'staff',
      email: 'u1@tienda.co',
      first_name: 'U1',
    });
  });

  it('usuario de otra tienda (sin vínculo) no recibe nada', async () => {
    const { service } = build([]);
    const result = await service.classify(STORE_ID, [99], { allow_store_customers: true });
    expect(result.size).toBe(0);
  });

  it('personal dado de baja no recibe nada, ni por el puente legado', async () => {
    const { service } = build([user(1, { state: 'inactive' }), user(2, { state: 'suspended' })]);
    const result = await service.classify(STORE_ID, [1, 2], { allow_store_customers: true });
    expect(result.size).toBe(0);
  });

  it('cliente final: nada por defecto; cliente solo con allow_store_customers', async () => {
    const customer = user(3, { user_roles: [{ store_id: null, roles: { name: 'customer' } }] });
    const strict = await build([customer]).service.classify(STORE_ID, [3]);
    expect(strict.size).toBe(0);

    const legacy = await build([customer]).service.classify(STORE_ID, [3], {
      allow_store_customers: true,
    });
    expect(legacy.get(3)?.kind).toBe('customer');
  });

  it('rol de otra tienda u organización no lo hace personal de esta', async () => {
    const otherStoreRole = user(4, { user_roles: [{ store_id: 77, roles: { name: 'manager' } }] });
    const otherOrgRole = user(5, {
      organization_id: 2,
      user_roles: [{ store_id: null, roles: { name: 'owner' } }],
    });
    const result = await build([otherStoreRole, otherOrgRole]).service.classify(STORE_ID, [4, 5]);
    expect(result.size).toBe(0);
  });

  it('rol asignado a esta tienda sí lo hace personal', async () => {
    const storeRole = user(6, { user_roles: [{ store_id: STORE_ID, roles: { name: 'cajero' } }] });
    const result = await build([storeRole]).service.classify(STORE_ID, [6]);
    expect(result.get(6)?.kind).toBe('staff');
  });

  it('sin correo o con correo vacío queda email null', async () => {
    const { service } = build([user(7, { email: '  ' }), user(8, { email: null })]);
    const result = await service.classify(STORE_ID, [7, 8]);
    expect(result.get(7)?.email).toBeNull();
    expect(result.get(8)?.email).toBeNull();
  });

  it('tienda inexistente o lista vacía: nadie', async () => {
    expect((await build([user(1)], null).service.classify(STORE_ID, [1])).size).toBe(0);
    const { service, storeUsersFindMany } = build([user(1)]);
    expect((await service.classify(STORE_ID, [])).size).toBe(0);
    expect(storeUsersFindMany).not.toHaveBeenCalled();
  });
});

describe('NotificationRecipientsService.workflowEmail (QUI-1395)', () => {
  const build = (found: { email: string | null } | null) => {
    const findFirst = jest.fn().mockResolvedValue(found);
    return { service: new NotificationRecipientsService({ users: { findFirst } } as any), findFirst };
  };

  it('vinculado a la tienda, o dueño o administrador de su organización sin vínculo', async () => {
    const { service, findFirst } = build({ email: ' duena@tienda.co ' });
    expect(await service.workflowEmail(STORE_ID, 5)).toBe('duena@tienda.co');
    expect(findFirst.mock.calls[0][0].where).toEqual({
      id: 5,
      state: { notIn: ['inactive', 'suspended', 'archived'] },
      OR: [
        { store_users: { some: { store_id: STORE_ID } } },
        {
          organizations: { stores: { some: { id: STORE_ID } } },
          user_roles: { some: { store_id: null, roles: { name: { in: ['owner', 'admin'] } } } },
        },
      ],
    });
  });

  it('sin alcance o sin correo: null', async () => {
    expect(await build(null).service.workflowEmail(STORE_ID, 5)).toBeNull();
    expect(await build({ email: ' ' }).service.workflowEmail(STORE_ID, 5)).toBeNull();
  });
});

describe('NotificationRecipientsService.userIdsByRoles (QUI-1196)', () => {
  function buildRoles(assignments: { user_id: number | null }[]) {
    const userRolesFindMany = jest.fn().mockResolvedValue(assignments);
    const prisma = { user_roles: { findMany: userRolesFindMany } } as any;
    return { service: new NotificationRecipientsService(prisma), userRolesFindMany };
  }

  // r20 H2: a role of the whole organization (`store_id` null) only counts
  // for a user of the store's organization, same rule as `classify`.
  const scope = {
    OR: [
      { store_id: STORE_ID },
      { store_id: null, users: { organizations: { stores: { some: { id: STORE_ID } } } } },
    ],
    users: { store_users: { some: { store_id: STORE_ID } } },
  };

  it('busca solo asignaciones de esos roles que aplican a ESA tienda y con vínculo a ella', async () => {
    const { service, userRolesFindMany } = buildRoles([{ user_id: 4 }, { user_id: 4 }, { user_id: 9 }, { user_id: null }]);
    expect(await service.userIdsByRoles(STORE_ID, [3, 3, 5])).toEqual([4, 9]);
    expect(userRolesFindMany).toHaveBeenCalledWith({
      where: { role_id: { in: [3, 5] }, ...scope },
      select: { user_id: true },
    });
  });

  it('r20 H2: los administradores siguen la misma regla de tienda y organización', async () => {
    const { service, userRolesFindMany } = buildRoles([{ user_id: 7 }]);
    expect(await service.adminUserIds(STORE_ID)).toEqual([7]);
    expect(userRolesFindMany).toHaveBeenCalledWith({
      where: { roles: { name: { in: [...STORE_ADMIN_ROLE_NAMES] } }, ...scope },
      select: { user_id: true },
    });
  });

  it('r20 H4: reutiliza la respuesta por tienda y roles durante un momento; una lectura fallida no se reutiliza', async () => {
    const { service, userRolesFindMany } = buildRoles([{ user_id: 4 }]);
    expect(await service.userIdsByRoles(STORE_ID, [5, 3])).toEqual([4]);
    expect(await service.userIdsByRoles(STORE_ID, [3, 5])).toEqual([4]);
    expect(userRolesFindMany).toHaveBeenCalledTimes(1);
    await service.userIdsByRoles(STORE_ID + 1, [3, 5]);
    expect(userRolesFindMany).toHaveBeenCalledTimes(2);

    userRolesFindMany.mockReset();
    userRolesFindMany.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce([{ user_id: 9 }]);
    await expect(service.userIdsByRoles(STORE_ID, [7])).rejects.toThrow('db down');
    expect(await service.userIdsByRoles(STORE_ID, [7])).toEqual([9]);
    expect(userRolesFindMany).toHaveBeenCalledTimes(2);
  });

  it('sin roles válidos no consulta', async () => {
    const { service, userRolesFindMany } = buildRoles([]);
    expect(await service.userIdsByRoles(STORE_ID, [0, -2])).toEqual([]);
    expect(userRolesFindMany).not.toHaveBeenCalled();
  });
});

describe('NotificationRecipientsService.staffUserIds (QUI-1196)', () => {
  it('busca solo vínculos de ESA tienda con algún rol que no sea cliente, sin repetidos', async () => {
    const storeUsersFindMany = jest
      .fn()
      .mockResolvedValue([{ user_id: 4 }, { user_id: 4 }, { user_id: 9 }]);
    const service = new NotificationRecipientsService({
      store_users: { findMany: storeUsersFindMany },
    } as any);

    expect(await service.staffUserIds(STORE_ID)).toEqual([4, 9]);
    expect(storeUsersFindMany).toHaveBeenCalledWith({
      where: {
        store_id: STORE_ID,
        user: { user_roles: { some: { roles: { name: { not: 'customer' } } } } },
      },
      select: { user_id: true },
    });
  });
});
