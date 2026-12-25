import { RequestContextService } from '@common/context/request-context.service';
import { RolesService } from '../../organization/roles/roles.service';
import { StoreRolesService } from './store-roles.service';

/** QUI-1393 · «N personas» cuenta personas, no asignaciones por tienda. */
describe('personas con un rol (QUI-1393)', () => {
  const prisma = {
    roles: { findFirst: jest.fn() },
    role_permissions: { findMany: jest.fn() },
    users: { count: jest.fn() },
  };
  const operatingScope = { getOperatingScope: jest.fn() };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: 7,
      store_id: 3,
      is_super_admin: false,
      is_owner: false,
    });
    prisma.roles.findFirst.mockResolvedValue({
      id: 9,
      name: 'cajero',
      organization_id: 7,
      store_id: null,
      is_system_role: false,
      // Una persona con el rol en dos tiendas: dos asignaciones.
      _count: { user_roles: 2 },
    });
    prisma.role_permissions.findMany.mockResolvedValue([{ permission_id: 1 }]);
    prisma.users.count.mockResolvedValue(1);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  const store = () =>
    new StoreRolesService(
      prisma as never,
      operatingScope as never,
      {} as never,
    );

  it('organización: cuenta usuarios de esta organización', async () => {
    const service = new RolesService(prisma as never, {} as never, {} as never);
    const result = await service.getRolePermissions(9);
    expect(result).toMatchObject({ permission_ids: [1], people_count: 1 });
    expect(prisma.users.count).toHaveBeenCalledWith({
      where: { organization_id: 7, user_roles: { some: { role_id: 9 } } },
    });
  });

  it('tienda: solo personas de la tienda, con asignación general o de ella', async () => {
    operatingScope.getOperatingScope.mockResolvedValue('STORE');
    const result = await store().getRolePermissions(9);
    expect(result).toMatchObject({ permission_ids: [1], people_count: 1 });
    expect(prisma.users.count).toHaveBeenCalledWith({
      where: {
        user_roles: {
          some: {
            role_id: 9,
            users: { store_users: { some: { store_id: 3 } } },
            OR: [{ store_id: null }, { store_id: 3 }],
          },
        },
      },
    });
  });

  it('tienda con alcance de organización: nunca cuenta otros negocios', async () => {
    operatingScope.getOperatingScope.mockResolvedValue('ORGANIZATION');
    await store().getRolePermissions(9);
    expect(prisma.users.count).toHaveBeenCalledWith({
      where: {
        user_roles: { some: { role_id: 9, users: { organization_id: 7 } } },
      },
    });
  });
});
