import * as bcrypt from 'bcryptjs';
import { EmployeesBulkService } from './employees-bulk.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  EmployeesImportTarget,
  provisioningReceipt,
} from '../../imports/adapters/employees.import-target';

// The writer receives AuthService by injection (develop's access link and the
// importer's invite email); the real one pulls the auth and email graph, which
// this unit never needs.
jest.mock('../../../auth/auth.service', () => ({
  AuthService: class AuthService {},
}));

/**
 * Provisioning receipt of `uploadEmployees` (universal importer §9.1 regla 3,
 * u3-06): one additive field per row that tells what the row created, so undo
 * never touches access the user already had (R14). Opt-in
 * (`{ receipt: true }`): without it the legacy result is byte-identical (u0-06
 * characterization).
 *
 * Also `provisioning: 'invite'` (§11 «Aprovisionamiento de accesos», SP31):
 * Como dueño de una tienda que carga su planilla de empleados en el
 * Importador, quiero que cada acceso nuevo reciba un correo para crear su
 * propia contraseña, para que nadie entre con una clave fija conocida.
 * Pasos (cuando exista la UI de O5): Importar → planilla con «Acceso al
 * sistema = Sí» y correo → Cargar. Lo que se ve: el empleado queda creado, su
 * usuario aparece «pendiente de verificación» y le llega el correo «Restablecer
 * contraseña»; con «Vendix2024!» no puede iniciar sesión.
 */
describe('EmployeesBulkService — recibo de aprovisionamiento', () => {
  const RECEIPT = { receipt: true } as const;
  const INVITE = { provisioning: 'invite', receipt: true } as const;
  const STORE_ID = 7;
  const ORG_ID = 3;
  const EMPLOYEE_ROLE_ID = 41;

  type RoleRow = { id: number; role_id: number | null };

  let storeUserExists: boolean;
  let roleRows: RoleRow[];
  let existingUser: { id: number; email?: string } | null;
  let existingEmployee: { id: number } | null;
  let dottedNumber: string | null;
  let createOrAssociateAction: 'created' | 'updated' | 'associated';
  let highPrivilegeRoles: string[];
  let userDefaults: { main_store_id: number | null; app_type: string | null };

  let usersCreate: jest.Mock;
  let provisionStaffMembership: jest.Mock;
  let forgotPassword: jest.Mock;
  let sendAccessLink: jest.Mock;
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
    dottedNumber = null;
    createOrAssociateAction = 'created';
    highPrivilegeRoles = [];
    // What the real provisioning leaves on a non-privileged user; an existing
    // user that already had it shows no `defaults_changed`.
    userDefaults = { main_store_id: STORE_ID, app_type: 'STORE_ADMIN' };

    usersCreate = jest.fn(async ({ data }: { data: { email: string } }) => ({
      id: 900,
      email: data.email,
    }));
    provisionStaffMembership = jest.fn(async (_tx, input) => {
      // Simulates the idempotent upserts of the real provisioning.
      storeUserExists = true;
      if (input.setMainStore === true) userDefaults.main_store_id = input.storeId;
      if (input.setMainStore === 'if-empty' && userDefaults.main_store_id === null) {
        userDefaults.main_store_id = input.storeId;
      }
      if (input.setAppType !== false && input.appType) userDefaults.app_type = input.appType;
      if (input.roleName === 'employee') {
        const has = roleRows.some((r) => r.role_id === EMPLOYEE_ROLE_ID);
        if (!has) roleRows = [...roleRows, { id: 500 + roleRows.length, role_id: EMPLOYEE_ROLE_ID }];
      }
    });

    tx = {
      $queryRaw: jest.fn(async () => [{ id: 1 }]),
      store_users: {
        findUnique: jest.fn(async () => (storeUserExists ? { id: 1 } : null)),
      },
      user_roles: {
        findMany: jest.fn(async () => roleRows.map((r) => ({ ...r }))),
      },
      users: {
        findUnique: jest.fn(async () => ({ main_store_id: userDefaults.main_store_id })),
      },
      user_settings: {
        findUnique: jest.fn(async () =>
          userDefaults.app_type === null ? null : { app_type: userDefaults.app_type },
        ),
      },
    };

    const unscoped = {
      // The employee with the same document written with points.
      $queryRaw: jest.fn(async () => (dottedNumber ? [{ document_number: dottedNumber }] : [])),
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
      organizations: {
        findUnique: jest.fn(async () => ({ slug: 'tienda-ana' })),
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

    forgotPassword = jest.fn().mockResolvedValue({ message: 'ok' });
    sendAccessLink = jest.fn().mockResolvedValue(true);

    service = new EmployeesBulkService(
      prisma as any,
      employeesService as any,
      {} as any,
      {} as any,
      {} as any,
      staffProvisioning as any,
      { forgotPassword, sendAccessLink } as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: STORE_ID, organization_id: ORG_ID } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('usuario nuevo: recibo con usuario, store_users y rol creados por la fila', async () => {
    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    expect(res.results[0].status).toBe('success');
    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: 900,
      user_email: 'ana@tienda.co',
      user_created: true,
      store_user_created: true,
      role_ids_added: [EMPLOYEE_ROLE_ID],
    });
  });

  it('usuario existente con acceso previo: el recibo no reclama nada de lo que ya tenía', async () => {
    existingUser = { id: 55, email: 'ana.antes@tienda.co' };
    storeUserExists = true;
    roleRows = [{ id: 10, role_id: EMPLOYEE_ROLE_ID }];

    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: 55,
      user_email: 'ana.antes@tienda.co',
      user_created: false,
      store_user_created: false,
      role_ids_added: [],
    });
  });

  it('usuario existente sin acceso a la tienda: solo lo que la fila agregó', async () => {
    existingUser = { id: 55, email: 'ana.antes@tienda.co' };
    roleRows = [{ id: 10, role_id: 99 }];

    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: 55,
      user_email: 'ana.antes@tienda.co',
      user_created: false,
      store_user_created: true,
      role_ids_added: [EMPLOYEE_ROLE_ID],
    });
  });

  it('usuario existente con otra tienda de arranque y otro app_type: el recibo guarda los valores previos', async () => {
    existingUser = { id: 55, email: 'ana.antes@tienda.co' };
    roleRows = [{ id: 10, role_id: 99 }];
    userDefaults = { main_store_id: 12, app_type: 'STORE_ECOMMERCE' };

    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: 55,
      user_email: 'ana.antes@tienda.co',
      user_created: false,
      store_user_created: true,
      role_ids_added: [EMPLOYEE_ROLE_ID],
      defaults_changed: {
        main_store_id: { before: 12, after: STORE_ID },
        app_type: { before: 'STORE_ECOMMERCE', after: 'STORE_ADMIN' },
      },
    });
  });

  it('usuario existente sin user_settings previo: solo se registra la tienda de arranque', async () => {
    existingUser = { id: 55, email: 'ana.antes@tienda.co' };
    userDefaults = { main_store_id: null, app_type: null };

    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    expect(res.results[0].receipt?.defaults_changed).toEqual({
      main_store_id: { before: null, after: STORE_ID },
    });
  });

  it('usuario nuevo: no lee ni registra tienda de arranque ni app_type', async () => {
    userDefaults = { main_store_id: null, app_type: null };

    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    expect(res.results[0].receipt).not.toHaveProperty('defaults_changed');
    expect((tx.users as { findUnique: jest.Mock }).findUnique).not.toHaveBeenCalled();
  });

  it('cuenta de alto privilegio existente: no se agrega rol y el recibo lo refleja', async () => {
    existingUser = { id: 55, email: 'ana.antes@tienda.co' };
    highPrivilegeRoles = ['owner'];
    roleRows = [{ id: 10, role_id: 1 }];

    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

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

  it('el empleado guardado con puntos es el mismo: se actualiza con su número como está y no se crea otro acceso', async () => {
    dottedNumber = '1.020';
    createOrAssociateAction = 'updated';

    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    expect((service as any).employeesService.createOrAssociate).toHaveBeenCalledWith(
      expect.objectContaining({ document_number: '1.020' }),
    );
    expect(res.results[0]).toMatchObject({ status: 'success', action: 'updated' });
    expect(usersCreate).not.toHaveBeenCalled();
  });

  it('dos filas con el mismo documento, una con puntos: la segunda queda en error', async () => {
    const res = await service.uploadEmployees(
      { employees: [row({ is_user: false }), row({ is_user: false, document_number: '1.020' })] } as any,
      {},
      RECEIPT,
    );

    expect(res.results.map((r) => r.status)).toEqual(['success', 'error']);
  });

  it('sin acceso al sistema: recibo sin usuario', async () => {
    const res = await service.uploadEmployees(
      { employees: [row({ is_user: false, email: undefined })] } as any,
      {},
      RECEIPT,
    );

    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: null,
      user_email: null,
      user_created: false,
      store_user_created: false,
      role_ids_added: [],
    });
    expect(provisionStaffMembership).not.toHaveBeenCalled();
  });

  it('empleado existente (actualizado): recibo sin aprovisionamiento', async () => {
    existingEmployee = { id: 321 };
    createOrAssociateAction = 'updated';

    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    expect(res.results[0].action).toBe('updated');
    expect(res.results[0].receipt).toEqual({
      employee_id: 321,
      user_id: null,
      user_email: null,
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
      RECEIPT,
    );

    expect(res.results[0].status).toBe('error');
    expect(res.results[0].receipt).toBeUndefined();
  });

  it('regresión: el writer escribe lo mismo que antes (usuario y aprovisionamiento)', async () => {
    const res = await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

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
    // (the double only offers reads, so any write would throw).
    // `$queryRaw` is the row lock (SELECT … FOR UPDATE), also a read.
    const methods = Object.entries(tx)
      .filter(([name]) => name !== '$queryRaw')
      .flatMap(([, delegate]) => Object.keys(delegate as object));
    expect(methods.every((m) => m === 'findUnique' || m === 'findMany')).toBe(true);
    expect(res).toMatchObject({
      success: true,
      successful: 1,
      users_created: 1,
      users_linked: 0,
    });
    expect(res.results[0]).toMatchObject({
      status: 'success',
      action: 'created',
      // develop: the legacy path sends the access link before the employee.
      message:
        'Empleado creado y usuario del sistema generado. Se envió a ana@tienda.co el enlace para crear su contraseña',
      user_created: true,
      user_linked: false,
    });
  });
  it('sin la opción receipt: el resultado no lleva recibo ni lee el acceso', async () => {
    const res = await service.uploadEmployees({ employees: [row()] } as any, {});

    expect(res.results[0]).not.toHaveProperty('receipt');
    expect(res.results[0]).not.toHaveProperty('invitation_requested');
    expect((tx.store_users as any).findUnique).not.toHaveBeenCalled();
    expect((tx.user_roles as any).findMany).not.toHaveBeenCalled();
  });

  it('modo recibo: bloquea la fila del usuario antes de leer su acceso (otra provisión concurrente no se atribuye a la fila)', async () => {
    existingUser = { id: 55 };

    await service.uploadEmployees({ employees: [row()] } as any, {}, RECEIPT);

    const lock = tx.$queryRaw as jest.Mock;
    expect(lock).toHaveBeenCalledTimes(1);
    const [strings, ...values] = lock.mock.calls[0];
    expect(strings.join('?')).toMatch(/FROM "users"[\s\S]*FOR UPDATE/);
    expect(values).toEqual([55]);
    const readAccess = (tx.store_users as any).findUnique as jest.Mock;
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(readAccess.mock.invocationCallOrder[0]);
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(provisionStaffMembership.mock.invocationCallOrder[0]);
  });

  it('sin la opción receipt: no bloquea la fila del usuario (vía vieja igual)', async () => {
    existingUser = { id: 55 };

    await service.uploadEmployees({ employees: [row()] } as any, {});

    expect(tx.$queryRaw as jest.Mock).not.toHaveBeenCalled();
  });

  /**
   * Contrato de punta a punta writer → adaptador del importador → recibo que
   * lee el deshacer: el recibo que produce `uploadEmployees` llega al ítem y el
   * mismo lector que usa `revert` lo acepta tal cual (una divergencia de forma
   * deja de pasar en silencio).
   */
  describe('writer → adaptador → recibo del deshacer', () => {
    const applyCtx = {
      tx: {
        $queryRaw: jest.fn(async () => []),
        // The accounts the organization already had, which the adapter reads
        // before the writer touches them.
        users: {
          findMany: jest.fn(async () =>
            existingUser
              ? [{
                  id: existingUser.id,
                  main_store_id: userDefaults.main_store_id,
                  user_settings: userDefaults.app_type === null ? null : { app_type: userDefaults.app_type },
                  user_roles: [],
                  store_users: storeUserExists ? [{ id: 1 }] : [],
                }]
              : [],
          ),
        },
      },
      snapshot: {
        run_id: 1, public_id: 'p', store_id: STORE_ID, organization_id: ORG_ID, user_id: 11,
        roles: [], permissions: [], request_id: 'r',
      },
      run_public_id: '00000000-0000-0000-0000-000000000001',
    };
    const stagingRow = {
      id: 1, table_id: '1', row_ref: 'r1', row_number: 1, action: 'create', status: 'valid', issues: [],
      data: {
        first_name: 'Ana', last_name: 'Pérez', document_number: '1020', hire_date: '2026-01-02',
        base_salary: 1500000, is_user: true, email: 'ana@tienda.co',
      },
    };
    const load = async () => {
      // The page mark is kept outside `ctx.tx`; this page was never cut.
      const marks = { withoutScope: () => ({ $queryRaw: async () => [] }) };
      const target = new EmployeesImportTarget(marks as never, service);
      const [result] = await RequestContextService.runIsolated(
        { store_id: STORE_ID, organization_id: ORG_ID, user_id: 11 } as never,
        () => target.applyPage([stagingRow] as never, applyCtx as never),
      );
      return result;
    };

    it('usuario nuevo: el ítem lleva el recibo del writer y el deshacer lo lee completo', async () => {
      const result = await load();

      expect(result).toMatchObject({ status: 'created', entity_id: 321 });
      expect(provisioningReceipt((result as { receipt?: unknown }).receipt)).toEqual({
        employee_id: 321, user_id: 900, user_created: true, store_user_created: true, role_ids_added: [EMPLOYEE_ROLE_ID],
      });
    });

    it('usuario existente: también llega la tienda de arranque y el app_type que el deshacer devuelve', async () => {
      existingUser = { id: 55, email: 'ana.antes@tienda.co' };
      userDefaults = { main_store_id: 2, app_type: 'STORE_ECOMMERCE' };

      const result = await load();

      expect(provisioningReceipt((result as { receipt?: unknown }).receipt)).toEqual({
        employee_id: 321, user_id: 55, user_created: false, store_user_created: true, role_ids_added: [EMPLOYEE_ROLE_ID],
        defaults_changed: {
          main_store_id: { before: 2, after: STORE_ID },
          app_type: { before: 'STORE_ECOMMERCE', after: 'STORE_ADMIN' },
        },
      });
    });
  });

  /**
   * Como dueño de una tienda que carga empleados en el Importador, quiero que
   * una fila que falla no deje ningún acceso creado, para que nadie quede con
   * entrada a mi tienda sin registro de empleado ni forma de deshacerlo.
   * Pasos: Importar → planilla con «Acceso = Sí» → Cargar → una fila sale en
   * rojo. Lo que se ve: esa persona no aparece en Usuarios de la tienda (o, si
   * ya existía, conserva exactamente el acceso que tenía).
   */
  describe('fila que falla después de aprovisionar (modo recibo)', () => {
    let writes: Record<string, jest.Mock>;
    let unscopedUsers: { deleteMany: jest.Mock; updateMany: jest.Mock };

    const failEmployee = () => {
      (service as any).employeesService.createOrAssociate = jest
        .fn()
        .mockRejectedValue(new Error('boom'));
    };

    beforeEach(() => {
      writes = {
        user_roles: jest.fn().mockResolvedValue({ count: 1 }),
        store_users: jest.fn().mockResolvedValue({ count: 1 }),
        users: jest.fn().mockResolvedValue({ count: 1 }),
        user_settings: jest.fn().mockResolvedValue({ count: 1 }),
      };
      (tx.user_roles as any).deleteMany = writes.user_roles;
      (tx.store_users as any).deleteMany = writes.store_users;
      (tx.users as any).updateMany = writes.users;
      (tx.user_settings as any).updateMany = writes.user_settings;
      unscopedUsers = {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      (service as any).prisma.withoutScope().users = unscopedUsers;
    });

    it('usuario nuevo: se retiran su rol y su vínculo y se borra el usuario creado; sin correo', async () => {
      failEmployee();

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0]).toMatchObject({ status: 'error', access_withdrawn: true });
      expect(writes.user_roles).toHaveBeenCalledWith({
        where: { user_id: 900, users: { organization_id: ORG_ID } },
      });
      expect(writes.store_users).toHaveBeenCalledWith({
        where: { user_id: 900, user: { organization_id: ORG_ID } },
      });
      expect(unscopedUsers.deleteMany).toHaveBeenCalledWith({
        where: { id: 900, organization_id: ORG_ID },
      });
      expect(writes.users).not.toHaveBeenCalled();
      expect(forgotPassword).not.toHaveBeenCalled();
    });

    it('usuario nuevo que no se puede borrar: queda inactive (sin sesión ni recuperación)', async () => {
      failEmployee();
      unscopedUsers.deleteMany.mockRejectedValue(new Error('fk'));

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0]).toMatchObject({ status: 'error', access_withdrawn: true });
      expect(unscopedUsers.updateMany).toHaveBeenCalledWith({
        where: { id: 900, organization_id: ORG_ID },
        data: expect.objectContaining({ state: 'inactive' }),
      });
    });

    it('si el aprovisionamiento falla tras crear el usuario, el usuario creado se borra', async () => {
      provisionStaffMembership.mockRejectedValue(new Error('AUTH_ROLE_001'));

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0]).toMatchObject({ status: 'error', access_withdrawn: true });
      expect(unscopedUsers.deleteMany).toHaveBeenCalledWith({
        where: { id: 900, organization_id: ORG_ID },
      });
    });

    it('usuario existente: solo se quita lo que la fila agregó y se le devuelven tienda de arranque y app_type', async () => {
      existingUser = { id: 55, email: 'ana.antes@tienda.co' };
      roleRows = [{ id: 10, role_id: 99 }];
      userDefaults = { main_store_id: 12, app_type: 'STORE_ECOMMERCE' };
      failEmployee();

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0]).toMatchObject({ status: 'error', access_withdrawn: true });
      // 501 is the row the provisioning added; 10 (its earlier role) stays.
      expect(writes.user_roles).toHaveBeenCalledWith({
        where: { id: { in: [501] }, user_id: 55, users: { organization_id: ORG_ID } },
      });
      expect(writes.store_users).toHaveBeenCalledWith({
        where: { store_id: STORE_ID, user_id: 55, user: { organization_id: ORG_ID } },
      });
      expect(writes.users).toHaveBeenCalledWith({
        where: { id: 55, organization_id: ORG_ID, main_store_id: STORE_ID },
        data: { main_store_id: 12 },
      });
      expect(writes.user_settings).toHaveBeenCalledWith({
        where: { user_id: 55, app_type: 'STORE_ADMIN', user: { organization_id: ORG_ID } },
        data: { app_type: 'STORE_ECOMMERCE' },
      });
      expect(unscopedUsers.deleteMany).not.toHaveBeenCalled();
      expect(unscopedUsers.updateMany).not.toHaveBeenCalled();
    });

    it('usuario existente que ya tenía todo el acceso: no se borra ni restaura nada', async () => {
      existingUser = { id: 55, email: 'ana.antes@tienda.co' };
      storeUserExists = true;
      roleRows = [{ id: 10, role_id: EMPLOYEE_ROLE_ID }];
      failEmployee();

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0]).toMatchObject({ status: 'error', access_withdrawn: true });
      expect(writes.user_roles).not.toHaveBeenCalled();
      expect(writes.store_users).not.toHaveBeenCalled();
      expect(writes.users).not.toHaveBeenCalled();
      expect(writes.user_settings).not.toHaveBeenCalled();
    });

    it('si retirar el acceso falla: access_withdrawn=false y la fila sigue con su propio error', async () => {
      failEmployee();
      writes.user_roles.mockRejectedValue(new Error('db down'));

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0]).toMatchObject({
        status: 'error',
        access_withdrawn: false,
        message: 'Error al procesar el empleado. Verifique los datos e intente de nuevo.',
      });
      expect(unscopedUsers.deleteMany).not.toHaveBeenCalled();
    });

    it('cuenta de cliente existente: falla antes de aprovisionar (no cambia su acceso)', async () => {
      existingUser = { id: 55, email: 'cliente@correo.co' };
      highPrivilegeRoles = ['customer'];

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0].status).toBe('error');
      expect(res.results[0]).not.toHaveProperty('access_withdrawn');
      expect(provisionStaffMembership).not.toHaveBeenCalled();
      expect(writes.user_roles).not.toHaveBeenCalled();
    });

    it('sin la opción receipt: la vía vieja no compensa (igual que u0-06)', async () => {
      failEmployee();

      const res = await service.uploadEmployees({ employees: [row()] } as any, {});

      expect(res.results[0].status).toBe('error');
      expect(res.results[0]).not.toHaveProperty('access_withdrawn');
      expect(writes.user_roles).not.toHaveBeenCalled();
      expect(unscopedUsers.deleteMany).not.toHaveBeenCalled();
      expect(provisionStaffMembership).toHaveBeenCalledTimes(1);
    });
  });

  describe("provisioning: 'invite' (§11)", () => {
    it('usuario nuevo: pending_verification, contraseña aleatoria (no Vendix2024!) y 1 correo de restablecimiento', async () => {
      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(usersCreate).toHaveBeenCalledTimes(1);
      const data = usersCreate.mock.calls[0][0].data;
      expect(data.state).toBe('pending_verification');
      expect(data.password).toMatch(/^\$2[aby]\$/);
      expect(await bcrypt.compare('Vendix2024!', data.password)).toBe(false);
      // The random secret is never returned nor stored outside its hash.
      expect(JSON.stringify(res)).not.toContain(data.password);

      expect(forgotPassword).toHaveBeenCalledTimes(1);
      expect(forgotPassword).toHaveBeenCalledWith('ana@tienda.co', 'tienda-ana');
      // One email only: the legacy access link is not sent on top of it.
      expect(sendAccessLink).not.toHaveBeenCalled();
      expect(res.results[0]).toMatchObject({
        status: 'success',
        action: 'created',
        user_created: true,
        invitation_requested: true,
        receipt: {
          employee_id: 321,
          user_id: 900,
          user_created: true,
          store_user_created: true,
          role_ids_added: [EMPLOYEE_ROLE_ID],
        },
      });
    });

    it('dos usuarios nuevos: contraseñas distintas entre sí', async () => {
      usersCreate
        .mockResolvedValueOnce({ id: 900 })
        .mockResolvedValueOnce({ id: 901 });
      await service.uploadEmployees(
        {
          employees: [
            row(),
            row({ document_number: '1021', email: 'luis@tienda.co', first_name: 'Luis' }),
          ],
        } as any,
        {},
        INVITE,
      );

      const [a, b] = usersCreate.mock.calls.map((c) => c[0].data.password);
      expect(a).not.toBe(b);
      expect(forgotPassword).toHaveBeenCalledTimes(2);
    });

    it('usuario existente vinculado: no se crea usuario ni se envía correo', async () => {
      existingUser = { id: 55 };

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(usersCreate).not.toHaveBeenCalled();
      expect(forgotPassword).not.toHaveBeenCalled();
      expect(res.results[0]).not.toHaveProperty('invitation_requested');
    });

    it('sin acceso al sistema: ni usuario ni correo', async () => {
      await service.uploadEmployees(
        { employees: [row({ is_user: false, email: undefined })] } as any,
        {},
        INVITE,
      );

      expect(usersCreate).not.toHaveBeenCalled();
      expect(forgotPassword).not.toHaveBeenCalled();
    });

    it('fila que falla después de crear el usuario: no envía correo', async () => {
      (service as any).employeesService.createOrAssociate = jest
        .fn()
        .mockRejectedValue(new Error('boom'));

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0].status).toBe('error');
      expect(forgotPassword).not.toHaveBeenCalled();
    });

    it('si pedir el correo falla, la fila queda creada con invitation_requested=false', async () => {
      forgotPassword.mockRejectedValue(new Error('smtp down'));

      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0]).toMatchObject({
        status: 'success',
        invitation_requested: false,
      });
      expect(usersCreate.mock.calls[0][0].data.state).toBe('pending_verification');
    });

    it('el mensaje de la fila no anuncia el enlace de la vía vieja (solo sale el correo de restablecimiento)', async () => {
      const res = await service.uploadEmployees({ employees: [row()] } as any, {}, INVITE);

      expect(res.results[0]).toMatchObject({
        status: 'success',
        message: 'Empleado creado y usuario del sistema generado',
        invitation_requested: true,
      });
      expect(sendAccessLink).not.toHaveBeenCalled();
      expect(forgotPassword).toHaveBeenCalledTimes(1);
    });

    it('sin la opción: vía de develop (active, contraseña aleatoria, enlace de acceso antes del empleado)', async () => {
      const res = await service.uploadEmployees({ employees: [row()] } as any, {});

      const data = usersCreate.mock.calls[0][0].data;
      expect(data.state).toBe('active');
      expect(await bcrypt.compare('Vendix2024!', data.password)).toBe(false);
      expect(sendAccessLink).toHaveBeenCalledTimes(1);
      expect(sendAccessLink).toHaveBeenCalledWith({
        id: 900,
        email: 'ana@tienda.co',
        first_name: 'Ana',
        organization_id: ORG_ID,
        store_id: STORE_ID,
      });
      expect(forgotPassword).not.toHaveBeenCalled();
      expect(res.results[0]).not.toHaveProperty('invitation_requested');
    });
  });
});
