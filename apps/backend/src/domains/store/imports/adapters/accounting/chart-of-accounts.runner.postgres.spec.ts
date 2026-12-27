import * as fs from 'fs';
import * as path from 'path';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test, type TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { ChartOfAccountsService } from '../../../accounting/chart-of-accounts/chart-of-accounts.service';
import { JournalEntriesService } from '../../../accounting/journal-entries/journal-entries.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import type { ImportTargetHandler } from '../../contracts/import-target-handler.types';
import type { ImportRunItem, RevertOutcome } from '../../contracts/imports-contract';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ChartOfAccountsImportTarget, ChartOfAccountsImportTargetsRegistrar, planChartImport } from './chart-of-accounts.import-target';

/**
 * u3-09 · plan de cuentas por el runner real
 * (odd/tasks/importador-universal.md §6.1, §6.2, §9.4; D9, R4, R8).
 *
 * Como contador que confirma su PUC en el Importador, quiero que carguen todas
 * las cuentas aunque vengan desordenadas y sean más de cien, que «Deshacer» me
 * devuelva el plan como estaba y que, al volver a cargarlo, reciba mi saldo
 * inicial.
 *
 * Pasos en pantalla: Importador → subir el Excel del PUC → responder las
 * tarjetas → Cargar → Historial → «Deshacer» → subirlo otra vez → Cargar.
 *
 * The REAL registrar, writers (plan, seeder, mappings, journal entries) and
 * runner over a disposable Postgres. Doubles: Redis, cache and permissions.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/accounting/chart-of-accounts.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u309-l1';
const PERMISSIONS = ['store:imports:revert', 'store:accounting:chart_of_accounts:create'];

const migration = (name: string): string =>
  fs.readFileSync(path.resolve(__dirname, `../../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');

/** Partial indexes live only in the migrations (`db push` does not create them). */
const PARTIAL_INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20260511170000_chart_of_accounts_per_entity_uniqueness').match(/CREATE UNIQUE INDEX IF NOT EXISTS[^;]*;/g) ?? []),
  ...(migration('20260503020000_accounting_entities_inventory_valuation').match(/CREATE UNIQUE INDEX IF NOT EXISTS "?chart_of_accounts_entity_code_uidx[^;]*;/g) ?? []),
];

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
  entity: number;
}

type Row = Record<string, unknown>;

describeDestructiveE2E('u3-09 · plan de cuentas por el runner real (Postgres)', () => {
  jest.setTimeout(180_000);

  const tag = `${process.pid}${Date.now().toString(36)}`;
  let sequence = 0;
  let module: TestingModule;
  let prisma: StorePrismaService;
  let runner: ImportApplyRunner;
  let registry: ImportTargetRegistry;
  let accounts: ChartOfAccountsService;

  const db = () => prisma.withoutScope();

  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> => {
    const context: RequestContext = {
      organization_id: store.organization_id,
      store_id: store.store_id,
      user_id: store.user_id,
      app_type: 'STORE_ADMIN',
      is_super_admin: false,
      is_owner: false,
      permissions: PERMISSIONS,
    } as RequestContext;
    return RequestContextService.runIsolated(context, fn);
  };

  /** A store with its accounting entity and the plan of `codes` (parents first). */
  async function createStore(codes: [code: string, name: string, extra?: Row][]): Promise<SpecStore> {
    const slug = `u309-${tag}-${++sequence}`;
    const { id: organization_id } = await db().organizations.create({
      data: { name: slug, slug, email: `${slug}@harness.test` },
    });
    const store = await db().stores.create({ data: { organization_id, name: slug, slug: `s-${slug}`, tax_id: `9${Date.now() % 100_000_000}${sequence}` } });
    const user = await db().users.create({
      data: { organization_id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Contador', last_name: 'A', password: 'not-a-real-hash' },
    });
    const entity = await module
      .get(FiscalScopeService)
      .resolveAccountingEntityForFiscal({ organization_id, store_id: store.id });
    const ids = new Map<string, number>();
    for (const [code, name, extra] of codes) {
      const parent = [...ids.keys()].filter((c) => code.startsWith(c)).sort((x, y) => y.length - x.length)[0];
      const created = await db().chart_of_accounts.create({
        data: {
          organization_id,
          accounting_entity_id: entity.id,
          code,
          name,
          account_type: code.startsWith('2') ? 'liability' : 'asset',
          nature: code.startsWith('2') ? 'credit' : 'debit',
          level: Math.min(5, Math.ceil(code.length / 2) + 1),
          parent_id: parent ? ids.get(parent) : null,
          accepts_entries: code.length >= 6,
          ...extra,
        } as Prisma.chart_of_accountsUncheckedCreateInput,
      });
      ids.set(code, created.id);
    }
    return { organization_id, store_id: store.id, user_id: user.id, entity: entity.id };
  }

  /** A confirmed run of one PUC table (or one per sheet), as «Cargar» leaves it. */
  async function createRun(store: SpecStore, rows: Row[], decisions: Record<string, string> = {}, moreSheets: Row[][] = []): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0 },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'puc.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const table = await db().import_tables.create({
      data: { ...tenant, run_id: run.id, source_id: source.id, table_key: 's1', target_key: 'chart_of_accounts', movement: 'chart_upsert', status: 'ready' },
    });
    await db().import_staging_rows.createMany({
      data: rows.map((data, i) => ({
        ...tenant,
        run_id: run.id,
        table_id: table.id,
        row_ref: `${source.id}:s1:${i + 1}`,
        row_number: i + 1,
        action: 'create',
        status: 'valid',
        data: data as Prisma.InputJsonValue,
      })),
    });
    for (const [index, sheet] of moreSheets.entries()) {
      const key = `s${index + 2}`;
      const extra = await db().import_tables.create({
        data: { ...tenant, run_id: run.id, source_id: source.id, table_key: key, target_key: 'chart_of_accounts', movement: 'chart_upsert', status: 'ready' },
      });
      await db().import_staging_rows.createMany({
        data: sheet.map((data, i) => ({
          ...tenant,
          run_id: run.id,
          table_id: extra.id,
          row_ref: `${source.id}:${key}:${i + 1}`,
          row_number: i + 1,
          action: 'create',
          status: 'valid',
          data: data as Prisma.InputJsonValue,
        })),
      });
    }
    for (const [kind, value] of Object.entries(decisions)) {
      await db().import_decisions.create({
        data: { ...tenant, run_id: run.id, table_id: table.id, kind, impact: 'high', chosen: { value }, chosen_by: 'user', status: 'resolved' },
      });
    }
    return {
      run_id: run.id,
      public_id: run.public_id,
      ...tenant,
      user_id: store.user_id,
      roles: [],
      permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`,
      kind: 'confirm',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
    };
  }

  async function load(store: SpecStore, rows: Row[], decisions?: Record<string, string>, moreSheets?: Row[][]): Promise<ImportApplyJobData> {
    const job = await createRun(store, rows, decisions, moreSheets);
    await inStore(store, () => runner.execute(job, JOB));
    return job;
  }

  const rowsOf = (job: ImportApplyJobData) =>
    db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' }, select: { row_ref: true, status: true, errors: true } });
  const itemsOf = (job: ImportApplyJobData) =>
    db().import_run_items.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
  /** What happened to each row: its error, or the action of its own item (the first of the row). */
  const outcomesOf = async (job: ImportApplyJobData): Promise<string[]> => {
    const own = new Map<string | null, string>();
    for (const i of await itemsOf(job)) if (!own.has(i.row_ref)) own.set(i.row_ref, i.action);
    return (await rowsOf(job)).map((r) => (r.status === 'error' ? 'error' : (own.get(r.row_ref) ?? 'skipped')));
  };
  const statusOf = async (job: ImportApplyJobData) =>
    (await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).status;
  const account = (store: SpecStore, code: string) =>
    db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, code } });
  const planOf = async (store: SpecStore) =>
    (await db().chart_of_accounts.findMany({ where: { accounting_entity_id: store.entity }, orderBy: { code: 'asc' } })).map(
      (a) => [a.code, a.name, a.is_active, a.accepts_entries] as const,
    );

  /** «Deshacer»: the items of the run together, or one by one from the last. */
  async function undo(store: SpecStore, job: ImportApplyJobData, how: 'together' | 'one by one' = 'together'): Promise<RevertOutcome[]> {
    const items = (await itemsOf(job)).map((i) => ({
      ...i,
      id: Number(i.id),
      table_id: String(i.table_id),
      applied_at: i.applied_at.toISOString(),
    })) as unknown as ImportRunItem[];
    const calls = how === 'together' ? [items] : [...items].reverse().map((i) => [i]);
    const target = registry.require('chart_of_accounts') as unknown as ImportTargetHandler;
    const outcomes: RevertOutcome[] = [];
    for (const call of calls) {
      const done = await inStore(store, () =>
        db().$transaction((tx) => target.revert(call, [], { tx, revert_public_id: job.public_id, now: new Date() })),
      );
      for (const o of done.filter((x) => x.status === 'reverted')) {
        await db().import_run_items.update({ where: { id: o.item_id }, data: { revert_status: 'reverted', reverted_at: new Date() } });
      }
      outcomes.push(...done);
    }
    return outcomes;
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const redis = new FakeRedis();
    module = await Test.createTestingModule({
      providers: [
        StorePrismaService,
        GlobalPrismaService,
        FiscalScopeService,
        DefaultChartOfAccountsSeederService,
        AccountMappingService,
        ChartOfAccountsService,
        JournalEntriesService,
        ImportTargetRegistry,
        ChartOfAccountsImportTargetsRegistrar,
        { provide: CACHE_MANAGER, useValue: { get: async () => undefined, set: async () => undefined } },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    await module.init();
    prisma = module.get(StorePrismaService);
    registry = module.get(ImportTargetRegistry);
    accounts = module.get(ChartOfAccountsService);
    expect(PARTIAL_INDEXES.filter((sql) => sql.includes('chart_of_accounts'))).toHaveLength(2);
    for (const sql of PARTIAL_INDEXES) await db().$executeRawUnsafe(sql);
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(redis as never),
      registry,
      new PrismaImportApplyTransactions(prisma),
      new FixedPermissions('all'),
      new ManualSignals(),
      new SystemImportApplyClock(),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  const BASE: [string, string][] = [['1', 'Activo'], ['11', 'Disponible'], ['1105', 'Caja'], ['110505', 'Caja general']];

  it('160 cuentas con las hijas antes que sus padres cargan en una sola tabla, cada una bajo su padre', async () => {
    const store = await createStore([['1', 'Activo']]);
    const children = Array.from({ length: 150 }, (_, i) => ({
      code: `1${20 + (i % 5)}${String(10 + (i % 2)).padStart(2, '0')}${String(10 + i).padStart(3, '0')}0`.slice(0, 8),
      name: `Auxiliar ${i + 1}`,
    }));
    const levels = new Set(children.flatMap((c) => [2, 4, 6].map((n) => c.code.slice(0, n))));
    const parents = [...levels].sort().reverse().map((code) => ({ code, name: `Grupo ${code}` }));
    const unique = [...new Map(children.map((c) => [c.code, c])).values()];
    const rows = [...unique, ...parents];
    expect(rows.length).toBeGreaterThan(100);

    const job = await load(store, rows);

    expect((await outcomesOf(job)).filter((o) => o !== 'created')).toEqual([]);
    expect(await statusOf(job)).toBe('completed');
    expect(await itemsOf(job)).toHaveLength(rows.length);
    const plan = await db().chart_of_accounts.findMany({ where: { accounting_entity_id: store.entity } });
    const code = new Map(plan.map((a) => [a.id, a.code]));
    for (const a of plan.filter((x) => x.code !== '1')) {
      expect([a.code, code.get(a.parent_id as number)]).toEqual([a.code, a.code.length === 2 ? '1' : a.code.slice(0, -2)]);
    }
  });

  it('intermedias y hoja que pasa a agrupación quedan como ítems del run, y el deshacer deja el plan como estaba', async () => {
    for (const how of ['together', 'one by one'] as const) {
      const store = await createStore(BASE);
      const before = await planOf(store);
      const job = await load(
        store,
        [{ code: '1.105.05.01', name: 'Caja menor' }, { code: '1105-05-02', name: 'Caja cafetería' }, { code: '111005', name: 'Bancos' }, { code: '1105', name: 'Caja y efectivo' }],
        { puc_intermediate: 'create', puc_leaf_mapped: 'create' },
      );
      expect(await outcomesOf(job)).toEqual(['created', 'created', 'created', 'updated']);
      expect(await account(store, '1110')).toMatchObject({ is_active: true, accepts_entries: false });

      let outcomes = await undo(store, job, how);
      if (how === 'one by one') {
        // A group account waits for its subaccounts: it stays active, never
        // inactive over an active one, and the next pass undoes it.
        expect(outcomes.filter((o) => o.status !== 'reverted').map((o) => o.reason)).toEqual(['used_downstream']);
        const orphans = await db().chart_of_accounts.count({
          where: { accounting_entity_id: store.entity, is_active: true, parent: { is_active: false } },
        });
        expect(orphans).toBe(0);
        outcomes = await undo(store, job, how);
      }
      expect(outcomes.filter((o) => o.status !== 'reverted')).toEqual([]);
      const known = new Set(before.map(([code]) => code));
      const after = await planOf(store);
      expect(after.filter(([code]) => known.has(code))).toEqual(before);
      expect(after.filter(([code, , active]) => !known.has(code) && active)).toEqual([]);
    }
  });

  it('una hoja libre pasa a agrupación al cargar y vuelve a recibir movimientos al deshacer', async () => {
    const store = await createStore([...BASE, ['110599', 'Caja libre']]);
    const job = await load(store, [{ code: '11059901', name: 'Caja libre norte' }]);
    expect((await itemsOf(job)).map((i) => i.action).sort()).toEqual(['created', 'updated']);
    expect(await account(store, '110599')).toMatchObject({ accepts_entries: false });
    await undo(store, job);
    expect(await account(store, '110599')).toMatchObject({ accepts_entries: true });
    expect(await account(store, '11059901')).toMatchObject({ is_active: false });
  });

  it('el PUC en dos hojas que cambian la misma cuenta: un solo ítem con todo, y el deshacer deja el plan como estaba', async () => {
    const store = await createStore([...BASE, ['110599', 'Caja libre']]);
    const before = await planOf(store);
    const job = await load(
      store,
      [{ code: '110599', name: 'Caja sede' }, { code: '110598', name: 'Caja nueva' }],
      {},
      [[{ code: '11059901', name: 'Caja sede norte' }, { code: '11059801', name: 'Caja nueva norte' }]],
    );
    expect(await outcomesOf(job)).toHaveLength(4);
    expect(await statusOf(job)).toBe('completed');
    expect(await account(store, '110599')).toMatchObject({ name: 'Caja sede', accepts_entries: false });
    const libre = await account(store, '110599');
    expect((await itemsOf(job)).filter((i) => i.entity_id === libre!.id)).toEqual([
      expect.objectContaining({
        action: 'updated',
        before: { name: 'Caja libre', accepts_entries: true },
        after: { name: 'Caja sede', accepts_entries: false },
      }),
    ]);

    expect((await undo(store, job)).filter((o) => o.status !== 'reverted')).toEqual([]);
    const known = new Set(before.map(([code]) => code));
    const after = await planOf(store);
    expect(after.filter(([code]) => known.has(code))).toEqual(before);
    expect(after.filter(([code, , active]) => !known.has(code) && active)).toEqual([]);
  });

  it('dos hojas: si alguien cambia el nombre después de cargar, el deshacer no lo pisa', async () => {
    const store = await createStore([...BASE, ['110599', 'Caja libre']]);
    const job = await load(store, [{ code: '110599', name: 'Caja sede' }], {}, [[{ code: '11059901', name: 'Caja sede norte' }]]);
    const libre = await account(store, '110599');
    await db().chart_of_accounts.update({ where: { id: libre!.id }, data: { name: 'De otra persona' } });
    const outcomes = await undo(store, job);
    expect(outcomes.filter((o) => o.status !== 'reverted').map((o) => o.reason)).toEqual(['changed_after_import']);
    expect(await account(store, '110599')).toMatchObject({ name: 'De otra persona' });
  });

  it('la vista previa de una hoja sabe qué cuentas trae la otra, y avisa quién usa la cuenta por su código', async () => {
    const store = await createStore([...BASE, ['110599', 'Caja libre']]);
    await db().products.create({
      data: { store_id: store.store_id, name: 'Café', slug: `cafe-${tag}`, base_price: 1, account_code: '110599' } as Prisma.productsUncheckedCreateInput,
    });
    await db().expense_categories.create({
      data: { organization_id: store.organization_id, name: 'Varios', account_code: '110599' } as Prisma.expense_categoriesUncheckedCreateInput,
    });
    const job = await createRun(store, [{ code: '1110', name: 'Bancos' }], {}, [[{ code: '11100501', name: 'Ahorros' }, { code: '11059901', name: 'Sede' }]]);
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, table_key: 's2' } });
    const target = registry.require('chart_of_accounts') as unknown as ChartOfAccountsImportTarget;
    const scope = { table_id: String(table.id), pass: new Map<string, unknown>() };
    const cards = await inStore(store, () => target.decisionCards(scope));
    expect(cards.map((c) => c.message)).toEqual([expect.stringContaining('1110 viene en otra hoja de tu archivo')]);
    const plan = scope.pass.get('chart_of_accounts') as ReturnType<typeof planChartImport>;
    const issues = [...plan.rows.values()].flatMap((r) => r.issues);
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'used_by_code', message: expect.stringContaining('110599 está elegida en productos, categorías de gasto') }),
    );
  });

  it('un asiento que llega a la hoja mientras se carga: la tabla se repite y la hoja va a su tarjeta', async () => {
    const store = await createStore([...BASE, ['110599', 'Caja libre'], ['110598', 'Otra']]);
    const real = accounts.importAccountsForEntity.bind(accounts);
    jest.spyOn(accounts, 'importAccountsForEntity').mockImplementationOnce(async (...args) => {
      await postOpening(store, '110599', '110598');
      return real(...args);
    });
    const job = await load(store, [{ code: '11059901', name: 'Sede' }]);
    expect((await rowsOf(job))[0].errors).toEqual([expect.objectContaining({ message: expect.stringContaining('110599 ya tiene movimientos') })]);
    expect(await account(store, '110599')).toMatchObject({ accepts_entries: true });
    expect(await account(store, '11059901')).toBeNull();
  });

  it('crear los auxiliares → deshacer → reimportar con «Omitir»: no vuelve ninguno de los dos niveles', async () => {
    const store = await createStore(BASE);
    const file = [{ code: '11050501', name: 'Caja menor' }, { code: '1105050101', name: 'Caja menor norte' }];
    const first = await load(store, file, { puc_leaf_mapped: 'create' });
    expect(await outcomesOf(first)).toEqual(['created', 'created']);
    expect((await undo(store, first)).every((o) => o.status === 'reverted')).toBe(true);
    const before = await planOf(store);

    const second = await load(store, file, { puc_leaf_mapped: 'omit' });
    expect(await outcomesOf(second)).toEqual(['skipped', 'skipped']);
    expect(await planOf(store)).toEqual(before);
    expect(await account(store, '110505')).toMatchObject({ is_active: true, accepts_entries: true });
  });

  it('un auxiliar que nace inactivo se crea sin quitarle los movimientos a su cuenta padre', async () => {
    const store = await createStore([...BASE, ['110599', 'Caja libre']]);
    const job = await load(store, [{ code: '11059901', name: 'Caja libre norte', is_active: 'No' }]);
    expect(await outcomesOf(job)).toEqual(['created']);
    expect(await account(store, '11059901')).toMatchObject({ is_active: false });
    expect(await account(store, '110599')).toMatchObject({ is_active: true, accepts_entries: true });
  });

  it('un grupo nuevo con su única subcuenta inactiva recibe movimientos, y el deshacer lo desactiva', async () => {
    const store = await createStore([...BASE]);
    const job = await load(store, [{ code: '1110', name: 'Bancos' }, { code: '111005', name: 'Nacionales', is_active: 'No' }]);
    expect(await outcomesOf(job)).toEqual(['created', 'created']);
    expect(await account(store, '1110')).toMatchObject({ is_active: true, accepts_entries: true });
    await undo(store, job);
    expect(await account(store, '1110')).toMatchObject({ is_active: false });
  });

  it('«Sembrar y seguir» siembra el PUC antes de la tabla y el archivo lo completa', async () => {
    const store = await createStore([]);
    const job = await load(store, [{ code: '11200599', name: 'Mi cuenta de ahorros' }], {
      puc_seed: 'seed',
      puc_intermediate: 'create',
      puc_leaf_mapped: 'create',
    });
    expect(await outcomesOf(job)).toEqual(['created']);
    expect(await account(store, '1')).toMatchObject({ name: 'Activos' });
    expect(await db().audit_logs.findFirst({ where: { store_id: store.store_id, action: 'import.chart_seeded' } })).toMatchObject({
      resource: 'import_run', resource_id: job.run_id, user_id: store.user_id, metadata: { public_id: job.public_id },
    });
    expect(await account(store, '11200599')).toMatchObject({ name: 'Mi cuenta de ahorros', is_active: true });
  });

  it('otra operación crea la misma cuenta a la vez: la tabla se carga de nuevo una vez y termina bien', async () => {
    const store = await createStore([...BASE, ['1110', 'Bancos']]);
    const write = jest.spyOn(accounts, 'importAccountsForEntity');
    const blocked = async (): Promise<boolean> => {
      const [r] = await db().$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%chart_of_accounts%' AND pid <> pg_backend_pid()`;
      return Number(r.n) > 0;
    };
    const parent = await account(store, '1110');
    let loading: Promise<ImportApplyJobData> | undefined;
    await db().$transaction(
      async (tx) => {
        await tx.chart_of_accounts.create({
          data: {
            organization_id: store.organization_id, accounting_entity_id: store.entity, code: '111005', name: 'De otra persona',
            account_type: 'asset', nature: 'debit', level: 4, parent_id: parent!.id, accepts_entries: true,
          },
        });
        loading = load(store, [{ code: '111005', name: 'Bancos nacionales' }, { code: '111010', name: 'Bancos del exterior' }]);
        for (let i = 0; i < 200 && !(await blocked()); i++) await new Promise((r) => setTimeout(r, 25));
        expect(await blocked()).toBe(true);
      },
      { timeout: 20_000 },
    );
    const job = await loading!;
    expect(write).toHaveBeenCalledTimes(2);
    expect(await outcomesOf(job)).toEqual(['updated', 'created']);
    expect(await account(store, '111005')).toMatchObject({ name: 'Bancos nacionales' });
  });

  it('si el conflicto se repite, la tabla no carga y cada fila dice qué cuenta fue', async () => {
    const store = await createStore([...BASE, ['1110', 'Bancos']]);
    const write = jest.spyOn(accounts, 'importAccountsForEntity').mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta: {} }),
    );
    const job = await load(store, [{ code: '111005', name: 'Bancos' }]);
    expect(write).toHaveBeenCalledTimes(2);
    expect((await rowsOf(job))[0].errors).toEqual([
      expect.objectContaining({
        code: 'IMPORT_TABLE_CODE_CONFLICT',
        message: 'Otra operación creó la cuenta 111005 a la vez; vuelve a intentar',
      }),
    ]);
    expect(await account(store, '111005')).toBeNull();
    expect(await itemsOf(job)).toEqual([]);
  });

  it('importar → deshacer → reimportar: el saldo inicial entra en las cuentas reactivadas', async () => {
    // Sin 110505: el archivo trae la cuenta a la que apuntan los mapeos por
    // defecto, que nadie configuró; no debe retener el deshacer.
    const store = await createStore([['1', 'Activo'], ['11', 'Disponible'], ['3', 'Patrimonio', { account_type: 'equity', nature: 'credit' }]]);
    const file = [
      { code: '1105', name: 'Caja' },
      { code: '110505', name: 'Caja general' },
      { code: '31', name: 'Capital social' },
      { code: '3105', name: 'Capital suscrito' },
      { code: '310505', name: 'Capital autorizado' },
    ];
    const first = await load(store, file);
    expect((await undo(store, first)).map((o) => o.status)).toEqual(file.map(() => 'reverted'));
    expect(await account(store, '110505')).toMatchObject({ is_active: false });

    const second = await load(store, file);
    expect(await outcomesOf(second)).toEqual(file.map(() => 'updated'));
    const cash = await account(store, '110505');
    const capital = await account(store, '310505');
    const period = await db().fiscal_periods.create({
      data: {
        organization_id: store.organization_id, accounting_entity_id: store.entity, name: 'Enero 2026',
        start_date: new Date('2026-01-01'), end_date: new Date('2026-01-31'), status: 'open',
      },
    });
    const line = (account_id: number, debit_amount: number, credit_amount: number) => ({ account_id, debit_amount, credit_amount });
    const [entry] = await inStore(store, () =>
      module.get(JournalEntriesService).importEntries([
        {
          reference: 'Saldo inicial', entry_date: '2026-01-01', fiscal_period_id: period.id, description: 'Saldo inicial',
          lines: [line(cash!.id, 500_000, 0), line(capital!.id, 0, 500_000)],
        },
      ] as never),
    );
    expect(entry).toMatchObject({ total_debit: 500_000, total_credit: 500_000, line_count: 2 });

    // Con el saldo dentro, deshacer ya no toca esas cuentas ni sus padres.
    const later = await undo(store, second);
    expect(new Set(later.map((o) => o.reason))).toEqual(new Set(['used_downstream']));
    expect(await account(store, '110505')).toMatchObject({ is_active: true });
  });

  const postOpening = async (store: SpecStore, debit: string, credit: string) => {
    const period = await db().fiscal_periods.create({
      data: {
        organization_id: store.organization_id, accounting_entity_id: store.entity, name: 'Enero 2026',
        start_date: new Date('2026-01-01'), end_date: new Date('2026-01-31'), status: 'open',
      },
    });
    const [d, c] = [await account(store, debit), await account(store, credit)];
    const [entry] = await inStore(store, () =>
      module.get(JournalEntriesService).importEntries([
        {
          reference: 'Saldo inicial', entry_date: '2026-01-01', fiscal_period_id: period.id, description: 'Saldo inicial',
          lines: [{ account_id: d!.id, debit_amount: 1000, credit_amount: 0 }, { account_id: c!.id, debit_amount: 0, credit_amount: 1000 }],
        },
      ] as never),
    );
    return entry;
  };

  it('importar con auxiliar → deshacer → subir el archivo corregido sin él: la cuenta recibe el saldo inicial', async () => {
    const store = await createStore([...BASE, ['3', 'Patrimonio'], ['31', 'Capital'], ['3105', 'Suscrito'], ['310505', 'Autorizado']]);
    const first = await load(store, [{ code: '110599', name: 'Caja sede' }, { code: '11059901', name: 'Caja sede norte' }]);
    expect(await account(store, '110599')).toMatchObject({ accepts_entries: false });
    await undo(store, first);
    const undone = await planOf(store);

    const second = await load(store, [{ code: '110599', name: 'Caja sede' }]);
    expect(await outcomesOf(second)).toEqual(['updated']);
    expect(await account(store, '110599')).toMatchObject({ is_active: true, accepts_entries: true });
    // Sin movimientos, deshacer otra vez deja el plan como estaba.
    await undo(store, second);
    expect(await planOf(store)).toEqual(undone);

    await load(store, [{ code: '110599', name: 'Caja sede' }]);
    expect(await postOpening(store, '110599', '310505')).toMatchObject({ line_count: 2 });
  });

  it('«Mantener la de mi archivo» crea la correctora y sus subcuentas en crédito', async () => {
    const store = await createStore([['1', 'Activo'], ['15', 'Propiedades']]);
    const job = await load(store, [{ code: '1599', name: 'Provisiones', nature: 'Crédito' }, { code: '159905', name: 'Provisión propiedades' }], { puc_nature_conflict: 'keep_file' });
    expect(await outcomesOf(job)).toEqual(['created', 'created']);
    expect(await account(store, '1599')).toMatchObject({ nature: 'credit', account_type: 'asset' });
    expect(await account(store, '159905')).toMatchObject({ nature: 'credit' });
  });

  it('la confirmación escrita no cubre una hoja que su tarjeta no listó: la tabla no carga y lo dice', async () => {
    const store = await createStore([...BASE]);
    const job = await createRun(store, [{ code: '11050501', name: 'Caja menor' }], { puc_leaf_mapped: 'create' });
    await db().import_decisions.updateMany({ where: { run_id: job.run_id }, data: { suggested: { value: null, column: null, details: { accounts: ['110510'] } } } });
    await inStore(store, () => runner.execute(job, JOB));
    expect((await rowsOf(job))[0].errors).toEqual([expect.objectContaining({ message: '110505 cambió después de que confirmaste: reintenta estas filas y elige de nuevo en su tarjeta.' })]);
    expect(await account(store, '11050501')).toBeNull();
    expect(await account(store, '110505')).toMatchObject({ accepts_entries: true });
  });
});
