import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StaffProvisioningService } from '@common/services/staff-provisioning.service';
import { UserRoleAssignmentService } from '@common/services/user-role-assignment.service';
import { RequestContextService } from '@common/context/request-context.service';
import { createPrismaMock } from '../../../testing/prisma-mock';
import { CreateStoreUserDto } from './dto';
import { StoreUserManagementService } from './store-user-management.service';

jest.mock('bcryptjs', () => ({ hash: jest.fn().mockResolvedValue('hashed') }));

/**
 * QUI-1276 — Crear un usuario con un rol pasa por la misma autorización que
 * asignarlo al editar. Se usan los servicios reales de asignación y
 * aprovisionamiento; sólo la base es simulada.
 */
describe('StoreUserManagementService.create — rol inicial (QUI-1276)', () => {
  const ORG = 3;
  const STORE = 4;
  const NEW_USER = 70;

  const system = (id: number, name: string) => ({
    id,
    name,
    is_system_role: true,
    organization_id: null,
    store_id: null,
  });
  const custom = (
    id: number,
    name: string,
    organization_id: number,
    store_id: number | null,
  ) => ({ id, name, is_system_role: false, organization_id, store_id });

  const ROLES = [
    system(1, 'owner'),
    system(2, 'super_admin'),
    system(3, 'customer'),
    system(4, 'admin'),
    system(5, 'employee'),
    system(6, 'waiter'),
    system(7, 'receptionist'),
    custom(20, 'Barista', ORG, STORE),
    custom(21, 'Auditor', ORG, null),
    custom(22, 'Barista', ORG, 99),
    custom(23, 'Ajeno', 999, null),
    custom(24, 'Ajeno', 999, 998),
  ];

  const dto = {
    first_name: 'Ana',
    last_name: 'Ruiz',
    email: 'ana@example.com',
    password: 'SecurePassword123!',
  };

  let prisma: ReturnType<typeof createPrismaMock>;
  let service: StoreUserManagementService;

  const actAs = (...roles: string[]) =>
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: ORG,
      store_id: STORE,
      is_owner: roles.includes('owner'),
      is_super_admin: false,
      roles,
    });

  const expectNothingWritten = () => {
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.users.create).not.toHaveBeenCalled();
    expect(prisma.store_users.upsert).not.toHaveBeenCalled();
    expect(prisma.user_roles.create).not.toHaveBeenCalled();
  };

  const expectRejected = async (
    input: Partial<CreateStoreUserDto>,
    errorCode: string,
  ) => {
    await expect(service.create({ ...dto, ...input })).rejects.toMatchObject({
      errorCode,
    });
    expectNothingWritten();
  };

  const expectCreatedWith = async (
    input: Partial<CreateStoreUserDto>,
    role_id: number,
  ) => {
    await expect(service.create({ ...dto, ...input })).resolves.toMatchObject({
      id: NEW_USER,
    });
    expect(prisma.user_roles.create).toHaveBeenCalledTimes(1);
    expect(prisma.user_roles.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { user_id: NEW_USER, role_id, store_id: STORE },
      }),
    );
  };

  beforeEach(() => {
    prisma = createPrismaMock({
      roles: ['findFirst', 'findUnique'],
      stores: ['findUnique'],
      users: ['findFirst', 'findMany', 'create', 'update'],
      store_users: ['findFirst', 'upsert'],
      user_roles: ['findFirst', 'create'],
      user_settings: ['findUnique', 'create'],
    });
    prisma.withoutScope = () => prisma;
    prisma.roles.findUnique.mockImplementation(({ where }) =>
      Promise.resolve(ROLES.find((r) => r.id === where.id) ?? null),
    );
    prisma.roles.findFirst.mockImplementation(({ where }) =>
      Promise.resolve(
        ROLES.find(
          (r) =>
            r.name === where.name &&
            r.organization_id === where.organization_id &&
            r.is_system_role === where.is_system_role,
        ) ?? null,
      ),
    );
    prisma.stores.findUnique.mockResolvedValue({
      id: STORE,
      organization_id: ORG,
      is_active: true,
    });
    prisma.users.findMany.mockResolvedValue([]);
    prisma.users.create.mockResolvedValue({ id: NEW_USER });
    prisma.user_roles.create.mockResolvedValue({ id: 1 });

    const panel = {
      generatePanelUI: jest.fn().mockResolvedValue({
        panel_ui: { STORE_ADMIN: { pos: true, products: true } },
      }),
    };
    const assignment = new UserRoleAssignmentService(prisma as never);
    service = new StoreUserManagementService(
      prisma as never,
      panel as never,
      new StaffProvisioningService(
        prisma as never,
        panel as never,
        assignment,
      ),
      assignment,
      {
        generateUnique: jest.fn().mockResolvedValue('ana_ruiz'),
        rethrowAsConflict: (error: unknown) => {
          throw error;
        },
      } as never,
      { afterPasswordSet: jest.fn() } as never,
    );
    actAs('admin');
  });

  afterEach(() => jest.restoreAllMocks());

  it('crea con un rol personalizado de la tienda', () =>
    expectCreatedWith({ role_id: 20 }, 20));

  it('crea con un rol heredado de la organización, asignado sólo en esta tienda', () =>
    expectCreatedWith({ role_id: 21 }, 21));

  it('crea con un rol de restaurante', () =>
    expectCreatedWith({ role_id: 6 }, 6));

  it('rechaza un rol de otra tienda de la misma organización', () =>
    expectRejected({ role_id: 22 }, 'ROLE_SCOPE_004'));

  it.each([23, 24])('rechaza un rol de otra organización (%i)', (role_id) =>
    expectRejected({ role_id }, 'ROLE_SCOPE_004'),
  );

  it('rechaza un rol inexistente', () =>
    expectRejected({ role_id: 12345 }, 'ROLE_SCOPE_004'));

  it('un admin de tienda no puede crear otro admin', () =>
    expectRejected({ role_id: 4 }, 'ROLE_ASSIGN_003'));

  it('el dueño sí puede crear un admin, limitado a esta tienda como al editar', async () => {
    actAs('owner');
    await expectCreatedWith({ role_id: 4 }, 4);
  });

  it.each([
    [1, 'ROLE_ASSIGN_002'],
    [2, 'ROLE_ASSIGN_002'],
    [3, 'ROLE_ASSIGN_003'],
  ])('nadie asigna owner, super_admin ni customer (%i)', async (role_id, code) => {
    await expectRejected({ role_id }, code);
    actAs('owner');
    await expectRejected({ role_id }, code);
  });

  it('usuario y rol se escriben en la misma transacción: si el rol falla, falla todo', async () => {
    prisma.user_roles.create.mockRejectedValue(new Error('fk'));
    let rolledBack = false;
    prisma.$transaction.mockImplementation(async (callback) => {
      try {
        return await callback(prisma);
      } catch (error) {
        rolledBack = true;
        throw error;
      }
    });
    await expect(service.create({ ...dto, role_id: 20 })).rejects.toThrow('fk');
    expect(rolledBack).toBe(true);
  });

  describe('contrato anterior (nombre del rol)', () => {
    it('sigue creando por nombre', () =>
      expectCreatedWith({ role: 'waiter' }, 6));

    it('sin rol crea un empleado', () => expectCreatedWith({}, 5));

    it('role_id tiene prioridad sobre role', () =>
      expectCreatedWith({ role: 'waiter', role_id: 20 }, 20));

    it('por nombre aplica la misma autorización', () =>
      expectRejected({ role: 'admin' }, 'ROLE_ASSIGN_003'));

    it('conserva el panel inicial de los roles de hotelería', async () => {
      await expectCreatedWith({ role: 'receptionist' }, 7);
      const { config } = prisma.user_settings.create.mock.calls[0][0].data;
      expect(config.panel_ui.STORE_ADMIN).toMatchObject({
        pos: true,
        products: false,
        hospitality: true,
      });
    });
  });

  describe('DTO', () => {
    const invalidFields = async (extra: Record<string, unknown>) =>
      (await validate(plainToInstance(CreateStoreUserDto, { ...dto, ...extra })))
        .map((error) => error.property);

    it('acepta role, role_id o ninguno', async () => {
      expect(await invalidFields({})).toEqual([]);
      expect(await invalidFields({ role: 'cashier' })).toEqual([]);
      expect(await invalidFields({ role_id: 20 })).toEqual([]);
    });

    it('rechaza un role_id inválido y un nombre fuera de la lista', async () => {
      expect(await invalidFields({ role_id: 0 })).toEqual(['role_id']);
      expect(await invalidFields({ role_id: 1.5 })).toEqual(['role_id']);
      expect(await invalidFields({ role: 'owner' })).toEqual(['role']);
    });
  });
});
