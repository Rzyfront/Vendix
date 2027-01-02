/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'crypto';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { importArchivePayrollPermissions } from '../archive/import-archive-payroll';
import { MappingCacheService } from '../classify/mapping-cache.service';
import { classifierPayloadSha256 } from '../classify/payload-builder';
import { ImportRowOutcomesService } from '../outcomes/import-row-outcomes.service';
import { ImportRunControlService } from '../runs/import-run-control.service';
import {
  JOB,
  RequestContextService,
  makeEnv,
  runRow,
  setupRun,
  skus,
  widgetHandler,
  type Env,
} from '../runs/import-run.pg-fixtures-spec';
import { importRevertOutcomeMark } from '../revert/import-revert.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import {
  ImportRetentionService,
  anonymousImportColumnMap,
  anonymousImportLocator,
  withoutImportMessages,
} from './import-retention.service';

/**
 * u2-11 · retención del staging y del rastro (odd/tasks/
 * importador-universal.md §4.4, §9.2, §18.2; D2, D8, D15, D21; S12, S14, S17,
 * S20). Fechas fijas: «ahora» es 2026-12-07 12:00 UTC.
 *
 * Como dueño de una tienda, quiero que a los 7 días de cargar un archivo se
 * borren los datos de sus filas y quede solo qué se creó, cuándo, quién y
 * desde qué archivo, para no guardar datos personales de más.
 *
 * Pasos en pantalla: cargar un archivo → a los 8 días abrir Importaciones →
 * #N: está Completada, dice cuánto se creó y ya no ofrece «Deshacer» ni
 * «Continuar»; la hoja se llama «Hoja 2».
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_db_test npx jest … <this spec>
 */
const NOW = new Date('2026-12-07T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const ahead = (ms: number) => new Date(NOW.getTime() + ms);

const NAME = 'Yuliana Ríos Pabón';
const NIT = '1037654321';
const SHEET = 'Cartera Yuliana';
const HEADER = 'Saldo Dairon';
const PERSONAL = [NAME, 'Yuliana', NIT, SHEET, HEADER, 'Dairon'];

describe('Anonimizar el rastro de una importación (u2-11)', () => {
  it.each([
    ['s2', SHEET, 'Hoja 2'],
    ['s2-t3', `${SHEET} · tabla 3`, 'Hoja 2 · tabla 3'],
    ['z1-s2', `cartera.xlsx · ${SHEET}`, 'Archivo 1 · Hoja 2'],
    ['p3', 'pág. 3', 'pág. 3'],
    ['p3t2', `pág. 3 · ${NAME}`, 'pág. 3 · tabla 2'],
    ['ai-p4', 'pág. 4', 'pág. 4'],
    ['ai-p4-t2', 'pág. 4', 'pág. 4 · tabla 2'],
    ['ubl1', NAME, 'Hoja 1'],
    [NAME, NAME, 'Hoja 1'],
    ['s1', null, 'Hoja 1'],
  ])('la tabla %s (%s) queda como «%s»', (key, locator, expected) => {
    expect(anonymousImportLocator(key, locator)).toBe(expected);
  });

  it('una tabla escrita a mano conserva solo sus textos fijos', () => {
    expect(anonymousImportLocator('m1', 'pág. 2 · a mano', true)).toBe('pág. 2 · a mano');
    expect(anonymousImportLocator('m1', SHEET, true)).toBe('Hoja 1');
  });

  it('column_map: sin encabezado mientras se puede continuar; al final solo índice, campo y quién decidió', () => {
    const map = [
      { column_index: 1, header: HEADER, field: 'balance', confidence: 0.9, decided_by: 'person', movement: 'stock_count' },
      { column_index: 2, header: NAME, field: null, decided_by: null, split_of: 1 },
    ];
    expect(anonymousImportColumnMap(map, 'headers')).toEqual([
      { column_index: 1, field: 'balance', decided_by: 'person', movement: 'stock_count' },
      { column_index: 2, field: null, decided_by: null, split_of: 1 },
    ]);
    expect(anonymousImportColumnMap(map, 'purged')).toEqual([
      { column_index: 1, field: 'balance', decided_by: 'person' },
      { column_index: 2, field: null, decided_by: null },
    ]);
    expect(anonymousImportColumnMap(null, 'purged')).toEqual([]);
  });

  it('el detalle de error conserva ids y códigos, nunca el texto que nombra la hoja', () => {
    expect(
      withoutImportMessages({ code: 'x', message: SHEET, sources: [{ source_id: 3, code: 'bad', message: NAME }], limit: 5 }),
    ).toEqual({ code: 'x', sources: [{ source_id: 3, code: 'bad' }], limit: 5 });
    expect(withoutImportMessages(null)).toBeNull();
  });
});

describe('«Continuar» al final de la ventana (u2-11)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('«Continuar» un partial con 1 h o menos de ventana responde 409 y no lo mueve', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    const lifecycleOf = (undo_until: Date) => {
      const updateMany = jest.fn(async () => ({ count: 1 }));
      const launch = jest.fn(async () => undefined);
      const service: ImportRunLifecycleService = Object.assign(Object.create(ImportRunLifecycleService.prototype), {
        prisma: { import_runs: { updateMany } },
        access: { authored: async () => ({ id: 1, public_id: 'x', status: 'partial', undo_until }) },
        view: { scopedTablesOf: async () => [], erasedDocument: async () => null, missingPermissionsOnContinue: async () => [], stockEntryOnContinue: async () => ({ block: null }) },
        launcher: { launch },
      });
      return { service, updateMany, launch };
    };
    for (const left of [HOUR, 59 * 60_000, 0]) {
      const { service, updateMany, launch } = lifecycleOf(ahead(left));
      const error = await service.continuePartial('x').then(() => null, (e) => e);
      expect(error?.getStatus()).toBe(409);
      expect(updateMany).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    }
    const open = lifecycleOf(ahead(HOUR + 60_000));
    await expect(open.service.continuePartial('x')).resolves.toEqual({ status: 'queued' });
  });
});

const COLUMN_MAP = [
  { column_index: 0, header: 'Nombre', field: 'name', confidence: 1, decided_by: 'alias' },
  { column_index: 1, header: HEADER, field: 'balance', confidence: 0.8, decided_by: 'person', movement: 'stock_count' },
];
const LAYOUT_OPS = [{ op: 'header_row', row_ref: '9:s2:1' }, { op: 'date_order', column_index: 3, value: 'dmy' }];
const PAYLOAD = {
  table_id: 't1',
  headers: ['Nombre', HEADER],
  sample: [[NAME, NIT]],
  masked_columns: [1],
  questions: [],
};

interface Seeded extends HarnessRun {
  source_id: number;
}

interface World {
  env: Env;
  retention: ImportRetentionService;
  cache: MappingCacheService;
  logger: { error: jest.Mock };
  alerts: { capture: jest.Mock };
}

async function build(h: TwoStoreHarness): Promise<World> {
  const env = await makeEnv(h, [widgetHandler('products')]);
  const client = new Proxy(h.tx as any, {
    get: (target, prop) => (prop === '$transaction' ? (fn: (tx: any) => unknown) => fn(h.tx) : target[prop]),
  });
  const prisma = { import_mapping_cache: h.tx.import_mapping_cache, withoutScope: () => client } as any;
  const cache = new MappingCacheService(prisma);
  const owned = new Map<unknown, unknown>([
    [ImportRunControlService, env.control],
    [MappingCacheService, cache],
  ]);
  const alerts = { capture: jest.fn() };
  const retention = new ImportRetentionService(prisma, { get: (token: unknown) => owned.get(token) } as any, alerts as any);
  const logger = { error: jest.fn() };
  (retention as any).logger = logger;
  return { env, retention, cache, logger, alerts };
}

/** The invoice of a natural person: name and NIT in every column with a deadline. */
async function seed(h: TwoStoreHarness, store: HarnessStore, values: Record<string, any>): Promise<Seeded> {
  const run = await h.createRun(store, {
    created_at: ago(8 * DAY),
    confirmed_at: ago(8 * DAY),
    applied_at: ago(8 * DAY),
    completed_at: ago(8 * DAY),
    undo_until: ago(DAY),
    counters: { created: 1, errors: 1 },
    ...values,
  });
  const tenant = { run_id: run.id, store_id: store.store_id, organization_id: store.organization_id };
  await h.tx.import_tables.updateMany({
    where: { id: run.table_id, store_id: store.store_id },
    data: {
      table_key: 's2',
      locator: SHEET,
      target_key: 'suppliers',
      movement: 'create',
      status: 'applied',
      row_count: 4,
      column_map: COLUMN_MAP,
      layout_ops: LAYOUT_OPS,
      document_header: { detected: [{ key: 'Proveedor', value: NAME }, { key: 'NIT', value: NIT }], assigned: {} },
      classifier_payload: PAYLOAD,
      decided_by: { target: 'person', notices: [] },
      row_ledger: { received: 4, first_row: 2, last_row: 5, discarded: [] },
    },
  });
  for (const [i, [action, status]] of ([['create', 'valid'], ['skip', 'warning'], ['create', 'error'], ['create', 'excluded']] as const).entries()) {
    await h.insert('import_staging_rows', {
      ...tenant,
      table_id: run.table_id,
      row_ref: `9:s2:${i + 2}`,
      row_number: i + 2,
      action,
      status,
      excluded: status === 'excluded',
      data: { name: NAME, tax_id: NIT },
      raw: { cells: [NAME, NIT] },
      match_key: NIT,
      errors: status === 'error' ? [{ field: 'name', code: 'bad', message: `${NAME} no es válido`, severity: 'error' }] : [],
    });
  }
  await h.insert('import_run_items', {
    ...tenant,
    table_id: run.table_id,
    row_ref: '9:s2:2',
    entity: 'supplier',
    entity_id: 4321,
    action: 'create',
    movement: 'create',
    applied_at: ago(8 * DAY),
    normalized_row: { name: NAME, tax_id: NIT },
    before: { name: NAME },
    after: { tax_id: NIT },
    after_hash: 'f'.repeat(64),
    receipt: { name: NAME },
  });
  const [{ source_id }] = await h.tx.$queryRawUnsafe<{ source_id: number }[]>(
    'SELECT source_id FROM import_tables WHERE id = $1',
    run.table_id,
  );
  return { ...run, source_id };
}

const tableOf = (h: TwoStoreHarness, run: HarnessRun) =>
  h.tx.import_tables.findFirstOrThrow({ where: { id: run.table_id, store_id: run.store_id } });
const itemOf = (h: TwoStoreHarness, run: HarnessRun) =>
  h.tx.import_run_items.findFirstOrThrow({ where: { run_id: run.id, store_id: run.store_id } });
const stagingOf = (h: TwoStoreHarness, run: HarnessRun) =>
  h.tx.import_staging_rows.count({ where: { run_id: run.id, store_id: run.store_id } });
const audits = (h: TwoStoreHarness, run: HarnessRun) =>
  h.tx.audit_logs.findMany({ where: { resource: 'import_tables', resource_id: run.table_id, store_id: run.store_id } });

/** Every column of the run in every table, as it is stored. */
async function snapshot(h: TwoStoreHarness, run: HarnessRun) {
  const out: Record<string, unknown> = {};
  for (const [name, column] of [
    ['import_runs', 'id'],
    ['import_tables', 'run_id'],
    ['import_staging_rows', 'run_id'],
    ['import_run_items', 'run_id'],
    ['import_sources', 'run_id'],
  ]) {
    out[name] = await h.tx.$queryRawUnsafe(`SELECT t::text AS row FROM ${name} t WHERE t.${column} = $1 ORDER BY t.id`, run.id);
  }
  return out;
}

/** Rows of ANY `import_*` table (all columns as text) that contain one of `values`; `import_archive*` is D21's. */
async function leaks(h: TwoStoreHarness, values: string[]): Promise<string[]> {
  const tables = await h.tx.$queryRawUnsafe<{ name: string }[]>(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_name LIKE 'import\\_%' AND table_name NOT LIKE 'import\\_archive%'`,
  );
  expect(tables.map((t) => t.name)).toEqual(
    expect.arrayContaining(['import_runs', 'import_tables', 'import_sources', 'import_staging_rows', 'import_run_items', 'import_mapping_cache']),
  );
  const found: string[] = [];
  for (const { name } of tables) {
    for (const value of values) {
      const [{ n }] = await h.tx.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "${name}" t WHERE strpos(lower(t::text), lower($1)) > 0`,
        value,
      );
      if (n > 0) found.push(`${name}: ${value}`);
    }
  }
  return found;
}

describeTwoStores('Retención del staging y del rastro · Postgres (u2-11)', () => {
  jest.setTimeout(120_000);
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => closeTwoStoreHarness());

  it('aceptación: un partial de hace 8 días se cierra solo, pierde el detalle de las filas y conserva qué se creó', async () => {
    await withTwoStores(async (h) => {
      const { env, retention } = await build(h);
      await h.setTimeZone('America/Bogota');
      const run = await seed(h, h.a, {
        status: 'partial',
        error_detail: { sources: [{ source_id: 1, code: 'bad_sheet', message: `No se pudo leer ${SHEET}` }] },
        stage_progress: [{ stage: 'read', status: 'failed', message: SHEET }],
      });
      const open = await seed(h, h.b, { status: 'partial', undo_until: ahead(HOUR), created_at: ago(6 * DAY) });
      const other = await snapshot(h, open);
      const wasRun = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: run.store_id } });
      const wasItem = await itemOf(h, run);
      const [wasSource] = await h.tx.import_sources.findMany({ where: { run_id: run.id, store_id: run.store_id } });
      expect(await leaks(h, [NAME, NIT, SHEET, HEADER])).not.toEqual([]);

      const summary = await retention.sweep(NOW);

      expect(summary).toMatchObject({ runs_closed: 1, runs_purged: 1, staging_rows: 4, items_cleared: 1, errors: [] });
      expect(await runRow(h, run.id)).toMatchObject({ status: 'completed', close_reason: 'auto_closed' });
      expect(env.finished).toEqual([]);
      expect(await stagingOf(h, run)).toBe(0);

      // D15: qué, cuándo, quién, desde qué archivo y cuánto.
      expect(await itemOf(h, run)).toMatchObject({
        entity: 'supplier',
        entity_id: 4321,
        action: 'create',
        movement: 'create',
        row_ref: '9:s2:2',
        applied_at: wasItem.applied_at,
        revert_status: 'pending',
        normalized_row: null,
        before: null,
        after: null,
        after_hash: null,
        receipt: null,
      });
      const isRun = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: run.store_id } });
      for (const key of ['user_id', 'number', 'applied_at', 'completed_at', 'undo_until', 'counters', 'tally', 'created_at'] as const) {
        expect(isRun[key]).toEqual(wasRun[key]);
      }
      expect(isRun.error_detail).toEqual({ sources: [{ source_id: 1, code: 'bad_sheet' }] });
      expect(isRun.stage_progress).toEqual([{ stage: 'read', status: 'failed' }]);
      expect(await h.tx.import_sources.findMany({ where: { run_id: run.id, store_id: run.store_id } })).toEqual([wasSource]);
      expect(wasSource).toMatchObject({ file_name: 'harness.xlsx', sha256: 'a'.repeat(64) });
      expect(await tableOf(h, run)).toMatchObject({
        table_key: 's2',
        locator: 'Hoja 2',
        target_key: 'suppliers',
        row_count: 4,
        document_header: null,
        classifier_payload: null,
        layout_ops: LAYOUT_OPS,
        column_map: [
          { column_index: 0, field: 'name', decided_by: 'alias' },
          { column_index: 1, field: 'balance', decided_by: 'person' },
        ],
        row_ledger: { received: 4, first_row: 2, last_row: 5, discarded: [] },
      });

      // La otra tienda, dentro de su ventana, no cambia en nada.
      expect(await snapshot(h, open)).toEqual(other);

      // Otra pasada no encuentra nada ni vuelve a escribir.
      const after = await snapshot(h, run);
      expect(await retention.sweep(NOW)).toMatchObject({ runs_closed: 0, runs_purged: 0, staging_rows: 0, items_cleared: 0, tables_anonymized: 0 });
      expect(await snapshot(h, run)).toEqual(after);
    });
  });

  it('factura de una persona natural: tras la purga ni su nombre, ni su NIT, ni la hoja, ni el encabezado están en ninguna columna import_*', async () => {
    await withTwoStores(async (h) => {
      const { retention, cache } = await build(h);
      const runs = [await seed(h, h.a, { status: 'completed' }), await seed(h, h.b, { status: 'reverted' })];
      await cache.remember({
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        headers: ['Nombre', HEADER],
        format: 'sheet',
        target_key: 'suppliers',
        movement: 'create',
        columns: new Map([[0, 'name'], [1, 'balance']]),
      } as any, ago(DAY));
      expect(await h.tx.import_mapping_cache.count({ where: { store_id: h.a.store_id } })).toBe(1);

      await retention.sweep(NOW);

      expect(await leaks(h, PERSONAL)).toEqual([]);
      // La caché tampoco guarda un sha256 sin sal, que un diccionario revierte.
      const sha = (value: string) => createHash('sha256').update(value).digest('hex');
      const guesses = ['Nombre', 'nombre', HEADER, HEADER.toLowerCase(), SHEET, NIT].map(sha);
      expect(await leaks(h, guesses)).toEqual([]);
      for (const run of runs) expect((await tableOf(h, run)).layout_ops).toEqual(LAYOUT_OPS);
    });
  });

  it('el resultado de deshacer guarda claves, nunca el texto del adaptador: tras la purga no queda ningún dato personal', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const run = await seed(h, h.a, { status: 'partially_reverted' });
      await h.createRevert(run, { status: 'partial', scope_detail: { item_ids: [1], nodes: ['suppliers'], targets: ['suppliers'], previous_status: 'completed' } });
      const said = `${NAME} (${NIT}) tiene pagos en ${HEADER}`;
      for (const outcome of [{ message: said }, { message_key: said }]) {
        const mark = importRevertOutcomeMark({ item_id: 1, status: 'blocked', reason: 'payment_registered', ...outcome } as any);
        expect(mark.message).toBe('imports.revert.blocked.payment_registered');
        await h.tx.import_run_items.updateMany({
          where: { run_id: run.id, store_id: run.store_id },
          data: { revert_status: mark.status, revert_reason: mark.reason, revert_message: mark.message },
        });
      }
      await retention.sweep(NOW);
      expect(await leaks(h, PERSONAL)).toEqual([]);
      expect(await itemOf(h, run)).toMatchObject({ revert_status: 'blocked', revert_message: 'imports.revert.blocked.payment_registered' });
    });
  });

  it('un run con una carga o un deshacer en cola o en curso no se toca; al soltarse, la siguiente pasada lo purga', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const busy = [
        await seed(h, h.a, { status: 'queued' }),
        await seed(h, h.a, { status: 'applying' }),
        await seed(h, h.b, { status: 'reverting' }),
        await seed(h, h.a, { status: 'needs_input', needs_input_reason: 'approval' }),
        await seed(h, h.a, { status: 'partial' }),
        await seed(h, h.b, { status: 'completed' }),
      ];
      await h.createRevert(busy[4], { status: 'queued' });
      await h.createRevert(busy[5], { status: 'running' });
      const before = await Promise.all(busy.map((run) => snapshot(h, run)));

      expect(await retention.sweep(NOW)).toMatchObject({ runs_closed: 0, runs_purged: 0, tables_anonymized: 0, errors: [] });
      expect(await Promise.all(busy.map((run) => snapshot(h, run)))).toEqual(before);

      await h.tx.$executeRawUnsafe(`UPDATE import_reverts SET status = 'completed'`);
      await h.tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'partial', needs_input_reason = NULL WHERE id = ANY($1::int[])`, busy.map((r) => r.id));
      expect(await retention.sweep(NOW)).toMatchObject({ runs_closed: 6, runs_purged: 6 });
      expect(await leaks(h, PERSONAL)).toEqual([]);
    });
  });

  it('a los 7 días de creado, con el deshacer abierto: se van la muestra, el encabezado y los nombres; deshacer y continuar conservan lo suyo', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const run = await seed(h, h.a, { status: 'partial', completed_at: ago(5 * DAY), undo_until: ahead(2 * DAY) });
      const audited = await seed(h, h.b, { status: 'completed', completed_at: ago(5 * DAY), undo_until: ahead(2 * DAY) });
      const sha = classifierPayloadSha256(PAYLOAD as any);
      // El análisis de este ya había dejado su traza.
      await h.insert('audit_logs', {
        store_id: h.b.store_id,
        organization_id: h.b.organization_id,
        action: 'import_classifier_call',
        resource: 'import_tables',
        resource_id: audited.table_id,
        metadata: { classifierPayloadSha256: sha },
      });
      const items = await itemOf(h, run);

      expect(await retention.sweep(NOW)).toMatchObject({ runs_closed: 0, runs_purged: 0, tables_anonymized: 2, errors: [] });

      expect(await tableOf(h, run)).toMatchObject({
        locator: 'Hoja 2',
        document_header: null,
        classifier_payload: null,
        column_map: [
          { column_index: 0, field: 'name', decided_by: 'alias' },
          { column_index: 1, field: 'balance', decided_by: 'person', movement: 'stock_count' },
        ],
      });
      expect(await itemOf(h, run)).toEqual(items);
      expect(await stagingOf(h, run)).toBe(4);
      expect((await runRow(h, run.id)).status).toBe('partial');
      for (const r of [run, audited]) {
        const logs = await audits(h, r);
        expect(logs.map((l) => (l.metadata as any).classifierPayloadSha256)).toEqual([sha]);
        expect(JSON.stringify(logs.map((l) => [l.metadata, l.old_values, l.new_values]))).not.toContain(NAME);
      }
      expect(await retention.sweep(NOW)).toMatchObject({ tables_anonymized: 0 });

      // Al cumplirse undo_until, lo demás.
      expect(await retention.sweep(ahead(2 * DAY))).toMatchObject({ runs_closed: 1, runs_purged: 2, staging_rows: 8 });
      expect(await leaks(h, PERSONAL)).toEqual([]);
      expect(await audits(h, run)).toHaveLength(1);
    });
  });

  it('un run que nunca cargó: cancelado o vencido al momento; un análisis fallido en expires_at y a las 72 h como máximo', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const draft = { applied_at: null, completed_at: null, undo_until: null, confirmed_at: null, created_at: ago(2 * HOUR), expires_at: ahead(22 * HOUR) };
      const failed = { ...draft, status: 'failed', failure_code: 'analysis_failed' };
      const cancelled = await seed(h, h.a, { ...draft, status: 'cancelled' });
      const expired = await seed(h, h.b, { ...draft, status: 'expired' });
      const failedDue = await seed(h, h.a, { ...failed, created_at: ago(DAY), expires_at: NOW });
      const failedMax = await seed(h, h.b, { ...failed, created_at: ago(72 * HOUR), expires_at: ahead(DAY) });
      const kept = [
        await seed(h, h.a, { ...failed }),
        await seed(h, h.b, { ...draft, status: 'ready' }),
        await seed(h, h.a, { ...draft, status: 'analyzing' }),
      ];
      const before = await Promise.all(kept.map((run) => snapshot(h, run)));

      expect(await retention.sweep(NOW)).toMatchObject({ runs_purged: 4, staging_rows: 16, errors: [] });

      for (const run of [cancelled, expired, failedDue, failedMax]) {
        expect(await stagingOf(h, run)).toBe(0);
        expect(await tableOf(h, run)).toMatchObject({ document_header: null, classifier_payload: null, locator: 'Hoja 2' });
        expect(await audits(h, run)).toHaveLength(1);
      }
      expect(await Promise.all(kept.map((run) => snapshot(h, run)))).toEqual(before);
    });
  });

  it('una carga que no escribió nada, o que entregó sus líneas a un asistente, se purga 7 días después de terminar', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const none = { undo_until: null, created_at: ago(6 * DAY) };
      const failed = { ...none, status: 'failed', failure_code: 'apply_nothing_applied', completed_at: null };
      const old = [
        await seed(h, h.a, { ...failed, applied_at: ago(7 * DAY) }),
        await seed(h, h.b, { ...none, status: 'completed', completed_at: ago(7 * DAY) }),
        // Duró tres horas: los 7 días corren desde su último latido.
        await seed(h, h.a, { ...failed, applied_at: ago(7 * DAY + 3 * HOUR), heartbeat_at: ago(7 * DAY) }),
      ];
      const young = [
        await seed(h, h.b, { ...failed, applied_at: ago(7 * DAY - HOUR) }),
        await seed(h, h.a, { ...none, status: 'completed', completed_at: ago(7 * DAY - HOUR) }),
        await seed(h, h.b, { ...failed, applied_at: ago(7 * DAY + 2 * HOUR), heartbeat_at: ago(7 * DAY - HOUR) }),
      ];
      expect(await retention.sweep(NOW)).toMatchObject({ runs_purged: 3, errors: [] });
      expect(await Promise.all(old.map((run) => stagingOf(h, run)))).toEqual([0, 0, 0]);
      expect(await Promise.all(young.map((run) => stagingOf(h, run)))).toEqual([4, 4, 4]);
    });
  });

  it('GET …/outcomes tras la purga: las mismas cifras y agrupaciones; solo la hoja pasa a «Hoja 1»', async () => {
    await withTwoStores(async (h) => {
      const { env, retention } = await build(h);
      const { run, table, job } = await setupRun(h, h.a, skus('W', 5));
      await h.tx.$executeRawUnsafe(
        `UPDATE import_tables SET locator = $2, row_ledger = $3::jsonb WHERE id = $1`,
        table,
        SHEET,
        JSON.stringify({ received: 6, first_row: 1, last_row: 6, discarded: [{ from: 6, to: 6, reason: 'blank' }] }),
      );
      await h.tx.$executeRawUnsafe(
        `UPDATE import_staging_rows SET status = 'error', errors = '[{"field":"price","code":"price_invalid","message":"x","severity":"error"}]'::jsonb
         WHERE table_id = $1 AND row_number = 2`,
        table,
      );
      expect(await env.runner.execute(job, JOB)).toBe('completed');
      await h.tx.$executeRawUnsafe(
        `UPDATE import_runs SET created_at = $2::timestamptz, completed_at = $2::timestamptz, undo_until = $3::timestamptz WHERE id = $1`,
        run.id,
        ago(8 * DAY).toISOString(),
        ago(DAY).toISOString(),
      );
      const service = new ImportRowOutcomesService(h.tx as any);
      const read = () =>
        RequestContextService.runIsolated(
          { is_super_admin: false, is_owner: true, store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id, roles: [], permissions: [], request_id: 'u211' } as any,
          async () => {
            const row = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: h.a.store_id } });
            return { count: await service.count(row as any), page: await service.page({ id: run.id }, {} as any) };
          },
        );
      const before = await read();
      expect(before.page.total).toBe(6);
      expect(new Set(before.page.data.map((r) => r.outcome))).toEqual(new Set(['created', 'error', 'discarded']));
      expect(JSON.stringify(before)).toContain(SHEET);

      expect(await retention.sweep(NOW)).toMatchObject({ runs_purged: 1, errors: [] });

      expect(await stagingOf(h, run)).toBe(0);
      expect(JSON.stringify(await read())).toBe(JSON.stringify(before).split(SHEET).join('Hoja 1'));
    });
  });

  it('el permiso para descargar el archivo guardado no se afloja al quitar los encabezados de empleados', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const staff = await seed(h, h.a, { status: 'completed' });
      const plain = await seed(h, h.b, { status: 'completed' });
      await h.tx.import_tables.updateMany({
        where: { id: staff.table_id, store_id: h.a.store_id },
        data: { column_map: [{ column_index: 0, header: 'Salario', field: null, decided_by: null }] },
      });
      const asked = importArchivePayrollPermissions([(await tableOf(h, staff)) as any]);
      expect(asked).not.toEqual([]);

      await retention.sweep(NOW);

      expect(importArchivePayrollPermissions([(await tableOf(h, staff)) as any])).toEqual(expect.arrayContaining(asked));
      expect((await tableOf(h, plain)).is_payroll).toBe(false);
    });
  });

  it('tras la purga la descarga pide lo mismo que antes: solo Empleados, o los dos si había nómina (u6-23)', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const EMPLOYEES = 'store:payroll:employees:read';
      const PAYROLL = 'store:payroll:runs:read';
      const cases = [
        { header: 'Salario', set: {}, asks: [EMPLOYEES] },
        { header: 'Nombre', set: { target_key: 'employees' }, asks: [EMPLOYEES] },
        { header: 'Salario', set: { is_payroll: true }, asks: [EMPLOYEES, PAYROLL] },
      ];
      for (const { header, set, asks } of cases) {
        const run = await seed(h, h.a, { status: 'completed' });
        await h.tx.import_tables.updateMany({
          where: { id: run.table_id, store_id: h.a.store_id },
          data: { column_map: [{ column_index: 0, header, field: null, decided_by: null }], ...set },
        });
        const asked = async () => importArchivePayrollPermissions([(await tableOf(h, run)) as any]).sort();
        expect(await asked()).toEqual(asks);
        await retention.sweep(NOW);
        expect((await tableOf(h, run)).column_map).toEqual([expect.not.objectContaining({ header })]);
        expect(await asked()).toEqual(asks);
        // Again, and by hand: what is written there is never a reason to ask for less.
        await retention.sweep(NOW);
        expect(await asked()).toEqual(asks);
      }
    });
  });

  it('el motivo de rechazo de un XML recibido se borra a los 7 días; que se registró, no (u6-23)', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const run = await seed(h, h.a, { status: 'completed' });
      const at = ago(8 * DAY).toISOString();
      const state = async (received_document: object) => {
        await h.tx.import_tables.updateMany({
          where: { id: run.table_id, store_id: h.a.store_id },
          data: { target_key: 'received_documents_xml', column_map: COLUMN_MAP, decided_by: { target: 'rule', received_document } },
        });
        await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: h.a.store_id }, data: { updated_at: NOW } });
      };
      await state({ status: 'failed', at, message: `El receptor ${NAME} no es tu empresa` });
      await retention.sweep(NOW);
      expect((await tableOf(h, run)).decided_by).toMatchObject({ received_document: { status: 'failed', at } });
      expect(JSON.stringify((await tableOf(h, run)).decided_by)).not.toContain(NAME);
    });
  });

  it('una carga parcial que nunca logra cerrarse avisa una sola vez, sin nombres, y sigue abierta con sus filas (u6-23)', async () => {
    await withTwoStores(async (h) => {
      const { env, retention, alerts } = await build(h);
      const stuck = await seed(h, h.a, { status: 'partial', context: { module: 'suppliers' } });
      const before = await h.tx.import_runs.findFirstOrThrow({ where: { id: stuck.id, store_id: h.a.store_id } });
      const down = jest.spyOn(env.control, 'closePartial').mockRejectedValue(new Error(`No se reconoce a ${NAME}`));
      for (let i = 0; i < 5; i += 1) await retention.sweep(NOW);

      expect(alerts.capture).toHaveBeenCalledTimes(1);
      const [alert] = alerts.capture.mock.calls[0];
      expect(alert).toMatchObject({
        errorType: 'IMPORT_AUTO_CLOSE_FAILED',
        severity: 'critical',
        storeId: h.a.store_id,
        organizationId: h.a.organization_id,
        details: { run_id: stuck.id, failures: 3 },
      });
      for (const personal of PERSONAL) expect(JSON.stringify(alert)).not.toContain(personal);
      expect(down).toHaveBeenCalledTimes(5);
      expect((await runRow(h, stuck.id)).status).toBe('partial');
      expect(await stagingOf(h, stuck)).toBe(4);
      const after = await h.tx.import_runs.findFirstOrThrow({ where: { id: stuck.id, store_id: h.a.store_id } });
      expect(after.context).toEqual({ module: 'suppliers', auto_close_failures: { job: before.apply_job_id, count: 5 } });
      expect(after.updated_at).toEqual(before.updated_at);

      // «Continuar» loaded again and it is `partial` once more: what fails now is another problem.
      await h.tx.import_runs.updateMany({ where: { id: stuck.id, store_id: h.a.store_id }, data: { apply_job_id: 'import-apply-otra-carga' } });
      for (let i = 0; i < 2; i += 1) await retention.sweep(NOW);
      expect(alerts.capture).toHaveBeenCalledTimes(1);
      await retention.sweep(NOW);
      expect(alerts.capture).toHaveBeenCalledTimes(2);

      down.mockRestore();
      expect(await retention.sweep(NOW)).toMatchObject({ runs_closed: 1, errors: [] });
      expect(await runRow(h, stuck.id)).toMatchObject({ status: 'completed', close_reason: 'auto_closed' });
      expect(alerts.capture).toHaveBeenCalledTimes(2);
    });
  });

  it('más de un lote de staging se borra entero, y un run que falla no detiene a los demás', async () => {
    await withTwoStores(async (h) => {
      const { env, retention, logger } = await build(h);
      const stuck = await seed(h, h.a, { status: 'partial' });
      const big = await seed(h, h.b, { status: 'completed' });
      await h.tx.$executeRawUnsafe(
        `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status)
         SELECT $1, $2, $3, $4, '9:s2:' || n, n, 'create', 'valid' FROM generate_series(10, 5010) n`,
        big.id,
        big.store_id,
        big.organization_id,
        big.table_id,
      );
      jest.spyOn(env.control, 'closePartial').mockRejectedValueOnce(new Error('sin conexión'));

      const summary = await retention.sweep(NOW);

      expect(summary).toMatchObject({ runs_closed: 0, runs_purged: 1, staging_rows: 5005 });
      expect(summary.errors).toEqual([`close run=${stuck.public_id}: sin conexión`]);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(await stagingOf(h, big)).toBe(0);
      // Sin cerrar no pierde las filas; la siguiente pasada lo cierra y lo purga.
      expect(await stagingOf(h, stuck)).toBe(4);
      expect(await retention.sweep(NOW)).toMatchObject({ runs_closed: 1, runs_purged: 1, errors: [] });
    });
  });

  it('una página cortada se reconoce antes de borrar sus filas; si eso falla, la importación queda igual hasta la siguiente pasada (u6-32)', async () => {
    await withTwoStores(async (h) => {
      const { env, retention } = await build(h);
      const cut = await seed(h, h.a, { status: 'partial' });
      const plain = await seed(h, h.b, { status: 'partial' });
      const [row] = await h.tx.import_staging_rows.findMany({ where: { run_id: cut.id, store_id: h.a.store_id }, orderBy: { id: 'asc' } });
      const page_mark = { last_row_id: null, at: [ago(8 * DAY).toISOString()], missing: [Number(row.id)], keyless: [] };
      await h.tx.import_tables.updateMany({ where: { id: cut.table_id, store_id: h.a.store_id }, data: { page_mark } });
      const real = env.interrupted.adopt.bind(env.interrupted);
      const seen: number[] = [];
      jest
        .spyOn(env.interrupted, 'adopt')
        .mockRejectedValueOnce(new Error('sin conexión'))
        .mockImplementation(async (...args) => {
          seen.push(await stagingOf(h, cut));
          return real(...args);
        });

      const first = await retention.sweep(NOW);
      expect(first).toMatchObject({ runs_closed: 1, runs_purged: 1, errors: [`close run=${cut.public_id}: sin conexión`] });
      expect(await runRow(h, plain.id)).toMatchObject({ status: 'completed', close_reason: 'auto_closed' });
      expect((await runRow(h, cut.id)).status).toBe('partial');
      expect(await stagingOf(h, cut)).toBe(4);
      expect((await tableOf(h, cut)).page_mark).toEqual(page_mark);

      // Los encabezados ya se borraron en esa pasada: reconocer no los necesita.
      expect(await retention.sweep(NOW)).toMatchObject({ runs_closed: 1, runs_purged: 1, errors: [] });
      expect(seen).toEqual([4]);
      expect(await stagingOf(h, cut)).toBe(0);
      expect((await tableOf(h, cut)).page_mark).toBeNull();
      const [outcome] = await h.tx.import_row_outcomes.findMany({ where: { run_id: cut.id, store_id: h.a.store_id }, orderBy: { row_number: 'asc' } });
      expect(outcome).toMatchObject({ row_number: 2, outcome: 'error', failure_code: 'IMPORT_ROW_INTERRUPTED' });
      expect(await leaks(h, PERSONAL)).toEqual([]);
    });
  });

  it('la marca de una página cortada pierde lo que decían sus registros con los demás datos: ni antes de poder deshacer, ni se queda después (u6-34)', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      const values = { tax_id: NIT, name: NAME };
      const mark = { last_row_id: '1', at: [ago(8 * DAY).toISOString()], missing: [], keyless: [], updates: [7], originals: { suppliers: { 4321: values } } };
      const { originals: _originals, ...ids } = mark;
      const setMark = (run: HarnessRun, status = 'applied') => h.tx.import_tables.updateMany({ where: { id: run.table_id, store_id: run.store_id }, data: { page_mark: mark, status } });
      const [due, open, failed] = [
        await seed(h, h.a, { status: 'completed' }),
        // Still undoable: only its headers are due.
        await seed(h, h.b, { status: 'partial', undo_until: ahead(DAY) }),
        await seed(h, h.b, { status: 'partial', undo_until: ahead(DAY) }),
      ];
      await setMark(due);
      await setMark(open);
      await setMark(failed, 'failed');
      // Purged before the mark counted as data with a deadline.
      const early = await seed(h, h.a, { status: 'completed' });
      await retention.sweep(NOW);
      await setMark(early);
      // A page that only created keeps no originals, but what its writer said of accounts and members goes too (u5-30).
      const created = await seed(h, h.a, { status: 'completed' });
      const { updates: _updates, ...only } = ids;
      await retention.sweep(NOW);
      await h.tx.import_tables.updateMany({
        where: { id: created.table_id, store_id: h.a.store_id },
        data: { page_mark: { ...only, evidence: { employee_accounts: { 7: { main_store_id: 1, app_type: 'STORE_ADMIN' } } } } },
      });

      expect((await retention.sweep(NOW)).errors).toEqual([]);

      expect((await tableOf(h, due)).page_mark).toEqual(ids);
      expect((await tableOf(h, early)).page_mark).toEqual(ids);
      expect((await tableOf(h, created)).page_mark).toEqual(only);
      expect((await tableOf(h, open)).page_mark).toEqual(mark);
      expect((await tableOf(h, failed)).page_mark).toEqual(ids);
    });
  });

  it('la caché de mapeo se borra a los 180 días sin uso', async () => {
    await withTwoStores(async (h) => {
      const { retention } = await build(h);
      for (const [store, days] of [[h.a, 181], [h.b, 179]] as const) {
        await h.insert('import_mapping_cache', {
          store_id: store.store_id,
          organization_id: store.organization_id,
          signature_hash: 'c'.repeat(64),
          last_used_at: ago(days * DAY),
        });
      }
      expect((await retention.sweep(NOW)).cache_deleted).toBe(1);
      expect(await h.tx.import_mapping_cache.count({ where: { store_id: h.a.store_id } })).toBe(0);
      expect(await h.tx.import_mapping_cache.count({ where: { store_id: h.b.store_id } })).toBe(1);
    });
  });
});
