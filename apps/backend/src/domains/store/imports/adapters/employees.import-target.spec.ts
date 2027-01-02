import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { EmployeesBulkService } from '../../payroll/employees/employees-bulk.service';
import { computeImportAfterHash } from './bulk-import-target.adapter';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportProvisioningReceipt,
  type ImportRunItem,
  type ImportStagingRow,
} from '../contracts/imports-contract';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import {
  EMPLOYEE_TRACKED_COLUMNS,
  EmployeesImportTarget,
} from './employees.import-target';

/**
 * u3-06 · empleados con recibo de aprovisionamiento y deshacer de accesos
 * (odd/tasks/importador-universal.md §5.3.1 «Empleados», §9.3 `provisioned`,
 * §9.4, §11 «Aprovisionamiento de accesos»; D2, R7, S7, S12, S20).
 *
 * Como dueño de una tienda en Vendix, quiero cargar mi planilla de empleados
 * desde el Importador y, si me equivoco, deshacer la carga para que los
 * accesos que creó desaparezcan sin quitarle nada a quien ya tenía acceso.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → planilla de
 * empleados (con «Acceso al sistema» y correo) → Cargar → Historial →
 * «Deshacer». Lo que se ve: el empleado importado queda inactivo y su usuario
 * nuevo ya no puede entrar; un usuario que ya existía sigue entrando como
 * antes; si ya se liquidó una nómina con ese empleado o su usuario ya inició
 * sesión (o creó su contraseña), la fila queda «bloqueada» con el motivo.
 *
 * The Postgres block runs the REAL probe of u3-01 and the REAL writes of the
 * undo inside the two-store harness transaction (always rolled back). The
 * writer (`EmployeesBulkService`) is covered by its own receipt spec; here it
 * is a double that records the options it gets.
 */

const HOUR = 3600 * 1000;

const staging = (
  id: number,
  data: Record<string, unknown>,
  extra: Partial<ImportStagingRow> = {},
): ImportStagingRow => ({
  id,
  table_id: '1',
  row_ref: `r${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  issues: [],
  ...extra,
});

const employeeRow = (over: Record<string, unknown> = {}) => ({
  first_name: 'Ana',
  last_name: 'Pérez',
  document_number: '1020',
  hire_date: '2026-01-02',
  base_salary: 1800000,
  ...over,
});

const CONTEXT = { store_id: 7, organization_id: 3, user_id: 11 };

const withContext = <T>(fn: () => Promise<T>, ctx: object = CONTEXT) =>
  RequestContextService.runIsolated(ctx as never, fn);

/** Raw client double: answers the employees lookup, nothing else. */
const rawDouble = (employees: Record<string, unknown>[] = []) => ({
  $queryRaw: jest.fn(async (query: Prisma.Sql) =>
    query.sql.includes('FROM "employees"') ? employees : [],
  ),
});

// ─── Pure contract checks (always run) ───────────────────────────────────────

describe('EmployeesImportTarget · contract', () => {
  const target = new EmployeesImportTarget({} as never, {} as never);

  it('declares the §5.5 permissions and the registry accepts it', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toEqual(IMPORT_TARGET_PERMISSIONS.employees.load);
    expect(target.revertPermission).toEqual(['store:payroll:employees:update']);
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.require('employees')).toBe(target);
  });

  it('create and update, best effort, low impact (D13), page atomicity', () => {
    expect(target.movements).toEqual(['create', 'update']);
    expect(target.undo).toBe('best_effort');
    expect(target.atomicity).toBe('page');
    expect(target.impact()).toBe('low');
    expect(target.dependsOn).toEqual([]);
  });
});

describe('EmployeesImportTarget · validateRows', () => {
  const build = (employees: Record<string, unknown>[] = [], wage = 1423500) => {
    const raw = rawDouble(employees);
    const prisma = { withoutScope: () => raw };
    return new EmployeesImportTarget(prisma as never, {} as never, async () => wage);
  };

  it('valid new employee → create', async () => {
    const [v] = await withContext(() =>
      build().validateRows([staging(1, employeeRow())], { table_id: '1', movement: 'create' }),
    );
    expect(v).toMatchObject({ row_id: 1, status: 'valid', action: 'create', existing_id: null, issues: [] });
  });

  it('missing document, salary and name are errors; excluded rows get no entry', async () => {
    const out = await withContext(() =>
      build().validateRows(
        [
          staging(1, { first_name: '', document_number: '', base_salary: '' }),
          staging(2, employeeRow(), { status: 'excluded' }),
        ],
        { table_id: '1' },
      ),
    );
    expect(out).toHaveLength(1);
    expect(out[0].status).toBe('error');
    expect(out[0].issues.map((i) => [i.field, i.code])).toEqual(
      expect.arrayContaining([
        ['document_number', 'required'],
        ['first_name', 'required'],
        ['base_salary', 'required'],
      ]),
    );
  });

  it('QUI-1471 · sin acceso al sistema, el correo y el teléfono avisan que no se guardan; con acceso, no', async () => {
    const contact = { email: 'ana@tienda.co', phone: '3001112233' };
    const [without, withAccess] = await withContext(() =>
      build().validateRows([staging(1, employeeRow(contact)), staging(2, employeeRow({ ...contact, document_number: '2', is_user: true }))], { table_id: '1', movement: 'create' }),
    );
    expect(without.status).toBe('warning');
    expect(without.issues.map((i) => [i.field, i.code, i.severity])).toEqual([['email', 'contact_not_saved', 'warning'], ['phone', 'contact_not_saved', 'warning']]);
    expect(withAccess.issues).toEqual([]);
  });

  it('QUI-1471 · sin fecha de ingreso se usa el día de la tienda, no el de UTC', async () => {
    // 9 p. m. of December 31st in Colombia.
    jest.useFakeTimers({ now: new Date('2027-01-01T02:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    try {
      const upload = jest.fn(async () => ({ results: [{ status: 'success', action: 'created', employee: { id: 1 } }] }));
      const target = new EmployeesImportTarget({ withoutScope: () => rawDouble() } as never, { uploadEmployees: upload } as never);
      const parsed = (target as unknown as { today(id: number): Promise<string> }).today(7);
      expect(await parsed).toBe('2026-12-31');
    } finally {
      jest.useRealTimers();
    }
  });

  it('access to the system requires an email', async () => {
    const [v] = await withContext(() =>
      build().validateRows([staging(1, employeeRow({ is_user: 'Sí' }))], { table_id: '1' }),
    );
    expect(v.issues).toEqual([
      expect.objectContaining({ field: 'email', code: 'required', severity: 'error' }),
    ]);
  });

  it('a name without last name is saved with «-» and warned, never silently invented', async () => {
    const out = await withContext(() =>
      build().validateRows(
        [
          staging(1, employeeRow({ last_name: '' })),
          staging(2, employeeRow({ first_name: '', last_name: '', full_name: 'Ana', document_number: '1021' })),
          staging(3, employeeRow({ first_name: '', last_name: '', full_name: 'Ana María Pérez Gómez', document_number: '1022' })),
        ],
        { table_id: '1' },
      ),
    );
    expect(out.map((v) => v.status)).toEqual(['warning', 'warning', 'valid']);
    for (const v of out.slice(0, 2)) {
      expect(v.issues).toEqual([
        expect.objectContaining({ field: 'last_name', code: 'defaulted', severity: 'warning' }),
      ]);
    }
  });

  it('the same document twice in the file marks both rows', async () => {
    const out = await withContext(() =>
      build().validateRows(
        [staging(1, employeeRow()), staging(2, employeeRow({ document_type: 'Cédula de ciudadanía' }))],
        { table_id: '1' },
      ),
    );
    expect(out.map((v) => v.status)).toEqual(['error', 'error']);
    expect(out[0].issues[0]).toMatchObject({ code: 'duplicate_in_file' });
  });

  it('salary below the minimum wage is a warning, except fees and apprentices', async () => {
    const out = await withContext(() =>
      build().validateRows(
        [
          staging(1, employeeRow({ base_salary: '900.000' })),
          staging(2, employeeRow({ document_number: '2', base_salary: 900000, contract_type: 'Prestación de servicios' })),
        ],
        { table_id: '1' },
      ),
    );
    expect(out[0]).toMatchObject({ status: 'warning', action: 'create' });
    expect(out[0].issues[0]).toMatchObject({ code: 'below_minimum_wage', severity: 'warning' });
    expect(out[1]).toMatchObject({ status: 'valid', issues: [] });
  });

  it('unknown contract or frequency labels are errors (the writer would silently default them)', async () => {
    const [v] = await withContext(() =>
      build().validateRows(
        [staging(1, employeeRow({ contract_type: 'por días', payment_frequency: 'diaria' }))],
        { table_id: '1' },
      ),
    );
    expect(v.issues.map((i) => i.field)).toEqual(['contract_type', 'payment_frequency']);
  });

  it('QUI-1471 · «Obra o labor» es un tipo de contrato, escrito de cualquier forma', async () => {
    for (const contract_type of ['Obra o labor', 'obra labor', 'Contrato por obra o labor', 'obra_labor']) {
      const [v] = await withContext(() => build().validateRows([staging(1, employeeRow({ contract_type }))], { table_id: '1' }));
      expect([contract_type, v.issues]).toEqual([contract_type, []]);
    }
  });

  it('QUI-1471 · el empleado que dejó inactivo un «deshacer» vuelve con la siguiente carga, también en «crear»', async () => {
    const existing = [{
      id: 44, document_type: 'CC', document_number: '1020', first_name: 'Ana', last_name: 'Pérez',
      hire_date: new Date('2025-01-01'), contract_type: 'obra_labor', base_salary: new Prisma.Decimal('1800000'),
      payment_frequency: 'monthly', arl_risk_level: 1, in_store: true, inactive_in_store: true, undone: true,
    }];
    for (const movement of ['create', 'update'] as const) {
      const [row] = await withContext(() => build(existing).validateRows([staging(1, employeeRow())], { table_id: '1', movement }));
      expect(row).toMatchObject({ status: 'warning', action: 'update', existing_id: 44 });
      expect(row.issues.map((i) => i.code)).toEqual(['will_reactivate']);
    }
  });

  it('existing employee of the store: update (and «create» refuses it)', async () => {
    const existing = [{
      id: 44, document_type: 'CC', document_number: '1020', first_name: 'Ana', last_name: 'Pérez',
      hire_date: new Date('2025-01-01'), contract_type: 'fixed_term', base_salary: new Prisma.Decimal('1500000'),
      payment_frequency: 'biweekly', arl_risk_level: 3, in_store: true,
    }];
    const [asUpdate] = await withContext(() =>
      build(existing).validateRows([staging(1, { document_number: '1020', position: 'Cajera' })], { table_id: '1', movement: 'update' }),
    );
    expect(asUpdate).toMatchObject({ status: 'valid', action: 'update', existing_id: 44 });
    const [asCreate] = await withContext(() =>
      build(existing).validateRows([staging(1, employeeRow())], { table_id: '1', movement: 'create' }),
    );
    expect(asCreate.issues[0]).toMatchObject({ code: 'exists_in_store', severity: 'error' });
  });

  it('an employee kept with points is the one of the file; of two alike, the one written the same', async () => {
    const saved = (id: number, document_number: string) => ({
      id, document_type: 'CC', document_number, first_name: 'Ana', last_name: 'Pérez',
      hire_date: new Date('2025-01-01'), contract_type: 'fixed_term', base_salary: new Prisma.Decimal('1500000'),
      payment_frequency: 'biweekly', arl_risk_level: 3, in_store: true,
    });
    const validate = (employees: object[], movement: 'create' | 'update') =>
      withContext(() => build(employees as Record<string, unknown>[]).validateRows([staging(1, employeeRow({ document_number: '1234567' }))], { table_id: '1', movement }));
    const [created] = await validate([saved(44, '1.234.567')], 'create');
    expect(created.issues[0]).toMatchObject({ code: 'exists_in_store', severity: 'error' });
    expect((await validate([saved(44, '1.234.567')], 'update'))[0]).toMatchObject({ action: 'update', existing_id: 44 });
    expect((await validate([saved(44, '1.234.567'), saved(45, '1234567')], 'update'))[0]).toMatchObject({ existing_id: 45 });
  });

  it('an inactive employee of the store (e.g. after an undo) is warned: the load updates it but does not reactivate it', async () => {
    const existing = [{
      id: 44, document_type: 'CC', document_number: '1020', first_name: 'Ana', last_name: 'Pérez',
      hire_date: new Date('2025-01-01'), contract_type: 'fixed_term', base_salary: new Prisma.Decimal('1500000'),
      payment_frequency: 'biweekly', arl_risk_level: 3, in_store: true, inactive_in_store: true,
    }];
    const [row] = await withContext(() =>
      build(existing).validateRows([staging(1, { document_number: '1020', position: 'Cajera' })], { table_id: '1', movement: 'update' }),
    );
    expect(row).toMatchObject({ status: 'warning', action: 'update', existing_id: 44 });
    expect(row.issues).toEqual([
      expect.objectContaining({ code: 'inactive_in_store', field: 'document_number', severity: 'warning' }),
    ]);
    expect(row.issues[0].message).toMatch(/inactivo/);
  });

  it('employee of another store of the organization is an error; update without employee too', async () => {
    const [other] = await withContext(() =>
      build([{ id: 45, document_type: 'CC', document_number: '1020', in_store: false, hire_date: new Date() }])
        .validateRows([staging(1, employeeRow())], { table_id: '1' }),
    );
    expect(other.issues[0]).toMatchObject({ code: 'other_store' });
    const [missing] = await withContext(() =>
      build().validateRows([staging(1, employeeRow())], { table_id: '1', movement: 'update' }),
    );
    expect(missing.issues[0]).toMatchObject({ code: 'not_found_for_update' });
  });

  it('fails closed without a store in the request context', async () => {
    await expect(build().validateRows([staging(1, employeeRow())], { table_id: '1' })).rejects.toThrow(
      /request context/,
    );
  });
});

describe('EmployeesImportTarget · applyPage (writer double)', () => {
  // Nobody of the file had an account before.
  const ctx = (tx: unknown = { ...rawDouble(), users: { findMany: jest.fn().mockResolvedValue([]) } }): ApplyCtx => ({
    tx: tx as never,
    snapshot: {
      run_id: 1, public_id: 'p', store_id: 7, organization_id: 3, user_id: 11,
      roles: [], permissions: [], request_id: 'r',
    },
    run_public_id: '00000000-0000-0000-0000-000000000001',
  });

  // §11: the item receipt keeps the user and its email, never the password.
  const receipt: ImportProvisioningReceipt & { user_email: string | null } = {
    employee_id: 321, user_id: 900, user_email: 'ana@tienda.co', user_created: true, store_user_created: true, role_ids_added: [41],
  };

  it("always writes with provisioning 'invite' and the receipt, and maps the outcomes", async () => {
    const uploadEmployees = jest.fn().mockResolvedValue({
      results: [
        { status: 'success', action: 'created', employee: { id: 321 }, receipt, invitation_requested: true },
        { status: 'success', action: 'created', employee: { id: 322 }, receipt: { ...receipt, employee_id: 322, user_id: null, user_email: null, user_created: false, store_user_created: false, role_ids_added: [] } },
        { status: 'error', employee: null, message: 'Ya existe un usuario con ese correo electronico en la organizacion.' },
      ],
    });
    const target = new EmployeesImportTarget({} as never, { uploadEmployees } as never);
    const rows = [
      staging(1, employeeRow({ is_user: true, email: 'Ana@Tienda.co' })),
      staging(2, employeeRow({ document_number: '2' })),
      staging(3, employeeRow({ document_number: '3' })),
      staging(4, employeeRow({ document_number: '4' }), { action: 'skip' }),
    ];

    const out = await withContext(() => target.applyPage(rows, ctx()));

    expect(uploadEmployees).toHaveBeenCalledTimes(1);
    const [payload, user, options] = uploadEmployees.mock.calls[0];
    expect(options).toEqual({ provisioning: 'invite', receipt: true });
    expect(user).toEqual({ id: 11, store_id: 7, organization_id: 3 });
    expect(payload.employees[0]).toMatchObject({
      first_name: 'Ana', last_name: 'Pérez', document_type: 'CC', document_number: '1020',
      hire_date: '2026-01-02', contract_type: 'indefinite', base_salary: 1800000,
      payment_frequency: 'monthly', is_user: true, email: 'ana@tienda.co',
    });
    expect(out).toEqual([
      { row_id: 1n, status: 'created', entity_id: 321, receipt: { ...receipt, invitation_requested: true }, effects: [{ kind: 'user_provisioning', ref_table: 'users', ref_id: 900 }] },
      { row_id: 2n, status: 'created', entity_id: 322, receipt: expect.objectContaining({ user_id: null, user_email: null }), effects: [] },
      { row_id: 3n, status: 'error', error: { code: 'writer_rejected', message: 'Ya existe un usuario con ese correo electronico en la organizacion.' } },
      { row_id: 4n, status: 'skipped' },
    ]);
    // Never a password in what the runner stores.
    expect(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/password/i);
  });

  it('a new access whose reset email could not be requested keeps invitation_requested=false in its receipt', async () => {
    const uploadEmployees = jest.fn().mockResolvedValue({
      results: [{ status: 'success', action: 'created', employee: { id: 321 }, receipt, invitation_requested: false }],
    });
    const target = new EmployeesImportTarget({} as never, { uploadEmployees } as never);

    const [out] = await withContext(() =>
      target.applyPage([staging(1, employeeRow({ is_user: true, email: 'ana@tienda.co' }))], ctx()),
    );

    expect(out).toMatchObject({ status: 'created', receipt: { ...receipt, invitation_requested: false } });
  });

  it('a failed row whose access could not be withdrawn says so; a withdrawn one is a plain error', async () => {
    const uploadEmployees = jest.fn().mockResolvedValue({
      results: [
        { status: 'error', employee: null, message: 'Boom', access_withdrawn: false },
        { status: 'error', employee: null, message: 'Boom', access_withdrawn: true },
      ],
    });
    const target = new EmployeesImportTarget({} as never, { uploadEmployees } as never);

    const out = await withContext(() =>
      target.applyPage(
        [
          staging(1, employeeRow({ is_user: true, email: 'ana@tienda.co' })),
          staging(2, employeeRow({ document_number: '2', is_user: true, email: 'luis@tienda.co' })),
        ],
        ctx(),
      ),
    );

    expect(out[0]).toEqual({
      row_id: 1n,
      status: 'error',
      error: {
        code: 'access_not_withdrawn',
        message: 'Boom. Además no se pudo retirar el acceso que alcanzó a crearse: revisa el usuario de esta persona en Usuarios',
      },
    });
    expect(out[1]).toEqual({ row_id: 2n, status: 'error', error: { code: 'writer_rejected', message: 'Boom' } });
  });

  it('an update keeps the current values the row leaves empty (no writer default overwrites them)', async () => {
    const uploadEmployees = jest.fn().mockResolvedValue({
      results: [{ status: 'success', action: 'updated', employee: { id: 44 } }],
    });
    const tx = rawDouble([{
      id: 44, document_type: 'CC', document_number: '1020', first_name: 'Ana', last_name: 'Pérez',
      hire_date: new Date('2025-01-01T00:00:00Z'), contract_type: 'fixed_term', base_salary: new Prisma.Decimal('1500000'),
      payment_frequency: 'biweekly', arl_risk_level: 3, in_store: true,
    }]);
    const target = new EmployeesImportTarget({} as never, { uploadEmployees } as never);

    const out = await withContext(() =>
      target.applyPage([staging(1, { document_number: '1020', position: 'Cajera' }, { action: 'update', existing_id: 44 })], ctx(tx)),
    );

    expect(uploadEmployees.mock.calls[0][0].employees[0]).toMatchObject({
      first_name: 'Ana', last_name: 'Pérez', hire_date: '2025-01-01', contract_type: 'fixed_term',
      base_salary: 1500000, payment_frequency: 'biweekly', arl_risk_level: 3, position: 'Cajera',
    });
    expect(out).toEqual([{ row_id: 1n, status: 'updated', entity_id: 44 }]);
  });

  it('a creation whose employee appeared since the preview fails instead of overwriting it', async () => {
    const uploadEmployees = jest.fn();
    const tx = rawDouble([{ id: 44, document_type: 'CC', document_number: '1020', in_store: true, hire_date: new Date() }]);
    const target = new EmployeesImportTarget({} as never, { uploadEmployees } as never);

    const out = await withContext(() => target.applyPage([staging(1, employeeRow())], ctx(tx)));

    expect(uploadEmployees).not.toHaveBeenCalled();
    expect(out[0]).toMatchObject({ status: 'error', error: { code: 'changed_since_preview' } });
  });

  it('a whole-batch writer failure fails every row of the chunk', async () => {
    const uploadEmployees = jest.fn().mockRejectedValue(new Error('Batch size exceeds max'));
    const target = new EmployeesImportTarget({} as never, { uploadEmployees } as never);
    const out = await withContext(() =>
      target.applyPage([staging(1, employeeRow()), staging(2, employeeRow({ document_number: '2' }))], ctx()),
    );
    expect(out.map((r) => r.status)).toEqual(['error', 'error']);
  });

  it("refuses to write when the request context is not the run's store", async () => {
    const uploadEmployees = jest.fn();
    const target = new EmployeesImportTarget({} as never, { uploadEmployees } as never);
    await expect(
      withContext(() => target.applyPage([staging(1, employeeRow())], ctx()), { store_id: 8, organization_id: 3 }),
    ).rejects.toThrow(/not the run store/);
    expect(uploadEmployees).not.toHaveBeenCalled();
  });
});

// ─── Postgres (two-store harness) ────────────────────────────────────────────

interface Access {
  employee_id: number;
  user_id: number;
  role_id: number;
}

describeTwoStores('EmployeesImportTarget · undo over Postgres', () => {
  afterAll(() => closeTwoStoreHarness());

  let seq = 0;
  const target = new EmployeesImportTarget({} as never, {} as never);

  const one = async <T>(h: TwoStoreHarness, sql: Prisma.Sql) =>
    (await h.tx.$queryRaw<T[]>(sql))[0];

  const role = (h: TwoStoreHarness) =>
    h.insert('roles', { name: `employee_${process.pid}_${++seq}`, is_system_role: true }) as Promise<number>;

  const user = (h: TwoStoreHarness, store: HarnessStore, values: Record<string, unknown> = {}) =>
    h.insert('users', {
      organization_id: store.organization_id,
      username: `emp_${process.pid}_${++seq}`,
      email: `emp_${process.pid}_${seq}@harness.test`,
      first_name: 'Ana',
      last_name: 'Pérez',
      password: 'hash-de-prueba',
      state: 'pending_verification',
      ...values,
    } as never) as Promise<number>;

  const employee = async (h: TwoStoreHarness, store: HarnessStore, userId: number | null) => {
    const id = (await h.insert('employees', {
      organization_id: store.organization_id,
      user_id: userId,
      employee_code: `E${process.pid}${++seq}`,
      first_name: 'Ana',
      last_name: 'Pérez',
      document_type: 'CC',
      document_number: `D${process.pid}${seq}`,
      hire_date: new Date('2026-01-02T00:00:00Z'),
      contract_type: 'indefinite',
      base_salary: '1800000',
      status: 'active',
    })) as number;
    await h.insert('employee_stores', { employee_id: id, store_id: store.store_id, is_primary: true });
    return id;
  };

  it('an employee kept with points is found by the review and by the writer, never the one of another organization', async () => {
    await withTwoStores(async (h) => {
      const number = `${1_000_000_000 + (process.pid % 1_000_000)}`;
      const dotted = number.replace(/\B(?=(\d{3})+$)/g, '.');
      const id = await employee(h, h.a, null);
      await h.tx.$executeRaw(Prisma.sql`UPDATE employees SET document_number = ${dotted} WHERE id = ${id}`);
      const prisma = { withoutScope: () => h.tx };
      const review = (store: HarnessStore) =>
        withContext(
          () => new EmployeesImportTarget(prisma as never, {} as never, async () => 1).validateRows([staging(1, employeeRow({ document_number: number }))], { table_id: 'x', movement: 'update' }),
          { ...CONTEXT, store_id: store.store_id, organization_id: store.organization_id },
        );
      expect((await review(h.a))[0]).toMatchObject({ action: 'update', existing_id: id });
      expect((await review(h.b))[0].issues[0]).toMatchObject({ code: 'not_found_for_update' });

      const writer = new (EmployeesBulkService as unknown as new (prisma: unknown) => EmployeesBulkService)(prisma);
      const saved = (store: HarnessStore, type: string) =>
        (writer as unknown as { savedDocumentNumber(org: number, type: string, number: string): Promise<string | null> }).savedDocumentNumber(store.organization_id, type, number);
      expect([await saved(h.a, 'CC'), await saved(h.a, 'CE'), await saved(h.b, 'CC')]).toEqual([dotted, null, null]);
    });
  });

  const item = async (
    h: TwoStoreHarness,
    run: HarnessRun,
    values: { entity_id: number; action: 'provisioned' | 'updated'; receipt?: ImportProvisioningReceipt & { defaults_changed?: unknown }; before?: object; after?: object; after_hash?: string; applied_at?: Date },
  ): Promise<ImportRunItem> => {
    const appliedAt = values.applied_at ?? new Date(Date.now() - HOUR);
    const rowRef = `r${++seq}`;
    const id = (await h.insert('import_run_items', {
      run_id: run.id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      table_id: run.table_id,
      row_ref: rowRef,
      entity: 'employees',
      entity_id: values.entity_id,
      action: values.action,
      movement: values.action === 'updated' ? 'update' : 'create',
      undo_mode: 'best_effort',
      applied_at: appliedAt,
      receipt: (values.receipt ?? null) as never,
      before: (values.before ?? null) as never,
      after: (values.after ?? null) as never,
      after_hash: values.after_hash ?? null,
    })) as number;
    return {
      id,
      run_id: run.id,
      store_id: run.store_id,
      table_id: String(run.table_id),
      row_ref: rowRef,
      entity: 'employees',
      entity_id: values.entity_id,
      action: values.action,
      movement: values.action === 'updated' ? 'update' : 'create',
      group_key: null,
      undo_mode: 'best_effort',
      normalized_row: null,
      before: (values.before ?? null) as Record<string, unknown> | null,
      after: (values.after ?? null) as Record<string, unknown> | null,
      after_hash: values.after_hash ?? null,
      receipt: values.receipt ?? null,
      applied_at: appliedAt.toISOString(),
      revert_status: 'pending',
      revert_reason: null,
      revert_message: null,
      revert_ref: null,
      revert_id: null,
      reverted_at: null,
    };
  };

  /** A user the run CREATED, with the store membership and role it got. */
  const createdAccess = async (h: TwoStoreHarness): Promise<Access> => {
    const roleId = await role(h);
    const userId = await user(h, h.a);
    await h.insert('store_users', { store_id: h.a.store_id, user_id: userId });
    await h.insert('user_roles', { user_id: userId, role_id: roleId, store_id: h.a.store_id });
    await h.insert('password_reset_tokens', {
      user_id: userId, token: `tok_${process.pid}_${++seq}`, expires_at: new Date(Date.now() + HOUR), used: false,
    });
    return { employee_id: await employee(h, h.a, userId), user_id: userId, role_id: roleId };
  };

  const ctx = (h: TwoStoreHarness) => ({ tx: h.tx, revert_public_id: 'rev', now: new Date() });

  const state = async (h: TwoStoreHarness, access: Access) => ({
    employee: (await one<{ status: string }>(h, Prisma.sql`SELECT status::text AS status FROM employees WHERE id = ${access.employee_id}`)).status,
    link: (await one<{ status: string }>(h, Prisma.sql`SELECT status::text AS status FROM employee_stores WHERE employee_id = ${access.employee_id} AND store_id = ${h.a.store_id}`)).status,
    user: (await one<{ state: string }>(h, Prisma.sql`SELECT state::text AS state FROM users WHERE id = ${access.user_id}`)).state,
    store_users: Number((await one<{ n: bigint }>(h, Prisma.sql`SELECT count(*) AS n FROM store_users WHERE user_id = ${access.user_id}`)).n),
    roles: (await h.tx.$queryRaw<{ role_id: number; store_id: number | null }[]>(Prisma.sql`SELECT role_id, store_id FROM user_roles WHERE user_id = ${access.user_id} ORDER BY id`)),
    open_tokens: Number((await one<{ n: bigint }>(h, Prisma.sql`SELECT count(*) AS n FROM password_reset_tokens WHERE user_id = ${access.user_id} AND used = false`)).n),
  });

  it('revert withdraws the access the import created: employee, user, store membership, role and reset link', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });

      expect(await target.laterActivity([it], ctx(h))).toEqual([]);
      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome).toMatchObject({ item_id: it.id, status: 'reverted' });
      expect(await state(h, access)).toEqual({
        employee: 'inactive', link: 'inactive', user: 'inactive', store_users: 0, roles: [], open_tokens: 0,
      });
    });
  });

  it('a user that already existed with access keeps everything (never degraded)', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const roleId = await role(h);
      const userId = await user(h, h.a, { state: 'active', password: 'su-hash-de-siempre' });
      await h.insert('store_users', { store_id: h.a.store_id, user_id: userId });
      await h.insert('user_roles', { user_id: userId, role_id: roleId, store_id: h.a.store_id });
      const employeeId = await employee(h, h.a, userId);
      const access = { employee_id: employeeId, user_id: userId, role_id: roleId };
      const it = await item(h, run, {
        entity_id: employeeId,
        action: 'provisioned',
        receipt: { employee_id: employeeId, user_id: userId, user_created: false, store_user_created: false, role_ids_added: [] },
      });

      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome.status).toBe('reverted');
      expect(await state(h, access)).toEqual({
        employee: 'inactive', link: 'inactive', user: 'active', store_users: 1,
        roles: [{ role_id: roleId, store_id: h.a.store_id }], open_tokens: 0,
      });
      const password = await one<{ password: string }>(h, Prisma.sql`SELECT password FROM users WHERE id = ${userId}`);
      expect(password.password).toBe('su-hash-de-siempre');
    });
  });

  it('an existing user linked by the run loses only what the run added (store A), not its role in store C', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const previousRole = await role(h);
      const addedRole = await role(h);
      const userId = await user(h, h.a, { state: 'active' });
      await h.insert('store_users', { store_id: h.c.store_id, user_id: userId });
      await h.insert('user_roles', { user_id: userId, role_id: previousRole, store_id: h.c.store_id });
      // What the run added in store A.
      await h.insert('store_users', { store_id: h.a.store_id, user_id: userId });
      await h.insert('user_roles', { user_id: userId, role_id: addedRole, store_id: h.a.store_id });
      const employeeId = await employee(h, h.a, userId);
      const it = await item(h, run, {
        entity_id: employeeId,
        action: 'provisioned',
        receipt: { employee_id: employeeId, user_id: userId, user_created: false, store_user_created: true, role_ids_added: [addedRole] },
      });

      await target.revert([it], [], ctx(h));

      const s = await state(h, { employee_id: employeeId, user_id: userId, role_id: addedRole });
      expect(s.user).toBe('active');
      expect(s.store_users).toBe(1);
      expect(s.roles).toEqual([{ role_id: previousRole, store_id: h.c.store_id }]);
      const inC = await one<{ n: bigint }>(h, Prisma.sql`SELECT count(*) AS n FROM store_users WHERE user_id = ${userId} AND store_id = ${h.c.store_id}`);
      expect(Number(inC.n)).toBe(1);
    });
  });

  /** An existing user of store C that the run linked in store A, overwriting its start store and app type. */
  const linkedWithDefaults = async (h: TwoStoreHarness) => {
    const run = await h.createRun(h.a);
    const addedRole = await role(h);
    // As the run left it: start store A and STORE_ADMIN (it was C and STORE_ECOMMERCE).
    const userId = await user(h, h.a, { state: 'active', main_store_id: h.a.store_id });
    await h.insert('user_settings', { user_id: userId, app_type: 'STORE_ADMIN' });
    await h.insert('store_users', { store_id: h.c.store_id, user_id: userId });
    await h.insert('store_users', { store_id: h.a.store_id, user_id: userId });
    await h.insert('user_roles', { user_id: userId, role_id: addedRole, store_id: h.a.store_id });
    const employeeId = await employee(h, h.a, userId);
    const receipt = {
      employee_id: employeeId, user_id: userId, user_created: false, store_user_created: true, role_ids_added: [addedRole],
      defaults_changed: {
        main_store_id: { before: h.c.store_id, after: h.a.store_id },
        app_type: { before: 'STORE_ECOMMERCE', after: 'STORE_ADMIN' },
      },
    };
    return { run, userId, employeeId, receipt };
  };

  const defaultsOf = async (h: TwoStoreHarness, userId: number) =>
    one<{ main_store_id: number | null; app_type: string }>(h, Prisma.sql`
      SELECT u.main_store_id, s.app_type::text AS app_type
      FROM users u JOIN user_settings s ON s.user_id = u.id WHERE u.id = ${userId}`);

  it('an existing user linked by the run gets back its start store and app type', async () => {
    await withTwoStores(async (h) => {
      const { run, userId, employeeId, receipt } = await linkedWithDefaults(h);
      const it = await item(h, run, { entity_id: employeeId, action: 'provisioned', receipt });

      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome.status).toBe('reverted');
      expect(await defaultsOf(h, userId)).toEqual({ main_store_id: h.c.store_id, app_type: 'STORE_ECOMMERCE' });
      const user = await one<{ state: string }>(h, Prisma.sql`SELECT state::text AS state FROM users WHERE id = ${userId}`);
      expect(user.state).toBe('active');
    });
  });

  it('a start store or app type changed after the import is not overwritten by the undo', async () => {
    await withTwoStores(async (h) => {
      const { run, userId, employeeId, receipt } = await linkedWithDefaults(h);
      const it = await item(h, run, { entity_id: employeeId, action: 'provisioned', receipt });
      // Someone changed both after the import.
      await h.tx.$executeRaw(Prisma.sql`UPDATE users SET main_store_id = NULL WHERE id = ${userId}`);
      await h.tx.$executeRaw(Prisma.sql`UPDATE user_settings SET app_type = 'ORG_ADMIN' WHERE user_id = ${userId}`);

      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome.status).toBe('reverted');
      expect(await defaultsOf(h, userId)).toEqual({ main_store_id: null, app_type: 'ORG_ADMIN' });
    });
  });

  it('a malformed restore block in the receipt fails closed and touches nothing', async () => {
    await withTwoStores(async (h) => {
      const { run, userId, employeeId, receipt } = await linkedWithDefaults(h);
      const it = await item(h, run, {
        entity_id: employeeId,
        action: 'provisioned',
        receipt: { ...receipt, defaults_changed: { app_type: { before: 'NOT_AN_APP', after: 'STORE_ADMIN' } } },
      });

      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome.status).toBe('failed');
      expect(await defaultsOf(h, userId)).toEqual({ main_store_id: h.a.store_id, app_type: 'STORE_ADMIN' });
      const link = await one<{ n: bigint }>(h, Prisma.sql`SELECT count(*) AS n FROM store_users WHERE user_id = ${userId} AND store_id = ${h.a.store_id}`);
      expect(Number(link.n)).toBe(1);
    });
  });

  it('a store membership given after the import to the user the run created blocks (used_downstream) and revert touches nothing', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });
      // An admin gave the new user access to store C after the import.
      const later = (await h.insert('store_users', { store_id: h.c.store_id, user_id: access.user_id })) as number;

      expect(await target.laterActivity([it], ctx(h))).toEqual([
        { item_id: it.id, reason: 'used_downstream', ref: { ref_table: 'store_users', ref_id: later } },
      ]);
      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome).toMatchObject({ status: 'blocked', reason: 'used_downstream' });
      expect(await state(h, access)).toEqual({
        employee: 'active', link: 'active', user: 'pending_verification', store_users: 2,
        roles: [{ role_id: access.role_id, store_id: h.a.store_id }], open_tokens: 1,
      });
    });
  });

  it('a role given after the import to the user the run created (even in the run store) blocks (used_downstream)', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });
      const cashier = await role(h);
      const later = (await h.insert('user_roles', { user_id: access.user_id, role_id: cashier, store_id: h.a.store_id })) as number;

      expect(await target.laterActivity([it], ctx(h))).toEqual([
        { item_id: it.id, reason: 'used_downstream', ref: { ref_table: 'user_roles', ref_id: later } },
      ]);
      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome).toMatchObject({ status: 'blocked', reason: 'used_downstream' });
      expect((await state(h, access)).user).toBe('pending_verification');
    });
  });

  it('a payroll settled after the import blocks (payroll_settled) and revert leaves the access as it is', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });
      const entity = (await h.insert('accounting_entities', {
        organization_id: h.a.organization_id, name: 'E', scope: 'STORE',
      })) as number;
      const payrollRun = (await h.insert('payroll_runs', {
        organization_id: h.a.organization_id, store_id: h.a.store_id, accounting_entity_id: entity,
        payroll_number: `N-${process.pid}-${++seq}`, status: 'paid', created_at: new Date(),
      })) as number;
      await h.insert('payroll_items', { payroll_run_id: payrollRun, employee_id: access.employee_id, accounting_entity_id: entity, created_at: new Date() });

      expect(await target.laterActivity([it], ctx(h))).toEqual([
        { item_id: it.id, reason: 'payroll_settled', ref: { ref_table: 'payroll_runs', ref_id: payrollRun } },
      ]);
      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome).toMatchObject({ status: 'blocked', reason: 'payroll_settled' });
      expect(await state(h, access)).toEqual({
        employee: 'active', link: 'active', user: 'pending_verification', store_users: 1,
        roles: [{ role_id: access.role_id, store_id: h.a.store_id }], open_tokens: 1,
      });
    });
  });

  it('a login after the import blocks (user_logged_in_after_import) and revert leaves the access as it is', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      await h.tx.$executeRaw(Prisma.sql`UPDATE users SET last_login = now() WHERE id = ${access.user_id}`);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });

      expect(await target.laterActivity([it], ctx(h))).toEqual([
        { item_id: it.id, reason: 'user_logged_in_after_import', ref: { ref_table: 'users', ref_id: access.user_id } },
      ]);
      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome).toMatchObject({ status: 'blocked', reason: 'user_logged_in_after_import' });
      expect((await state(h, access)).user).toBe('pending_verification');
      expect((await state(h, access)).store_users).toBe(1);
    });
  });

  // The probe (u3-01) reads a reset link requested AFTER `applied_at` and used
  // as a first login. The invitation link itself is issued by the writer,
  // before the runner records the item (`best_effort`), so using it without
  // ever signing in does not block: undo deactivates that account (the next
  // test pins it). A sign-in is caught by `last_login` (test above).
  it('a reset link requested after the import and used counts as the first login', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      await h.tx.$executeRaw(Prisma.sql`UPDATE password_reset_tokens SET used = true, created_at = now() WHERE user_id = ${access.user_id}`);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });

      const [signal] = await target.laterActivity([it], ctx(h));
      expect(signal).toMatchObject({ reason: 'user_logged_in_after_import' });
    });
  });

  it('the invitation link (issued before the item was recorded) used without signing in does not block; undo deactivates the account', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      await h.tx.$executeRaw(Prisma.sql`UPDATE password_reset_tokens SET used = true, created_at = now() - interval '2 hours' WHERE user_id = ${access.user_id}`);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });

      expect(await target.laterActivity([it], ctx(h))).toEqual([]);
      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome).toMatchObject({ status: 'reverted' });
      expect((await state(h, access)).user).toBe('inactive');
    });
  });

  it('a payroll novelty of the employee blocks as used_downstream', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      const novelty = (await h.insert('payroll_novelties', {
        organization_id: h.a.organization_id, store_id: h.a.store_id, employee_id: access.employee_id,
      })) as number;
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });

      expect(await target.laterActivity([it], ctx(h))).toEqual([
        { item_id: it.id, reason: 'used_downstream', ref: { ref_table: 'payroll_novelties', ref_id: novelty } },
      ]);
      expect((await target.revert([it], [], ctx(h)))[0].status).toBe('blocked');
      expect((await state(h, access)).employee).toBe('active');
    });
  });

  it('a «created» item with a receipt is probed and undone like «provisioned»', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      await h.tx.$executeRaw(Prisma.sql`UPDATE users SET last_login = now() WHERE id = ${access.user_id}`);
      const provisioned = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });
      const asCreated = { ...provisioned, action: 'created' as const };
      expect(await target.laterActivity([asCreated], ctx(h))).toEqual([
        expect.objectContaining({ reason: 'user_logged_in_after_import' }),
      ]);
    });
  });

  it('QUI-1471 · deshecho, vuelto a cargar y deshecho otra vez: inactivo, activo e inactivo', async () => {
    await withTwoStores(async (h) => {
      const number = `${2_000_000_000 + (process.pid % 1_000_000)}`;
      const id = await employee(h, h.a, null);
      await h.tx.$executeRaw(Prisma.sql`UPDATE employees SET document_number = ${number}, status = 'inactive' WHERE id = ${id}`);
      await h.tx.$executeRaw(Prisma.sql`UPDATE employee_stores SET status = 'inactive' WHERE employee_id = ${id}`);
      const first = await item(h, await h.createRun(h.a), { entity_id: id, action: 'provisioned' });
      const writes = { uploadEmployees: jest.fn(async () => ({ results: [{ status: 'success', action: 'updated', employee: { id } }] })) };
      const again = new EmployeesImportTarget({ withoutScope: () => h.tx } as never, writes as never, async () => 1);
      const inA = <T>(fn: () => Promise<T>) => withContext(fn, { ...CONTEXT, store_id: h.a.store_id, organization_id: h.a.organization_id });
      const review = () => inA(() => again.validateRows([staging(1, employeeRow({ document_number: number }))], { table_id: 'x', movement: 'create' }));
      const state = () => one<{ e: string; s: string }>(h, Prisma.sql`SELECT e.status::text AS e, s.status::text AS s FROM employees e JOIN employee_stores s ON s.employee_id = e.id WHERE e.id = ${id}`);
      // Inactivo por otra razón: no lo revive una carga.
      expect((await review())[0].issues[0]).toMatchObject({ code: 'exists_in_store' });
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_items SET revert_status = 'reverted' WHERE id = ${first.id}`);
      expect((await review())[0]).toMatchObject({ action: 'update', existing_id: id, status: 'warning' });

      const run = await h.createRun(h.a);
      const applyCtx = {
        tx: h.tx,
        snapshot: { run_id: run.id, public_id: run.public_id, store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id, roles: [], permissions: [], request_id: 'x' },
        run_public_id: run.public_id,
      } as ApplyCtx;
      const [result] = await inA(() => again.applyPage([staging(1, employeeRow({ document_number: number }), { action: 'update', existing_id: id })], applyCtx));
      expect(await state()).toEqual({ e: 'active', s: 'active' });
      const [written] = (result as unknown as { items: { before: object; after: object; after_hash: string }[] }).items;
      expect([written.before, written.after]).toEqual([expect.objectContaining({ status: 'inactive' }), expect.objectContaining({ status: 'active' })]);

      const back = await item(h, run, { entity_id: id, action: 'updated', before: written.before, after: written.after, after_hash: written.after_hash });
      expect(await again.laterActivity([back], ctx(h))).toEqual([]);
      expect((await again.revert([back], [], ctx(h)))[0].status).toBe('reverted');
      expect(await state()).toEqual({ e: 'inactive', s: 'inactive' });
    });
  });

  it('QUI-1471 · no se deshace el empleado que alguien corrigió o retiró después de importarlo', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const applyCtx = { tx: h.tx, snapshot: { run_id: run.id, store_id: h.a.store_id, organization_id: h.a.organization_id }, run_public_id: run.public_id } as unknown as ApplyCtx;
      const created = async () => {
        const id = await employee(h, h.a, null);
        const fields = ['base_salary'];
        const after = (await target.captureAfter([id], fields, applyCtx))[id] as Record<string, unknown>;
        return item(h, run, { entity_id: id, action: 'provisioned', after, after_hash: computeImportAfterHash(after, fields) });
      };
      const [same, raised, retired] = [await created(), await created(), await created()];
      await h.tx.$executeRaw(Prisma.sql`UPDATE employees SET base_salary = 2500000 WHERE id = ${raised.entity_id}`);
      await h.tx.$executeRaw(Prisma.sql`UPDATE employees SET status = 'terminated' WHERE id = ${retired.entity_id}`);
      const found = await target.laterActivity([same, raised, retired], ctx(h));
      expect(found.map((a) => [a.item_id, a.reason]).sort()).toEqual([[raised.id, 'changed_after_import'], [retired.id, 'changed_after_import']].sort());
    });
  });

  it('an updated employee is restored while unchanged, and blocked once someone edits it', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const employeeId = await employee(h, h.a, null);
      const applyCtx = {
        tx: h.tx,
        snapshot: { run_id: run.id, public_id: run.public_id, store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id, roles: [], permissions: [], request_id: 'x' },
        run_public_id: run.public_id,
      } as ApplyCtx;
      const fields = ['position', 'base_salary'];
      const before = (await target.snapshotBefore([employeeId], fields, applyCtx))[employeeId] as Record<string, unknown>;
      await h.tx.$executeRaw(Prisma.sql`UPDATE employees SET position = 'Cajera', base_salary = 2100000 WHERE id = ${employeeId}`);
      const after = (await target.captureAfter([employeeId], fields, applyCtx))[employeeId] as Record<string, unknown>;
      const it = await item(h, run, { entity_id: employeeId, action: 'updated', before, after, after_hash: computeImportAfterHash(after, fields) });

      expect(await target.laterActivity([it], ctx(h))).toEqual([]);
      const [outcome] = await target.revert([it], [], ctx(h));
      expect(outcome.status).toBe('reverted');
      const restored = await one<{ position: string | null; base_salary: Prisma.Decimal }>(h, Prisma.sql`SELECT position, base_salary FROM employees WHERE id = ${employeeId}`);
      expect(restored.position).toBeNull();
      expect(restored.base_salary.toString()).toBe('1800000');

      // Edited after the import → blocked, untouched.
      await h.tx.$executeRaw(Prisma.sql`UPDATE employees SET position = 'Cajera', base_salary = 2100000 WHERE id = ${employeeId}`);
      // A later run (one item per run, entity and action).
      const again = await item(h, await h.createRun(h.a), { entity_id: employeeId, action: 'updated', before, after, after_hash: computeImportAfterHash(after, fields) });
      await h.tx.$executeRaw(Prisma.sql`UPDATE employees SET position = 'Supervisora' WHERE id = ${employeeId}`);
      const [blocked] = await target.revert([again], [], ctx(h));
      expect(blocked).toMatchObject({ status: 'blocked', reason: 'changed_after_import' });
      const kept = await one<{ position: string }>(h, Prisma.sql`SELECT position FROM employees WHERE id = ${employeeId}`);
      expect(kept.position).toBe('Supervisora');
      expect(EMPLOYEE_TRACKED_COLUMNS).toEqual(expect.arrayContaining(fields));
    });
  });

  it('two tenants: an item of store A pointing to an employee of organization B touches nothing', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const userB = await user(h, h.b, { state: 'active' });
      const employeeB = await employee(h, h.b, userB);
      const it = await item(h, run, {
        entity_id: employeeB,
        action: 'provisioned',
        receipt: { employee_id: employeeB, user_id: userB, user_created: true, store_user_created: false, role_ids_added: [] },
      });

      const [outcome] = await target.revert([it], [], ctx(h));

      expect(outcome).toMatchObject({ status: 'not_applicable', reason: 'not_found' });
      const e = await one<{ status: string }>(h, Prisma.sql`SELECT status::text AS status FROM employees WHERE id = ${employeeB}`);
      const u = await one<{ state: string }>(h, Prisma.sql`SELECT state::text AS state FROM users WHERE id = ${userB}`);
      expect([e.status, u.state]).toEqual(['active', 'active']);
    });
  });

  it('past undo_until every item is window_expired and nothing is written', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a, { undo_until: new Date(Date.now() - HOUR) });
      const access = await createdAccess(h);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: access.employee_id, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [access.role_id] },
      });

      const [outcome] = await target.revert([it], [], ctx(h));
      expect(outcome).toMatchObject({ status: 'blocked', reason: 'window_expired' });
      expect((await state(h, access)).employee).toBe('active');
    });
  });

  it('a receipt that is not of the item employee fails closed', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const access = await createdAccess(h);
      const other = await employee(h, h.a, null);
      const it = await item(h, run, {
        entity_id: access.employee_id,
        action: 'provisioned',
        receipt: { employee_id: other, user_id: access.user_id, user_created: true, store_user_created: true, role_ids_added: [] },
      });

      const [outcome] = await target.revert([it], [], ctx(h));
      expect(outcome.status).toBe('failed');
      expect((await state(h, access)).user).toBe('pending_verification');
    });
  });
});
