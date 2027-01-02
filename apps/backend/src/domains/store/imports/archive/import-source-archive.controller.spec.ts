/* eslint-disable @typescript-eslint/no-explicit-any */
import { Readable } from 'node:stream';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { ImportCascadePersistenceService } from '../classify/cascade/cascade-persistence.service';
import { ImportCascadeService } from '../classify/cascade/import-cascade.service';
import { SETTLED_PAYROLL } from '../classify/cascade/signatures';
import { RegistryCascadeTargetCatalog } from '../classify/cascade/target-catalog';
import { TableNormalizer } from '../normalize/table-normalizer';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { keepEmployeesPermission } from './import-archive-payroll';
import { ImportSourceArchiveController, originalDisposition } from './import-source-archive.controller';
import { ImportSourceArchiveService } from './import-source-archive.service';
import { ARCHIVE_FILE as FILE, buildArchiveWorld, sha } from './import-archive.world-spec';

/**
 * u6-01 · descargar y eliminar el archivo original (D21, §18.2; S14, S20).
 *
 * Como dueño, semanas después de cargar, quiero descargar el mismo archivo que
 * subí, y poder eliminarlo para siempre cuando ya no lo quiera guardado, sin
 * que cambie lo que cargué. Como administrador sin acceso a Nómina, no debo
 * poder descargar un libro que trae empleados.
 *
 * Pasos en pantalla: Historial → importación #N → «Descargar archivo original»
 * → abro el mismo archivo · «Eliminar archivo original» → escribo ELIMINAR →
 * ya no se puede descargar, tampoco desde el reintento.
 *
 * Over HTTP, with the real guard, controller, service and S3 client.
 */

const READ = 'store:imports:archive:read';
const DELETE = 'store:imports:archive:delete';
const OWNER = ['store:imports:use', 'store:imports:read', READ, DELETE, 'store:payroll:employees:read', 'store:payroll:runs:read'];
const ADMIN = ['store:imports:use', 'store:imports:read', READ];

type World = ReturnType<typeof buildArchiveWorld>;

describe('Archivo original: descargar y eliminar (u6-01, D21)', () => {
  let w: World;
  let app: INestApplication;
  /** Who asks. */
  let who: { user_id: number; store_id: number; organization_id: number; permissions: string[]; roles?: string[] };

  beforeEach(async () => {
    w = buildArchiveWorld();
    who = { user_id: 11, store_id: 4, organization_id: 2, permissions: OWNER };
    const module = await Test.createTestingModule({
      controllers: [ImportSourceArchiveController],
      providers: [{ provide: ImportSourceArchiveService, useValue: w.archive }, ResponseService],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    // What the JWT guard and the context interceptor leave for the handler.
    app.use((req: any, _res: unknown, next: () => void) => {
      req.user = {
        id: who.user_id,
        roles: who.roles ?? [],
        permissions: who.permissions.map((name) => ({ name, path: '', method: 'GET', status: 'active' })),
      };
      void RequestContextService.runIsolated(
        { ...who, roles: who.roles ?? [], is_super_admin: (who.roles ?? []).includes('super_admin'), is_owner: false } as any,
        async () => next(),
      );
    });
    await app.init();
  });
  afterEach(() => app.close());

  const url = (r: any, s: any) => `/api/store/imports/${r.public_id}/sources/${s.id}/original`;
  const get = (r: any, s: any) =>
    request(app.getHttpServer())
      .get(url(r, s))
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  const del = (r: any, s: any, typed_confirmation: unknown = 'ELIMINAR') =>
    request(app.getHttpServer()).delete(url(r, s)).send({ typed_confirmation });

  /** A confirmed import that ended in `status`, with one table per entry. */
  async function loaded(tables: Record<string, unknown>[] = [], status = 'completed') {
    const run = w.run();
    const source = w.source(run, FILE);
    await w.confirm(run);
    Object.assign(w.rowOf('import_runs', run.id), { status });
    for (const t of tables) table(run, source, t);
    return { run, source, key: importSourceArchiveKey(run, source.id) };
  }
  const table = (run: any, source: any, data: Record<string, unknown>) =>
    w.mem.insert('import_tables', {
      run_id: run.id,
      store_id: run.store_id,
      source_id: source.id,
      target_key: null,
      unsupported_kind: null,
      column_map: [],
      ...data,
    });
  /** «Reintentar filas con error»: same copy, no file of its own. */
  function retry(parent: any, source: any, status = 'ready') {
    const run = w.run({ parent_run_id: parent.id, status });
    const row = w.rowOf('import_sources', source.id);
    const child = w.mem.insert('import_sources', { ...row, id: row.id + 5000, run_id: run.id, s3_key: null });
    return { run, source: child };
  }

  it('descarga el mismo archivo (mismo sha256), como adjunto con su nombre, y queda en auditoría', async () => {
    const { run, source } = await loaded([{ target_key: 'products' }]);
    w.rowOf('import_sources', source.id).file_name = 'Inventario año 2025 "final".csv';
    const res = await get(run, source);
    expect(res.status).toBe(200);
    expect(sha(res.body)).toBe(sha(FILE));
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="Inventario ano 2025 _final_.csv"; filename*=UTF-8''Inventario%20a%C3%B1o%202025%20%22final%22.csv`,
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
    await get(run, source);
    expect(w.audit.log).toHaveBeenCalledTimes(2);
    expect(w.audit.log.mock.calls[0]).toEqual([
      expect.objectContaining({
        action: 'import.original_downloaded',
        userId: 11,
        storeId: 4,
        organizationId: 2,
        resourceId: run.id,
        metadata: expect.objectContaining({ public_id: run.public_id, source_id: source.id }),
      }),
    ]);
  });

  it('un original de cientos de MB sale por trozos: nunca entero en la memoria de la API (u6-12)', async () => {
    const { run, source } = await loaded([{ target_key: 'products' }]);
    const whole = jest.spyOn(w.s3, 'downloadFile');
    const res = await get(run, source);
    expect(res.status).toBe(200);
    expect(sha(res.body)).toBe(sha(FILE));
    expect(res.headers['content-length']).toBe(String(FILE.length));
    expect(whole).not.toHaveBeenCalled();
  });

  it('una copia que ya no es el archivo que se subió no se entrega ni queda como descargada', async () => {
    const { run, source, key } = await loaded([{ target_key: 'products' }]);
    w.bucket.seed(key, Buffer.from('otro contenido'));
    expect((await get(run, source)).status).toBe(503);
    expect(w.audit.log).not.toHaveBeenCalled();
  });

  it('si el almacenamiento se corta a mitad de la descarga, se corta también para la persona y la API sigue (u6-12)', async () => {
    const { run, source } = await loaded([{ target_key: 'products' }]);
    jest.spyOn(w.s3, 'downloadStream').mockImplementationOnce(async () => ({
      size: FILE.length,
      body: Readable.from(
        (async function* () {
          yield FILE.subarray(0, 4);
          await new Promise((resolve) => setTimeout(resolve, 50));
          throw new Error('S3 cut');
        })(),
      ),
    }));
    await expect(get(run, source)).rejects.toThrow(/aborted|hang up|ECONNRESET/);
    expect((await get(run, source)).status).toBe(200);
  });

  it('el nombre del archivo no puede agregar cabeceras ni quedar vacío', () => {
    expect(originalDisposition('a\r\nX-Mal: 1.csv')).not.toMatch(/[\r\n]/);
    expect(originalDisposition('档案')).toMatch(/^attachment; filename="archivo"; filename\*=UTF-8''%/);
  });

  it('sin permiso, 403; el administrador descarga y no elimina', async () => {
    const { run, source, key } = await loaded([{ target_key: 'products' }]);
    who.permissions = ['store:imports:use', 'store:imports:read'];
    expect((await get(run, source)).status).toBe(403);
    who.permissions = ADMIN;
    expect((await get(run, source)).status).toBe(200);
    expect((await del(run, source)).status).toBe(403);
    expect(w.bucket.versionsOf(key)).toHaveLength(1);
  });

  it('otra tienda recibe 404 al descargar y al eliminar, y el archivo sigue', async () => {
    const { run, source, key } = await loaded();
    for (const other of [{ store_id: 5, organization_id: 2 }, { store_id: 5, organization_id: 3 }]) {
      Object.assign(who, other);
      expect((await get(run, source)).status).toBe(404);
      expect((await del(run, source)).status).toBe(404);
    }
    expect(w.bucket.versionsOf(key)).toHaveLength(1);
    expect(w.audit.log).not.toHaveBeenCalled();
  });

  it('una fuente de otra importación, inexistente o sin copia responde 404', async () => {
    const { run } = await loaded();
    const other = await loaded();
    expect((await get(run, other.source)).status).toBe(404);
    for (const id of ['0', '999999', '99999999999999', 'x', '1;2']) {
      expect((await get(run, { id: encodeURIComponent(id) })).status).toBe(404);
    }
    const draft = w.run();
    expect((await get(draft, w.source(draft, FILE))).status).toBe(404);
  });

  describe('Nómina', () => {
    const EMPLOYEES = 'store:payroll:employees:read';
    const PAYROLL = 'store:payroll:runs:read';
    const PRODUCTS = [['Nombre', 'SKU', 'Precio'], ['Café', 'A-1', '5000']];
    const STAFF = [['Nombre', 'Cédula', 'Cargo', 'Salario', 'EPS'], ['Ana Ruiz', '1020304050', 'Cajera', '1800000', 'Sura']];
    // Recognized by the names the employees module takes, none of them «Salario».
    const STAFF_BASIC = [['Nombre', 'Cédula', 'Cargo', 'Básico', 'Fecha ingreso'], ['Ana Ruiz', '1020304050', 'Cajera', '1800000', '2024-02-01']];
    const STAFF_AFP = [['Empleado', 'Documento', 'Cargo', 'Básico', 'AFP', 'Banco', 'Numero cuenta'], ['Ana Ruiz', '1020304050', 'Cajera', '1800000', 'Porvenir', 'Bancolombia', '123456']];
    const STAFF_EN = [['Full name', 'Document number', 'Position', 'Salary', 'Hire date'], ['Ana Ruiz', '1020304050', 'Cashier', '1800000', '2024-02-01']];

    /** The real cascade and its real persistence: the row a download finds is the one the analysis writes. */
    async function analyze(run: any, source: any, sheets: string[][][], hidden?: number, name?: string) {
      const cascade = new ImportCascadeService(
        new RegistryCascadeTargetCatalog(),
        {} as any,
        { check: jest.fn(async () => ({ allowed: false })), charge: jest.fn() } as any,
        undefined,
        undefined,
        undefined,
        new ImportCascadePersistenceService(w.prisma),
      );
      const tables = sheets.map((rows, i) => {
        const [table] = new TableNormalizer({ today: '2026-12-13' }).normalize({ table_key: `s${i}`, locator: `Hoja${i}`, rows });
        return { table_id: `t${i}`, source_id: source.id, table_key: `s${i}`, locator: (hidden === undefined || i === hidden) && name ? name : `Hoja${i}`, format: 'sheet' as const, table, ...(i === hidden ? { set_aside: 'hidden_sheet' as const } : {}) };
      });
      const { store_id, organization_id, id: run_id, public_id: run_public_id, user_id } = run;
      await cascade.run({ store_id, organization_id, run_id, run_public_id, user_id, revision: 1, attempt: 1, tables });
      return w.mem.tables.import_tables.filter((t) => t.source_id === source.id);
    }

    /** What the download answers to an administrator with those extra permissions. */
    async function status(run: any, source: any, ...extra: string[]) {
      who.permissions = [...ADMIN, ...extra];
      return (await get(run, source)).status;
    }

    it.each([
      ['Salario y EPS', STAFF],
      ['Básico', STAFF_BASIC],
      ['Básico y AFP', STAFF_AFP],
      ['en inglés', STAFF_EN],
    ])('una hoja que el análisis reconoce como Empleados (%s): 403 sin su permiso, 200 con él', async (_what, rows) => {
      const { run, source } = await loaded();
      const [, staff] = await analyze(run, source, [PRODUCTS, rows]);
      expect(staff).toMatchObject({ deferred_kind: null, target_key: 'employees' });
      expect(await status(run, source, PAYROLL)).toBe(403);
      expect(w.audit.log).not.toHaveBeenCalled();
      expect(await status(run, source, EMPLOYEES)).toBe(200);
    });

    it('una importación de antes de encender Empleados, sin módulo ni columnas: 403 sin su permiso, 200 con él', async () => {
      const { run, source } = await loaded([{ target_key: 'products' }, { status: 'deferred', deferred_kind: 'employees' }]);
      expect(await status(run, source, PAYROLL)).toBe(403);
      expect(w.audit.log).not.toHaveBeenCalled();
      expect(await status(run, source, EMPLOYEES)).toBe(200);
    });

    // u6-21a · nobody sees that sheet in the workbook, and its headers are not stored.
    it.each([
      ['empleados', STAFF],
      ['empleados sin «Salario»', STAFF_BASIC],
      ['nómina liquidada', [['Empleado', 'Total devengado', 'Neto a pagar'], ['Ana Ruiz', '2000000', '1800000']]],
      ['anticipos de empleados', [['Empleado', 'Anticipo', 'Fecha'], ['Ana Ruiz', '200000', '2026-01-02']]],
      ['empleados sin salario ni seguridad social', [['Código empleado', 'Nombres', 'Apellidos', 'Número documento', 'Cargo'], ['E-1', 'Ana', 'Ruiz', '1020304050', 'Cajera']]],
    ])('una hoja oculta con encabezados de %s: 403 sin permiso de nómina; con él, 200', async (_what, rows) => {
      const { run, source } = await loaded();
      const [, hidden] = await analyze(run, source, [PRODUCTS, rows], 1);
      expect(hidden).toMatchObject({ status: 'unsupported', unsupported_kind: 'hidden_sheet', is_payroll: true, column_map: [] });
      expect(await status(run, source)).toBe(403);
      expect(w.audit.log).not.toHaveBeenCalled();
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it.each([
      ['de costos', [['Código', 'Costo'], ['A-1', '3000']]],
      // One sign alone may be of anything: the contact of a customer, who sold.
      ['de contactos', [['Contacto', 'Cargo', 'Celular'], ['Ana Ruiz', 'Compras', '3001234567']]],
      ['de ventas', [['Fecha', 'Empleado', 'Zona'], ['2026-01-02', 'Ana Ruiz', 'Norte']]],
    ])('una hoja oculta %s, sin esos encabezados, se descarga con archive:read', async (_what, rows) => {
      const { run, source } = await loaded();
      const [, hidden] = await analyze(run, source, [PRODUCTS, rows], 1);
      expect(hidden).toMatchObject({ unsupported_kind: 'hidden_sheet', is_payroll: false });
      expect(await status(run, source)).toBe(200);
    });

    // Neither gives its header away: nobody sees that sheet, so in doubt the permission is asked for.
    it.each([
      ['días numerados sin encabezado', 'Hoja1', [['Empleado', '1', '2', '3', '4', '5', 'Salario'], ['Ana Ruiz', '1', '1', '1', '1', '1', '1800000']]],
      ['Nombre, Cédula y Cargo', 'Hoja1', [['Nombre', 'Cédula', 'Cargo'], ['Ana Ruiz', '1020304050', 'Cajera']]],
      ['nada que lo diga, salvo el nombre de la hoja', 'Nómina enero', [['Ana Ruiz', '1800000'], ['Luis Díaz', '1500000']]],
    ])('una hoja oculta con %s: 403 sin permiso de nómina; con él, 200', async (_what, name, rows) => {
      const { run, source } = await loaded();
      const [, hidden] = await analyze(run, source, [PRODUCTS, rows], 1, name);
      expect(hidden).toMatchObject({ unsupported_kind: 'hidden_sheet', is_payroll: true, column_map: [] });
      // Not one value of the sheet is stored.
      expect(JSON.stringify(hidden, (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(/Ana|1800000|1020304050/);
      expect(await status(run, source)).toBe(403);
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it('una hoja oculta de productos: 200 con archive:read', async () => {
      const { run, source } = await loaded();
      const [, hidden] = await analyze(run, source, [PRODUCTS, PRODUCTS], 1, 'Productos viejos');
      expect(hidden).toMatchObject({ unsupported_kind: 'hidden_sheet', is_payroll: false });
      expect(await status(run, source)).toBe(200);
    });

    it('anticipos de empleados reconocidos al analizar y luego pasados a Clientes: el permiso de nómina se sigue pidiendo (u6-03)', async () => {
      const { run, source } = await loaded();
      const [advances] = await analyze(run, source, [[['Empleado', 'Cédula', 'Anticipo', 'Fecha'], ['Ana Ruiz', '1020304050', '200000', '2026-01-02']]]);
      expect(advances).toMatchObject({ unsupported_kind: 'employee_advances', target_key: null });
      expect(await status(run, source, EMPLOYEES)).toBe(403);
      expect(await status(run, source, PAYROLL)).toBe(200);
      await w.prisma.import_tables.updateMany({ where: { id: advances.id }, data: { target_key: 'customers', unsupported_kind: null, column_map: [] } });
      expect(await status(run, source, EMPLOYEES)).toBe(403);
    });

    it.each([
      ['Hoja1', ['Empleado', 'Cédula', 'Cargo', 'Anticipo', 'Fecha']],
      ['Hoja1', ['Empleado', 'Cédula', 'Cargo', 'Préstamo', 'Cuotas']],
      ['Anticipos', ['Nombre', 'Cédula', 'Anticipo', 'Fecha']],
      ['Hoja1', ['Nombre', 'Cedula', 'Anticipo de nomina', 'Fecha']],
      ['Hoja1', ['Trabajador', 'Vale', 'Fecha']],
      ['Hoja1', ['Funcionario', 'Cédula', 'Anticipo']],
    ])('una hoja visible con anticipos («%s»: %s), aunque se deje por fuera: 403 sin permiso de nómina, 200 con él', async (sheet, headers) => {
      const { run, source } = await loaded();
      await analyze(run, source, [[headers, headers.map((_, i) => ['Ana Ruiz', '1020304050', 'x', '200000', '4'][i])]], undefined, sheet);
      expect(await status(run, source)).toBe(403);
      expect(await status(run, source, PAYROLL)).toBe(200);
    });

    // Given to somebody known by what they do or only by name: the mark does not say of whom, so both.
    it.each([
      ['Hoja1', ['Vendedor', 'Anticipo', 'Fecha']],
      ['Hoja1', ['Mesero', 'Vale', 'Fecha']],
      ['Vales de personal', ['Nombre', 'Valor', 'Fecha']],
      ['Hoja1', ['Nombre', 'Anticipo', 'Fecha']],
      ['Hoja1', ['Barbero', 'Anticipo', 'Fecha']],
      ['Hoja1', ['Quien', 'Préstamo', 'Fecha']],
      ['Avances de sueldo', ['Nombre', 'Valor', 'Fecha']],
      ['Libranzas', ['Nombre', 'Cuota', 'Fecha']],
    ])('una hoja visible con anticipos a alguien por su oficio o su nombre («%s»: %s): 403 sin los dos permisos, 200 con ellos', async (sheet, headers) => {
      const { run, source } = await loaded();
      const [table] = await analyze(run, source, [[headers, headers.map((_, i) => ['Ana Ruiz', '200000', '2026-01-02'][i])]], undefined, sheet);
      expect(table.is_payroll).toBe(true);
      expect(await status(run, source)).toBe(403);
      expect(await status(run, source, EMPLOYEES)).toBe(403);
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it.each(['Nómina', 'Nómina marzo', 'Sueldos 2024'])('QUI-1471 · pagos en una hoja «%s»: su nombre dice que son de la nómina y pide el permiso', async (sheet) => {
      const { run, source } = await loaded();
      const [table] = await analyze(run, source, [[['Cédula', 'Nombre', 'Valor pagado', 'Fecha'], ['1020304050', 'Ana Ruiz', '2000000', '2026-01-02']]], undefined, sheet);
      expect(table.is_payroll === true || table.target_key === 'employees' || table.unsupported_kind === 'payroll_history').toBe(true);
      expect(await status(run, source)).toBe(403);
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it('empleados con lo que se les prestó: piden los dos permisos', async () => {
      const { run, source } = await loaded();
      const [staff] = await analyze(run, source, [[[...STAFF[0], 'Préstamo'], [...STAFF[1], '200000']]]);
      expect(staff).toMatchObject({ target_key: 'employees' });
      expect(await status(run, source, EMPLOYEES)).toBe(403);
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it('un kardex con lo que se le dio a un empleado sigue siendo kardex: la marca pide los dos permisos', async () => {
      const { run, source } = await loaded();
      const [stock] = await analyze(run, source, [[['Producto', 'Entradas', 'Salidas', 'Empleado', 'Vale'], ['Arroz', '4', '0', 'Ana Ruiz', '200000']]], undefined, 'Movimientos');
      expect(stock).toMatchObject({ target_key: null, unsupported_kind: 'inventory_movements', is_payroll: true });
      expect(await status(run, source, EMPLOYEES)).toBe(403);
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it('anticipos que solo se reconocen por el nombre de la hoja: se pregunta a dónde van y el permiso se pide', async () => {
      const { run, source } = await loaded();
      const [advances] = await analyze(run, source, [[['Nombre', 'Cédula', 'Valor'], ['Ana Ruiz', '1020304050', '200000']]], undefined, 'Anticipos a empleados');
      expect(advances).toMatchObject({ target_key: null, unsupported_kind: null, is_payroll: true });
      expect(await status(run, source)).toBe(403);
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it('guardado sin ninguna tabla leída: no se sabe qué trae, así que 403 sin permiso de nómina', async () => {
      const { run, source } = await loaded();
      expect(await status(run, source)).toBe(403);
      expect(await status(run, source, EMPLOYEES)).toBe(403);
      expect(w.audit.log).not.toHaveBeenCalled();
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it('una tabla escrita a mano no dice qué trae el archivo: se sigue pidiendo el permiso', async () => {
      const { run, source } = await loaded();
      table(run, source, { target_key: 'products', table_key: 'm1', is_manual: true });
      expect(await status(run, source)).toBe(403);
      expect(await status(run, source, EMPLOYEES, PAYROLL)).toBe(200);
    });

    it('en un reintento se miran las tablas de todo el archivo, no solo las suyas', async () => {
      const { run, source } = await loaded();
      await analyze(run, source, [PRODUCTS, STAFF_BASIC]);
      const child = retry(run, source);
      table(child.run, child.source, { target_key: 'products' });
      expect(await status(child.run, child.source)).toBe(403);
      expect(await status(child.run, child.source, EMPLOYEES)).toBe(200);
    });

    it('si alguien pasa la hoja a Clientes, el permiso se sigue pidiendo, también después de analizar otra vez', async () => {
      // Nothing in these headers says it is about employees once it is moved.
      const rows = [['Nombre', 'Cédula', 'Teléfono', 'Observación'], ['Ana Ruiz', '1020304050', '3001234567', 'Turno A']];
      const { run, source } = await loaded();
      const [staff] = await analyze(run, source, [STAFF_BASIC]);
      // Recognized without a card: what `applyMove` leaves on the table.
      expect(await new ImportStagingDecisionsService(w.prisma).find(run.id, staff.id, 'target')).toBeNull();
      const kept = keepEmployeesPermission(staff as any);
      await w.prisma.import_tables.updateMany({
        where: { id: staff.id },
        data: {
          target_key: 'customers',
          is_payroll: kept.is_payroll,
          decided_by: { ...kept.decided_by, target: { key: 'customers', decided_by: 'user' } },
        },
      });
      expect(await status(run, source)).toBe(403);
      const [again] = await analyze(run, source, [rows]);
      expect(again).toMatchObject({ target_key: 'customers', deferred_kind: null });
      expect(await status(run, source)).toBe(403);
      expect(await status(run, source, EMPLOYEES)).toBe(200);
    });

    it.each([
      ['nómina liquidada', SETTLED_PAYROLL.kind],
      ['anticipos de empleados', 'employee_advances'],
    ])('keepEmployeesPermission conserva el permiso de nómina para %s incluso con target_key null y encabezados genéricos', (_label, kind) => {
      const generic = {
        target_key: null,
        deferred_kind: null,
        unsupported_kind: kind,
        is_payroll: false,
        column_map: [{ header: 'Nombre' }, { header: 'Documento' }, { header: 'Valor' }],
        decided_by: {},
      };
      const kept = keepEmployeesPermission(generic);
      expect(kept).toEqual({
        is_payroll: true,
        decided_by: { archive_permissions: [PAYROLL] },
      });
    });

    it.each([
      ['Empleados ya encendido (O5)', { target_key: 'employees' }, EMPLOYEES],
      ['nómina liquidada', { unsupported_kind: SETTLED_PAYROLL.kind }, PAYROLL],
      // u6-03 · how much an employee owes is as private as what they earn.
      ['anticipos de empleados', { unsupported_kind: 'employee_advances' }, PAYROLL],
      [
        'anticipos pasados a Clientes',
        { target_key: 'customers', column_map: [{ header: 'Empleado' }, { header: 'Cédula' }, { header: 'Anticipo' }] },
        PAYROLL,
      ],
      // Moved before there was a card: only its columns say what it was.
      ['empleados pasados a Clientes', { target_key: 'customers', column_map: [{ header: 'Cédula' }, { header: 'Básico' }] }, EMPLOYEES],
      ['pensión', { target_key: 'customers', column_map: [{ header: 'Cédula' }, { header: 'AFP' }] }, EMPLOYEES],
      [
        'nómina pasada a Clientes',
        { target_key: 'customers', column_map: [{ header: 'Empleado' }, { header: 'Total devengado' }, { header: 'Neto a pagar' }] },
        PAYROLL,
      ],
    ])('%s: 403 sin ese permiso; con él, 200', async (_what, sheet, permission) => {
      const { run, source } = await loaded([{ target_key: 'products' }, sheet]);
      expect(await status(run, source, permission === PAYROLL ? EMPLOYEES : PAYROLL)).toBe(403);
      expect(w.audit.log).not.toHaveBeenCalled();
      expect(await status(run, source, permission)).toBe(200);
    });

    // u2-10 · «Dividir en 2»: the same workbook, a table in each part.
    it.each(['cancelled', 'ready'])('Productos en la parte 1 y Empleados en la parte 2 (%s): 403 sin permiso de nómina; con él, 200', async (status) => {
      const { run, source } = await loaded([{ target_key: 'products' }]);
      const group = 'c0ffee00-0000-4000-8000-0000000000aa';
      Object.assign(w.rowOf('import_runs', run.id), { split_group_id: group, split_part: 1 });
      const part2 = w.run({ status, split_group_id: group, split_part: 2 });
      const twin = w.source(part2, FILE);
      table(part2, twin, { target_key: 'employees' });
      who.permissions = ADMIN;
      expect((await get(run, source)).status).toBe(403);
      who.permissions = [...ADMIN, EMPLOYEES];
      expect((await get(run, source)).status).toBe(200);
    });

    it('un libro sin nómina no pide nada más, aunque la IA haya dudado', async () => {
      const { run, source } = await loaded([
        { target_key: 'inventory_adjustments', column_map: [{ header: 'SKU' }, { header: 'Caja' }, { header: 'Precio básico' }] },
      ]);
      await analyze(run, source, [PRODUCTS, [['Nombre', 'Cédula', 'Teléfono'], ['Ana Ruiz', '1020304050', '3001234567']]]);
      const doubted = table(run, source, { target_key: 'customers' });
      w.mem.insert('import_decisions', {
        run_id: run.id,
        store_id: run.store_id,
        table_id: doubted.id,
        kind: 'target',
        status: 'resolved',
        suggested: { value: 'deferred:employees', details: { reason: 'low_confidence' } },
        chosen: { value: 'customers' },
      });
      expect(await status(run, source)).toBe(200);
    });
  });

  describe('Eliminar', () => {
    it.each([['sin escribir nada', undefined], ['otra palabra', 'BORRAR']])('%s no elimina', async (_what, word) => {
      const { run, source, key } = await loaded();
      const res = await request(app.getHttpServer()).delete(url(run, source)).send({ typed_confirmation: word });
      expect([400, 422]).toContain(res.status);
      expect(w.bucket.versionsOf(key)).toHaveLength(1);
    });

    it('borra todas las versiones, marca la importación y sus reintentos, queda en auditoría y ya no se descarga', async () => {
      const { run, source, key } = await loaded();
      const child = retry(run, source, 'completed');
      const other = await loaded();
      w.bucket.seed(key, Buffer.from('versión anterior'));
      await w.s3.deleteFile(key);
      w.bucket.seed(key, FILE);
      // From the retry: the original is one.
      const res = await del(child.run, child.source, ' eliminar ');
      expect(res.status).toBe(200);
      expect(w.bucket.versionsOf(key)).toHaveLength(0);
      for (const id of [source.id, child.source.id]) {
        expect(w.rowOf('import_sources', id)).toMatchObject({ archive_deleted_at: expect.any(Date), archive_deleted_by: 11 });
      }
      expect((await get(run, source)).status).toBe(404);
      expect((await get(child.run, child.source)).status).toBe(404);
      expect((await del(run, source)).status).toBe(404);
      expect(w.audit.log).toHaveBeenCalledTimes(1);
      expect(w.audit.log.mock.calls[0]).toEqual([
        expect.objectContaining({ action: 'import.original_deleted', metadata: expect.objectContaining({ sources: 2 }) }),
      ]);
      // The import itself and the other files stay.
      expect(w.rowOf('import_runs', run.id).status).toBe('completed');
      expect((await get(other.run, other.source)).status).toBe(200);
    });

    it.each(['ready', 'queued', 'applying'])('con la carga en %s responde 409 y el archivo sigue', async (status) => {
      const { run, source, key } = await loaded([], status);
      expect((await del(run, source)).status).toBe(409);
      expect(w.bucket.versionsOf(key)).toHaveLength(1);
    });

    it('un reintento sin confirmar no lo impide', async () => {
      const { run, source } = await loaded();
      retry(run, source, 'ready');
      expect((await del(run, source)).status).toBe(200);
    });

    it('S3 caído: 503, nada queda marcado y se puede repetir', async () => {
      const { run, source } = await loaded();
      w.hooks.before = () => {
        throw new Error('S3 unavailable');
      };
      expect((await del(run, source)).status).toBe(503);
      expect((await get(run, source)).status).toBe(503);
      expect(w.rowOf('import_sources', source.id).archive_deleted_at).toBeNull();
      w.hooks.before = undefined;
      expect((await get(run, source)).status).toBe(200);
      expect((await del(run, source)).status).toBe(200);
    });
  });

  it('una copia que se perdió o cambió no se entrega: avisa a la plataforma', async () => {
    const lost = await loaded();
    const [version] = w.bucket.versionsOf(lost.key);
    await w.s3.deleteFile(lost.key, version.versionId);
    expect((await get(lost.run, lost.source)).status).toBe(404);
    const changed = await loaded();
    w.bucket.seed(changed.key, Buffer.from('otra cosa'));
    expect((await get(changed.run, changed.source)).status).toBe(503);
    expect(w.alerts.capture).toHaveBeenCalledTimes(2);
    expect(w.audit.log).not.toHaveBeenCalled();
  });
});
