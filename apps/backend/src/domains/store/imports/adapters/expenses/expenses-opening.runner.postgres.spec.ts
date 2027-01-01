/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { createExpenseTools } from '../../../../../ai-engine/tools/domains/expenses.tools';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';
import { FiscalPeriodLifecycleService } from '../../../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService, OPENING_SOURCE_TYPE } from '../../../accounting/journal-entries/journal-entries.service';
import { voidEntryWithReversal } from '../../../accounting/journal-entries/journal-entry-flow.service';
import { ExpenseFlowService } from '../../../expenses/expense-flow/expense-flow.service';
import { ExpenseOpeningService } from '../../../expenses/expense-flow/expense-opening.service';
import { ExpensesService } from '../../../expenses/expenses.service';
import { WorkflowPurchasingActions } from '../../../workflows/engine/actions/purchasing.actions';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportRunControlService } from '../../runs/import-run-control.service';
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingDecisionsService, OPENING_EXPENSES_KIND } from '../../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../../staging/import-staging.repository';
import { ImportStagingService } from '../../staging/import-staging.service';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { importDecisionKey } from '../../staging/staging.types';
import { ChartOfAccountsImportTargetsRegistrar } from '../accounting/chart-of-accounts.import-target';
import { OpeningBalancesImportTargetsRegistrar } from '../accounting/opening-balances.import-target';
import { ExpensesImportTargetsRegistrar } from './expenses-import-targets.registrar';
import type { ExpensesImportTarget } from './expenses.import-target';

/**
 * u5-41 · prueba 25: gastos anteriores al corte de los saldos iniciales
 * (odd/tasks/importador-universal.md §5.3.3, PERLA-E215C punto 5).
 *
 * Como dueño que cargó sus saldos iniciales al 31 de diciembre y luego un
 * Excel con gastos de diciembre, quiero que Vendix me diga cuántos son, cuánto
 * suman y me pregunte si mis saldos ya los incluyen; y si los cargué antes que
 * los saldos, que me lo pregunte al aprobar cada uno.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/expenses/expenses-opening.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u541-l1';
const PERMISSIONS = [
  'store:imports:use',
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:post',
  'store:accounting:journal_entries:read',
  'store:accounting:fiscal_periods:create',
  'store:expenses:create',
  'store:expenses:approve',
];
const CUTOFF = '2026-12-31';
const YES = `included:${CUTOFF}`;
const NO = `not_included:${CUTOFF}`;

const migration = (name: string): string =>
  fs.readFileSync(path.resolve(__dirname, `../../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
/** Partial indexes live only in the migrations (`db push` does not create them). */
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20260511170000_chart_of_accounts_per_entity_uniqueness').match(/CREATE UNIQUE INDEX IF NOT EXISTS[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
  ...(migration('20260517170000_add_invoice_accounting_entity_scope').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"[^;]*;/g) ?? []),
];

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
  entity: number;
}
interface Sheet {
  target: 'expenses' | 'opening_balances';
  rows: Record<string, unknown>[];
  header?: { key: string; value: string }[];
}

const expenses = (...list: [string, number][]): Sheet => ({
  target: 'expenses',
  rows: list.map(([expense_date, amount]) => ({ expense_date, amount, description: `Gasto del ${expense_date}` })),
});
/** Un día antes, el mismo día y un día después del corte. */
const AROUND = expenses(['2026-12-30', 100], ['2026-12-31', 200], ['2027-01-01', 400]);
const balance = (date = '31/12/2026'): Sheet => ({
  target: 'opening_balances',
  header: [{ key: 'date', value: date }],
  rows: [{ account_code: '110505', debit: 1_000, credit: null }, { account_code: '310505', debit: null, credit: 1_000 }],
});
const iso = (date: Date): string => date.toISOString().slice(0, 10);

describeDestructiveE2E('u5-41 · gastos anteriores a los saldos iniciales (Postgres)', () => {
  jest.setTimeout(180_000);
  useImportScope();

  const tag = `${process.pid}${Date.now().toString(36)}`;
  let sequence = 0;
  let module: TestingModule;
  let prisma: StorePrismaService;
  let runner: ImportApplyRunner;
  let registry: ImportTargetRegistry;
  const events = { emit: jest.fn((..._args: any[]) => true), emitAsync: jest.fn(async (..._args: any[]): Promise<any[]> => []) };
  /** Interruptores de contabilidad apagados. */
  const off = new Set<string>();

  const db = () => prisma.withoutScope() as any;
  const flow = () => module.get(ExpenseFlowService);
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated(
      {
        organization_id: store.organization_id, store_id: store.store_id, user_id: store.user_id,
        app_type: 'STORE_ADMIN', is_super_admin: false, is_owner: false, roles: [], permissions: PERMISSIONS,
      } as unknown as RequestContext,
      fn,
    );

  /** Una tienda con PUC y periodos; `of`: otra tienda de la misma organización. */
  async function createStore({ of, shared = false }: { of?: SpecStore; shared?: boolean } = {}): Promise<SpecStore> {
    const slug = `u541-${tag}-${++sequence}`;
    const organization_id =
      of?.organization_id ??
      (await db().organizations.create({
        data: { name: slug, slug, email: `${slug}@harness.test`, ...(shared ? { fiscal_scope: 'ORGANIZATION', tax_id: `8${Date.now() % 100_000_000}` } : {}) },
      })).id;
    const store = await db().stores.create({ data: { organization_id, name: slug, slug: `s-${slug}`, tax_id: `9${Date.now() % 100_000_000}${sequence}` } });
    const user = await db().users.create({
      data: { organization_id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Ana', last_name: 'A', password: 'not-a-real-hash' },
    });
    const entity = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id, store_id: store.id });
    const out = { organization_id, store_id: store.id, user_id: user.id, entity: entity.id };
    if (of?.entity === out.entity) return out;
    await inStore(out, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id, store_id: store.id }));
    for (const [name, start_date, end_date] of [
      ['Hasta noviembre', '2020-01-01', '2026-11-30'], ['Diciembre 2026', '2026-12-01', '2026-12-31'], ['Desde enero', '2027-01-01', '2030-12-31'],
    ]) {
      await db().fiscal_periods.create({
        data: { organization_id, accounting_entity_id: entity.id, name, start_date: new Date(start_date), end_date: new Date(end_date), status: 'open' },
      });
    }
    return out;
  }

  /** Una importación confirmada, como la deja «Cargar». */
  async function createRun(store: SpecStore, sheets: Sheet[]): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0, confirmed_at: new Date() },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'gastos.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    for (const [n, sheet] of sheets.entries()) {
      const key = `s${n + 1}`;
      const table = await db().import_tables.create({
        data: {
          ...tenant, run_id: run.id, source_id: source.id, table_key: key, target_key: sheet.target,
          movement: sheet.target === 'expenses' ? 'create' : 'opening_balance',
          status: 'ready', row_ledger: { first_row: 1, last_row: sheet.rows.length },
          ...(sheet.header ? { document_header: sheet.header } : {}),
        },
      });
      await db().import_staging_rows.createMany({
        data: sheet.rows.map((data, i) => ({
          ...tenant, run_id: run.id, table_id: table.id, row_ref: `${source.id}:${key}:${i + 1}`, row_number: i + 1,
          action: 'create', status: 'valid', data: data as Prisma.InputJsonValue,
        })),
      });
    }
    return {
      run_id: run.id, public_id: run.public_id, ...tenant, user_id: store.user_id, roles: [], permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }

  const answer = (job: ImportApplyJobData, table_id: bigint | null, kind: string, value: string, card: any = {}) =>
    db().import_decisions.create({
      data: {
        store_id: job.store_id, organization_id: job.organization_id, run_id: job.run_id, table_id, kind, impact: 'high',
        chosen: { value }, chosen_by: 'user', status: 'resolved',
        suggested: { value: null, column: card.column ?? null, details: card.details ?? {}, subject: card.subject ?? null } as Prisma.InputJsonValue,
      },
    });

  /** Lo que Revisar deja en cada fila de una hoja, con las respuestas dadas. */
  async function review(store: SpecStore, job: ImportApplyJobData, target_key: Sheet['target'], choices: Record<string, string> = {}): Promise<string[]> {
    const handler = registry.require(target_key) as any;
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key } });
    let scope: any;
    for (let pass = 0; pass < 6; pass += 1) {
      const decisions = await new ImportApplyRepository().tableDecisions(db(), store.store_id, job.run_id, table.id);
      scope = { table_id: String(table.id), run_id: job.run_id, decisions, pass: new Map() };
      const cards: any[] = handler.decisionCards ? await inStore(store, () => handler.decisionCards(scope)) : [];
      const card = cards.find((c) => !(importDecisionKey(c.kind, c.column) in decisions));
      if (!card || choices[card.kind] === undefined) break;
      await answer(job, table.id, card.kind, choices[card.kind], card);
    }
    const rows = (await db().import_staging_rows.findMany({ where: { table_id: table.id }, orderBy: { row_number: 'asc' } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
    const checked: any[] = await inStore(store, () => handler.validateRows(rows, scope));
    for (const { row_id, action, status, issues } of checked) await db().import_staging_rows.update({ where: { id: BigInt(row_id) }, data: { action, status, errors: issues } });
    return checked.map((r) => r.action);
  }
  /** «¿Tus saldos iniciales ya incluyen estos gastos?», como la hace Revisar. */
  const ask = (store: SpecStore, job: ImportApplyJobData) =>
    inStore(store, () => (registry.require('expenses') as unknown as ExpensesImportTarget).openingCard(store, job.run_id));
  const execute = (store: SpecStore, job: ImportApplyJobData) => inStore(store, () => runner.execute(job, JOB));
  const errorsOf = async (job: ImportApplyJobData): Promise<any[]> =>
    (await db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } })).flatMap((r: any) => r.errors ?? []).filter((e: any) => e.severity !== 'warning');
  const outcomesOf = async (job: ImportApplyJobData): Promise<any[]> =>
    (await db().import_row_outcomes.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } })).map((r: any) => [r.outcome, r.failure_code]);

  async function loadOpening(store: SpecStore, date?: string): Promise<any> {
    const job = await createRun(store, [balance(date)]);
    await review(store, job, 'opening_balances');
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    return db().accounting_entries.findFirstOrThrow({ where: { accounting_entity_id: store.entity, status: 'posted', source_id: job.run_id } });
  }
  /** Revisa, responde y carga; `value` `null`: sin responder. */
  async function loadExpenses(store: SpecStore, sheet = AROUND, value: string | null = null): Promise<ImportApplyJobData> {
    const job = await createRun(store, [sheet]);
    const card = await ask(store, job);
    if (value) await answer(job, null, OPENING_EXPENSES_KIND, value, card);
    await review(store, job, 'expenses');
    await execute(store, job);
    return job;
  }
  const expensesOf = (store: SpecStore): Promise<any[]> => db().expenses.findMany({ where: { store_id: store.store_id }, orderBy: { expense_date: 'asc' } });
  const saved = async (store: SpecStore) => (await expensesOf(store)).map((e) => [iso(e.expense_date), e.state]);
  const voidOpening = (store: SpecStore, entry: any): Promise<any> =>
    db().$transaction((tx: any) => voidEntryWithReversal(tx, entry, { organization_id: store.organization_id, user_id: store.user_id }));

  /** El asiento de los gastos aprobados, con el motor real: atiende los eventos que emitió la aprobación. */
  async function postApproved(store: SpecStore): Promise<any[]> {
    const engine = new AutoEntryService(
      prisma, module.get(AccountMappingService), module.get(FiscalScopeService),
      { isSubflowEnabled: async () => true, isAreaEnabled: async () => true } as never,
      { recordSkip: jest.fn(), recordFailure: jest.fn(), resolveFor: jest.fn() } as never,
    );
    for (const [name, event] of events.emitAsync.mock.calls) {
      if (name === 'expense.approved' && event.store_id === store.store_id) await inStore(store, () => engine.onExpenseApproved({ ...event, amount: Number(event.amount) }));
    }
    return db().accounting_entries.findMany({ where: { accounting_entity_id: store.entity, source_type: 'expense.approved' }, orderBy: { id: 'asc' } });
  }
  const BEFORE = { errorCode: 'EXPENSE_BEFORE_OPENING_BALANCE', response: { details: { opening_cutoff: CUTOFF } } };

  beforeAll(async () => {
    assertDisposableDatabase();
    module = await Test.createTestingModule({
      providers: [
        StorePrismaService, GlobalPrismaService, FiscalScopeService, DefaultChartOfAccountsSeederService, AccountMappingService,
        JournalEntriesService, FiscalPeriodLifecycleService, FiscalPeriodsService, FiscalProcessReadinessService,
        ExpensesService, ExpenseFlowService, ExpenseOpeningService,
        ImportTargetRegistry, ChartOfAccountsImportTargetsRegistrar, OpeningBalancesImportTargetsRegistrar, ExpensesImportTargetsRegistrar,
        { provide: FiscalGateService, useValue: {
          isAreaEnabled: async () => !off.has('accounting'),
          isSubflowEnabled: async (_org: number, _store: number, name: string) => !off.has('accounting') && !off.has(name),
        } },
        { provide: EventEmitter2, useValue: events },
        { provide: ImportRunTransitionHooks, useValue: { afterMove: async () => undefined } },
        { provide: CACHE_MANAGER, useValue: { get: async () => undefined, set: async () => undefined } },
      ],
    })
      .useMocker((token) => (typeof token === 'function' && token.name === 'PlanFeatureGateService' ? { isEnabled: async () => !off.has('plan') } : {}))
      .compile();
    await module.init();
    prisma = module.get(StorePrismaService);
    registry = module.get(ImportTargetRegistry);
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    runner = new ImportApplyRunner(
      new ImportApplyRepository(), new ImportApplyLockService(new FakeRedis() as never), registry,
      new PrismaImportApplyTransactions(prisma), new FixedPermissions('all'), new ManualSignals(), new SystemImportApplyClock(),
    );
  });

  afterEach(() => {
    events.emit.mockClear();
    events.emitAsync.mockClear();
    off.clear();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  // ── Revisar y cargar ─────────────────────────────────────────────────────

  it('saldos antes de los gastos: dice cuántos son y cuánto suman; «Sí» no carga ninguno de ellos y el resultado lo dice', async () => {
    const store = await createStore();
    await loadOpening(store);
    const job = await createRun(store, [AROUND]);
    const card = await ask(store, job);
    // El del 30 y el del 31; el del 1 de enero no.
    expect(card).toMatchObject({ subject: CUTOFF, details: { count: 2, amount: 300, cutoff_date: CUTOFF } });
    expect(card!.details.message).toContain('2 gastos por $300 con fecha hasta el 31/12/2026');
    await answer(job, null, OPENING_EXPENSES_KIND, YES, card);
    expect(await review(store, job, 'expenses')).toEqual(['skip', 'skip', 'create']);
    // Se omiten, pero la pregunta sigue siendo por los mismos.
    expect(await ask(store, job)).toMatchObject({ details: { count: 2, amount: 300 } });
    await execute(store, job);
    expect(await saved(store)).toEqual([['2027-01-01', 'pending']]);
    expect(await outcomesOf(job)).toEqual(expect.arrayContaining([['excluded', 'excluded_by_decision'], ['excluded', 'excluded_by_decision'], ['created', null]]));
    expect(await outcomesOf(job)).toHaveLength(3);
  });

  it('todos incluidos: 0 gastos creados y ningún error', async () => {
    const store = await createStore();
    await loadOpening(store);
    const job = await loadExpenses(store, expenses(['2026-12-05', 100], ['2026-12-31', 200]), YES);
    expect([await saved(store), await errorsOf(job)]).toEqual([[], []]);
    expect(await outcomesOf(job)).toEqual([['excluded', 'excluded_by_decision'], ['excluded', 'excluded_by_decision']]);
  });

  it('«No»: se cargan pendientes, sin asiento; y si después cambia a «Sí», los deja por fuera, y al revés', async () => {
    const store = await createStore();
    await loadOpening(store);
    await loadExpenses(store, AROUND, NO);
    expect(await saved(store)).toEqual([['2026-12-30', 'pending'], ['2026-12-31', 'pending'], ['2027-01-01', 'pending']]);
    expect(await postApproved(store)).toEqual([]);

    const job = await createRun(store, [AROUND]);
    const given = await answer(job, null, OPENING_EXPENSES_KIND, YES, await ask(store, job));
    expect(await review(store, job, 'expenses')).toEqual(['skip', 'skip', 'create']);
    await db().import_decisions.update({ where: { id: given.id }, data: { chosen: { value: NO } } });
    expect(await review(store, job, 'expenses')).toEqual(['create', 'create', 'create']);
  });

  it('en la misma importación: pregunta con el corte que trae la hoja de saldos, que se carga primero', async () => {
    const store = await createStore();
    const job = await createRun(store, [AROUND, balance()]);
    await review(store, job, 'opening_balances');
    const card = await ask(store, job);
    expect(card).toMatchObject({ subject: CUTOFF, details: { count: 2, amount: 300 } });
    await answer(job, null, OPENING_EXPENSES_KIND, YES, card);
    expect(await review(store, job, 'expenses')).toEqual(['skip', 'skip', 'create']);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect(await saved(store)).toEqual([['2027-01-01', 'pending']]);
    expect(await db().accounting_entries.count({ where: { accounting_entity_id: store.entity, status: 'posted' } })).toBe(1);
  });

  it('un recibo anterior al corte cuenta como un solo gasto y se omite entero', async () => {
    const store = await createStore();
    await loadOpening(store);
    const receipt: Sheet = {
      target: 'expenses',
      header: [{ key: 'Fecha', value: '05/12/2026' }, { key: 'Total', value: '30000' }],
      rows: [{ description: 'Resma', amount: 10_000 }, { description: 'Tinta', amount: 20_000 }],
    };
    const job = await createRun(store, [receipt]);
    const card = await ask(store, job);
    expect(card).toMatchObject({ details: { count: 1, amount: 30_000 } });
    const given = await answer(job, null, OPENING_EXPENSES_KIND, YES, card);
    expect(await review(store, job, 'expenses')).toEqual(['skip', 'skip']);
    expect(await ask(store, job)).toMatchObject({ details: { count: 1, amount: 30_000 } });
    await db().import_decisions.update({ where: { id: given.id }, data: { chosen: { value: NO } } });
    expect(await review(store, job, 'expenses')).toEqual(['create', 'create']);
    await execute(store, job);
    expect(await saved(store)).toEqual([['2026-12-05', 'pending']]);
  });

  it('los saldos cambian después de Revisar: ni se carga ni se omite con la respuesta vieja', async () => {
    const store = await createStore();
    const late = await createRun(store, [AROUND]);
    expect(await ask(store, late)).toBeNull();
    await review(store, late, 'expenses');
    const entry = await loadOpening(store);
    const yes = await createRun(store, [AROUND]);
    await answer(yes, null, OPENING_EXPENSES_KIND, YES, await ask(store, yes));
    await review(store, yes, 'expenses');

    await execute(store, late);
    expect((await errorsOf(late)).map((e) => e.code)).toEqual(['opening_changed', 'opening_changed']);
    expect(await saved(store)).toEqual([['2027-01-01', 'pending']]);

    await voidOpening(store, entry);
    await execute(store, yes);
    expect((await errorsOf(yes)).map((e) => e.code)).toEqual(['opening_changed', 'opening_changed']);
    expect((await expensesOf(store)).filter((e) => iso(e.expense_date) <= CUTOFF)).toEqual([]);
  });

  // ── «Reintentar filas con error» ─────────────────────────────────────────

  /** Las celdas del archivo de una importación: el reintento las vuelve a leer. */
  async function withCells(job: ImportApplyJobData): Promise<void> {
    for (const table of await db().import_tables.findMany({ where: { run_id: job.run_id } })) {
      const rows = await db().import_staging_rows.findMany({ where: { table_id: table.id } });
      const fields = Object.keys(rows[0].data);
      await db().import_tables.update({
        where: { id: table.id },
        data: { layout: 'grid', column_map: fields.map((field, column_index) => ({ column_index, header: field, field })) },
      });
      for (const row of rows) await db().import_staging_rows.update({ where: { id: row.id }, data: { raw: { cells: fields.map((f) => String(row.data[f] ?? '')) } } });
    }
  }
  /** Los botones de Listo y Revisar, con los servicios de sus rutas. */
  function screen(store: SpecStore) {
    const none = {} as any;
    const repo = new ImportStagingRepository(prisma);
    const access = new ImportRunAccessService(prisma);
    const decisions = new ImportStagingDecisionsService(prisma);
    const validation = new ImportStagingValidationService(prisma, repo, registry, decisions);
    const view = new ImportRunViewService(prisma, repo, registry, decisions, access, { forStore: async () => ({}) } as any, undefined, undefined, undefined, undefined, undefined, validation);
    const staging = new ImportStagingService(prisma, repo, registry, access, view, validation, decisions);
    const control = new ImportRunControlService(none, new PrismaImportApplyTransactions(prisma), new ImportApplyRepository(), none, none, none, { log: async () => undefined } as any, none, none, none);
    const lifecycle = new ImportRunLifecycleService(
      prisma, none, access, view, decisions, none, { launch: async () => undefined } as any, { secure: async () => [], discardIfEnded: async () => undefined } as any,
    );
    const runOf = (public_id: string) => db().import_runs.findUniqueOrThrow({ where: { public_id } });
    return {
      /** «Reintentar filas con error»: la importación hija, con sus filas releídas. */
      async retry(of: ImportApplyJobData): Promise<string> {
        await withCells(of);
        const { public_id } = await inStore(store, () => control.retryErrors(of.public_id));
        await inStore(store, () => staging.reviewRetried(public_id));
        return public_id;
      },
      /** La tarjeta de los gastos anteriores al corte; `null` = no hay. */
      async card(public_id: string): Promise<any> {
        const { id } = await runOf(public_id);
        const card = await db().import_decisions.findFirst({ where: { run_id: id, kind: OPENING_EXPENSES_KIND, status: { not: 'obsolete' } } });
        // `bigint` no se puede imprimir cuando una comparación falla.
        return card && { id: Number(card.id), status: card.status, chosen: card.chosen, suggested: card.suggested };
      },
      async answer(public_id: string, value: string): Promise<void> {
        const [{ revision }, card] = [await runOf(public_id), await this.card(public_id)];
        await inStore(store, () => staging.decide(public_id, BigInt(card.id), { revision, value }));
      },
      async rows(public_id: string): Promise<[string, string[]][]> {
        const { id } = await runOf(public_id);
        const rows = await db().import_staging_rows.findMany({ where: { run_id: id }, orderBy: { id: 'asc' } });
        return rows.map((r: any) => [r.action, (r.errors ?? []).map((e: any) => e.code)]);
      },
      confirm: async (public_id: string) => {
        const { revision } = await runOf(public_id);
        return inStore(store, () => lifecycle.confirm(public_id, { revision }));
      },
      /** «Cargar» y la carga que encola. */
      async load(public_id: string): Promise<ImportApplyJobData> {
        await this.confirm(public_id);
        const run = await db().import_runs.update({ where: { public_id }, data: { apply_job_id: JOB } });
        const job = {
          run_id: run.id, public_id, store_id: store.store_id, organization_id: store.organization_id, user_id: store.user_id, roles: [], permissions: PERMISSIONS,
          request_id: `import-run-${public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
        } as ImportApplyJobData;
        await execute(store, job);
        return job;
      },
    };
  }
  const RECEIPT: Sheet = {
    target: 'expenses',
    header: [{ key: 'Fecha', value: '05/12/2026' }, { key: 'Total', value: '30000' }],
    rows: [{ description: 'Resma', amount: 10_000 }, { description: 'Tinta', amount: 20_000 }],
  };
  /** Revisada sin saldos y cargada con ellos: lo anterior al corte queda con error. */
  async function lateOpening(store: SpecStore, ...sheets: Sheet[]): Promise<ImportApplyJobData> {
    const job = await createRun(store, sheets);
    await review(store, job, 'expenses');
    await loadOpening(store);
    await execute(store, job);
    expect(new Set((await errorsOf(job)).map((e) => e.code))).toEqual(new Set(['opening_changed']));
    return job;
  }

  it('reintento, saldos cargados después de Revisar: pregunta con el corte de hoy; con «No» los carga, una sola vez cada uno', async () => {
    const store = await createStore();
    const at = screen(store);
    const child = await at.retry(await lateOpening(store, AROUND));
    expect(await at.card(child)).toMatchObject({ status: 'open', suggested: { subject: CUTOFF, details: { count: 2, amount: 300 } } });
    expect((await db().import_runs.findUniqueOrThrow({ where: { public_id: child } })).status).toBe('needs_input');
    await expect(at.confirm(child)).rejects.toBeDefined();
    await at.answer(child, NO);
    expect(await at.rows(child)).toEqual([['create', []], ['create', []]]);
    const loaded = await at.load(child);
    expect(await errorsOf(loaded)).toEqual([]);
    // El del 1 de enero ya lo había cargado la primera importación.
    expect(await saved(store)).toEqual([['2026-12-30', 'pending'], ['2026-12-31', 'pending'], ['2027-01-01', 'pending']]);
  });

  it('reintento, saldos cargados después de Revisar: con «Sí» no los carga y cada fila lo dice', async () => {
    const store = await createStore();
    const at = screen(store);
    const child = await at.retry(await lateOpening(store, AROUND));
    await at.answer(child, YES);
    expect(await at.rows(child)).toEqual([['skip', ['excluded_by_decision']], ['skip', ['excluded_by_decision']]]);
    expect(await saved(store)).toEqual([['2027-01-01', 'pending']]);
  });

  it('reintento, respondió «Sí» y anuló los saldos: la pregunta se retira y los gastos se cargan', async () => {
    const store = await createStore();
    const at = screen(store);
    const entry = await loadOpening(store);
    const job = await createRun(store, [AROUND]);
    await answer(job, null, OPENING_EXPENSES_KIND, YES, await ask(store, job));
    await review(store, job, 'expenses');
    await voidOpening(store, entry);
    await execute(store, job);
    expect((await errorsOf(job)).map((e) => e.code)).toEqual(['opening_changed', 'opening_changed']);

    const child = await at.retry(job);
    expect([await at.card(child), await at.rows(child)]).toEqual([null, [['create', []], ['create', []]]]);
    expect(await errorsOf(await at.load(child))).toEqual([]);
    expect(await saved(store)).toEqual([['2026-12-30', 'pending'], ['2026-12-31', 'pending'], ['2027-01-01', 'pending']]);
  });

  it.each([['Sí', YES], ['No', NO]])('reintento, respondió «%s» y cambió el corte: vuelve a preguntar y la respuesta vieja no vale', async (_label, old) => {
    const store = await createStore();
    const at = screen(store);
    const entry = await loadOpening(store);
    const job = await createRun(store, [AROUND]);
    await answer(job, null, OPENING_EXPENSES_KIND, old, await ask(store, job));
    await review(store, job, 'expenses');
    await voidOpening(store, entry);
    await loadOpening(store, '30/12/2026');
    await execute(store, job);
    expect(new Set((await errorsOf(job)).map((e) => e.code))).toEqual(new Set(['opening_changed']));

    const child = await at.retry(job);
    const card = await at.card(child);
    expect(card).toMatchObject({ status: 'open', chosen: null, suggested: { subject: '2026-12-30', details: { count: 1, amount: 100 } } });
    expect((await at.rows(child)).every(([action]) => action === 'create')).toBe(true);
    await expect(at.answer(child, old)).rejects.toBeDefined();
    await at.answer(child, 'not_included:2026-12-30');
    expect(await errorsOf(await at.load(child))).toEqual([]);
    expect(await saved(store)).toEqual([['2026-12-30', 'pending'], ['2026-12-31', 'pending'], ['2027-01-01', 'pending']]);
  });

  it('reintento de un recibo de varias líneas: pregunta por un solo gasto, y con «No» carga uno con su fecha y su total', async () => {
    const store = await createStore();
    const at = screen(store);
    const child = await at.retry(await lateOpening(store, RECEIPT, expenses(['2027-01-01', 400])));
    expect(await at.card(child)).toMatchObject({ status: 'open', suggested: { subject: CUTOFF, details: { count: 1, amount: 30_000 } } });
    await at.answer(child, YES);
    expect((await at.rows(child)).map(([action]) => action)).toEqual(['skip', 'skip']);
    const { id } = await at.card(child);
    await db().import_decisions.update({ where: { id }, data: { status: 'open', chosen: Prisma.DbNull } });
    await at.answer(child, NO);
    expect(await errorsOf(await at.load(child))).toEqual([]);
    expect((await expensesOf(store)).map((e) => [iso(e.expense_date), Number(e.amount), e.state])).toEqual([
      ['2026-12-05', 30_000, 'pending'], ['2027-01-01', 400, 'pending'],
    ]);
  });

  it('saldos anulados, contabilidad apagada, plan sin asientos u otra tienda: no se pregunta, ni al revisar ni al aprobar', async () => {
    const store = await createStore();
    const entry = await loadOpening(store);
    await loadExpenses(store, expenses(['2026-12-30', 100]), NO);
    const [expense] = await expensesOf(store);
    const job = await createRun(store, [AROUND]);
    const asked = async () => [
      (await ask(store, job)) !== null,
      (await inStore(store, () => flow().previewApproval(expense.id))).opening_cutoff !== null,
    ];
    expect(await asked()).toEqual([true, true]);
    for (const flag of ['accounting', 'expenses', 'plan']) {
      off.add(flag);
      expect([flag, await asked()]).toEqual([flag, [false, false]]);
      off.clear();
    }
    const { reversal_entry } = await voidOpening(store, entry);
    expect(await asked()).toEqual([false, false]);
    // Anular la anulación los devuelve: vuelven a contar.
    await voidOpening(store, await db().accounting_entries.findUniqueOrThrow({ where: { id: reversal_entry.id } }));
    expect(await asked()).toEqual([true, true]);

    // Otra tienda de la organización, con su propio libro.
    const sister = await createStore({ of: store });
    expect(sister.entity).not.toBe(store.entity);
    expect(await ask(sister, await createRun(sister, [AROUND]))).toBeNull();
  });

  it('dos tiendas con un solo libro: los saldos que cargó una cuentan para la otra', async () => {
    const main = await createStore({ shared: true });
    const sister = await createStore({ of: main });
    expect(sister.entity).toBe(main.entity);
    await db().accounting_entries.create({
      data: {
        organization_id: main.organization_id, store_id: main.store_id, accounting_entity_id: main.entity,
        fiscal_period_id: (await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: main.entity, name: 'Diciembre 2026' } })).id,
        entry_number: `AP-${tag}`, entry_type: 'manual', status: 'posted', source_type: OPENING_SOURCE_TYPE, entry_date: new Date(CUTOFF),
        description: 'Saldos iniciales', total_debit: 1, total_credit: 1,
      },
    });
    expect(await ask(sister, await createRun(sister, [AROUND]))).toMatchObject({ details: { count: 2 } });
  });

  // ── Aprobar ──────────────────────────────────────────────────────────────

  /** Los gastos se cargaron antes que los saldos. */
  async function loadedBefore() {
    const store = await createStore();
    const job = await loadExpenses(store);
    expect(await errorsOf(job)).toEqual([]);
    await loadOpening(store);
    const [before, same, after] = await expensesOf(store);
    return { store, before, same, after };
  }
  const stateOf = async (id: number) => (await db().expenses.findUniqueOrThrow({ where: { id } })).state;

  it('en pantalla: el de antes y el del mismo día se preguntan, sin asiento ni cambio; al confirmar queda un solo asiento', async () => {
    const { store, before, same, after } = await loadedBefore();
    for (const { id } of [before, same]) {
      await expect(inStore(store, () => flow().approve(id))).rejects.toMatchObject({
        ...BEFORE,
        message: 'Este gasto es anterior a tus saldos iniciales (corte 31/12/2026). Si ya está incluido, anúlalo. Si no, continúa.',
      });
      await expect(inStore(store, () => flow().approve(id, { opening_cutoff: '2026-06-30' }))).rejects.toMatchObject(BEFORE);
      expect(await stateOf(id)).toBe('pending');
    }
    expect(await postApproved(store)).toEqual([]);

    await inStore(store, () => flow().approve(before.id, { opening_cutoff: CUTOFF }));
    const entries = await postApproved(store);
    expect(entries.map((e) => [e.source_id, Number(e.total_debit)])).toEqual([[before.id, 100]]);
    // La fecha del gasto no se mueve. La del asiento la pone el asiento (#2296).
    expect(iso((await db().expenses.findUniqueOrThrow({ where: { id: before.id } })).expense_date)).toBe('2026-12-30');
    // «Si ya está incluido, anúlalo».
    await inStore(store, () => flow().cancel(same.id));
    expect(await stateOf(same.id)).toBe('cancelled');
    await inStore(store, () => flow().approve(after.id));
    expect(await stateOf(after.id)).toBe('approved');
  });

  it('hecho a mano, o importado y ya deshecho: igual que hoy, aunque sus notas digan otra cosa', async () => {
    const { store, before } = await loadedBefore();
    const manual = await inStore(store, () =>
      module.get(ExpensesService).create({ amount: 50, expense_date: '2026-12-10', description: 'A mano', notes: 'Importado del Excel' } as never),
    );
    await inStore(store, () => flow().approve((manual as any).id));
    expect(await stateOf((manual as any).id)).toBe('approved');
    await db().import_run_items.updateMany({ where: { store_id: store.store_id, entity_id: before.id }, data: { revert_status: 'reverted' } });
    await inStore(store, () => flow().approve(before.id));
    expect(await stateOf(before.id)).toBe('approved');
  });

  it('con un flujo que gobierna los gastos: sin confirmar no pide ni gasta la aprobación; confirmado la usa una vez', async () => {
    const { store, before } = await loadedBefore();
    // Los flujos solo rigen en las tiendas que tienen ese módulo.
    await db().stores.update({ where: { id: store.store_id }, data: { industries: ['administration'] } });
    const definition = await db().workflow_definitions.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, key: `gastos-${tag}`, created_by_user_id: store.user_id, name: 'Aprobar gastos', status: 'active' },
    });
    const version = await db().workflow_versions.create({
      data: {
        store_id: store.store_id, definition_id: definition.id, version: 1, published_by_user_id: store.user_id, schema_version: 'vendix.workflow/v1',
        definition_hash: 'c'.repeat(64),
        definition: { schema: 'vendix.workflow/v1', key: `gastos-${tag}`, name: 'Aprobar gastos', governs: { operation: 'expense.approve', min_amount: 0 }, fields: [], stages: [] },
      },
    });
    await db().workflow_definitions.update({ where: { id: definition.id }, data: { published_version_id: version.id } });
    const gates = () => db().workflow_approval_gates.findMany({ where: { store_id: store.store_id } });

    await expect(inStore(store, () => flow().approve(before.id))).rejects.toMatchObject(BEFORE);
    expect(await gates()).toEqual([]);
    await expect(inStore(store, () => flow().approve(before.id, { opening_cutoff: CUTOFF }))).rejects.toMatchObject({ errorCode: 'WORKFLOW_APPROVAL_PENDING' });
    const [gate] = await gates();
    await db().workflow_approval_gates.update({ where: { id: gate.id }, data: { status: 'approved', resolved_at: new Date() } });

    await expect(inStore(store, () => flow().approve(before.id))).rejects.toMatchObject(BEFORE);
    expect([(await gates())[0], await stateOf(before.id)]).toEqual([expect.objectContaining({ status: 'approved', consumed_at: null }), 'pending']);
    await inStore(store, () => flow().approve(before.id, { opening_cutoff: CUTOFF }));
    expect((await gates())[0].consumed_at).not.toBeNull();
    expect(await stateOf(before.id)).toBe('approved');
  });

  it('por Vex: la vista previa lo pregunta y no aprueba sola; con la respuesta, la persona confirma la tarjeta', async () => {
    const { store, before } = await loadedBefore();
    const tool = createExpenseTools({ expensesService: module.get(ExpensesService), expenseFlowService: flow() }).find((t) => t.name === 'approve_expense')!;
    const context = { organization_id: store.organization_id, store_id: store.store_id, user_id: store.user_id };
    const preview = (args: object) => inStore(store, async () => tool.preview!(args, context));
    const run = async (args: object) => JSON.parse(await inStore(store, () => tool.handler!(args, context)));
    expect(await preview({ expense_id: before.id })).toMatchObject({ status: 'error', message: expect.stringContaining('(corte 31/12/2026)') });
    expect((await run({ expense_id: before.id })).error).toContain('anterior a tus saldos iniciales');
    expect(await stateOf(before.id)).toBe('pending');
    const told = { expense_id: before.id, opening_cutoff: CUTOFF };
    expect(await preview(told)).toMatchObject({ status: 'warning', message: expect.stringContaining('Si ya está incluido, anúlalo') });
    expect(await run(told)).toMatchObject({ estado: 'approved', verificado: true });
  });

  it('por un flujo automático: queda pendiente con el motivo', async () => {
    const { store, before, after } = await loadedBefore();
    const actions = new WorkflowPurchasingActions({} as never, flow(), {} as never, {} as never, {} as never);
    const approve = (expense_id: number) =>
      actions.handlers['vendix.expense.approve']!({ map: { expense_id }, asPublisher: (fn: any) => inStore(store, fn) } as never);
    await expect(approve(before.id)).rejects.toThrow(/sigue pendiente: es anterior a tus saldos iniciales \(corte 31\/12\/2026\)/);
    expect(await stateOf(before.id)).toBe('pending');
    expect(await postApproved(store)).toEqual([]);
    await approve(after.id);
    expect(await stateOf(after.id)).toBe('approved');
  });
});
