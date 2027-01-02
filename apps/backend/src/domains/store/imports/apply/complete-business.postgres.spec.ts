/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('./import-apply.fakes-spec').bullmqDouble());

import { createHash } from 'node:crypto';
import { Global, Logger, Module } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { S3Service } from '@common/services/s3.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { ImportAnalyzeProcessor } from '../analysis/import-analyze.processor';
import { ImportArchiveQueryService } from '../archive/import-archive-query.service';
import { ImportArchiveWriterService } from '../archive/import-archive-writer.service';
import { IMPORT_IGNORE_COLUMN } from '../classify/cascade/target-labels';
import { ReconciliationService } from '../reports/migration-reconciliation/reconciliation.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportWorld, type WorldStore } from './import-apply.load.fakes-spec';

/**
 * QUI-1471 · un negocio completo desde otro sistema.
 *
 * Como dueño que se cambia a Vendix, quiero subir en un solo libro todo lo que
 * tenía en mi sistema anterior, para seguir trabajando sin perder nada.
 *
 * Pasos en pantalla: Configuración → Importación inteligente → subir el libro →
 * Revisar → «Cargar» → «Comparar con mi sistema anterior» → «Datos del sistema
 * anterior».
 *
 * The REAL `BulkImportModule` graph, from the bytes of a workbook to the
 * report, over a disposable Postgres. Doubles: S3 (memory), Redis, the queues
 * and what lives outside the graph. Every name and number is made up.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e npx jest … <this spec>
 */
type Row = Record<string, any>;
type Sheets = Record<string, unknown[][]>;

const objects = new Map<string, Buffer>();
const found = (key: string): Buffer => {
  const body = objects.get(key);
  if (!body) throw Object.assign(new Error(`NoSuchKey ${key}`), { name: 'NoSuchKey' });
  return body;
};
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const memoryS3 = {
  downloadFile: async (key: string) => found(key),
  putObjectEncrypted: async (key: string, body: Buffer) => {
    objects.set(key, Buffer.from(body));
    return { versionId: 'v1' };
  },
  copyObjectEncrypted: async (from: string, to: string) => {
    objects.set(to, found(from));
    return { versionId: 'v1' };
  },
  headObjectMeta: async (key: string) => {
    const body = objects.get(key);
    return body ? { contentLength: body.length, versionId: 'v1', serverSideEncryption: 'AES256' } : null;
  },
  hashObject: async (key: string) => ({ sha256: sha(found(key)), size: found(key).length }),
};

@Global()
@Module({ providers: [{ provide: S3Service, useValue: memoryS3 }], exports: [S3Service] })
class MemoryS3Module {}

const READS = [
  'store:imports:read', 'store:imports:archive:read', 'store:payroll:employees:read', 'store:payroll:runs:read', 'store:products:read',
  'store:customers:read', 'store:suppliers:read', 'store:inventory:adjustments:read', 'store:accounts_receivable:read', 'store:accounts_payable:read',
  'store:accounting:journal_entries:read', 'store:accounting:chart_of_accounts:read', 'store:expenses:read', 'store:orders:read', 'store:invoicing:read',
  'store:payments:read', 'store:orders:purchase_orders:read',
];

/** What loads today. */
const WORKS: Record<string, string> = { Clientes: 'customers', Proveedores: 'suppliers', Productos: 'products', Empleados: 'employees' };
/** What already happened: only kept (D18, D21). */
const HISTORY: Record<string, string> = {
  Ventas: 'historical_sales',
  Compras: 'purchases_history',
  Recibos: 'payments_history',
  Cotizaciones: 'quotes',
};

function business(): Sheets {
  return {
    Clientes: [
      ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Correo', 'Teléfono', 'Dirección', 'Ciudad'],
      ...[['Marta', 'Gil'], ['Pedro', 'Sáenz'], ['Lina', 'Mora'], ['Hugo', 'Peña']].map(([name, last], i) => [name, last, 'CC', `5210000${i + 1}`, `cliente${i + 1}@correo.test`, `300555010${i}`, `Calle ${i + 1} # 2-3`, 'Cali']),
      // The same customer once more, to bring another address.
      ['Marta', 'Gil', 'CC', '52100001', 'cliente1@correo.test', '3005550100', 'Carrera 9 # 8-7', 'Palmira'],
    ],
    Proveedores: [
      ['Proveedor', 'NIT', 'Contacto', 'Teléfono', 'Correo'],
      ['Lácteos del Valle', '900100201', 'Rosa Díaz', '3005550201', 'ventas@lacteos.test'],
      ['Granos La Loma', '900100202', 'Iván Ruiz', '3005550202', 'ventas@granos.test'],
    ],
    Productos: [
      ['Nombre', 'SKU', 'Precio de venta', 'Costo', 'Cantidad'],
      ['Queso campesino', 'NEG-1', 18000, 12000, 10],
      ['Café molido', 'NEG-2', 22000, 15000, 4],
      ['Panela', 'NEG-3', 5000, 3000, 25],
      ['Arequipe', 'NEG-4', 9000, 6000, 0],
    ],
    Empleados: [
      ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Cargo', 'Salario', 'Fecha de ingreso'],
      ['Ana', 'Ruiz', 'CC', '52000001', 'Cajera', 1_900_000, '2025-01-10'],
      ['Luis', 'Díaz', 'CC', '52000002', 'Vendedor', 2_000_000, '2025-02-10'],
    ],
    Ventas: [
      ['Número de venta', 'Fecha', 'Cliente', 'NIT', 'Total'],
      ...Array.from({ length: 6 }, (_, i) => [`FV-${i + 1}`, `2025-11-0${i + 1}`, i % 2 ? 'Marta Gil' : 'Pedro Sáenz', i % 2 ? '52100001' : '52100002', 50_000 + i]),
    ],
    Compras: [
      ['Factura de compra', 'Fecha', 'Proveedor', 'NIT proveedor', 'Total'],
      ['FC-1', '2025-10-02', 'Lácteos del Valle', '900100201', 480_000],
      ['FC-2', '2025-10-09', 'Granos La Loma', '900100202', 310_000],
    ],
    Recibos: [
      ['Recibo de caja', 'Fecha', 'Cliente', 'Factura', 'Valor pagado'],
      ['RC-1', '2025-11-05', 'Marta Gil', 'FV-2', 50_001],
      ['RC-2', '2025-11-06', 'Pedro Sáenz', 'FV-1', 50_000],
    ],
    Cotizaciones: [
      ['N° cotización', 'Fecha', 'Cliente', 'Válida hasta', 'Total'],
      ['CT-1', '2025-11-20', 'Lina Mora', '2025-12-20', 75_000],
    ],
    'Saldos iniciales': [
      ['Código cuenta', 'Nombre cuenta', 'Débito', 'Crédito'],
      ['110505', 'Caja general', 1_000_000, 0],
      ['311505', 'Aportes sociales', 0, 1_000_000],
    ],
    Mascotas: [['Apodo', 'Raza', 'Color del collar'], ['Toby', 'Criollo', 'Rojo'], ['Nina', 'Beagle', 'Azul']],
  };
}

describeDestructiveE2E('QUI-1471 · un negocio completo, del libro al informe (Postgres)', () => {
  jest.setTimeout(180_000);
  const w = new ImportWorld();
  const get = <T>(token: any): T => w.app.get(token, { strict: false });
  let store: WorldStore;
  let runs = 0;
  let run: Row;
  let view: Row;
  const book = business();
  const secret = process.env.IMPORT_ARCHIVE_SECRET;

  const as = <T>(fn: () => Promise<T>) => w.inStore(store, fn, READS);
  const reload = async () => (run = await w.db().import_runs.findUniqueOrThrow({ where: { id: run.id } }));
  const review = async () => (view = await as(async () => get<ImportRunViewService>(ImportRunViewService).view((await reload()) as any)) as Row);
  const mine = { store_id: 0 };

  /** Uploads the workbook and analyzes it, as «Analizar» does. */
  async function analyze(sheets: Sheets): Promise<void> {
    const workbook = XLSX.utils.book_new();
    for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
    await analyzeFiles({ 'mi-negocio.xlsx': XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer });
  }

  async function analyzeFiles(files: Record<string, Buffer>): Promise<void> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    run = await w.db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++runs, status: 'uploaded' } });
    for (const [file_name, body] of Object.entries(files)) {
      const s3_key = `imports/${store.organization_id}/${store.store_id}/${run.public_id}/${sha(body)}`;
      objects.set(s3_key, body);
      await w.db().import_sources.create({
        data: {
          ...tenant, run_id: run.id, s3_key, sha256: sha(body), file_name, size_bytes: body.length, storage_status: 'stored',
          mime: file_name.endsWith('.csv') ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
      });
    }
    const data = { run_id: run.id, public_id: run.public_id, ...store, roles: ['owner'], permissions: READS, request_id: 'qui-1471', revision: 0, enqueued_at: new Date().toISOString() };
    await get<ImportAnalyzeProcessor>(ImportAnalyzeProcessor).process({ data, moveToDelayed: async () => undefined } as any, 'token');
    await review();
  }

  /** «Cargar», the worker and the job that keeps every row. */
  async function load(): Promise<void> {
    await as(() => get<ImportRunLifecycleService>(ImportRunLifecycleService).confirm(run.public_id, { revision: run.revision }));
    run = await w.load(store, await reload());
    expect(await get<ImportArchiveWriterService>(ImportArchiveWriterService).execute({ id: run.id, store_id: run.store_id })).toBe('complete');
    await review();
  }

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    assertDisposableDatabase();
    process.env.IMPORT_ARCHIVE_SECRET = 'specs-only-secret-of-the-archive-0123456789';
    await w.start([MemoryS3Module], { every: false });
    // Slots and progress of the analysis: always free. The load has its own double.
    Object.assign(get<Row>(REDIS_CLIENT), { eval: async () => 1, zrem: async () => 1 });
    store = await w.createStore('Negocio', ['retail']);
    mine.store_id = store.store_id;
    // The chart of accounts every store is born with: the initial stock needs its accounts.
    const chart = new DefaultChartOfAccountsSeederService(get(GlobalPrismaService), get(FiscalScopeService));
    await as(() => chart.seed({ organization_id: store.organization_id, store_id: store.store_id }));
    await analyze(book);
  });
  afterAll(async () => {
    if (secret === undefined) delete process.env.IMPORT_ARCHIVE_SECRET;
    else process.env.IMPORT_ARCHIVE_SECRET = secret;
    await w.stop();
    jest.restoreAllMocks();
  });

  it('reconoce cada hoja, y nada se ha guardado todavía', async () => {
    const said = Object.fromEntries(view.tables.map((t: Row) => [t.locator, t.target ?? t.deferred_kind ?? t.unsupported_kind]));
    expect(said).toEqual({ ...WORKS, ...HISTORY, 'Saldos iniciales': 'opening_balances', Mascotas: 'other' });
    expect(view.can_confirm).toBe(false);
    expect(await w.db().products.count({ where: mine })).toBe(0);
  });

  it('pregunta qué es la columna «Cantidad» y, con la respuesta, se puede cargar', async () => {
    const open = view.decisions.filter((d: Row) => d.status === 'open');
    expect(open.map((d: Row) => d.kind)).toEqual(['column_movement']);
    await as(() => get<ImportStagingService>(ImportStagingService).decide(run.public_id, BigInt(open[0].id), { revision: view.revision, value: 'initial_stock' }));
    await review();
    expect(view.can_confirm).toBe(true);
  });

  it('clientes, proveedores, productos con sus existencias y empleados quedan funcionando', async () => {
    await load();
    expect(run).toMatchObject({ status: 'completed', counters: { created: 12, updated: 1, skipped: 0, errors: 0 } });

    const people = await w.db().users.findMany({ where: { organization_id: store.organization_id, document_number: { startsWith: '5210000' } } });
    expect(people.map((p: Row) => `${p.first_name} ${p.last_name}`).sort()).toEqual(['Hugo Peña', 'Lina Mora', 'Marta Gil', 'Pedro Sáenz']);
    const suppliers = await w.db().suppliers.findMany({ where: { organization_id: store.organization_id } });
    expect(suppliers.map((s: Row) => s.name).sort()).toEqual(['Granos La Loma', 'Lácteos del Valle']);
    const employees = await w.db().employees.findMany({ where: { organization_id: store.organization_id } });
    expect(employees.map((e: Row) => [e.first_name, Number(e.base_salary)]).sort()).toEqual([['Ana', 1_900_000], ['Luis', 2_000_000]]);
    // A list of employees gives nobody a way in.
    expect(employees.map((e: Row) => e.user_id)).toEqual([null, null]);

    const products = await w.db().products.findMany({ where: mine, include: { stock_levels: true }, orderBy: { sku: 'asc' } });
    const onHand = (p: Row) => p.stock_levels.reduce((sum: number, level: Row) => sum + level.quantity_on_hand, 0);
    expect(products.map((p: Row) => [p.name, p.sku, Number(p.base_price), Number(p.cost_price), onHand(p)])).toEqual(book.Productos.slice(1));
  });

  it('lo que ya pasó no se vuelve venta, factura, pago, compra ni gasto', async () => {
    const own = { organization_id: store.organization_id };
    expect({
      orders: await w.db().orders.count({ where: mine }),
      invoices: await w.db().invoices.count({ where: own }),
      payments: await w.db().payments.count({ where: { orders: mine } }),
      purchase_orders: await w.db().purchase_orders.count({ where: own }),
      expenses: await w.db().expenses.count({ where: own }),
      receivable: await w.db().accounts_receivable.count({ where: own }),
      payable: await w.db().accounts_payable.count({ where: own }),
    }).toEqual({ orders: 0, invoices: 0, payments: 0, purchase_orders: 0, expenses: 0, receivable: 0, payable: 0 });
    // The books only get the stock the person loaded.
    const entries = await w.db().accounting_entries.findMany({ where: { ...own, NOT: { source_type: 'inventory.adjusted' } } });
    expect(entries).toEqual([]);
  });

  it('nada se descarta en silencio: cada fila tiene su resultado y se lee completa en «Datos del sistema anterior»', async () => {
    const archive = get<ImportArchiveQueryService>(ImportArchiveQueryService);
    const { data: sets } = await as(() => archive.sets({ limit: 100 }));
    expect(sets.map((set) => set.name).sort()).toEqual(Object.keys(book).sort());
    for (const [sheet, [headers, ...rows]] of Object.entries(book)) {
      const set = sets.find(({ name }) => name === sheet)!;
      expect([sheet, set.status, set.row_count, set.columns]).toEqual([sheet, 'complete', rows.length, headers]);
      for (const [i, cells] of rows.entries()) {
        const kept = await as(() => archive.row(String(set.id), String(i + 2)));
        expect(kept.columns).toEqual(headers.map((name, at) => ({ name, value: String(cells[at]) })));
        const another = sheet === 'Clientes' && i === 4;
        expect([sheet, kept.result?.outcome]).toEqual([sheet, another ? 'updated' : sheet in WORKS ? 'created' : 'out_of_scope']);
      }
    }
  });

  it('se busca lo anterior por cliente, por número y por fecha', async () => {
    const archive = get<ImportArchiveQueryService>(ImportArchiveQueryService);
    const sales = async (query: Row) => (await as(() => archive.kindEntries('historical_sales', query))).data.map((sale) => sale.document_number).sort();
    expect(await sales({ name: 'marta gil' })).toEqual(['FV-2', 'FV-4', 'FV-6']);
    expect(await sales({ document: '52100002' })).toEqual(['FV-1', 'FV-3', 'FV-5']);
    expect(await sales({ number: 'FV-3' })).toEqual(['FV-3']);
    expect(await sales({ date_from: '2025-11-02', date_to: '2025-11-03' })).toEqual(['FV-2', 'FV-3']);
  });

  it('el informe compara con los totales del sistema anterior y dice qué falta', async () => {
    const report = get<ReconciliationService>(ReconciliationService);
    let view = await as(() => report.view(run.public_id));
    expect(Object.fromEntries(view.lines.map((line) => [line.key, Number(line.vendix)]))).toEqual({ products: 4, inventory_units: 39, inventory_value: 255_000, customers: 4 });
    expect(view.notices).toEqual(['Este informe no compara Proveedores y Empleados: mira cuántos se cargaron en el detalle de cada importación.']);
    expect(view.imports[0]).toMatchObject({ received: 28, outcomes: { created: 12, updated: 1, out_of_scope: 15, error: 0, pending: 0 } });
    expect(Object.fromEntries(view.consult.map(({ label, rows }) => [label, rows]))).toEqual({
      'Ventas históricas': 6, 'Compras anteriores': 2, 'Recibos y pagos anteriores': 2, Cotizaciones: 1, 'Saldos iniciales': 2, 'Otro tipo de dato': 2,
    });

    for (const [line, amount] of [['products', '4'], ['inventory_units', '39'], ['inventory_value', '255000'], ['customers', '4']]) {
      view = await as(() => report.saveTotal(run.public_id, line, amount));
    }
    expect([view.status, ...view.lines.map((line) => line.status_text)]).toEqual(['match', 'Cuadra', 'Cuadra', 'Cuadra', 'Cuadra']);

    // The previous system had one more customer: the report says so.
    view = await as(() => report.saveTotal(run.public_id, 'customers', '5'));
    expect(view.status).toBe('review');
    expect(view.lines.find(({ key }) => key === 'customers')).toMatchObject({ status: 'review', difference: '-1' });
  });

  it('un libro sencillo entra igual: inventario con «Valor total» y clientes con nombre, cédula y teléfono', async () => {
    await analyze({
      Inventario: [
        ['Código', 'Producto', 'Cantidad', 'Precio unitario', 'Valor total'],
        ['SIM-1', 'Martillo', 10, 3000, 30000],
        ['SIM-2', 'Puntilla', 4, 500, 2000],
      ],
      Clientes: [['Nombre', 'Cédula', 'Teléfono'], ['Ana Prueba', '52100091', '3005550191'], ['Beto Prueba', '52100092', '3005550192']],
    });
    expect(Object.fromEntries(view.tables.map((t: Row) => [t.locator, t.target]))).toEqual({ Inventario: 'products', Clientes: 'customers' });
    // «Valor total» is of the row, not of a unit: the person says it does not load.
    const answers: Record<string, string> = { '4': IMPORT_IGNORE_COLUMN, '2': 'initial_stock' };
    expect(view.decisions.filter((d: Row) => d.status === 'open').map((d: Row) => d.column).sort()).toEqual(Object.keys(answers).sort());
    for (const [column, value] of Object.entries(answers)) {
      const card = view.decisions.find((d: Row) => d.status === 'open' && d.column === column);
      await as(() => get<ImportStagingService>(ImportStagingService).decide(run.public_id, BigInt(card.id), { revision: view.revision, value }));
      await review();
    }
    await load();
    expect(run).toMatchObject({ status: 'completed', counters: { created: 4, errors: 0 } });
    const products = await w.db().products.findMany({ where: { ...mine, sku: { startsWith: 'SIM-' } }, include: { stock_levels: true }, orderBy: { sku: 'asc' } });
    expect(products.map((p: Row) => [p.sku, Number(p.base_price), Number(p.stock_levels[0].quantity_on_hand)])).toEqual([['SIM-1', 3000, 10], ['SIM-2', 500, 4]]);
  });

  it('clientes con «Nombres y apellidos» o solo apellidos quedan con su nombre, y una empresa con NIT queda con su NIT', async () => {
    await analyze({ Clientes: [['Nombres y apellidos', 'Cédula', 'Celular'], ['Carla Prueba Ríos', '52100101', '3005550201'], ['Dora Prueba', '52100102', '3005550202']] });
    expect(view.decisions.filter((d: Row) => d.status === 'open')).toEqual([]);
    await load();
    await analyze({ Clientes: [['Apellidos', 'Cédula', 'Celular'], ['Prueba Soto', '52100103', '3005550203']] });
    await load();
    await analyze({
      Clientes: [
        ['Nombre', 'NIT', 'Teléfono'],
        ['Ferretería Andina SAS', '900123456-8', '3005550204'],
        ['Granos Prueba SAS', '900123457', '3005550205'],
        ['Elsa Prueba Paz', '52100104', '3005550206'],
      ],
    });
    await load();
    expect(run).toMatchObject({ status: 'completed', counters: { created: 3, errors: 0 } });
    const people = await w.db().users.findMany({
      where: { organization_id: store.organization_id, document_number: { in: ['52100101', '52100102', '52100103', '52100104', '900123456', '900123457'] } },
      orderBy: { document_number: 'asc' },
    });
    expect(people.map((p: Row) => [p.document_type, p.document_number, p.person_type === 'JURIDICA' ? p.legal_name : `${p.first_name} ${p.last_name}`])).toEqual([
      ['CC', '52100101', 'Carla Prueba Ríos'],
      ['CC', '52100102', 'Dora Prueba'],
      ['CC', '52100103', 'Prueba Soto'],
      // Only «Nombre»: the last name stays to be filled in, as always.
      ['CC', '52100104', 'Elsa Prueba Paz -'],
      ['NIT', '900123456', 'Ferretería Andina SAS'],
      ['NIT', '900123457', 'Granos Prueba SAS'],
    ]);
  });

  it('«Apellidos y nombres», «Cédula de ciudadanía» y una empresa con tipo «NIT» quedan cada uno en su campo', async () => {
    await analyze({
      Clientes: [
        ['Apellidos y nombres', 'Tipo de documento', 'Documento', 'Celular'],
        ['PRUEBA RIOS CARLA MARIA', 'Cédula de ciudadanía', '52100201', '3005550301'],
        ['PRUEBA RIOS DORA', 'C.C.', '52100202', '3005550302'],
      ],
    });
    const rows = await w.db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { row_number: 'asc' } });
    expect(rows.map((r: Row) => r.errors.map((i: Row) => [i.code, i.severity]))).toEqual([[], [['name_split_doubtful', 'warning']]]);
    await load();
    await analyze({ Clientes: [['Nombre', 'Tipo de documento', 'Documento', 'Celular'], ['Ferretería Andina SAS', 'NIT', '900123458-2', '3005550303']] });
    await load();
    const people = await w.db().users.findMany({ where: { organization_id: store.organization_id, document_number: { in: ['52100201', '52100202', '900123458'] } }, orderBy: { document_number: 'asc' } });
    expect(people.map((p: Row) => [p.document_type, p.person_type === 'JURIDICA' ? p.legal_name : [p.first_name, p.last_name]])).toEqual([
      ['CC', ['Carla Maria', 'Prueba Rios']],
      ['CC', ['Dora', 'Prueba Rios']],
      ['NIT', 'Ferretería Andina SAS'],
    ]);
  });

  it('el mismo producto contado en dos archivos CSV: la fila que se carga después nombra el otro archivo', async () => {
    const count = (units: number) => Buffer.from(`SKU,Cantidad\nNEG-1,${units}\n`);
    await analyzeFiles({ 'conteo-bodega.csv': count(10), 'conteo-mostrador.csv': count(5) });
    for (let card = view.decisions.find((d: Row) => d.status === 'open'); card; card = view.decisions.find((d: Row) => d.status === 'open')) {
      expect(card.kind).toBe('movement');
      await as(() => get<ImportStagingService>(ImportStagingService).decide(run.public_id, BigInt(card.id), { revision: view.revision, value: 'stock_count' }));
      await review();
    }
    const rows = await w.db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { table_id: 'asc' } });
    expect(rows.map((r: Row) => r.errors.map((i: Row) => i.message))).toEqual([[], [expect.stringContaining('fila 2 del archivo «conteo-bodega.csv»: al cargar queda solo esta cantidad')]]);
  });
});
