/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('./import-apply.fakes-spec').bullmqDouble());

import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { S3Service } from '@common/services/s3.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { ImportAnalyzeProcessor } from '../analysis/import-analyze.processor';
import { ImportArchiveQueryService } from '../archive/import-archive-query.service';
import { ImportArchiveWriterService } from '../archive/import-archive-writer.service';
import { ReconciliationService } from '../reports/migration-reconciliation/reconciliation.service';
import type { ReconciliationView } from '../reports/migration-reconciliation/reconciliation.types';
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

const READS = [
  'store:imports:read', 'store:imports:archive:read', 'store:payroll:employees:read', 'store:payroll:runs:read', 'store:products:read',
  'store:customers:read', 'store:suppliers:read', 'store:inventory:adjustments:read', 'store:accounts_receivable:read', 'store:accounts_payable:read',
  'store:accounting:journal_entries:read', 'store:accounting:chart_of_accounts:read', 'store:expenses:read', 'store:orders:read', 'store:invoicing:read',
  'store:payments:read', 'store:orders:purchase_orders:read',
];

/** What loads today. */
const WORKS = ['Clientes', 'Proveedores', 'Productos', 'Empleados'];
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
      ['Nombres', 'Apellidos', 'Tipo de documento', 'Número de documento', 'Correo', 'Teléfono'],
      ...[['Marta', 'Gil'], ['Pedro', 'Sáenz'], ['Lina', 'Mora'], ['Hugo', 'Peña']].map(([name, last], i) => [name, last, 'CC', `5210000${i + 1}`, `cliente${i + 1}@correo.test`, `300555010${i}`]),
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
      ['Factura', 'Fecha', 'Cliente', 'NIT', 'Total'],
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
  let run: Row;
  let view: Row;
  let reconciliation: ReconciliationView;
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
    const body = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    run = await w.db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: 1, status: 'uploaded' } });
    const s3_key = `imports/${store.organization_id}/${store.store_id}/${run.public_id}/${sha(body)}`;
    objects.set(s3_key, body);
    await w.db().import_sources.create({
      data: {
        ...tenant, run_id: run.id, s3_key, sha256: sha(body), file_name: 'mi-negocio.xlsx', size_bytes: body.length, storage_status: 'stored',
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    });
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

  const tableOf = (sheet: string) => view.tables.find((t: Row) => t.locator === sheet || t.sheet_name === sheet || t.name === sheet);

  beforeAll(async () => {
    assertDisposableDatabase();
    process.env.IMPORT_ARCHIVE_SECRET = 'specs-only-secret-of-the-archive-0123456789';
    await w.start();
    Object.assign(get<Row>(S3Service), memoryS3);
    // Slots and progress of the analysis: always free. The load has its own double.
    Object.assign(get<Row>(REDIS_CLIENT), { eval: async () => 1, zrem: async () => 1 });
    store = await w.createStore('Negocio', ['retail']);
    mine.store_id = store.store_id;
    await analyze(book);
  });
  afterAll(async () => {
    if (secret === undefined) delete process.env.IMPORT_ARCHIVE_SECRET;
    else process.env.IMPORT_ARCHIVE_SECRET = secret;
    await w.stop();
  });

  it('reconoce cada hoja y nada se ha guardado todavía', async () => {
    console.log(JSON.stringify(view.tables.map((t: Row) => ({ l: t.locator, t: t.target, s: t.status, d: t.deferred_kind, u: t.unsupported_kind, c: t.counts })), null, 1));
    console.log(JSON.stringify(view.decisions, null, 1), view.status, view.can_confirm, JSON.stringify(view.missing_permissions), JSON.stringify(view.stock_entry));
    expect(Object.keys(view)).toEqual([]);
  });
});
void ImportArchiveQueryService; void ReconciliationService; void ImportStagingService; void WORKS; void HISTORY; void (null as unknown as ReconciliationView);
