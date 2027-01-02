import * as XLSX from 'xlsx';
import * as bcrypt from 'bcryptjs';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { EmployeesBulkImportHandler } from '../../bulk-import/handlers/employees-bulk-import.handler';
import { EmployeesBulkService } from './employees-bulk.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors/vendix-http.exception';
import { ErrorCodes } from '@common/errors/error-codes';

describe('EmployeesBulkService — sesion paginada y tope', () => {
  const mockS3 = {
    uploadFile: jest.fn(),
    downloadImage: jest.fn(),
    deleteFile: jest.fn(),
  };
  let service: EmployeesBulkService;

  const xlsx = (n: number): Buffer => {
    const header = ['Nombre', 'Apellido', 'Número Documento'];
    const rows = Array.from({ length: n }, (_, i) => [
      `Nombre${i}`,
      `Apellido${i}`,
      `DOC-${i}`,
    ]);
    const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'S');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  };

  let uploadSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    service = new EmployeesBulkService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      mockS3 as any,
      {} as any,
      {} as any,
    );
    uploadSpy = jest
      .spyOn(service, 'uploadEmployees')
      .mockImplementation(async (dto: any) => ({
        success: true,
        total_processed: dto.employees.length,
        successful: dto.employees.length,
        failed: 0,
        updated: 0,
        associated: 0,
        users_created: 0,
        users_linked: 0,
        results: [],
      }));
  });

  it('pagina offset=100 limit=100 procesa solo las filas 100..199', async () => {
    mockS3.downloadImage.mockResolvedValue(xlsx(250));

    const res: any = await service.uploadFromSession(
      'sid',
      3,
      {},
      {
        offset: 100,
        limit: 100,
      },
    );

    const sent = uploadSpy.mock.calls[0][0].employees;
    expect(sent).toHaveLength(100);
    expect(sent[0].document_number).toBe('DOC-100');
    expect(sent[99].document_number).toBe('DOC-199');
    expect(res).toMatchObject({
      total: 250,
      offset: 100,
      limit: 100,
      done: false,
    });
    expect(mockS3.deleteFile).not.toHaveBeenCalled();
  });

  it('ultima pagina: done=true borra el archivo', async () => {
    mockS3.downloadImage.mockResolvedValue(xlsx(150));

    const res: any = await service.uploadFromSession(
      'sid',
      3,
      {},
      {
        offset: 100,
        limit: 100,
      },
    );

    expect(res.done).toBe(true);
    expect(mockS3.deleteFile).toHaveBeenCalledWith(
      'tmp/bulk-employees/3/sid.xlsx',
    );
  });

  it('si la pagina falla, el archivo NO se borra', async () => {
    mockS3.downloadImage.mockResolvedValue(xlsx(50));
    uploadSpy.mockRejectedValue(new Error('boom'));

    await expect(
      service.uploadFromSession('sid', 3, {}, { offset: 0, limit: 100 }),
    ).rejects.toThrow('boom');
    expect(mockS3.deleteFile).not.toHaveBeenCalled();
  });

  it('sesion expirada: error claro', async () => {
    mockS3.downloadImage.mockRejectedValue(
      Object.assign(new Error('The specified key does not exist.'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      }),
    );

    await expect(
      service.uploadFromSession('sid', 3, {}, { offset: 0, limit: 100 }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        error_code: 'BULK_PROD_SESSION_EXPIRED',
      }),
    });
  });

  it('fallo tecnico de S3 al descargar se relanza tal cual, no como sesion vencida', async () => {
    const s3Down = Object.assign(new Error('socket hang up'), {
      name: 'TimeoutError',
      $metadata: { httpStatusCode: 503 },
    });
    mockS3.downloadImage.mockRejectedValue(s3Down);

    await expect(
      service.uploadFromSession('sid', 3, {}, { offset: 0, limit: 100 }),
    ).rejects.toBe(s3Down);
    expect(mockS3.deleteFile).not.toHaveBeenCalled();
  });

  it('sin offset/limit: modo legacy completo y borra el archivo', async () => {
    mockS3.downloadImage.mockResolvedValue(xlsx(5));

    const res: any = await service.uploadFromSession('sid', 3, {});

    expect(uploadSpy.mock.calls[0][0].employees).toHaveLength(5);
    expect(res.done).toBeUndefined();
    expect(mockS3.deleteFile).toHaveBeenCalledTimes(1);
  });

  describe('tope de 10000', () => {
    const batch = (n: number) => ({
      employees: Array.from({ length: n }, (_, i) => ({
        document_number: `D${i}`,
      })) as any[],
    });

    beforeEach(() => {
      uploadSpy.mockRestore();
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 3,
        organization_id: 1,
      } as any);
    });

    it('rechaza 10001 filas en uploadEmployees', async () => {
      await expect(
        service.uploadEmployees(batch(10001) as any, {}),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'PAYROLL_BULK_001' }),
      });
    });

    it('analyze rechaza 10001 filas y acepta pasar el tope con 10000', async () => {
      await expect(
        service.analyzeEmployees(xlsx(10001), 3, 1),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'BULK_PROD_LIMIT_EXCEEDED',
        }),
      });
      // 10000 no dispara el limite: llega al prefetch (prisma vacio => otro error)
      await expect(
        service.analyzeEmployees(xlsx(10000), 3, 1),
      ).rejects.not.toMatchObject({
        response: expect.objectContaining({
          error_code: 'BULK_PROD_LIMIT_EXCEEDED',
        }),
      });
    }, 60000);
  });
});

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('EmployeesBulkService — u0-06 characterization', () => {
  const employeesFindFirst = jest.fn();
  const userRolesFindMany = jest.fn();
  const usersFindFirst = jest.fn();
  const usersCreate = jest.fn();
  const tx = { tx: true };
  const transaction = jest.fn();
  const createOrAssociate = jest.fn();
  const assertEmailAvailableForStaff = jest.fn();
  const provisionStaffMembership = jest.fn();
  const sendAccessLink = jest.fn();
  let service: EmployeesBulkService;

  const row = (over: Record<string, unknown> = {}) => ({
    first_name: 'Ana',
    last_name: 'Gomez',
    document_type: 'CC',
    document_number: '1001',
    hire_date: '2024-01-15',
    base_salary: 1500000,
    ...over,
  });

  const upload = (employees: any[]) =>
    service.uploadEmployees({ employees } as any, {});

  beforeEach(() => {
    jest.resetAllMocks();
    transaction.mockImplementation(async (cb: any) => cb(tx));
    employeesFindFirst.mockResolvedValue(null);
    usersFindFirst.mockResolvedValue(null);
    usersCreate.mockImplementation(async ({ data }: any) => ({ id: 900, ...data }));
    userRolesFindMany.mockResolvedValue([]);
    assertEmailAvailableForStaff.mockResolvedValue(undefined);
    provisionStaffMembership.mockResolvedValue(undefined);
    sendAccessLink.mockResolvedValue(true);
    createOrAssociate.mockImplementation(async (dto: any) => ({
      employee: { id: 1, ...dto },
      action: 'created',
    }));
    const prisma: any = {
      users: { findFirst: usersFindFirst, create: usersCreate },
      withoutScope: () => ({
        employees: { findFirst: employeesFindFirst },
        // Nobody has the document written with points.
        $queryRaw: async () => [],
        user_roles: { findMany: userRolesFindMany },
        $transaction: transaction,
      }),
    };
    service = new EmployeesBulkService(
      prisma,
      { createOrAssociate } as any,
      {} as any,
      {} as any,
      {} as any,
      { assertEmailAvailableForStaff, provisionStaffMembership } as any,
      { sendAccessLink } as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 3, organization_id: 1 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('happy path', () => {
    it('creates the employee with the exact payload and returns the exact counters', async () => {
      const result = await upload([
        row({
          contract_type: 'fijo',
          payment_frequency: 'quincenal',
          position: ' Cajera ',
          arl_risk_level: 2,
        }),
      ]);

      expect(createOrAssociate).toHaveBeenCalledTimes(1);
      expect(createOrAssociate).toHaveBeenCalledWith({
        first_name: 'Ana',
        last_name: 'Gomez',
        document_type: 'CC',
        document_number: '1001',
        hire_date: '2024-01-15',
        // Pinned legacy quirk: 'fijo' is not a key of CONTRACT_TYPE_MAP, so it
        // silently falls back to 'indefinite' (no warning).
        contract_type: 'indefinite',
        base_salary: 1500000,
        position: 'Cajera',
        department: undefined,
        payment_frequency: 'biweekly',
        bank_name: undefined,
        bank_account_number: undefined,
        bank_account_type: undefined,
        health_provider: undefined,
        pension_fund: undefined,
        arl_risk_level: 2,
        severance_fund: undefined,
        compensation_fund: undefined,
        user_id: undefined,
      });
      expect(usersCreate).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        total_processed: 1,
        successful: 1,
        failed: 0,
        updated: 0,
        associated: 0,
        users_created: 0,
        users_linked: 0,
        results: [
          {
            employee: expect.objectContaining({ id: 1 }),
            status: 'success',
            action: 'created',
            message: 'Empleado creado exitosamente',
            user_created: false,
            user_linked: false,
          },
        ],
      });
    });

    it('defaults: contract indefinite, frequency monthly, document CC, arl level 1', async () => {
      await upload([row({ document_type: undefined })]);
      expect(createOrAssociate).toHaveBeenCalledWith(
        expect.objectContaining({
          document_type: 'CC',
          contract_type: 'indefinite',
          payment_frequency: 'monthly',
          arl_risk_level: 1,
        }),
      );
    });

    it('maps the contract and frequency labels case-insensitively; an unknown label falls back without a warning', async () => {
      await upload([
        row({ document_number: '1001', contract_type: ' Término Fijo ', payment_frequency: 'SEMANAL' }),
        row({ document_number: '1002', contract_type: 'prestacion de servicios', payment_frequency: 'Mensual' }),
        row({ document_number: '1003', contract_type: 'Aprendiz', payment_frequency: 'biweekly' }),
        row({ document_number: '1004', contract_type: 'por días', payment_frequency: 'diario' }),
      ]);
      expect(
        createOrAssociate.mock.calls.map(([dto]) => [
          dto.document_number,
          dto.contract_type,
          dto.payment_frequency,
        ]),
      ).toEqual([
        ['1001', 'fixed_term', 'weekly'],
        ['1002', 'service', 'monthly'],
        ['1003', 'apprentice', 'biweekly'],
        ['1004', 'indefinite', 'monthly'],
      ]);
    });

    it('QUI-1471 · «obra o labor» se guarda como obra o labor, nunca como indefinido', async () => {
      const labels = ['obra_labor', 'Obra o labor', 'obra labor'];
      await upload(labels.map((contract_type, i) => row({ document_number: `200${i}`, contract_type })));
      expect(createOrAssociate.mock.calls.map(([dto]) => dto.contract_type)).toEqual(labels.map(() => 'obra_labor'));
    });

    it('counts updated and associated actions as successful with their own counters and messages', async () => {
      createOrAssociate
        .mockResolvedValueOnce({ employee: { id: 1 }, action: 'updated' })
        .mockResolvedValueOnce({ employee: { id: 2 }, action: 'associated' });
      const result = await upload([
        row({ document_number: '1001' }),
        row({ document_number: '1002' }),
      ]);
      expect(result).toMatchObject({
        success: true,
        successful: 2,
        failed: 0,
        updated: 1,
        associated: 1,
      });
      expect(result.results.map((r) => r.message)).toEqual([
        'Datos del empleado actualizados',
        'Empleado vinculado a esta tienda',
      ]);
    });

    it('creates the user active with nombre.apellido and sends the access link', async () => {
      const result = await upload([
        row({
          first_name: 'María José',
          last_name: 'Pérez Díaz',
          is_user: true,
          email: ' Ana@Mail.com ',
          phone: '3001112233',
        }),
      ]);

      // Predictable username: nombre.apellido, lowercase, whitespace removed.
      expect(usersFindFirst).toHaveBeenCalledWith({
        where: { username: 'maríajosé.pérezdíaz', organization_id: 1 },
        select: { id: true },
      });
      expect(usersCreate).toHaveBeenCalledTimes(1);
      const data = usersCreate.mock.calls[0][0].data;
      expect(data).toEqual({
        first_name: 'María José',
        last_name: 'Pérez Díaz',
        email: 'ana@mail.com',
        username: 'maríajosé.pérezdíaz',
        password: expect.any(String),
        organization_id: 1,
        document_type: 'CC',
        document_number: '1001',
        phone: '3001112233',
        state: 'active',
        updated_at: expect.any(Date),
      });
      expect(data.password).toMatch(/^\$2[aby]\$10\$/);
      expect(sendAccessLink).toHaveBeenCalledTimes(1);
      expect(sendAccessLink).toHaveBeenCalledWith({
        id: 900,
        email: 'ana@mail.com',
        first_name: 'María José',
        organization_id: 1,
        store_id: 3,
      });

      expect(assertEmailAvailableForStaff).toHaveBeenCalledWith(' Ana@Mail.com ', {
        excludeUserId: undefined,
      });
      expect(provisionStaffMembership).toHaveBeenCalledWith(tx, {
        userId: 900,
        storeId: 3,
        organizationId: 1,
        roleName: 'employee',
        appType: 'STORE_ADMIN',
        setMainStore: true,
      });
      expect(createOrAssociate).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: 900 }),
      );
      expect(result).toMatchObject({
        successful: 1,
        failed: 0,
        users_created: 1,
        users_linked: 0,
      });
      expect(result.results[0]).toMatchObject({
        message:
          'Empleado creado y usuario del sistema generado. Se envió a ana@mail.com el enlace para crear su contraseña',
        user_created: true,
        user_linked: false,
      });
    });

    it('hashes a different random value for each created account', async () => {
      const hash = jest.spyOn(bcrypt, 'hash');
      await upload([
        row({ document_number: '1001', is_user: true, email: 'a@mail.com' }),
        row({ document_number: '1002', is_user: true, email: 'b@mail.com' }),
      ]);
      const secrets = hash.mock.calls.map(([secret]) => secret);
      expect(secrets).toHaveLength(2);
      secrets.forEach((secret) => expect(secret).toMatch(/^[0-9a-f]{64}$/));
      expect(secrets[0]).not.toBe(secrets[1]);
    });

    it('keeps the employee and says who did not get the link when the email fails', async () => {
      sendAccessLink.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const result = await upload([
        row({ document_number: '1001', is_user: true, email: 'a@mail.com' }),
        row({ document_number: '1002', is_user: true, email: 'b@mail.com' }),
      ]);
      expect(createOrAssociate).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({
        success: true,
        successful: 2,
        failed: 0,
        users_created: 2,
      });
      expect(result.results.map((r) => r.message)).toEqual([
        'Empleado creado y usuario del sistema generado. No se pudo enviar a a@mail.com el enlace para crear su contraseña: puede pedirlo en «¿Olvidaste tu contraseña?» al iniciar sesión',
        'Empleado creado y usuario del sistema generado. Se envió a b@mail.com el enlace para crear su contraseña',
      ]);
    });

    it('reports the link too when the account was created but the employee row failed', async () => {
      createOrAssociate.mockRejectedValueOnce(new Error('db down'));
      const result = await upload([row({ is_user: true, email: 'a@mail.com' })]);
      expect(sendAccessLink).toHaveBeenCalledTimes(1);
      expect(result.results[0]).toMatchObject({
        status: 'error',
        message:
          'Error al procesar el empleado. Verifique los datos e intente de nuevo. Se envió a a@mail.com el enlace para crear su contraseña',
      });
    });

    it('links an existing user found by document instead of creating one', async () => {
      usersFindFirst.mockResolvedValueOnce({ id: 44 });
      employeesFindFirst
        .mockResolvedValueOnce(null) // existing employee by document
        .mockResolvedValueOnce(null); // user already linked to another employee
      const result = await upload([row({ is_user: true, email: 'a@mail.com' })]);
      expect(usersCreate).not.toHaveBeenCalled();
      expect(sendAccessLink).not.toHaveBeenCalled();
      expect(assertEmailAvailableForStaff).toHaveBeenCalledWith('a@mail.com', {
        excludeUserId: 44,
      });
      expect(createOrAssociate).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: 44 }),
      );
      expect(userRolesFindMany).toHaveBeenCalledWith({
        where: { user_id: 44 },
        select: { roles: { select: { name: true } } },
      });
      // A linked user without a high-privilege role is provisioned as employee.
      expect(provisionStaffMembership).toHaveBeenCalledWith(tx, {
        userId: 44,
        storeId: 3,
        organizationId: 1,
        roleName: 'employee',
        appType: 'STORE_ADMIN',
        setMainStore: true,
      });
      expect(result).toMatchObject({ users_created: 0, users_linked: 1, successful: 1 });
      expect(result.results[0]).toMatchObject({
        message: 'Empleado creado y vinculado a usuario existente',
        user_created: false,
        user_linked: true,
      });
    });

    it.each(['owner', 'admin', 'super_admin'])(
      'links an existing %s user without degrading its app_type or overwriting its main store',
      async (roleName) => {
        usersFindFirst.mockResolvedValueOnce({ id: 44 });
        employeesFindFirst
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(null);
        userRolesFindMany.mockResolvedValueOnce([{ roles: { name: roleName } }]);
        const result = await upload([row({ is_user: true, email: 'a@mail.com' })]);
        expect(usersCreate).not.toHaveBeenCalled();
        expect(provisionStaffMembership).toHaveBeenCalledTimes(1);
        expect(provisionStaffMembership).toHaveBeenCalledWith(tx, {
          userId: 44,
          storeId: 3,
          organizationId: 1,
          setAppType: false,
          setMainStore: 'if-empty',
        });
        expect(result).toMatchObject({ users_created: 0, users_linked: 1, successful: 1 });
      },
    );
  });

  describe('username collision', () => {
    it('appends the first free numeric suffix starting at 2 when nombre.apellido already exists', async () => {
      usersFindFirst
        .mockResolvedValueOnce(null) // existing user by document
        .mockResolvedValueOnce({ id: 1 }) // ana.gomez taken
        .mockResolvedValueOnce({ id: 2 }) // ana.gomez2 taken
        .mockResolvedValueOnce(null); // ana.gomez3 free
      const result = await upload([row({ is_user: true, email: 'a@mail.com' })]);
      expect(usersFindFirst.mock.calls.map((c) => c[0].where.username)).toEqual([
        undefined,
        'ana.gomez',
        'ana.gomez2',
        'ana.gomez3',
      ]);
      expect(usersCreate.mock.calls[0][0].data.username).toBe('ana.gomez3');
      expect(result).toMatchObject({ successful: 1, failed: 0, users_created: 1 });
    });

    it('a P2002 on username at create time becomes a failed row with the safe message', async () => {
      usersCreate.mockRejectedValueOnce(
        Object.assign(new Error('unique'), {
          code: 'P2002',
          meta: { target: ['username'] },
        }),
      );
      const result = await upload([row({ is_user: true, email: 'a@mail.com' })]);
      expect(createOrAssociate).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, successful: 0, failed: 1, users_created: 0 });
      expect(result.results[0]).toMatchObject({
        employee: null,
        status: 'error',
        message: 'Ya existe un usuario con ese nombre de usuario en la organizacion.',
        error: 'Error',
      });
    });
  });

  describe('invalid rows (no row number in the legacy messages)', () => {
    it.each([
      ['empty last_name', { last_name: '' }, 'Nombre y apellido son requeridos'],
      ['empty first_name', { first_name: '' }, 'Nombre y apellido son requeridos'],
      ['missing hire_date', { hire_date: undefined }, 'Fecha de contratación es requerida'],
      ['missing base_salary', { base_salary: undefined }, 'Salario base debe ser mayor o igual a 0'],
      ['negative base_salary', { base_salary: -1 }, 'Salario base debe ser mayor o igual a 0'],
      ['arl_risk_level 6', { arl_risk_level: 6 }, 'Nivel de riesgo ARL debe estar entre 1 y 5'],
      ['arl_risk_level 0', { arl_risk_level: 0 }, 'Nivel de riesgo ARL debe estar entre 1 y 5'],
    ])('rejects a row with %s and writes nothing', async (_case, over, message) => {
      const result = await upload([row(over)]);
      expect(createOrAssociate).not.toHaveBeenCalled();
      expect(usersCreate).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, total_processed: 1, successful: 0, failed: 1 });
      expect(result.results).toEqual([
        { employee: null, status: 'error', message, error: 'VendixHttpException' },
      ]);
    });

    it('requires email for is_user rows', async () => {
      const result = await upload([row({ is_user: true })]);
      expect(usersCreate).not.toHaveBeenCalled();
      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({
        status: 'error',
        message: 'Email requerido para Ana Gomez',
      });
    });

    it('fails a row whose user is already linked to another employee', async () => {
      usersFindFirst.mockResolvedValueOnce({ id: 44 });
      employeesFindFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ employee_code: 'EMP-9' });
      const result = await upload([row({ is_user: true, email: 'a@mail.com' })]);
      expect(createOrAssociate).not.toHaveBeenCalled();
      expect(result.results[0]).toMatchObject({
        status: 'error',
        message: 'Usuario CC 1001 ya vinculado a empleado EMP-9',
      });
    });

    it('maps an unexpected error to the generic safe message and keeps processing the rest', async () => {
      createOrAssociate.mockRejectedValueOnce(new Error('db down'));
      const result = await upload([
        row({ document_number: '1001' }),
        row({ document_number: '1002' }),
      ]);
      expect(result).toMatchObject({ success: false, successful: 1, failed: 1 });
      expect(result.results[0]).toEqual({
        employee: null,
        status: 'error',
        message:
          'Error al procesar el empleado. Verifique los datos e intente de nuevo.',
        error: 'Error',
      });
      expect(result.results[1].status).toBe('success');
    });
  });

  describe('duplicates', () => {
    it('fails the second occurrence of the same document in the file and writes only the first', async () => {
      const result = await upload([
        row({ document_number: '1001' }),
        row({ document_number: '1001', first_name: 'Otra' }),
      ]);
      expect(createOrAssociate).toHaveBeenCalledTimes(1);
      expect(createOrAssociate).toHaveBeenCalledWith(
        expect.objectContaining({ first_name: 'Ana', document_number: '1001' }),
      );
      expect(result).toMatchObject({ success: false, total_processed: 2, successful: 1, failed: 1 });
      expect(result.results[0].status).toBe('success');
      expect(result.results[1]).toEqual({
        employee: null,
        status: 'error',
        message: 'Documento CC 1001 duplicado en el archivo',
        error: 'VendixHttpException',
      });
    });

    it('treats the same number with a different document type as a different employee', async () => {
      const result = await upload([
        row({ document_type: 'CC', document_number: '1001' }),
        row({ document_type: 'CE', document_number: '1001' }),
      ]);
      expect(createOrAssociate).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ successful: 2, failed: 0 });
    });

    it('an employee that already exists in the organization is delegated to createOrAssociate (updated) and skips user handling', async () => {
      employeesFindFirst.mockResolvedValueOnce({ id: 5 });
      createOrAssociate.mockResolvedValueOnce({ employee: { id: 5 }, action: 'updated' });
      const result = await upload([row({ is_user: true, email: 'a@mail.com' })]);
      expect(usersFindFirst).not.toHaveBeenCalled();
      expect(usersCreate).not.toHaveBeenCalled();
      expect(assertEmailAvailableForStaff).not.toHaveBeenCalled();
      expect(createOrAssociate).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: undefined }),
      );
      expect(result).toMatchObject({
        success: true,
        successful: 1,
        updated: 1,
        users_created: 0,
        users_linked: 0,
      });
    });

    it('a staff email already taken (assertEmailAvailableForStaff throws) fails only that row and creates no user', async () => {
      assertEmailAvailableForStaff.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.PAYROLL_BULK_004, 'Correo ya en uso'),
      );
      const result = await upload([row({ is_user: true, email: 'a@mail.com' })]);
      expect(usersCreate).not.toHaveBeenCalled();
      expect(createOrAssociate).not.toHaveBeenCalled();
      expect(result.results[0]).toMatchObject({ status: 'error', message: 'Correo ya en uso' });
      expect(result).toMatchObject({ failed: 1, users_created: 0 });
    });

    it('EmployeesBulkImportHandler reconoce VERDADERO/FALSO en is_user (M8) y cédula con puntos contra existentes (m6)', async () => {
      const mockPrisma = {
        withoutScope: () => ({
          employees: {
            findMany: jest.fn().mockResolvedValue([
              { id: 91, document_type: 'CC', document_number: '1.020.304.050' },
            ]),
          },
        }),
      };
      const handler = new EmployeesBulkImportHandler(
        mockPrisma as never,
        {} as never,
        new BulkColumnMapperService(),
      );
      const out = await handler.dryRun({
        organization_id: 1,
        raw_rows: [
          {
            row_number: 2,
            mapped: {
              first_name: 'Ana',
              last_name: 'Ruiz',
              document_type: 'CC',
              document_number: '1020304050',
              base_salary: '2000000',
              is_user: 'VERDADERO',
              email: 'ana@empresa.co',
            },
          },
          {
            row_number: 3,
            mapped: {
              first_name: 'Luis',
              last_name: 'Pérez',
              document_type: 'CC',
              document_number: '2030405060',
              base_salary: '1800000',
              is_user: 'FALSO',
            },
          },
        ],
        missing_required: [],
        input: { mode: 'upsert', uniqueness_rule: 'reject' },
      } as never);
      expect(out.rows[0].action).toBe('update');
      expect(out.rows[0].data.is_user).toBe(true);
      expect(out.rows[1].action).toBe('create');
      expect(out.rows[1].data.is_user).toBe(false);
    });
  });
});
