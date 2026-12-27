/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { ChartOfAccountsService } from '../../../accounting/chart-of-accounts/chart-of-accounts.service';
import { FiscalPeriodLifecycleService } from '../../../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService, openingLockKey } from '../../../accounting/journal-entries/journal-entries.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyPermissions, PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../../revert/import-revert-interrupted';
import { ImportRevertRunner } from '../../revert/import-revert.runner';
import {
  ImportRevertEngine,
  ImportRevertQueuePort,
  ImportRevertService,
  PrismaImportRevertStore,
  PrismaImportRevertTransactions,
  type ImportRevertJobData,
  type ImportRevertRequest,
} from '../../revert/import-revert.service';
import { ImportRowOutcomesService } from '../../outcomes/import-row-outcomes.service';
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { ChartOfAccountsImportTargetsRegistrar } from './chart-of-accounts.import-target';
import { OpeningBalancesImportTargetsRegistrar, type OpeningBalancesImportTarget } from './opening-balances.import-target';
import type { OpeningCard, OpeningPlan } from './opening-balances.plan';

/**
 * u3-10 · saldos iniciales por el runner real
 * (odd/tasks/importador-universal.md §6.1, §6.3, §6.6, §6.7, §9.5, §18.6.1).
 *
 * Como contador que arranca en Vendix, quiero que mi balance quede
 * contabilizado con la fecha de corte, reemplazarlo si me equivoqué y
 * deshacerlo, sin que nunca quede dos veces ni a medias.
 *
 * Pasos en pantalla: Importador → subir el balance → responder las tarjetas →
 * «Cargar» → Contabilidad → Asientos muestra «Saldos iniciales al 31/12/2026».
 *
 * The REAL registrars, writers, load and undo over a disposable Postgres.
 * Doubles: Redis, cache, permissions reader and the queue of the undo.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/accounting/opening-balances.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u310-l1';
const VOID = 'store:accounting:journal_entries:void';
const CREATE_PERIOD = 'store:accounting:fiscal_periods:create';
const PERMISSIONS = [
  'store:imports:revert',
  'store:accounting:chart_of_accounts:create',
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:post',
  VOID,
  CREATE_PERIOD,
];
/** The same person with the accounting of the organization (§5.5). */
const SHARED = {
  permissions: [
    ...PERMISSIONS,
    'organization:accounting:journal_entries:create',
    'organization:accounting:journal_entries:post',
    'organization:accounting:journal_entries:void',
    'organization:accounting:fiscal_periods:create',
  ],
};
const CUTOFF = '31/12/2026';

const migration = (name: string): string =>
  fs.readFileSync(path.resolve(__dirname, `../../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
/** Partial indexes live only in the migrations (`db push` does not create them). */
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20260511170000_chart_of_accounts_per_entity_uniqueness').match(/CREATE UNIQUE INDEX IF NOT EXISTS[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
  ...(migration('20260517170000_add_invoice_accounting_entity_scope').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"[^;]*;/g) ?? []),
];
const COPY_MAPPING = migration('20270606090000_opening_equity_mapping_copy');

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
  entity: number;
}
type Row = Record<string, unknown>;
interface Sheet {
  target: 'opening_balances' | 'chart_of_accounts';
  rows: Row[];
  /** Text of the date of the document. */
  date?: string | null;
}
type Choice = string | ((card: OpeningCard) => string);

const balance = (rows: Row[], date: string | null = CUTOFF): Sheet => ({ target: 'opening_balances', rows, date });
const chart = (rows: Row[]): Sheet => ({ target: 'chart_of_accounts', rows });
const dc = (account_code: string, debit: number | null, credit: number | null = null, extra: Row = {}): Row => ({ account_code, debit, credit, ...extra });
const SQUARE = [dc('110505', 1_000_000), dc('220505', null, 400_000), dc('310505', null, 600_000)];

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

describeDestructiveE2E('u3-10 · saldos iniciales por el runner real (Postgres)', () => {
  jest.setTimeout(180_000);
  useImportScope();

  const tag = `${process.pid}${Date.now().toString(36)}`;
  let sequence = 0;
  let module: TestingModule;
  let prisma: StorePrismaService;
  let runner: ImportApplyRunner;
  /** Another worker, with its own Redis: only the locks of Postgres hold it. */
  let otherRunner: ImportApplyRunner;
  /** What the runner reads when a job starts. */
  const current = new FixedPermissions('all');
  let registry: ImportTargetRegistry;
  let reverts: ImportRevertService;
  let revertRunner: ImportRevertRunner;
  let entries: JournalEntriesService;
  const queue = new MemoryQueue();
  const hooks = { afterMove: jest.fn(async () => undefined) };

  const db = () => prisma.withoutScope() as any;
  const target = () => registry.require('opening_balances') as unknown as OpeningBalancesImportTarget;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>, extra: Partial<RequestContext> = {}): Promise<T> =>
    RequestContextService.runIsolated(
      {
        organization_id: store.organization_id, store_id: store.store_id, user_id: store.user_id,
        app_type: 'STORE_ADMIN', is_super_admin: false, is_owner: false, roles: [], permissions: PERMISSIONS, ...extra,
      } as unknown as RequestContext,
      fn,
    );

  async function createStore({ puc = true }: { puc?: boolean } = {}): Promise<SpecStore> {
    const slug = `u310-${tag}-${++sequence}`;
    const { id: organization_id } = await db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test` } });
    const store = await db().stores.create({ data: { organization_id, name: slug, slug: `s-${slug}`, tax_id: `9${Date.now() % 100_000_000}${sequence}` } });
    const user = await db().users.create({
      data: { organization_id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Contador', last_name: 'A', password: 'not-a-real-hash' },
    });
    const entity = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id, store_id: store.id });
    const out = { organization_id, store_id: store.id, user_id: user.id, entity: entity.id };
    if (puc) await inStore(out, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id, store_id: store.id }));
    return out;
  }

  /** A confirmed run with its tables, as «Cargar» leaves it. */
  async function createRun(store: SpecStore, sheets: Sheet[], chartDecisions: Record<string, string> = {}): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0, confirmed_at: new Date() },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'balance.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    for (const [n, sheet] of sheets.entries()) {
      const key = `s${n + 1}`;
      const table = await db().import_tables.create({
        data: {
          ...tenant, run_id: run.id, source_id: source.id, table_key: key, target_key: sheet.target,
          movement: sheet.target === 'opening_balances' ? 'opening_balance' : 'chart_upsert', status: 'ready',
          ...(sheet.date ? { document_header: [{ key: 'date', value: sheet.date }] } : {}),
        },
      });
      await db().import_staging_rows.createMany({
        data: sheet.rows.map((data, i) => ({
          ...tenant, run_id: run.id, table_id: table.id, row_ref: `${source.id}:${key}:${i + 1}`, row_number: i + 1,
          action: 'create', status: 'valid', data: data as Prisma.InputJsonValue,
        })),
      });
      if (sheet.target === 'chart_of_accounts') {
        for (const [kind, value] of Object.entries(chartDecisions)) await answer(run, table.id, kind, value);
      }
    }
    return {
      run_id: run.id, public_id: run.public_id, ...tenant, user_id: store.user_id, roles: [], permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }

  const answer = (run: { id: number; store_id: number; organization_id: number }, table_id: bigint, kind: string, value: string, details?: object) =>
    db().import_decisions.create({
      data: {
        store_id: run.store_id, organization_id: run.organization_id, run_id: run.id, table_id, kind, impact: 'high',
        chosen: { value }, chosen_by: 'user', status: 'resolved', ...(details ? { suggested: { value: null, column: null, details } } : {}),
      },
    });

  const tableOf = (job: { run_id: number }) =>
    db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: 'opening_balances' }, orderBy: { id: 'desc' } });

  /** The preview of the balance, with the answers given so far. */
  async function preview(store: SpecStore, job: ImportApplyJobData, decisions: Record<string, string> = {}, extra?: Partial<RequestContext>) {
    const table = await tableOf(job);
    const scope = { table_id: String(table.id), decisions, pass: new Map<string, unknown>() } as any;
    const cards = await inStore(store, () => target().decisionCards(scope), extra);
    const plan = scope.pass.get('opening_balances') as OpeningPlan;
    return { table, cards, plan, messages: [...plan.rows.values()].flatMap((r) => r.issues.map((i) => i.message)) };
  }

  /** Answers every card with `choices`, as the person does, and leaves them stored. */
  async function respond(store: SpecStore, job: ImportApplyJobData, choices: Record<string, Choice>, extra?: Partial<RequestContext>): Promise<string[]> {
    const decisions: Record<string, string> = {};
    for (let pass = 0; pass < 6; pass += 1) {
      const { table, plan } = await preview(store, job, decisions, extra);
      const card = plan.pending;
      const choice = card && choices[card.kind];
      if (!card || !choice) return card ? [card.kind] : [];
      decisions[card.kind] = typeof choice === 'string' ? choice : choice(card);
      await answer({ id: job.run_id, ...store }, table.id, card.kind, decisions[card.kind], card.details);
    }
    throw new Error('the cards never end');
  }

  const first: Choice = (card) => card.options[0].value;
  /** The job always carries every permission: only what the runner reads again (`now`) may decide. */
  const execute = async (store: SpecStore, job: ImportApplyJobData, now: readonly string[] | 'all' = 'all', worker = runner) => {
    current.granted = now;
    try {
      return await inStore(store, () => worker.execute(job, JOB), { user_id: job.user_id });
    } finally {
      current.granted = 'all';
    }
  };

  async function load(store: SpecStore, sheets: Sheet[], choices: Record<string, Choice> = {}, chartDecisions: Record<string, string> = {}, extra?: Partial<RequestContext>): Promise<ImportApplyJobData> {
    const job = await createRun(store, sheets, chartDecisions);
    expect(await respond(store, job, { period: first, ...choices }, extra)).toEqual([]);
    await execute(store, job);
    return job;
  }

  const entriesOf = (store: SpecStore, where: object = {}): Promise<any[]> =>
    db().accounting_entries.findMany({
      where: { accounting_entity_id: store.entity, ...where },
      include: { accounting_entry_lines: { include: { account: true }, orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    });
  const openingsOf = (store: SpecStore) => entriesOf(store, { source_type: 'import_opening', status: 'posted' });
  const linesOf = (entry: any) =>
    entry.accounting_entry_lines.map((l: any) => [l.account.code, Number(l.debit_amount), Number(l.credit_amount)]);
  const statusOf = async (job: { run_id: number }) => (await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).status;
  const itemsOf = (job: { run_id: number }): Promise<any[]> =>
    db().import_run_items.findMany({
      where: { run_id: job.run_id },
      select: { entity: true, entity_id: true, action: true, revert_status: true, revert_reason: true },
      orderBy: { id: 'asc' },
    });
  const errorsOf = async (job: { run_id: number }): Promise<any[]> =>
    (await db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } })).flatMap((r: any) => r.errors ?? []);
  const period = (store: SpecStore, name: string, start: string, end: string, status = 'open') =>
    db().fiscal_periods.create({
      data: { organization_id: store.organization_id, accounting_entity_id: store.entity, name, start_date: new Date(start), end_date: new Date(end), status },
    });
  const december = (store: SpecStore) => period(store, 'Diciembre 2026', '2026-12-01', '2026-12-31');
  /** An entry nobody imported, posted by hand (or by Vex): no mark of where it comes from. */
  async function manual(store: SpecStore, lines: [string, number, number][], extra: Row = {}): Promise<any> {
    const accounts = await db().chart_of_accounts.findMany({ where: { accounting_entity_id: store.entity, code: { in: lines.map(([c]) => c) } } });
    const open = await db().fiscal_periods.findFirst({ where: { accounting_entity_id: store.entity, name: 'Diciembre 2026' } });
    const total = lines.reduce((sum, [, debit]) => sum + debit, 0);
    return db().accounting_entries.create({
      data: {
        organization_id: store.organization_id, store_id: store.store_id, accounting_entity_id: store.entity,
        entry_number: `AE-2026-${String(900_000 + ++sequence)}`, entry_type: 'manual', status: 'posted', posted_at: new Date(),
        fiscal_period_id: open.id, entry_date: new Date('2026-12-31'), total_debit: total, total_credit: total, ...extra,
        accounting_entry_lines: {
          create: lines.map(([code, debit_amount, credit_amount]) => ({ account_id: accounts.find((a: any) => a.code === code).id, debit_amount, credit_amount })),
        },
      },
    });
  }
  /** A balance of `n` postable accounts of classes 1, 2 and 3. */
  async function wideBalance(store: SpecStore, n: number): Promise<[string, number, number][]> {
    const leaves = async (prefix: string, take: number): Promise<string[]> =>
      (await db().chart_of_accounts.findMany({ where: { accounting_entity_id: store.entity, accepts_entries: true, is_active: true, code: { startsWith: prefix } }, orderBy: { code: 'asc' }, take })).map((a: any) => a.code);
    const debits = await leaves('1', n - 2);
    expect(debits).toHaveLength(n - 2);
    const [liability] = await leaves('2', 1);
    const [equity] = await leaves('3', 1);
    return [...debits.map((c): [string, number, number] => [c, 100, 0]), [liability, 0, 100], [equity, 0, 100 * (n - 3)]];
  }
  const undo = async (store: SpecStore, job: ImportApplyJobData, request: ImportRevertRequest = { scope: 'all' }) => {
    await inStore(store, () => reverts.start(job.public_id, request), { is_super_admin: true });
    const { data, id } = queue.jobs[queue.jobs.length - 1];
    return inStore(store, () => revertRunner.execute(data, id), { is_super_admin: true });
  };

  beforeAll(async () => {
    assertDisposableDatabase();
    const revertStore = new PrismaImportRevertStore();
    const clock = new SystemImportApplyClock();
    let engine!: ImportRevertEngine;
    let revertTx!: PrismaImportRevertTransactions;
    module = await Test.createTestingModule({
      providers: [
        StorePrismaService, GlobalPrismaService, FiscalScopeService, DefaultChartOfAccountsSeederService, AccountMappingService,
        ChartOfAccountsService, JournalEntriesService, FiscalPeriodLifecycleService, FiscalPeriodsService, FiscalProcessReadinessService,
        ImportTargetRegistry, ChartOfAccountsImportTargetsRegistrar, OpeningBalancesImportTargetsRegistrar,
        { provide: ImportRunTransitionHooks, useValue: hooks },
        { provide: CACHE_MANAGER, useValue: { get: async () => undefined, set: async () => undefined } },
        {
          provide: ImportRevertService,
          inject: [StorePrismaService, ImportTargetRegistry],
          useFactory: (db_: StorePrismaService, targets: ImportTargetRegistry) => {
            revertTx = new PrismaImportRevertTransactions(db_);
            engine = new ImportRevertEngine(targets, revertStore, revertTx, clock);
            return new ImportRevertService(
              engine, revertStore, revertTx, queue, clock, { notify: async () => [] } as any,
              new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), targets),
            );
          },
        },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    await module.init();
    prisma = module.get(StorePrismaService);
    registry = module.get(ImportTargetRegistry);
    reverts = module.get(ImportRevertService);
    entries = module.get(JournalEntriesService);
    expect(INDEXES.some((sql) => sql.includes('accounting_entries_entity_number_uidx'))).toBe(true);
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    const locks = () => new ImportApplyLockService(new FakeRedis() as never);
    expect(INDEXES.some((sql) => sql.includes('accounting_entries_source_entity_uq'))).toBe(true);
    const worker = () => new ImportApplyRunner(
      new ImportApplyRepository(), locks(), registry, new PrismaImportApplyTransactions(prisma), current, new ManualSignals(), clock,
    );
    runner = worker();
    otherRunner = worker();
    revertRunner = new ImportRevertRunner(engine, revertStore, revertTx, locks(), new FixedPermissions('all'), new ManualSignals(), clock);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    hooks.afterMove.mockClear();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  // ── Cargar ───────────────────────────────────────────────────────────────

  it('tienda con PUC: «Saldos iniciales al 31/12/2026» publicado, con su periodo creado, su número final y un solo ítem', async () => {
    const store = await createStore();
    const job = await createRun(store, [balance(SQUARE)]);
    expect((await preview(store, job)).cards).toEqual([
      expect.objectContaining({ kind: 'period', message: 'Se creará el periodo Diciembre 2026. Este periodo queda aunque deshagas la importación' }),
    ]);
    expect(await respond(store, job, { period: first })).toEqual([]);
    await execute(store, job);

    const [entry, ...rest] = await entriesOf(store);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      status: 'posted', entry_type: 'adjustment', source_type: 'import_opening', source_id: job.run_id,
      description: 'Saldos iniciales al 31/12/2026', store_id: store.store_id,
    });
    expect(entry.entry_number).toMatch(/^AE-\d{4}-\d{6}$/);
    expect(entry.entry_date.toISOString().slice(0, 10)).toBe('2026-12-31');
    expect(linesOf(entry)).toEqual([['110505', 1_000_000, 0], ['220505', 0, 400_000], ['310505', 0, 600_000]]);
    expect(await db().fiscal_periods.findMany({ where: { accounting_entity_id: store.entity } })).toEqual([
      expect.objectContaining({ id: entry.fiscal_period_id, name: 'Diciembre 2026', status: 'open' }),
    ]);
    expect(await itemsOf(job)).toEqual([expect.objectContaining({ entity: 'opening_balances', entity_id: entry.id, action: 'posted' })]);
    expect(await statusOf(job)).toBe('completed');
    expect(await errorsOf(job)).toEqual([]);
  });

  it('el periodo confirmado queda aunque la carga falle; no se escribe ningún asiento', async () => {
    const store = await createStore();
    const job = await createRun(store, [balance(SQUARE)]);
    expect(await respond(store, job, { period: first })).toEqual([]);
    await db().chart_of_accounts.updateMany({ where: { accounting_entity_id: store.entity, code: '220505' }, data: { is_active: false } });
    await execute(store, job);
    expect(await entriesOf(store)).toEqual([]);
    expect((await errorsOf(job)).map((e) => e.message)).toContainEqual(expect.stringContaining('La cuenta 220505 está inactiva'));
    expect(await db().fiscal_periods.count({ where: { accounting_entity_id: store.entity, name: 'Diciembre 2026' } })).toBe(1);
  });

  it('periodo cerrado o con declaración presentada: error y 0 asientos, también si pasó después de la vista previa', async () => {
    const store = await createStore();
    const p = await december(store);
    const job = await createRun(store, [balance(SQUARE)]);
    expect(await respond(store, job, {})).toEqual([]);
    await db().fiscal_periods.update({ where: { id: p.id }, data: { status: 'closed' } });
    expect((await preview(store, job)).messages).toContain('El periodo Diciembre 2026 está cerrado');
    await execute(store, job);
    expect(await entriesOf(store)).toEqual([]);
    expect((await errorsOf(job))[0].message).toContain('Diciembre 2026');
  });

  it('descuadrado: sin confirmar no carga; confirmado, el asiento lleva «Cuadre de apertura» y queda cuadrado', async () => {
    const store = await createStore();
    await december(store);
    const file = [dc('110505', 5000), dc('310505', null, 4000)];
    const open = await createRun(store, [balance(file)]);
    expect((await preview(store, open)).plan.pending).toMatchObject({ kind: 'opening_plug', message: 'El balance no cuadra: le faltan $1.000 al crédito' });
    await execute(store, open);
    expect(await entriesOf(store)).toEqual([]);
    expect(await errorsOf(open)).toEqual(file.map(() => expect.objectContaining({ code: 'decision_required', message: 'El balance no cuadra: le faltan $1.000 al crédito' })));

    await load(store, [balance(file)], { opening_plug: first });
    const [entry] = await openingsOf(store);
    expect(linesOf(entry)[2]).toEqual(['370505', 0, 1000]);
    expect(entry.accounting_entry_lines[2].description).toBe('Cuadre de apertura');
    expect([Number(entry.total_debit), Number(entry.total_credit)]).toEqual([5000, 5000]);
  });

  it('tienda sin PUC ni periodos: PUC + balance en la misma importación queda publicado', async () => {
    const store = await createStore({ puc: false });
    const job = await createRun(
      store,
      [chart([{ code: '110598', name: 'Caja sede' }]), balance([dc('110598', 700), dc('310505', null, 700)])],
      { puc_seed: 'seed', puc_intermediate: 'create' },
    );
    const { cards, messages } = await preview(store, job);
    expect(cards.map((c) => c.kind)).toEqual(['period']);
    expect(messages).toEqual([]);
    expect(await respond(store, job, { period: first })).toEqual([]);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect(linesOf((await openingsOf(store))[0])).toEqual([['110598', 700, 0], ['310505', 0, 700]]);
  });

  it('balance solo en una tienda sin PUC: `fiscal_not_ready` en la vista previa y en el worker, 0 asientos', async () => {
    const store = await createStore({ puc: false });
    const job = await createRun(store, [balance(SQUARE)]);
    const card = (await preview(store, job)).cards.find((c) => c.kind === 'fiscal_not_ready')!;
    expect(card).toMatchObject({ options: [], message: 'Antes de cargar contabilidad: Carga el plan de cuentas.', details: { missing: ['Carga el plan de cuentas.'] } });
    await execute(store, job);
    expect(await entriesOf(store)).toEqual([]);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_FISCAL_NOT_READY', message: expect.stringContaining('Antes de cargar contabilidad: ') });
  });

  it('`puc_seed = exclude`: ninguna fila del balance carga y cada una dice por qué', async () => {
    const store = await createStore({ puc: false });
    const job = await createRun(store, [chart([{ code: '110505', name: 'Caja' }]), balance(SQUARE)], { puc_seed: 'exclude' });
    const { plan, messages } = await preview(store, job);
    expect([...plan.rows.values()].map((r) => r.action)).toEqual(['skip', 'skip', 'skip']);
    expect(new Set(messages)).toEqual(new Set(['No se carga: elegiste no cargar las tablas contables de esta importación.']));
    await execute(store, job);
    expect(await entriesOf(store)).toEqual([]);
  });

  it('dos balances en la misma importación: carga el primero y el segundo dice por qué no', async () => {
    const store = await createStore();
    await december(store);
    const job = await createRun(store, [balance(SQUARE), balance(SQUARE)]);
    expect((await preview(store, job)).messages).toContain('Esta importación ya trae un balance de apertura para esta contabilidad');
    await execute(store, job);
    expect(await openingsOf(store)).toHaveLength(1);
    expect((await errorsOf(job)).some((e) => e.message.includes('ya trae un balance de apertura'))).toBe(true);
  });

  it('tercero: se enlaza al único proveedor o cliente con ese documento; con dos no, y nunca se crea', async () => {
    const store = await createStore();
    await december(store);
    const supplier = (tax_id: string, code: string) =>
      db().suppliers.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: `Prov ${code}`, code: `${code}-${tag}-${sequence}`, tax_id } });
    const only = await supplier('900.123.456-8', 'A');
    await supplier('800200300', 'B');
    await supplier('800200300-1', 'C');
    await load(store, [
      balance([
        dc('110505', 300),
        dc('220505', null, 100, { third_party_tax_id: '900123456', third_party_name: 'Andina' }),
        dc('220505', null, 150, { third_party_tax_id: '800200300', third_party_name: 'Repetido' }),
        dc('220505', null, 50, { third_party_tax_id: '70111222', third_party_name: 'Desconocido' }),
      ]),
    ]);
    const [entry] = await openingsOf(store);
    expect(entry.accounting_entry_lines.map((l: any) => [l.third_party_tax_id, l.third_party_name, l.third_party_type, l.third_party_id])).toEqual([
      [null, null, null, null],
      ['900123456', 'Andina', 'supplier', only.id],
      ['800200300', 'Repetido', null, null],
      ['70111222', 'Desconocido', null, null],
    ]);
    expect(await db().suppliers.count({ where: { organization_id: store.organization_id } })).toBe(3);
  });

  // ── Numeración ───────────────────────────────────────────────────────────

  const waitingOn = async (pattern: string, sessions = 1): Promise<boolean> => {
    const [r] = await db().$queryRawUnsafe(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE $1 AND pid <> pg_backend_pid()`, pattern,
    );
    return r.n >= sessions;
  };
  const until = async (check: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 400 && !(await check()); i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(await check()).toBe(true);
  };

  it('otra carga contable solo la hace esperar en el último paso: el asiento ya está escrito cuando pide el número', async () => {
    const store = await createStore();
    await december(store);
    const renumber = jest.spyOn(entries, 'renumberProvisionalEntries');
    const job = await createRun(store, [balance(SQUARE)]);
    let loading: Promise<unknown> | undefined;
    await db().$transaction(
      async (tx: any) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, `je-number:${store.entity}`);
        loading = execute(store, job);
        await until(() => waitingOn('%pg_advisory_xact_lock%'));
        expect(renumber).toHaveBeenCalledTimes(1);
      },
      { timeout: 60_000 },
    );
    await loading;
    expect((await openingsOf(store)).map((e) => e.entry_number)).toEqual([expect.stringMatching(/^AE-/)]);
  });

  it('un asiento manual que toma el mismo número mientras carga: la tabla se repite, queda el siguiente y ningún `IMP-`', async () => {
    const store = await createStore();
    await december(store);
    const renumber = jest.spyOn(entries, 'renumberProvisionalEntries');
    const job = await createRun(store, [balance(SQUARE)]);
    const taken = `AE-${new Date().getFullYear()}-000001`;
    const open = await db().fiscal_periods.findFirst({ where: { accounting_entity_id: store.entity } });
    let loading: Promise<unknown> | undefined;
    await db().$transaction(
      async (tx: any) => {
        await tx.accounting_entries.create({
          data: {
            organization_id: store.organization_id, store_id: store.store_id, accounting_entity_id: store.entity, entry_number: taken,
            fiscal_period_id: open.id, entry_date: new Date('2026-12-31'), status: 'draft',
          },
        });
        loading = execute(store, job);
        await until(() => waitingOn('%entry_number%'));
      },
      { timeout: 60_000 },
    );
    await loading;
    expect(renumber).toHaveBeenCalledTimes(2);
    expect(await errorsOf(job)).toEqual([]);
    expect((await entriesOf(store)).map((e) => e.entry_number).sort()).toEqual([taken, taken.replace(/1$/, '2')]);
  });

  // ── Lo que ya hay ────────────────────────────────────────────────────────

  it('ya hay saldos al 31/12 y se cargan otros al 30/11: tarjeta; sin responderla no se escribe nada', async () => {
    const store = await createStore();
    await load(store, [balance(SQUARE)]);
    const job = await createRun(store, [balance(SQUARE, '30/11/2026')]);
    const { cards } = await preview(store, job);
    expect(cards.map((c) => c.kind)).toEqual(['period', 'opening_exists']);
    expect(cards[1].message).toMatch(/^Ya tienes saldos iniciales al 31\/12\/2026 \(AE-/);
    expect(await respond(store, job, { period: first })).toEqual(['opening_exists']);
    await execute(store, job);
    expect(await entriesOf(store)).toHaveLength(1);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_TABLE_OPENING_EXISTS' });
    // Another tenant does not see them.
    const other = await createStore();
    expect((await preview(other, await createRun(other, [balance(SQUARE)]))).cards.map((c) => c.kind)).toEqual(['period']);
  });

  it('dos importaciones a la vez: la segunda falla con IMPORT_TABLE_OPENING_EXISTS', async () => {
    const store = await createStore();
    await december(store);
    const late = await createRun(store, [balance(SQUARE)]);
    expect(await respond(store, late, {})).toEqual([]);
    await load(store, [balance(SQUARE)]);
    await execute(store, late);
    expect(await openingsOf(store)).toHaveLength(1);
    expect((await errorsOf(late))[0]).toMatchObject({ code: 'IMPORT_TABLE_OPENING_EXISTS' });
  });

  it('dos cargas a la vez de verdad: las dos esperan el candado de apertura, una publica y la otra se queda sin escribir', async () => {
    const store = await createStore();
    await december(store);
    const jobs = [await createRun(store, [balance(SQUARE)]), await createRun(store, [balance(SQUARE)])];
    for (const job of jobs) expect(await respond(store, job, {})).toEqual([]);
    let loading: Promise<unknown> | undefined;
    await db().$transaction(
      async (tx: any) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, openingLockKey(store.entity));
        loading = Promise.all([execute(store, jobs[0]), execute(store, jobs[1], 'all', otherRunner)]);
        await until(() => waitingOn('%pg_advisory_xact_lock%accounting_entities%', 2));
      },
      { timeout: 60_000 },
    );
    await loading;
    expect(await entriesOf(store)).toHaveLength(1);
    const failed = (await Promise.all(jobs.map(errorsOf))).filter((e) => e.length > 0);
    expect(failed).toHaveLength(1);
    expect(failed[0][0]).toMatchObject({ code: 'IMPORT_TABLE_OPENING_EXISTS' });
  });

  it('un balance de 150 filas entra completo en un solo asiento, aunque la página sea de 100', async () => {
    const store = await createStore();
    await december(store);
    const file = Array.from({ length: 148 }, (_, i) => dc('130505', 100, null, { third_party_tax_id: String(70_000_000 + i), third_party_name: `Cliente ${i}` }));
    const job = await load(store, [balance([...file, dc('220505', null, 4_800), dc('310505', null, 10_000)])]);
    expect(await errorsOf(job)).toEqual([]);
    const [entry, ...rest] = await entriesOf(store);
    expect(rest).toEqual([]);
    expect(entry.accounting_entry_lines).toHaveLength(150);
    expect([Number(entry.total_debit), Number(entry.total_credit)]).toEqual([14_800, 14_800]);
    expect(await itemsOf(job)).toHaveLength(1);
    expect((await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).counters).toMatchObject({ created: 150, errors: 0 });
  });

  it('sin permiso para crear periodos: la vista previa lo dice y, si se lo quitan después, la carga tampoco lo crea', async () => {
    const store = await createStore();
    const without = PERMISSIONS.filter((p) => p !== CREATE_PERIOD);
    const said = 'No tienes permiso para crear el periodo Diciembre 2026: pide que lo creen en Contabilidad → Periodos';
    const job = await createRun(store, [balance(SQUARE)]);
    const seen = await preview(store, job, {}, { permissions: without });
    expect(seen.cards).toEqual([]);
    expect(seen.messages).toContain(said);
    // The system resumes the analysis without permissions: the ones of the author are read.
    const read = jest.spyOn(PrismaImportApplyPermissions.prototype, 'current');
    expect((await preview(store, job, {}, { permissions: [] })).messages).toContain(said);
    read.mockResolvedValue(PERMISSIONS);
    expect((await preview(store, job, {}, { permissions: [] })).cards.map((c) => c.kind)).toEqual(['period']);
    expect(await respond(store, job, { period: first })).toEqual([]);
    await execute(store, job, without);
    expect((await errorsOf(job))[0].message).toContain(said);
    expect(await entriesOf(store)).toEqual([]);
    expect(await db().fiscal_periods.count({ where: { accounting_entity_id: store.entity } })).toBe(0);
  });

  it('un saldo inicial de cartera a la fecha de corte no cuenta como balance de apertura ni se suma', async () => {
    const store = await createStore();
    await december(store);
    await manual(store, [['130505', 500, 0], ['370505', 0, 500]], { source_type: 'import_opening_receivable', source_id: 1, entry_type: 'adjustment' });
    await load(store, [balance(SQUARE)]);
    expect(await openingsOf(store)).toHaveLength(1);
  });

  it('un pago y un aporte manuales no parecen saldos iniciales (solo se suman); un balance de 40 cuentas sí', async () => {
    const store = await createStore();
    await december(store);
    await manual(store, [['220505', 50, 0], ['111005', 0, 50]]);
    await manual(store, [['111005', 80, 0], ['310505', 0, 80]]);
    const job = await createRun(store, [balance(SQUARE)]);
    expect((await preview(store, job)).cards).toEqual([
      expect.objectContaining({ kind: 'opening_overlap', message: 'Ya hay 2 asientos hasta el 31/12/2026; los saldos iniciales se sumarán a ellos' }),
    ]);
    const old = await manual(store, await wideBalance(store, 40));
    const { plan } = await preview(store, job);
    expect(plan.cards.map((c) => c.kind)).toEqual(['opening_exists', 'opening_overlap']);
    expect(plan.cards[0].message).toContain(`Parece que ya cargaste saldos iniciales en ${old.entry_number} (40 cuentas, 31/12/2026)`);
  });

  it('«Cargar igual» acepta el que la tarjeta mostró; otro que llegó después vuelve a frenar la carga', async () => {
    const store = await createStore();
    await december(store);
    await manual(store, await wideBalance(store, 12));
    const job = await createRun(store, [balance(SQUARE)]);
    expect(await respond(store, job, { opening_exists: 'load_anyway' })).toEqual([]);
    const later = await manual(store, await wideBalance(store, 10));
    await execute(store, job);
    expect(await openingsOf(store)).toEqual([]);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_TABLE_OPENING_EXISTS', message: expect.stringContaining(later.entry_number) });

    await load(store, [balance(SQUARE)], { opening_exists: 'load_anyway' });
    expect(await openingsOf(store)).toHaveLength(1);
  });

  // ── Reemplazar ───────────────────────────────────────────────────────────

  const NEW = [dc('110505', 2_000_000), dc('310505', null, 2_000_000)];

  it('«Reemplazar»: el anterior queda «Deshecha», su asiento revertido, y el nuevo publicado, todo junto', async () => {
    const store = await createStore();
    const before = await load(store, [balance(SQUARE)]);
    const after = await load(store, [balance(NEW)], { opening_exists: first });
    expect(await errorsOf(after)).toEqual([]);
    expect(await statusOf(before)).toBe('reverted');
    expect(await itemsOf(before)).toEqual([expect.objectContaining({ revert_status: 'reverted' })]);
    const { number } = await db().import_runs.findUniqueOrThrow({ where: { id: after.run_id } });
    const replaced_by = { public_id: after.public_id, number };
    const [undone, ...more] = await db().import_reverts.findMany({ where: { run_id: before.run_id } });
    expect(more).toEqual([]);
    expect(undone).toMatchObject({ status: 'completed', scope_detail: { reason: 'replaced', replaced_by } });
    // What the undo and the replaced import answer to the screen.
    expect(await inStore(store, () => reverts.status(before.public_id, undone.public_id))).toMatchObject({ run_status: 'reverted', replaced_by });
    const old = await db().import_runs.findUniqueOrThrow({ where: { id: before.run_id } });
    expect((await inStore(store, () => new ImportRowOutcomesService(prisma).count(old))).replaced_by).toEqual(replaced_by);
    const [live, ...others] = await openingsOf(store);
    expect(others).toEqual([]);
    expect([live.source_id, linesOf(live)]).toEqual([after.run_id, [['110505', 2_000_000, 0], ['310505', 0, 2_000_000]]]);
    expect((await entriesOf(store)).map((e) => e.status).sort()).toEqual(['posted', 'posted', 'voided']);
    expect((await entriesOf(store)).filter((e) => e.entry_number.startsWith('IMP-'))).toEqual([]);
    expect(hooks.afterMove).toHaveBeenCalledTimes(1);
  });

  it('si la otra importación también creó cuentas, queda «Deshecha en parte»', async () => {
    const store = await createStore();
    const before = await load(store, [chart([{ code: '11059801', name: 'Caja sede' }]), balance(SQUARE)], {}, { puc_intermediate: 'create' });
    expect(await openingsOf(store)).toHaveLength(1);
    await load(store, [balance(NEW)], { opening_exists: first });
    expect(await statusOf(before)).toBe('partially_reverted');
    const old = await db().import_runs.findUniqueOrThrow({ where: { id: before.run_id } });
    expect((await inStore(store, () => new ImportRowOutcomesService(prisma).count(old))).replaced_by).toEqual({ public_id: expect.any(String), number: expect.any(Number) });
  });

  it('sin permiso para anular asientos: 403 y nada cambia', async () => {
    const store = await createStore();
    const before = await load(store, [balance(SQUARE)]);
    const job = await createRun(store, [balance(NEW)]);
    expect(await respond(store, job, { opening_exists: first })).toEqual([]);
    const without = PERMISSIONS.filter((p) => p !== VOID);
    expect((await preview(store, job, {}, { permissions: without })).cards[0].options.map((o) => o.value)).toEqual(['skip']);
    await execute(store, job, without);
    expect((await errorsOf(job))[0]).toMatchObject({ http_status: 403 });
    expect(await statusOf(before)).toBe('completed');
    expect((await openingsOf(store)).map((e) => e.source_id)).toEqual([before.run_id]);
    expect(await entriesOf(store)).toHaveLength(1);
  });

  it('la relanza otra persona: vale lo que esa persona puede hoy, y lo que reemplaza queda a su nombre', async () => {
    const store = await createStore();
    const before = await load(store, [balance(SQUARE)]);
    const other = await db().users.create({
      data: { organization_id: store.organization_id, username: `o-${tag}-${++sequence}`, email: `o-${tag}-${sequence}@harness.test`, first_name: 'Otra', last_name: 'B', password: 'not-a-real-hash' },
    });
    // Without «ver las de todos», the import of someone else cannot be replaced, nor is it offered.
    const blind = await createRun(store, [balance(NEW)]);
    expect((await preview(store, blind, {}, { user_id: other.id })).cards[0]).toMatchObject({
      options: [expect.objectContaining({ value: 'skip' })], message: expect.stringContaining('Anula el asiento'),
    });
    expect(await respond(store, blind, { opening_exists: first })).toEqual([]);
    await execute(store, { ...blind, user_id: other.id }, PERMISSIONS);
    expect((await errorsOf(blind))[0]).toMatchObject({ http_status: 403 });
    expect(await statusOf(before)).toBe('completed');

    const job = await createRun(store, [balance(NEW)]);
    expect(await respond(store, job, { opening_exists: first })).toEqual([]);
    await execute(store, { ...job, user_id: other.id }, [...PERMISSIONS, 'store:imports:read']);
    expect(await errorsOf(job)).toEqual([]);
    expect(await db().import_reverts.findFirst({ where: { run_id: before.run_id } })).toMatchObject({ user_id: other.id });
    expect((await openingsOf(store)).map((e) => e.source_id)).toEqual([job.run_id]);
  });

  it('un saldo manual que aparece después de responder «Reemplazar» vuelve a preguntar y no se publica nada', async () => {
    const store = await createStore();
    const before = await load(store, [balance(SQUARE)]);
    const job = await createRun(store, [balance(NEW)]);
    expect(await respond(store, job, { opening_exists: first })).toEqual([]);
    const later = await manual(store, await wideBalance(store, 10));
    const { id } = await tableOf(job);
    const [card] = await db().import_decisions.findMany({ where: { table_id: id, kind: 'opening_exists' } });
    expect((await preview(store, job, { opening_exists: card.chosen.value })).plan.pending).toMatchObject({ kind: 'opening_exists', message: expect.stringContaining(later.entry_number) });
    await execute(store, job);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_TABLE_OPENING_EXISTS' });
    expect(await statusOf(before)).toBe('completed');
    expect((await openingsOf(store)).map((e) => e.source_id)).toEqual([before.run_id]);

    // Seen and accepted, it loads.
    const again = await load(store, [balance(NEW)], { opening_exists: first, opening_overlap: 'load_anyway' });
    expect(await errorsOf(again)).toEqual([]);
    expect((await openingsOf(store)).map((e) => e.source_id)).toEqual([again.run_id]);
  });

  it('si la carga que reemplazaba falla, no se avisa que la anterior se deshizo', async () => {
    const store = await createStore();
    const before = await load(store, [balance(SQUARE)]);
    const job = await createRun(store, [balance(NEW)]);
    expect(await respond(store, job, { opening_exists: first })).toEqual([]);
    jest.spyOn(entries, 'renumberProvisionalEntries').mockRejectedValue(new Error('se cortó'));
    await execute(store, job);
    // The next job of the run starts by telling what the previous one left.
    await target().afterCommit(job.public_id, { store_id: store.store_id });
    expect(hooks.afterMove).not.toHaveBeenCalled();
    expect(await statusOf(before)).toBe('completed');
    expect(await entriesOf(store)).toHaveLength(1);
  });

  it('contabilidad por organización: el balance de una tienda cuenta para la otra, que no lo puede reemplazar', async () => {
    const store = await createStore({ puc: false });
    await db().organizations.update({ where: { id: store.organization_id }, data: { fiscal_scope: 'ORGANIZATION', tax_id: `8${Date.now() % 100_000_000}` } });
    const shared = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id: store.organization_id, store_id: store.store_id });
    const one = { ...store, entity: shared.id };
    await inStore(one, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id: one.organization_id, store_id: one.store_id }));
    const slug = `u310-${tag}-${++sequence}`;
    const second = await db().stores.create({ data: { organization_id: one.organization_id, name: slug, slug: `s-${slug}` } });
    const two = { ...one, store_id: second.id };

    // Only with the permissions of the store: neither the period nor the balance.
    expect(JSON.stringify((await preview(one, await createRun(one, [balance(SQUARE)]))).messages)).toContain('permiso para crear');
    const refused = await createRun(one, [balance(SQUARE)]);
    expect(await respond(one, refused, { period: first }, SHARED)).toEqual([]);
    await execute(one, refused, PERMISSIONS);
    expect((await errorsOf(refused))[0]).toMatchObject({ http_status: 403 });
    expect([await entriesOf(one), await db().fiscal_periods.count({ where: { accounting_entity_id: one.entity } })]).toEqual([[], 0]);

    const before = await load(one, [balance(SQUARE)], {}, {}, SHARED);
    expect(await openingsOf(one)).toHaveLength(1);
    const asked = async (extra?: Partial<RequestContext>) => (await inStore(one, () => reverts.preview(before.public_id, { scope: 'all' }), extra)).preview;
    const seen = await asked();
    expect(seen.missing_permissions).toEqual([{ target: 'opening_balances' }]);
    expect(JSON.stringify(seen.notices)).toContain('Esta reversión afecta la contabilidad de 2 tiendas');
    await expect(inStore(one, () => reverts.start(before.public_id, { scope: 'all' }))).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect((await asked(SHARED)).missing_permissions).toEqual([]);
    // «Reemplazar» undoes the other one: it asks for the pair too.
    const replacing = async (extra?: Partial<RequestContext>) => (await preview(one, await createRun(one, [balance(NEW)]), {}, extra)).cards[0].options.map((o) => o.value);
    expect(await replacing()).toEqual(['skip']);
    expect(await replacing(SHARED)).toHaveLength(2);
    const job = await createRun(two, [balance(NEW)]);
    const { cards } = await preview(two, job);
    expect(cards).toEqual([expect.objectContaining({ kind: 'opening_exists', message: expect.stringContaining('Anula el asiento'), options: [expect.objectContaining({ value: 'skip' })] })]);
    await execute(two, job);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_TABLE_OPENING_EXISTS' });
    expect(await entriesOf(one)).toHaveLength(1);
    expect(await statusOf(before)).toBe('completed');
  });

  it('el anterior ya no se puede deshacer (declaración presentada): no se escribe nada', async () => {
    const store = await createStore();
    const before = await load(store, [balance(SQUARE)]);
    const job = await createRun(store, [balance(NEW, '30/11/2026')]);
    expect(await respond(store, job, { period: first, opening_exists: first })).toEqual([]);
    await declare(store);
    await execute(store, job);
    expect((await errorsOf(job))[0].message).toContain('ya presentaste una declaración de ese periodo');
    expect(await statusOf(before)).toBe('completed');
    expect(await entriesOf(store)).toHaveLength(1);
    expect(await db().import_reverts.count({ where: { run_id: before.run_id } })).toBe(0);
  });

  const declare = (store: SpecStore) =>
    db().tax_declaration_drafts.create({
      data: {
        organization_id: store.organization_id, store_id: store.store_id, accounting_entity_id: store.entity, declaration_type: 'vat',
        status: 'submitted', period_year: 2026, period_start: new Date('2026-12-01'), period_end: new Date('2026-12-31'),
      },
    });

  // ── Deshacer (§6.6, §9.5) ────────────────────────────────────────────────

  it('deshacer: la reversión lleva la fecha y el periodo del original, y el periodo creado queda', async () => {
    const store = await createStore();
    const job = await load(store, [balance(SQUARE)]);
    const [original] = await openingsOf(store);
    await undo(store, job);
    expect(await statusOf(job)).toBe('reverted');
    const [voided, reversal] = await entriesOf(store);
    expect(voided).toMatchObject({ id: original.id, status: 'voided' });
    expect(reversal).toMatchObject({ reversal_of_entry_id: original.id, status: 'posted', fiscal_period_id: original.fiscal_period_id, entry_date: original.entry_date });
    expect(await db().import_run_effects.findFirst({ where: { run_id: job.run_id, kind: 'accounting_entry' } })).toMatchObject({ compensated_by_ref_id: reversal.id });
    expect(await db().fiscal_periods.count({ where: { accounting_entity_id: store.entity } })).toBe(1);
    // The entity can load again.
    await load(store, [balance(NEW)], { opening_overlap: 'load_anyway' });
    expect(await openingsOf(store)).toHaveLength(1);
  });

  const OWN_CHART = [chart([{ code: '110598', name: 'Caja sede' }, { code: '310598', name: 'Aportes sede' }]), balance([dc('110598', 900), dc('310598', null, 900)])];

  it('§6.7: PUC → deshacer → reimportar: las cuentas se reactivan y el saldo inicial se publica', async () => {
    const store = await createStore();
    const before = await load(store, OWN_CHART, {}, { puc_intermediate: 'create' });
    await undo(store, before);
    expect(await statusOf(before)).toBe('reverted');
    const codes = ['110598', '310598'];
    const states = async () => (await db().chart_of_accounts.findMany({ where: { accounting_entity_id: store.entity, code: { in: codes } }, orderBy: { code: 'asc' } })).map((a: any) => a.is_active);
    expect(await states()).toEqual([false, false]);
    // The balance alone still stops: nobody brings its accounts back.
    expect((await preview(store, await createRun(store, [OWN_CHART[1]]))).messages.join()).toContain('La cuenta 110598 está inactiva');

    const job = await createRun(store, OWN_CHART, { puc_intermediate: 'create' });
    expect((await preview(store, job)).messages).toEqual([]);
    expect(await respond(store, job, { opening_overlap: 'load_anyway' })).toEqual([]);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect(await states()).toEqual([true, true]);
    expect(linesOf((await openingsOf(store))[0])).toEqual([['110598', 900, 0], ['310598', 0, 900]]);
  });

  it('cuentas que desactivó una persona: solo cuentan como activas si responde «Reactivarlas»', async () => {
    const store = await createStore();
    await execute(store, await createRun(store, [OWN_CHART[0]], { puc_intermediate: 'create' }));
    await db().chart_of_accounts.updateMany({ where: { accounting_entity_id: store.entity, code: { in: ['110598', '310598'] } }, data: { is_active: false } });
    await december(store);
    const seen = async (choice?: string) =>
      (await preview(store, await createRun(store, OWN_CHART, { puc_intermediate: 'create', ...(choice ? { reactivate_inactive: choice } : {}) }))).messages.join();
    expect(await seen()).toContain('La cuenta 110598 está inactiva');
    expect(await seen('omit')).toContain('La cuenta 110598 está inactiva');
    expect(await seen('reactivate')).toBe('');
  });

  it('un auxiliar que la tarjeta del PUC deja por fuera no cuenta como cuenta que se crea', async () => {
    const store = await createStore();
    await december(store);
    const seen = async (choice: string) =>
      (await preview(store, await createRun(
        store,
        [chart([{ code: '37050501', name: 'Apertura sede' }]), balance([dc('110505', 700), dc('37050501', null, 700)])],
        { puc_leaf_mapped: choice, puc_intermediate: 'create' },
      ))).messages.join();
    expect(await seen('omit')).toContain('37050501 no está en tu plan de cuentas');
    expect(await seen('create')).toBe('');
  });

  it('una cuenta a la que el PUC de la importación le agrega auxiliares ya no recibe el saldo', async () => {
    const store = await createStore();
    await december(store);
    await load(store, [chart([{ code: '110598', name: 'Caja sede' }]), balance(SQUARE)], {}, { puc_intermediate: 'create' });
    const job = await createRun(store, [chart([{ code: '11059801', name: 'Caja sede norte' }]), balance([dc('110598', 700), dc('310505', null, 700)])], { puc_intermediate: 'create' });
    expect((await preview(store, job)).messages.join()).toContain('110598 tiene auxiliares (11059801…)');
  });

  it('§9.5: deshacer solo el PUC arrastra el balance que usa sus cuentas', async () => {
    const store = await createStore();
    const job = await load(store, OWN_CHART, {}, { puc_intermediate: 'create' });
    expect(await openingsOf(store)).toHaveLength(1);
    await undo(store, job, { scope: 'modules', modules: ['chart_of_accounts'] as any });
    expect(await openingsOf(store)).toEqual([]);
    const items = await itemsOf(job);
    expect(items.find((i) => i.entity === 'opening_balances')).toMatchObject({ revert_status: 'reverted' });
  });

  it('§9.5: con declaración presentada el balance queda y sus cuentas se bloquean', async () => {
    const store = await createStore();
    const job = await load(store, OWN_CHART, {}, { puc_intermediate: 'create' });
    await declare(store);
    await undo(store, job);
    const items = await itemsOf(job);
    expect(items.find((i) => i.entity === 'opening_balances')).toMatchObject({ revert_status: 'blocked', revert_reason: 'declaration_presented' });
    const accounts = items.filter((i) => i.entity === 'chart_of_accounts' && i.action === 'created');
    expect(accounts.map((i) => [i.revert_status, i.revert_reason])).toEqual([['blocked', 'used_downstream'], ['blocked', 'used_downstream']]);
    expect(await openingsOf(store)).toHaveLength(1);
  });

  // ── Cuenta de apertura (§18.6.1) ─────────────────────────────────────────

  it('la elección anterior de la carga inicial de inventario pasa a la llave que manda; la segunda pasada no cambia nada', async () => {
    const store = await createStore();
    const mappings = module.get(AccountMappingService);
    const equity = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, code: '310505' } });
    await db().accounting_account_mappings.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key: 'inventory.initial_load.equity', account_id: equity.id, origin: 'user', is_active: true },
    });
    const count = () => db().accounting_account_mappings.count();
    await db().$executeRawUnsafe(COPY_MAPPING);
    const after = await count();
    const chosen = (key: string) => inStore(store, async () => (await mappings.configuredMapping(store.organization_id, key, store.store_id))?.account_code);
    expect([await chosen('opening_balance.equity'), await chosen('inventory.initial_load.equity')]).toEqual(['310505', '310505']);
    await db().$executeRawUnsafe(COPY_MAPPING);
    expect(await count()).toBe(after);

    // Moving the one that rules moves the other, and the balancing line follows.
    const other = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, code: '370505' } });
    await db().accounting_account_mappings.updateMany({ where: { organization_id: store.organization_id, mapping_key: 'opening_balance.equity' }, data: { account_id: other.id } });
    expect(await chosen('inventory.initial_load.equity')).toBe('370505');
  });

  it('la llave de apertura en una cuenta que no acepta movimiento bloquea el cuadre', async () => {
    const store = await createStore();
    await december(store);
    const group = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, code: '3705' } });
    await db().accounting_account_mappings.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key: 'opening_balance.equity', account_id: group.id, origin: 'user', is_active: true },
    });
    const job = await createRun(store, [balance([dc('110505', 5000), dc('310505', null, 4000)])]);
    const { plan, cards } = await preview(store, job);
    expect(cards).toEqual([]);
    expect(plan.table_errors).toEqual([expect.stringContaining('no cuadra'), expect.stringContaining('La cuenta de Apertura: patrimonio apunta a 3705')]);
    await execute(store, job);
    expect(await entriesOf(store)).toEqual([]);
  });
});
