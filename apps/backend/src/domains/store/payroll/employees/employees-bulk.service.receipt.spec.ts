import { EmployeesBulkService } from './employees-bulk.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * Provisioning receipt of `uploadEmployees` (universal importer §9.1 regla 3,
 * T0.4): one additive field per row that tells what the row created, so undo
 * never touches access the user already had (R14). What the writer writes
 * must not change.
 */
describe('EmployeesBulkService — recibo de aprovisionamiento', () => {
  const STORE_ID = 7;
  const ORG_ID = 3;
  const EMPLOYEE_ROLE_ID = 41;

  type RoleRow = { id: number; role_id: number | null };

  let storeUserExists: boolean;
  let roleRows: RoleRow[];
  let existingUser: { id: number } | null;
  let existingEmployee: { id: number } | null;
  let createOrAssociateAction: 'created' | 'updated' | 'associated';
  let highPrivilegeRoles: string[];

  let usersCreate: jest.Mock;
  let provisionStaffMembership: jest.Mock;
  let tx: Record<string, unknown>;
  let service: EmployeesBulkService;

  const row = (overrides: Record<string, unknown> = {}) => ({
    first_name: 'Ana',
    last_name: 'Pérez',
    document_type: 'CC',
    document_number: '1020',
    hire_date: '2026-01-02',
    contract_type: 'indefinite',
    base_salary: 1500000,
    payment_frequency: 'monthly',
    is_user: true,
    email: 'ana@tienda.co',
    ...overrides,
  });

  beforeEach(() => {
    storeUserExists = false;
    roleRows = [];
    existingUser = null;
    existingEmployee = null;
    createOrAssociateAction = 'created';
    highPrivilegeRoles = [];

    usersCreate = jest.fn().mockResolvedValue({ id: 900 });
    provisionStaffMembership = jest.fn(async (_tx, input) => {
      // Simulates the idempotent upserts of the real provisioning.
      storeUserExists = true;
      if (input.roleName === 'employee') {
        const has = roleRows.some((r) => r.role_id === EMPLOYEE_ROLE_ID);
        if (!has) roleRows = [...roleRows, { id: 500 + roleRows.length, role_id: EMPLOYEE_ROLE_ID }];
      }
    });

    tx = {
      store_users: {
        findUnique: jest.fn(async () => (storeUserExists ? { id: 1 } : null)),
      },
      user_roles: {
        findMany: jest.fn(async () => roleRows.map((r) => ({ ...r }))),
      },
    };

    const unscoped = {
      employees: {
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
          'user_id' in where ? null : existingEmployee,
        ),
      },
      user_roles: {
        findMany: jest.fn(async () =>
          highPrivilegeRoles.map((name) => ({ roles: { name } })),
        ),
      },
      $transaction: jest.fn(async (fn: (client: unknown) => unknown) => fn(tx)),
    };

    const prisma = {
      withoutScope: () => unscoped,
      users: {
        findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
          'document_number' in where ? existingUser : null,
        ),
        create: usersCreate,
      },
    };

    const employeesService = {
      createOrAssociate: jest.fn(async (dto: { user_id?: number }) => ({
        employee: { id: 321, user_id: dto.user_id ?? null },
        action: createOrAssociateAction,
      })),
    };

    const staffProvisioning = {
      assertEmailAvailableForStaff: jest.fn().mockResolvedValue(undefined),
      provisionStaffMembership,
    };

    service = new EmployeesBulkService(
      prisma as any,
      employeesService as any,
      {} as any,
      {} as any,
      {} as any,
      staffProvisioning as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, organization_id: ORG_ID } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('usuario nuevo: recibo con usuario, store_users y rol creados por la fila', async () => {
    const res = await service.uploadEmployees({ employees: [row()] } as any, {});

    expect(res.results[0].status).toBe('success');
    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: 900,
      user_created: true,
      store_user_created: true,
      role_ids_added: [EMPLOYEE_ROLE_ID],
    });
  });

  it('usuario existente con acceso previo: el recibo no reclama nada de lo que ya tenía', async () => {
    existingUser = { id: 55 };
    storeUserExists = true;
    roleRows = [{ id: 10, role_id: EMPLOYEE_ROLE_ID }];

    const res = await service.uploadEmployees({ employees: [row()] } as any, {});

    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: 55,
      user_created: false,
      store_user_created: false,
      role_ids_added: [],
    });
  });

  it('usuario existente sin acceso a la tienda: solo lo que la fila agregó', async () => {
    existingUser = { id: 55 };
    roleRows = [{ id: 10, role_id: 99 }];

    const res = await service.uploadEmployees({ employees: [row()] } as any, {});

    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: 55,
      user_created: false,
      store_user_created: true,
      role_ids_added: [EMPLOYEE_ROLE_ID],
    });
  });

  it('cuenta de alto privilegio existente: no se agrega rol y el recibo lo refleja', async () => {
    existingUser = { id: 55 };
    highPrivilegeRoles = ['owner'];
    roleRows = [{ id: 10, role_id: 1 }];

    const res = await service.uploadEmployees({ employees: [row()] } as any, {});

    expect(provisionStaffMembership).toHaveBeenCalledWith(tx, {
      userId: 55,
      storeId: STORE_ID,
      organizationId: ORG_ID,
      setAppType: false,
      setMainStore: 'if-empty',
    });
    expect(res.results[0].receipt).toMatchObject({
      user_created: false,
      store_user_created: true,
      role_ids_added: [],
    });
  });

  it('sin acceso al sistema: recibo sin usuario', async () => {
    const res = await service.uploadEmployees(
      { employees: [row({ is_user: false, email: undefined })] } as any,
      {},
    );

    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: null,
      user_created: false,
      store_user_created: false,
      role_ids_added: [],
    });
    expect(provisionStaffMembership).not.toHaveBeenCalled();
  });

  it('empleado existente (actualizado): recibo sin aprovisionamiento', async () => {
    existingEmployee = { id: 321 };
    createOrAssociateAction = 'updated';

    const res = await service.uploadEmployees({ employees: [row()] } as any, {});

    expect(res.results[0].action).toBe('updated');
    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: null,
      user_created: false,
      store_user_created: false,
      role_ids_added: [],
    });
    expect(usersCreate).not.toHaveBeenCalled();
    expect(provisionStaffMembership).not.toHaveBeenCalled();
  });

  it('fila fallida: sin recibo', async () => {
    const res = await service.uploadEmployees(
      { employees: [row({ base_salary: -1 })] } as any,
      {},
    );

    expect(res.results[0].status).toBe('error');
    expect(res.results[0].receipt).toBeUndefined();
  });

  it('regresión: el writer escribe lo mismo que antes (usuario y aprovisionamiento)', async () => {
    const res = await service.uploadEmployees({ employees: [row()] } as any, {});

    expect(usersCreate).toHaveBeenCalledTimes(1);
    expect(usersCreate.mock.calls[0][0].data).toMatchObject({
      first_name: 'Ana',
      last_name: 'Pérez',
      email: 'ana@tienda.co',
      organization_id: ORG_ID,
      document_type: 'CC',
      document_number: '1020',
      state: 'active',
    });
    expect(provisionStaffMembership).toHaveBeenCalledTimes(1);
    expect(provisionStaffMembership).toHaveBeenCalledWith(tx, {
      userId: 900,
      storeId: STORE_ID,
      organizationId: ORG_ID,
      roleName: 'employee',
      appType: 'STORE_ADMIN',
      setMainStore: true,
    });
    // The receipt only reads inside the provisioning transaction.
    expect(Object.keys(tx)).toEqual(['store_users', 'user_roles']);
    expect(res).toMatchObject({
      success: true,
      successful: 1,
      users_created: 1,
      users_linked: 0,
    });
    expect(res.results[0]).toMatchObject({
      status: 'success',
      action: 'created',
      message: 'Empleado creado y usuario del sistema generado',
      user_created: true,
      user_linked: false,
    });
  });
});
