/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ModuleRef } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { canonicalMappingKey } from '@common/services/data/default-account-mappings.data';
import * as entryPeriods from '../../accounting/entry-periods';
import { ImportEntryReversalAdapter, REVERSAL_LINES_IN_MEMORY, withEntryReversalRetry } from '../../accounting/import-entry-reversal.adapter';
import { voidEntryWithReversal } from '../../../accounting/journal-entries/journal-entry-flow.service';
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';
import { ChartOfAccountsService } from '../../../accounting/chart-of-accounts/chart-of-accounts.service';
import { FiscalPeriodLifecycleService } from '../../../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService, openingLockKey } from '../../../accounting/journal-entries/journal-entries.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AccountsPayableService } from '../../../accounts-payable/accounts-payable.service';
import { AccountsReceivableService } from '../../../accounts-receivable/accounts-receivable.service';
import { refreshInstallmentDueDate } from '../../../accounts-payable/utils/ap-due-date.util';
import { ApSchedulingService } from '../../../accounts-payable/services/ap-scheduling.service';
import { PaymentAgreementService } from '../../../accounts-receivable/services/payment-agreement.service';
import { MovementsService } from '../../../cash-registers/movements/movements.service';
import { SessionsService } from '../../../cash-registers/sessions/sessions.service';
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
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { InventoryAdjustmentsService } from '../../../inventory/adjustments/inventory-adjustments.service';
import { CostingMethodResolverService } from '../../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../../inventory/shared/services/costing.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../../inventory/transactions/inventory-transactions.service';
import { ImportStockEntryCheck } from '../../accounting/import-stock-entry.check';
import { comingSubledgers, subledgersPlaces } from '../../accounting/subledgers-coming';
import { isTypedSubledgersYes, type SubledgerColumn } from '../import-subledgers-answer';
import type { SubledgersCard } from './subledgers-card';
import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
import { InventoryAdjustmentsImportTargetsRegistrar } from '../inventory-adjustments-import-targets.registrar';
import { OrgAdjustmentsImportTargetsRegistrar } from '../org-adjustments/org-adjustments-import-targets.registrar';
import type { OrgInventoryAdjustmentsImportTarget } from '../org-adjustments/org-inventory-adjustments.import-target';
import { changeOf, decideRow, documentKey, textKey, type ExistingCandidate } from '../../match/import-existing.core';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { InventoryAdjustmentsImportTarget } from '../inventory-adjustments.import-target';
import { ProductsImportTargetAdapter } from '../products-import-target.adapter';
import { ImportRunStockPreview, type RunStockCatalog } from '../import-run-stock.preview';
import { ImportRowOutcomesService } from '../../outcomes/import-row-outcomes.service';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../../staging/import-staging.repository';
import { ImportStagingService } from '../../staging/import-staging.service';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { importDecisionKey } from '../../staging/staging.types';
import { ImportRunControlService } from '../../runs/import-run-control.service';
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { ChartOfAccountsImportTargetsRegistrar } from './chart-of-accounts.import-target';
import { JournalEntriesImportTargetsRegistrar } from './journal-entries-import-targets.registrar';
import { OpeningPortfolioImportTargetsRegistrar } from './payables-opening.import-target';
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
  'store:accounting:chart_of_accounts:update',
  'store:accounts_receivable:import_opening',
  'store:accounts_payable:import_opening',
];
/** The same person with the accounting of the organization (§5.5). */
const SHARED = {
  permissions: [
    ...PERMISSIONS,
    'organization:accounting:journal_entries:create',
    'organization:accounting:journal_entries:post',
    'organization:accounting:journal_entries:void',
    'organization:accounting:fiscal_periods:create',
    'organization:accounting:chart_of_accounts:create',
    'organization:accounting:chart_of_accounts:update',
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
  target: 'journal_entries' | 'opening_balances' | 'chart_of_accounts' | 'receivables_opening' | 'payables_opening' | 'inventory_adjustments' | 'org_inventory_adjustments' | 'products';
  rows: Row[];
  /** Text of the date of the document. */
  date?: string | null;
}
type Choice = string | ((card: OpeningCard) => string);

const balance = (rows: Row[], date: string | null = CUTOFF): Sheet => ({ target: 'opening_balances', rows, date });
const receivables = (rows: Row[], date: string | null = CUTOFF): Sheet => ({ target: 'receivables_opening', rows, date });
const payables = (rows: Row[], date: string | null = CUTOFF): Sheet => ({ target: 'payables_opening', rows, date });
const stock = (rows: Row[]): Sheet => ({ target: 'inventory_adjustments', rows });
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
  const events = { emit: jest.fn(() => true), emitAsync: async (_name: string, _event: any): Promise<unknown[]> => [] };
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

  async function createStore({ puc = true, of }: { puc?: boolean; of?: number } = {}): Promise<SpecStore> {
    const slug = `u310-${tag}-${++sequence}`;
    const organization_id: number = of ?? (await db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test` } })).id;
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
          movement: { chart_of_accounts: 'chart_upsert', inventory_adjustments: 'initial_stock', org_inventory_adjustments: 'initial_stock', products: 'create', journal_entries: 'journal_entry' }[sheet.target as string] ?? 'opening_balance',
          status: 'ready', row_ledger: { first_row: 1, last_row: sheet.rows.length },
          ...(sheet.target === 'products' ? { column_map: [{ column_index: 0, header: 'Cantidad', field: 'stock_quantity', movement: 'initial_stock' }] } : {}),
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

  const answer = (run: { id: number; store_id: number; organization_id: number }, table_id: bigint | null, kind: string, value: string, details?: object, column: string | null = null) =>
    db().import_decisions.create({
      data: {
        store_id: run.store_id, organization_id: run.organization_id, run_id: run.id, table_id, kind, impact: 'high',
        chosen: { value }, chosen_by: 'user', status: 'resolved', ...(details ? { suggested: { value: null, column, details } } : {}),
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
      const key = card && importDecisionKey(card.kind, card.column);
      const choice = key && choices[key];
      if (!card || !key || !choice) return key ? [key] : [];
      decisions[key] = typeof choice === 'string' ? choice : choice(card);
      await answer({ id: job.run_id, ...store }, table.id, card.kind, decisions[key], card.details, card.column);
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
        AccountsReceivableService, AccountsPayableService, OpeningPortfolioImportTargetsRegistrar, JournalEntriesImportTargetsRegistrar,
        OperatingScopeService, CostingMethodResolverService, CostingService, InventoryTransactionsService, StockLevelManager,
        InventoryAdjustmentsService, InventoryAdjustmentsImportTargetsRegistrar,
        { provide: EventEmitter2, useValue: events },
        { provide: SessionsService, useValue: { assertSessionForSales: async () => undefined } },
        { provide: MovementsService, useValue: { recordModuleCashMovement: async () => undefined } },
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
    events.emit.mockClear();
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
    expect(await errorsOf(job)).toEqual([]);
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

  it('la fecha sugerida es la del día de la tienda: a las 10 p. m. del 31/12 en Colombia todavía es diciembre', async () => {
    const suggested = async (timezone?: string) => {
      const store = await createStore();
      if (timezone) {
        await db().stores.update({ where: { id: store.store_id }, data: { timezone } });
        await db().store_settings.create({ data: { store_id: store.store_id, settings: {} } });
      }
      const job = await createRun(store, [balance(SQUARE, null)]);
      jest.useFakeTimers({ now: new Date('2027-01-01T03:00:00Z'), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      try {
        return (await preview(store, job)).cards.find((c) => c.kind === 'period')?.details.suggested_date;
      } finally {
        jest.useRealTimers();
      }
    };
    expect(await suggested()).toBe('2026-11-30');
    expect(await suggested('Asia/Tokyo')).toBe('2026-12-31');
  });

  it('un saldo inicial de cartera a la fecha de corte no cuenta como balance de apertura ni se suma', async () => {
    const store = await createStore();
    await december(store);
    await manual(store, [['130505', 500, 0], ['370505', 0, 500]], { source_type: 'import_opening_receivable', source_id: 1, entry_type: 'adjustment' });
    const job = await createRun(store, [balance(SQUARE)]);
    // It asks about the double count of the portfolio (u3-12), never about another opening.
    expect([...new Set((await preview(store, job)).cards.map((c) => c.kind))]).toEqual(['opening_double_count']);
    expect(await respond(store, job, { opening_double_count: 'load_anyway' })).toEqual([]);
    await execute(store, job);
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

  // u5-37 · Como contador de dos tiendas que llevan una sola contabilidad,
  // quiero corregir un balance grande sin que la otra tienda se quede esperando.
  //
  // Pasos en pantalla: en la tienda A, Importador → subir el balance corregido →
  // «Reemplazar» → Cargar; a la vez, en la tienda B, Importador → una carga
  // anterior → «Deshacer» → las dos terminan completas.
  describe('contabilidad grande sin frenar a las otras tiendas (u5-37)', () => {
    /** Only a balance of more lines than the adapter reads in memory goes through the copy in SQL. */
    const LINES = REVERSAL_LINES_IN_MEMORY + 200;
    const big = (amount: number): Sheet => balance([
      ...Array.from({ length: LINES - 1 }, (_, i) =>
        dc('130505', amount, null, { description: `Factura ${i + 1}`, third_party_tax_id: String(60_000_000 + i), third_party_name: `Cliente ${i + 1}` })),
      dc('310505', null, amount * (LINES - 1)),
    ]);
    const numberingKey = (entity: number) => `je-number:${entity}`;
    /** Whether another connection gets the numbering of the entity right now. */
    const numberingFree = async (entity: number): Promise<boolean> => {
      const [row] = await db().$queryRawUnsafe(`SELECT pg_try_advisory_xact_lock(hashtext($1::text)) AS free`, numberingKey(entity));
      return row.free;
    };
    /** A second store of the same organization, with one accounting for both. */
    async function sharedStores(): Promise<[SpecStore, SpecStore]> {
      const store = await createStore({ puc: false });
      await db().organizations.update({ where: { id: store.organization_id }, data: { operating_scope: 'ORGANIZATION', fiscal_scope: 'ORGANIZATION', tax_id: `6${Date.now() % 100_000_000}` } });
      const { id: entity } = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id: store.organization_id, store_id: store.store_id });
      const slug = `u537-${tag}-${++sequence}`;
      const second = await db().stores.create({ data: { organization_id: store.organization_id, name: slug, slug: `s-${slug}` } });
      const one = { ...store, entity };
      await inStore(one, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id: one.organization_id, store_id: one.store_id }));
      await december(one);
      return [one, { ...one, store_id: second.id }];
    }
    /** Final numbers without gaps nor repeated ones, and every entry squared with its lines. */
    async function checkBooks(store: SpecStore, count: number): Promise<any[]> {
      const all = await entriesOf(store);
      expect(all).toHaveLength(count);
      expect(all.map((e) => Number(/^AE-\d{4}-(\d+)$/.exec(e.entry_number)?.[1])).sort((x, y) => x - y)).toEqual(Array.from({ length: count }, (_, i) => i + 1));
      for (const e of all) {
        const sum = (side: 'debit_amount' | 'credit_amount') => e.accounting_entry_lines.reduce((n: number, l: any) => n + Number(l[side]), 0);
        expect([sum('debit_amount'), sum('credit_amount')]).toEqual([Number(e.total_debit), Number(e.total_credit)]);
      }
      return all;
    }

    it('«Reemplazar» toma la numeración solo al final: con el asiento nuevo ya escrito, otra carga la consigue enseguida', async () => {
      const store = await createStore();
      await load(store, [big(100)]);
      const job = await createRun(store, [big(200)]);
      expect(await respond(store, job, { opening_exists: first })).toEqual([]);
      const write = entries.importEntries.bind(entries);
      const seen: [boolean, number, boolean][] = [];
      jest.spyOn(entries, 'importEntries').mockImplementation(async (list, options) => {
        const before = await numberingFree(store.entity);
        const out = await write(list, options);
        const lines = await options!.tx!.accounting_entry_lines.count({ where: { entry_id: out[0].entry_id } });
        seen.push([before, lines, await numberingFree(store.entity)]);
        return out;
      });
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      expect(seen).toEqual([[true, LINES, true]]);
      const [old, reversal, live] = (await checkBooks(store, 3)).sort((x, y) => x.entry_number.localeCompare(y.entry_number));
      // The same numbers as ever: the reversal first, then the new balance.
      expect([old.status, reversal.reversal_of_entry_id, live.source_id]).toEqual(['voided', old.id, job.run_id]);
      expect((await openingsOf(store)).map((e) => e.id)).toEqual([live.id]);
    });

    it.each([
      ['a la vez', false],
      ['mientras la primera escribe su asiento nuevo, sin esperarla', true],
    ])('dos tiendas de la misma contabilidad, una reemplaza y la otra deshace %s: las dos completas, sin huecos ni números repetidos', async (_when, inside) => {
      const [one, two] = await sharedStores();
      const before = await load(one, [big(100)], {}, {}, SHARED);
      const { customer } = await people(two);
      const cartera = await run(two, [receivables(Array.from({ length: 8 }, (_, i) => doc(`FV-${i + 1}`, customer.document_number, 1_000 + i)))], 'no', SHARED.permissions);
      expect(await errorsOf(cartera)).toEqual([]);
      const job = await createRun(one, [big(200)]);
      expect(await respond(one, job, { opening_exists: first, opening_double_count: 'load_anyway', opening_overlap: 'load_anyway' }, SHARED)).toEqual([]);

      let undone: Promise<unknown> | undefined;
      let waited = false;
      if (inside) {
        const write = entries.importEntries.bind(entries);
        jest.spyOn(entries, 'importEntries').mockImplementationOnce(async (list, options) => {
          const out = await write(list, options);
          // The new balance is written and not committed: the other store has to finish meanwhile.
          undone = undo(two, cartera);
          let timer: NodeJS.Timeout | undefined;
          waited = await Promise.race([
            undone.then(() => false, () => false),
            new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), 5_000); }),
          ]);
          clearTimeout(timer);
          return out;
        });
      }
      const loading = execute(one, job, SHARED.permissions);
      if (!inside) undone = undo(two, cartera);
      await loading;
      expect(await undone).toBe('reverted');
      expect(waited).toBe(false);
      expect(await errorsOf(job)).toEqual([]);
      expect([await statusOf(before), await statusOf(job), await statusOf(cartera)]).toEqual(['reverted', 'completed', 'reverted']);
      expect((await itemsOf(cartera)).map((i) => i.revert_status)).toEqual(Array(8).fill('reverted'));
      // 1 balance + 8 documents, their 9 reversals and the new balance.
      await checkBooks(one, 19);
      expect((await openingsOf(one)).map((e) => e.source_id)).toEqual([job.run_id]);
    });

    it('«Reemplazar» que falla en el último paso, con el anterior ya anulado: vuelve todo atrás', async () => {
      const store = await createStore();
      const before = await load(store, [big(100)]);
      const [old] = await openingsOf(store);
      const job = await createRun(store, [big(200)]);
      expect(await respond(store, job, { opening_exists: first })).toEqual([]);
      let voided: string | undefined;
      jest.spyOn(entries, 'renumberProvisionalEntries').mockImplementation(async (tx) => {
        voided = (await tx.accounting_entries.findFirst({ where: { id: old.id } }))?.status;
        throw new Error('se cortó');
      });
      await execute(store, job);
      expect(voided).toBe('voided');
      expect([await statusOf(before), (await itemsOf(before))[0].revert_status]).toEqual(['completed', 'pending']);
      const [kept, ...others] = await entriesOf(store);
      expect(others).toEqual([]);
      expect([kept.id, kept.status, kept.accounting_entry_lines.length]).toEqual([old.id, 'posted', LINES]);
      expect(await itemsOf(job)).toEqual([]);
    });

    it('otro balance que aparece mientras se escribe el nuevo: no quedan dos, y el anterior sigue vigente', async () => {
      const store = await createStore();
      const before = await load(store, [balance(SQUARE)]);
      const job = await createRun(store, [balance(NEW)]);
      expect(await respond(store, job, { opening_exists: first })).toEqual([]);
      const wide = await wideBalance(store, 10);
      const write = entries.importEntries.bind(entries);
      jest.spyOn(entries, 'importEntries').mockImplementation(async (list, options) => {
        const out = await write(list, options);
        await manual(store, wide);
        return out;
      });
      await execute(store, job);
      expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_TABLE_OPENING_EXISTS' });
      expect(await statusOf(before)).toBe('completed');
      expect((await openingsOf(store)).map((e) => e.source_id)).toEqual([before.run_id]);
    });

    it('dos contabilidades distintas no se esperan: una carga y deshace con la numeración de la otra tomada', async () => {
      const [busy, store] = [await createStore(), await createStore()];
      await db().$transaction(
        async (tx: any) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, numberingKey(busy.entity));
          const job = await load(store, [balance(SQUARE)]);
          await load(store, [balance(NEW)], { opening_exists: first });
          expect(await statusOf(job)).toBe('reverted');
        },
        { timeout: 60_000 },
      );
      await checkBooks(store, 3);
    });

    it('un asiento grande se revierte igual que con «Anular»: las mismas líneas, columna por columna y en el mismo orden', async () => {
      const store = await createStore();
      const slug = `u537-${tag}-${++sequence}`;
      const other = await db().stores.create({ data: { organization_id: store.organization_id, name: slug, slug: `s-${slug}` } });
      const center = await db().cost_centers.create({ data: { organization_id: store.organization_id, store_id: store.store_id, code: 'CC1', name: 'Sede' } });
      const { customer } = await people(store);
      await load(store, [big(100)]);
      const [original] = await openingsOf(store);
      const lines = original.accounting_entry_lines;
      // What a balance does not bring, and texts the void trims.
      const odd: [number, Row][] = [
        [0, { description: null }],
        [1, { description: '  con espacios \u00a0\t' }],
        [2, { description: '' }],
        [3, { store_id: other.id }],
        [4, { store_id: null }],
        [5, { third_party_id: customer.id, third_party_type: 'customer', third_party_dv: '7', third_party_document_type: 'NIT' }],
        [6, { cost_center_id: center.id }],
        // «Reversal: » no longer fits after these two (u5-33).
        [7, { description: 'x'.repeat(500) }],
        [8, { description: `${'y'.repeat(489)}📦${'z'.repeat(10)}` }],
      ];
      for (const [i, data] of odd) await db().accounting_entry_lines.update({ where: { id: lines[i].id }, data });

      // Every column the table has today travels in some line: a new one fails
      // here until a line brings it, and below until `copyReversedLines` copies it.
      const columns: string[] = (await db().$queryRawUnsafe("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'accounting_entry_lines'")).map((c: any) => c.name);
      const stored: any[] = await db().$queryRawUnsafe('SELECT to_jsonb(l) AS line FROM accounting_entry_lines l WHERE l.entry_id = $1::int', original.id);
      expect(columns).toContain('third_party_document_type');
      expect(columns.filter((name) => !stored.some(({ line }) => line[name] !== null && line[name] !== 0 && line[name] !== false))).toEqual([]);

      class Undo extends Error {}
      const reversed = async (write: (tx: any) => Promise<number>): Promise<any[]> => {
        let found: any[] = [];
        await db().$transaction(async (tx: any) => {
          const entry_id = await write(tx);
          // Whole rows of the table, also a column nobody told this test about.
          found = (await tx.$queryRawUnsafe('SELECT to_jsonb(l) AS line FROM accounting_entry_lines l WHERE l.entry_id = $1::int ORDER BY l.id', entry_id)).map((r: any) => r.line);
          throw new Undo();
        }, { timeout: 60_000 }).catch((error: unknown) => {
          if (!(error instanceof Undo)) throw error;
        });
        return found.map(({ id: _id, entry_id: _entry, created_at, ...rest }) => ({
          ...rest, recent: Math.abs(Date.now() - new Date(`${created_at}Z`).getTime()) < 120_000,
        }));
      };
      const by_hand = await reversed(async (tx) => {
        const entry = await tx.accounting_entries.findFirst({ where: { id: original.id }, include: { accounting_entry_lines: { orderBy: { id: 'asc' } } } });
        return (await voidEntryWithReversal(tx, entry, { organization_id: store.organization_id, user_id: store.user_id })).reversal_entry.id;
      });
      const create = jest.fn();
      const by_import = await reversed(async (tx) => {
        const watched = new Proxy(tx, { get: (t, key) => (key === 'accounting_entry_lines' ? { ...t[key], createMany: create } : typeof t[key] === 'function' ? t[key].bind(t) : t[key]) });
        const done = await inStore(store, () => withEntryReversalRetry((attempt) =>
          new ImportEntryReversalAdapter().revert(
            { entry_id: original.id, organization_id: store.organization_id, accounting_entity_id: store.entity, user_id: store.user_id, run_number: 1 },
            { tx: watched, revert_public_id: 'spec', attempt } as never,
          )));
        return (done as { compensation: { ref_id: number } }).compensation.ref_id;
      });
      // The lines never travel to the worker and back.
      expect(create).not.toHaveBeenCalled();
      expect(by_import).toHaveLength(LINES);
      expect([by_hand[7].description, by_hand[8].description]).toEqual([`Reversal: ${'x'.repeat(490)}`, `Reversal: ${'y'.repeat(489)}📦`]);
      expect(Object.keys(by_import[0]).sort()).toEqual([...columns.filter((name) => !['id', 'entry_id', 'created_at'].includes(name)), 'recent'].sort());
      expect(by_import).toEqual(by_hand);
    });

    it('las líneas de un asiento grande de una importación son las mismas que escribe el importador anterior, columna por columna y en orden (u5-38)', async () => {
      const store = await createStore();
      const { customer } = await people(store);
      const month = await december(store);
      const [cash, capital] = await Promise.all(
        ['110505', '310505'].map((code) => db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, code } })),
      );
      const odd: Row[] = [
        { description: null },
        { description: '' },
        { description: "con «comillas», \"dobles\", 'simples', {llaves}, \\ y NULL" },
        { description: 'NULL' },
        { description: `${'y'.repeat(499)}ñ` },
        { third_party_id: customer.id, third_party_type: 'customer', third_party_name: 'Ana', third_party_tax_id: '900123456', third_party_dv: '7', third_party_document_type: 'NIT' },
        { third_party_type: 'supplier', third_party_tax_id: '800' },
      ];
      const lines: any[] = Array.from({ length: 1_202 }, (_, i) => ({
        account_id: i % 2 ? capital.id : cash.id, description: `Línea ${i}`,
        debit_amount: i % 2 ? 0 : 0.1 + Math.floor(i / 2) * 3.35, credit_amount: i % 2 ? 0.1 + Math.floor(i / 2) * 3.35 : 0, ...odd[i],
      }));
      const entry = { reference: 'SALDOS', fiscal_period_id: month.id, entry_date: '2026-12-31', description: 'Saldos', lines };
      const linesOfEntry = async (client: any, entry_id: number): Promise<any[]> =>
        (await client.$queryRawUnsafe('SELECT to_jsonb(l) AS line FROM accounting_entry_lines l WHERE l.entry_id = $1::int ORDER BY l.id', entry_id)).map(
          ({ line: { id: _id, entry_id: _entry, created_at, ...rest } }: any) => ({ ...rest, recent: Math.abs(Date.now() - new Date(`${created_at}Z`).getTime()) < 120_000 }),
        );

      const [before] = await inStore(store, () => entries.importEntries([entry]));
      const create = jest.fn();
      const by_import = await db().$transaction(async (tx: any) => {
        const watched = new Proxy(tx, { get: (t, key) => (key === 'accounting_entry_lines' ? { ...t[key], createMany: create } : typeof t[key] === 'function' ? t[key].bind(t) : t[key]) });
        const [written] = await inStore(store, () => entries.importEntries([entry], { tx: watched, provisional_number_prefix: 'IMP-u538-' }));
        return linesOfEntry(tx, written.entry_id);
      }, { timeout: 60_000 });
      // One statement: block by block, the table held the openings of the books.
      expect(create).not.toHaveBeenCalled();
      expect(by_import).toHaveLength(1_202);
      expect(by_import.every((line) => line.recent)).toBe(true);
      expect(by_import).toEqual(await linesOfEntry(db(), before.entry_id));
    });

    it('la hoja se busca una sola vez: después de la última página no se vuelve a recorrer con el candado tomado (u5-38)', async () => {
      const store = await createStore();
      const pages = jest.spyOn(ImportApplyRepository.prototype, 'pageGroups');
      try {
        const job = await load(store, [big(100)]);
        expect(await statusOf(job)).toBe('completed');
        expect(pages).toHaveBeenCalledTimes(1);
      } finally {
        pages.mockRestore();
      }
      const [entry] = await openingsOf(store);
      expect(entry.accounting_entry_lines).toHaveLength(LINES);
    });

    it('deshacer un balance grande lo revierte completo, y la contabilidad queda en cero', async () => {
      const store = await createStore();
      const job = await load(store, [big(100)]);
      expect(await undo(store, job)).toBe('reverted');
      await checkBooks(store, 2);
      const net = new Map<string, number>();
      for (const e of await entriesOf(store)) {
        for (const l of e.accounting_entry_lines) {
          const key = `${l.account.code}|${l.third_party_tax_id}`;
          net.set(key, (net.get(key) ?? 0) + Number(l.debit_amount) - Number(l.credit_amount));
        }
      }
      expect([net.size, [...net.values()].filter((n) => n !== 0)]).toEqual([LINES, []]);
    });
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

  it('PUC y balance bloqueados por una declaración: el reintento anuncia exactamente lo que después deshace', async () => {
    const store = await createStore();
    const job = await load(store, OWN_CHART, {}, { puc_intermediate: 'create' });
    const declaration = await declare(store);
    await undo(store, job);
    const again: ImportRevertRequest = { scope: 'all', retry: 'blocked' };
    const seen = async () => (await inStore(store, () => reverts.preview(job.public_id, again), { is_super_admin: true })).preview;
    const live = async () => (await itemsOf(job)).filter((i) => i.revert_status !== 'reverted').length;
    const active = () => db().chart_of_accounts.count({ where: { accounting_entity_id: store.entity, code: { in: ['110598', '310598'] }, is_active: true } });
    const held = await live();
    expect(held).toBeGreaterThanOrEqual(3);

    // Still filed: nothing goes, and no account with a live entry is turned off.
    expect(await seen()).toMatchObject({ to_revert: 0, blocked_total: held });
    await undo(store, job, again);
    expect([await live(), await active(), (await openingsOf(store)).length]).toEqual([held, 2, 1]);

    await db().tax_declaration_drafts.delete({ where: { id: declaration.id } });
    expect(await seen()).toMatchObject({ to_revert: held, blocked_total: 0 });
    await undo(store, job, again);
    expect([await live(), await active(), (await openingsOf(store)).length]).toEqual([0, 0, 0]);
    expect(await statusOf(job)).toBe('reverted');
  });

  // ── Conciliación bancaria (P5) ───────────────────────────────────────────

  type Way = 'directa' | 'agrupada' | 'ajuste';
  /** The entry in a bank reconciliation, through `client`. */
  async function reconcile(client: any, store: SpecStore, entry_id: number, way: Way, status: 'in_progress' | 'completed'): Promise<void> {
    const n = ++sequence;
    const account = await client.bank_accounts.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, name: `Banco ${n}`, account_number: `${tag}-${n}`, bank_name: 'Banco' },
    });
    const reconciliation = await client.bank_reconciliations.create({
      data: {
        bank_account_id: account.id, period_start: new Date('2026-12-01'), period_end: new Date('2026-12-31'), opening_balance: 0, statement_balance: 0,
        status, ...(status === 'completed' ? { completed_at: new Date(), closing_basis: 'ledger' } : {}),
      },
    });
    if (way === 'ajuste') {
      await client.bank_reconciliation_adjustments.create({
        data: { reconciliation_id: reconciliation.id, concept: 'comision', status: 'approved', amount: 1, accounting_entry_id: entry_id },
      });
      return;
    }
    const movement = await client.bank_transactions.create({
      data: { bank_account_id: account.id, store_id: store.store_id, transaction_date: new Date('2026-12-31'), description: 'Consignación', amount: 1, type: 'credit' },
    });
    await client.bank_reconciliation_matches.create({
      data: {
        reconciliation_id: reconciliation.id, bank_transaction_id: movement.id, match_type: 'manual',
        ...(way === 'directa' ? { accounting_entry_id: entry_id } : { items: { create: [{ accounting_entry_id: entry_id, amount: 1 }] } }),
      },
    });
  }

  it.each<[Way, 'in_progress' | 'completed']>([
    ['directa', 'in_progress'], ['directa', 'completed'], ['agrupada', 'in_progress'], ['agrupada', 'completed'], ['ajuste', 'in_progress'], ['ajuste', 'completed'],
  ])('asiento en una conciliación (%s, %s): la vista previa y el deshacer dan el mismo motivo y el asiento sigue publicado', async (way, status) => {
    const store = await createStore();
    const job = await load(store, [balance(SQUARE)]);
    const [entry] = await openingsOf(store);
    await reconcile(db(), store, entry.id, way, status);
    const { preview: seen } = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
    expect(seen).toMatchObject({ to_revert: 0, blocked_total: 1, blocked: [expect.objectContaining({ revert_reason: 'entry_reconciled' })] });
    await undo(store, job);
    expect(await itemsOf(job)).toEqual([expect.objectContaining({ revert_status: 'blocked', revert_reason: 'entry_reconciled' })]);
    expect((await entriesOf(store)).map((e) => [e.id, e.status])).toEqual([[entry.id, 'posted']]);
  });

  it('la conciliación se completa entre el chequeo y la escritura: queda bloqueado, con el asiento publicado y sin reversión', async () => {
    const store = await createStore();
    const job = await load(store, [balance(SQUARE)]);
    const [entry] = await openingsOf(store);
    const adapter = ImportEntryReversalAdapter.prototype as any;
    const real = adapter.decide;
    const decide = jest.spyOn(adapter, 'decide').mockImplementation(async function (this: unknown, ...args: unknown[]) {
      const decision = await real.apply(this, args);
      if (decision.kind === 'revertible') await reconcile(args[2], store, entry.id, 'directa', 'completed');
      return decision;
    });
    await undo(store, job);
    expect(decide).toHaveBeenCalled();
    expect(await itemsOf(job)).toEqual([expect.objectContaining({ revert_status: 'blocked', revert_reason: 'entry_reconciled' })]);
    expect((await entriesOf(store)).map((e) => [e.id, e.status])).toEqual([[entry.id, 'posted']]);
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

  // ── u3-12 · cartera de apertura, doble conteo y libros compartidos (§5.3.4, §6.4) ──
  //
  // Como dueño que llega a Vendix con cartera, quiero subir lo que me deben y
  // lo que debo, cobrarlo desde Cartera y poder deshacerlo, sin que mi
  // contabilidad lo cuente dos veces.

  const DOUBLE = 'opening_double_count';
  const discount: Record<string, Choice> = { [DOUBLE]: 'discount', [`${DOUBLE}:sides`]: first };
  const doc = (document_number: string, party_tax_id: string, amount: number, extra: Row = {}): Row => ({ document_number, party_tax_id, due_date: '2027-01-30', issue_date: '2026-11-15', balance: amount, ...extra });

  async function people(store: SpecStore) {
    const n = ++sequence;
    const role = (await db().roles.findFirst({ where: { name: 'customer', organization_id: null } })) ?? (await db().roles.create({ data: { name: 'customer', is_system_role: true } }));
    const customer = await db().users.create({
      data: {
        organization_id: store.organization_id, username: `c-${tag}-${n}`, email: `c-${tag}-${n}@harness.test`, first_name: 'Ana', last_name: 'Ruiz', password: 'not-a-real-hash',
        document_number: `52${String(n).padStart(6, '0')}`, user_roles: { create: { role_id: role.id } },
      },
    });
    await db().store_users.create({ data: { store_id: store.store_id, user_id: customer.id } });
    const supplier = await db().suppliers.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, name: `Prov ${n}`, code: `P-${tag}-${n}`, tax_id: `830${String(n).padStart(6, '0')}` },
    });
    return { customer, supplier };
  }
  /** A store with its chart, December open, a customer and a supplier. */
  async function ready() {
    const store = await createStore();
    await december(store);
    return { store, ...(await people(store)) };
  }
  const D17 = 'opening_includes_subledgers';
  /** The three questions of D17, as «Revisar» opens them. */
  const subledgersOf = (store: SpecStore, job: { run_id: number }): Promise<SubledgersCard[]> =>
    inStore(store, async () => {
      const own = { id: job.run_id, store_id: store.store_id, organization_id: store.organization_id };
      return target().subledgersCards(own, own.id, await subledgersPlaces(registry, own), (balance_day) => comingSubledgers(registry, own, balance_day));
    });
  const yesOf = (card: SubledgersCard): string | undefined => card.options.find((o) => o.value !== 'no')?.value;
  /** Answers them as the person does: `say` picks one by one; «Sí» only when the card offers it. */
  async function answerSubledgers(store: SpecStore, job: { run_id: number }, say: 'yes' | 'no' | Partial<Record<SubledgerColumn, 'yes' | 'no'>>): Promise<SubledgersCard[]> {
    const cards = await subledgersOf(store, job);
    for (const card of cards) {
      const said = typeof say === 'string' ? say : say[card.column];
      if (!said) continue;
      const value = said === 'no' ? 'no' : yesOf(card);
      if (!value) throw new Error(`«Sí» is not an option of ${card.column}`);
      await answer({ id: job.run_id, ...store }, null, D17, value, card.details, card.column);
    }
    return cards;
  }

  /** Loads without any answer but the ones given for the whole run. */
  async function run(store: SpecStore, sheets: Sheet[], d17: 'yes' | 'no' | null = null, granted: readonly string[] | 'all' = 'all', chartDecisions: Record<string, string> = {}) {
    const job = await createRun(store, sheets, chartDecisions);
    if (d17) await answerSubledgers(store, job, d17);
    await execute(store, job, granted);
    return job;
  }
  const documents = (store: SpecStore, kind: 'accounts_receivable' | 'accounts_payable'): Promise<any[]> =>
    db()[kind].findMany({ where: { organization_id: store.organization_id }, orderBy: { id: 'asc' } });
  /** Debit − credit of every account that starts with `prefix`, as the trial balance counts it. */
  async function booked(store: SpecStore, prefix: string): Promise<number> {
    const found = await entriesOf(store, { status: { in: ['posted', 'voided'] } });
    return found.flatMap((e) => e.accounting_entry_lines).filter((l: any) => l.account.code.startsWith(prefix))
      .reduce((sum: number, l: any) => sum + Number(l.debit_amount) - Number(l.credit_amount), 0);
  }
  const owed = async (store: SpecStore, kind: 'accounts_receivable' | 'accounts_payable') =>
    (await documents(store, kind)).filter((d) => d.status !== 'cancelled').reduce((sum, d) => sum + Number(d.original_amount), 0);

  it('2 CxC y 2 CxP: cuatro asientos publicados a la fecha de corte, uno por documento, con su tercero', async () => {
    const { store, customer, supplier } = await ready();
    const job = await run(store, [
      receivables([doc('FV-1', customer.document_number, 1_000_000), doc('FV-2', customer.document_number, 250_000)]),
      payables([doc('FC-1', supplier.tax_id, 400_000), doc('FC-2', supplier.tax_id, 100_000)]),
    ]);
    expect(await errorsOf(job)).toEqual([]);
    expect(await statusOf(job)).toBe('completed');
    const [ar, ap] = [await documents(store, 'accounts_receivable'), await documents(store, 'accounts_payable')];
    expect(ar.map((d) => [d.document_number, Number(d.original_amount), Number(d.balance), Number(d.paid_amount), d.source_type, d.source_id, d.customer_id, d.issue_date.toISOString().slice(0, 10)])).toEqual([
      ['FV-1', 1_000_000, 1_000_000, 0, 'import_opening_receivable', job.run_id, customer.id, '2026-11-15'],
      ['FV-2', 250_000, 250_000, 0, 'import_opening_receivable', job.run_id, customer.id, '2026-11-15'],
    ]);
    const entries_ = await entriesOf(store);
    expect(entries_.map((e) => [e.source_type, e.source_id, e.status, e.entry_type, e.entry_date.toISOString().slice(0, 10)])).toEqual([
      ...ar.map((d) => ['import_opening_receivable', d.id, 'posted', 'adjustment', '2026-12-31']),
      ...ap.map((d) => ['import_opening_payable', d.id, 'posted', 'adjustment', '2026-12-31']),
    ]);
    expect(entries_.every((e) => /^AE-\d{4}-\d{6}$/.test(e.entry_number))).toBe(true);
    expect([linesOf(entries_[0]), linesOf(entries_[2])]).toEqual([
      [['130505', 1_000_000, 0], ['370505', 0, 1_000_000]],
      [['370505', 400_000, 0], ['220505', 0, 400_000]],
    ]);
    expect(entries_[0].accounting_entry_lines.map((l: any) => [l.third_party_type, l.third_party_id])).toEqual([['customer', customer.id], ['customer', customer.id]]);
    expect(entries_[2].accounting_entry_lines.map((l: any) => [l.third_party_type, l.third_party_id])).toEqual([['supplier', supplier.id], ['supplier', supplier.id]]);
    // The auxiliary per third party finds what each one owes.
    expect(await db().accounting_entry_lines.count({ where: { third_party_id: customer.id, third_party_type: 'customer', account: { code: '130505', accounting_entity_id: store.entity } } })).toBe(2);
    const items = await db().import_run_items.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
    expect(items.map((i: any) => i.receipt)).toEqual([
      ...ar.map((d, i) => ({ ar_id: d.id, opening_entry_id: entries_[i].id })),
      ...ap.map((d, i) => ({ ap_id: d.id, opening_entry_id: entries_[i + 2].id })),
    ]);
    expect([await booked(store, '2205'), await booked(store, '1305')]).toEqual([-(await owed(store, 'accounts_payable')), await owed(store, 'accounts_receivable')]);
  });

  it('una cartera larga: cada documento con su único asiento, por su valor y su número; si el último paso falla, no queda ninguno (u5-37)', async () => {
    const { store, customer } = await ready();
    const COUNT = 120;
    const sheet = receivables(Array.from({ length: COUNT }, (_, i) => doc(`FV-${i + 1}`, customer.document_number, 1_000 + i)));
    const left = async () => [(await documents(store, 'accounts_receivable')).length, (await entriesOf(store)).length];
    const cut = jest.spyOn(entries, 'renumberProvisionalEntries').mockRejectedValue(new Error('se cortó'));
    await run(store, [sheet]);
    expect(await left()).toEqual([0, 0]);
    cut.mockRestore();

    // With an active workflow, every entry is announced with its final number.
    const scope = { store_id: store.store_id };
    const flow = await db().workflow_definitions.create({ data: { ...scope, organization_id: store.organization_id, key: 'cartera', name: 'Cartera', status: 'active', created_by_user_id: store.user_id } });
    const version = await db().workflow_versions.create({
      data: { ...scope, definition_id: flow.id, version: 1, schema_version: 'vendix.workflow/v1', definition: {}, definition_hash: '0'.repeat(64), published_by_user_id: store.user_id },
    });
    await db().workflow_definitions.update({ where: { id: flow.id }, data: { published_version_id: version.id } });

    expect(await errorsOf(await run(store, [sheet]))).toEqual([]);
    const docs = await documents(store, 'accounts_receivable');
    const booked_ = await entriesOf(store);
    expect(docs).toHaveLength(COUNT);
    const events_ = await db().workflow_outbox.findMany({ where: scope, orderBy: { id: 'asc' } });
    expect(events_.map((e: any) => [e.kind, e.status, e.payload.event, e.payload.business_id])).toEqual(
      booked_.map((e) => ['business_event', 'pending', 'journal_entry.posted', String(e.id)]),
    );
    expect(events_.map((e: any) => e.payload.context)).toEqual(booked_.map((e) => expect.objectContaining({ entry_number: e.entry_number })));
    // In the order of the file, with neither a document nor an entry on its own.
    expect(booked_.map((e) => [e.source_id, Number(e.total_debit), Number(e.entry_number.split('-')[2])])).toEqual(
      docs.map((d, i) => [d.id, Number(d.original_amount), i + 1]),
    );
    expect(booked_.every((e) => e.status === 'posted' && e.accounting_entry_lines.length === 2)).toBe(true);
  });

  it('los documentos quedan en la moneda de la tienda', async () => {
    const { store, customer, supplier } = await ready();
    await db().store_settings.create({ data: { store_id: store.store_id, settings: { general: { currency: 'USD' } } } });
    expect(await errorsOf(await run(store, [receivables([doc('FV-1', customer.document_number, 100)]), payables([doc('FC-1', supplier.tax_id, 40)])]))).toEqual([]);
    const currencies = [...(await documents(store, 'accounts_receivable')), ...(await documents(store, 'accounts_payable'))].map((d) => d.currency);
    expect(currencies).toEqual(['USD', 'USD']);
  });

  it('un abono de 300.000 a una CxC de apertura baja 1305 en 300.000, sin aviso de recaudo', async () => {
    const { store, customer } = await ready();
    await period(store, 'Todo 2027', '2027-01-01', '2027-12-31');
    await run(store, [receivables([doc('FV-1', customer.document_number, 1_000_000)])]);
    const [ar] = await documents(store, 'accounts_receivable');
    await inStore(store, () => module.get(AccountsReceivableService).registerPayment(ar.id, { amount: 300_000, payment_method: 'cash', payment_date: '2026-12-31' } as never, store.user_id));
    const sent = (events.emit.mock.calls as unknown as [string, any][]).filter(([name]) => name === 'ar.payment_registered');
    expect(sent).toHaveLength(1);
    const failures = { recordSkip: jest.fn(async () => undefined), recordFailure: jest.fn(async () => undefined), resolveFor: jest.fn(async () => undefined) };
    const engine = new AutoEntryService(prisma, module.get(AccountMappingService), module.get(FiscalScopeService), { isSubflowEnabled: async () => true, isAreaEnabled: async () => true } as never, failures as never);
    await inStore(store, () => engine.onArPaymentRegistered(sent[0][1]));
    expect(failures.recordSkip).not.toHaveBeenCalled();
    expect(await booked(store, '1305')).toBe(700_000);
    expect(Number((await documents(store, 'accounts_receivable'))[0].balance)).toBe(700_000);
  });

  it('con «Cuentas por cobrar» y «Cuentas por pagar» en otra cuenta, la apertura, el abono y el pago usan esa cuenta', async () => {
    const { store, customer, supplier } = await ready();
    await period(store, 'Todo 2027', '2027-01-01', '2027-12-31');
    for (const [mapping_key, code] of [['payment.received.accounts_receivable', '130510'], ['ap.payment.accounts_payable', '221005']]) {
      const { id: account_id } = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, code } });
      await db().accounting_account_mappings.create({ data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key, account_id, origin: 'user', is_active: true } });
    }
    const sheets = [receivables([doc('FV-1', customer.document_number, 1_000)]), payables([doc('FC-1', supplier.tax_id, 400)])];
    // A card without an answer would stop the load: there is none.
    expect(await errorsOf(await run(store, sheets))).toEqual([]);
    expect([await booked(store, '130510'), await booked(store, '221005')]).toEqual([1_000, -400]);

    const [[ar], [ap]] = [await documents(store, 'accounts_receivable'), await documents(store, 'accounts_payable')];
    await inStore(store, () => module.get(AccountsReceivableService).registerPayment(ar.id, { amount: 300, payment_method: 'cash', payment_date: '2026-12-31' } as never, store.user_id));
    await inStore(store, () => module.get(AccountsPayableService).registerPayment(ap.id, { amount: 100, payment_method: 'cash' } as never, store.user_id));
    const sent = (name: string): any => (events.emit.mock.calls as unknown as [string, any][]).filter(([n]) => n === name).at(-1)![1];
    const engine = new AutoEntryService(prisma, module.get(AccountMappingService), module.get(FiscalScopeService), { isSubflowEnabled: async () => true, isAreaEnabled: async () => true } as never, { recordSkip: jest.fn(), recordFailure: jest.fn(), resolveFor: jest.fn() } as never);
    await inStore(store, () => engine.onArPaymentRegistered(sent('ar.payment_registered')));
    await inStore(store, () => engine.onApPaymentRegistered(sent('ap.payment_registered')));
    expect([await booked(store, '130510'), await booked(store, '221005')]).toEqual([700, -300]);
    expect([await booked(store, '1305'), await booked(store, '2205')]).toEqual([700, 0]);
  });

  it('100 CxC, 3 con abono: deshacer cancela 97 y revierte sus asientos; las 3 quedan con su saldo en 1305', async () => {
    const { store, customer } = await ready();
    const job = await run(store, [receivables(Array.from({ length: 100 }, (_, i) => doc(`FV-${i + 1}`, customer.document_number, 1_000 + i)))]);
    expect(await errorsOf(job)).toEqual([]);
    const all = await documents(store, 'accounts_receivable');
    expect(all).toHaveLength(100);
    for (const ar of all.slice(0, 3)) {
      await inStore(store, () => module.get(AccountsReceivableService).registerPayment(ar.id, { amount: 100, payment_method: 'cash', payment_date: '2026-12-31' } as never, store.user_id));
    }
    await undo(store, job);
    const { number } = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
    const after = await documents(store, 'accounts_receivable');
    expect(after.slice(0, 3).map((d) => d.status)).toEqual(['partial', 'partial', 'partial']);
    expect(after.slice(3).every((d) => d.status === 'cancelled' && Number(d.balance) === 0 && d.cancellation_reason === `Reversión de importación #${number}`)).toBe(true);
    const items = await itemsOf(job);
    expect(items.filter((i) => i.revert_status === 'reverted')).toHaveLength(97);
    expect(items.slice(0, 3).map((i) => i.revert_reason)).toEqual(['payment_registered', 'payment_registered', 'payment_registered']);
    expect(await booked(store, '1305')).toBe(1_000 + 1_001 + 1_002);
    expect(await booked(store, '1305')).toBe(await owed(store, 'accounts_receivable'));
    expect(events.emit.mock.calls.some(([name]: any) => String(name).includes('written_off'))).toBe(false);
  });

  const lockNumbers = (tx: any, store: SpecStore) => tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, `je-number:${store.entity}`);
  const receivablesOf = () => module.get(AccountsReceivableService);
  const PAY = { amount: 300_000, payment_method: 'cash', payment_date: '2026-12-31' } as never;

  it.each([
    ['un abono', (id: number, store: SpecStore) => receivablesOf().registerPayment(id, PAY, store.user_id)],
    ['un castigo', (id: number, store: SpecStore) => receivablesOf().writeOff(id, store.user_id)],
  ])('%s que llega mientras se deshace la CxC espera y se rechaza: queda «Cancelada», sin saldo ni evento', async (_name, act) => {
    const { store, customer } = await ready();
    const job = await run(store, [receivables([doc('FV-1', customer.document_number, 1_000_000)])]);
    const [ar] = await documents(store, 'accounts_receivable');
    events.emit.mockClear();
    let undoing: Promise<unknown> | undefined;
    let acting: Promise<unknown> | undefined;
    await db().$transaction(
      async (tx: any) => {
        // The undo stops at the number of the reversal, with the receivable already in its hands.
        await lockNumbers(tx, store);
        undoing = undo(store, job);
        await until(() => waitingOn('%pg_advisory_xact_lock%'));
        acting = inStore(store, () => act(ar.id, store)).then(() => 'done', (error) => error.getStatus?.() ?? error);
        await until(() => waitingOn('%', 2));
      },
      { timeout: 60_000 },
    );
    await undoing;
    expect(await acting).toBe(409);
    const [after] = await documents(store, 'accounts_receivable');
    expect(after.status).toBe('cancelled');
    expect([Number(after.balance), Number(after.paid_amount), Number(after.cancelled_amount)]).toEqual([0, 0, 1_000_000]);
    expect(await db().ar_payments.count({ where: { accounts_receivable_id: ar.id } })).toBe(0);
    expect(await booked(store, '1305')).toBe(0);
    expect(events.emit.mock.calls.filter(([name]: any) => ['ar.payment_registered', 'ar.written_off'].includes(name))).toEqual([]);
  });

  it('un abono que ya empezó gana: el deshacer espera, y la CxC queda con su abono y su asiento', async () => {
    const { store, customer } = await ready();
    const job = await run(store, [receivables([doc('FV-1', customer.document_number, 1_000_000)])]);
    const [ar] = await documents(store, 'accounts_receivable');
    let undoing: Promise<unknown> | undefined;
    await db().$transaction(
      async (tx: any) => {
        await inStore(store, () => receivablesOf().registerPaymentInTx(tx, ar, PAY, store.user_id));
        undoing = undo(store, job);
        await until(() => waitingOn('%pg_advisory_xact_lock%'));
      },
      { timeout: 60_000 },
    );
    await undoing;
    const [after] = await documents(store, 'accounts_receivable');
    expect([after.status, Number(after.balance)]).toEqual(['partial', 700_000]);
    expect((await itemsOf(job)).map((i) => [i.revert_status, i.revert_reason])).toEqual([['blocked', 'payment_registered']]);
    expect(await booked(store, '1305')).toBe(1_000_000);
  });

  it('acuerdo de pago y pago programado: el que llega mientras se deshace se rechaza; el que ya empezó bloquea', async () => {
    const { store, customer, supplier } = await ready();
    const agreement = { num_installments: 2, start_date: '2027-01-15', frequency: 'monthly' } as never;
    const agree = (id: number, prisma_: any = prisma) => new PaymentAgreementService(prisma_).create(id, agreement, store.user_id);
    const schedule = (id: number, prisma_: any = prisma) => new ApSchedulingService(prisma_).schedulePayment(id, { scheduled_date: '2027-01-15', amount: 100 } as never);
    for (const [kind, sheet, act, count] of [
      ['accounts_receivable', () => receivables([doc(`FV-${++sequence}`, customer.document_number, 1_000)]), agree, (id: number) => db().payment_agreements.count({ where: { accounts_receivable_id: id } })],
      ['accounts_payable', () => payables([doc(`FC-${++sequence}`, supplier.tax_id, 1_000)]), schedule, (id: number) => db().ap_payment_schedules.count({ where: { accounts_payable_id: id } })],
    ] as const) {
      const late = await run(store, [sheet()]);
      const cancelled = (await documents(store, kind)).at(-1);
      let undoing: Promise<unknown> | undefined;
      let acting: Promise<unknown> | undefined;
      await db().$transaction(
        async (tx: any) => {
          await lockNumbers(tx, store);
          undoing = undo(store, late);
          await until(() => waitingOn('%pg_advisory_xact_lock%'));
          acting = inStore(store, () => act(cancelled.id)).then(() => 'done', (error) => error.getStatus?.() ?? error);
          await until(() => waitingOn('%', 2));
        },
        { timeout: 60_000 },
      );
      await undoing;
      expect(await acting).toBe(400);
      expect([(await documents(store, kind)).at(-1).status, await count(cancelled.id)]).toEqual(['cancelled', 0]);

      const early = await run(store, [sheet()]);
      const kept = (await documents(store, kind)).at(-1);
      await db().$transaction(
        async (tx: any) => {
          // The same service, inside this transaction, which has not ended yet.
          const inside = new Proxy(prisma as any, { get: (t, k) => (k === '$transaction' ? (fn: any) => fn(tx) : t[k]) });
          await inStore(store, () => act(kept.id, inside));
          undoing = undo(store, early);
          await until(() => waitingOn('%FOR UPDATE%'));
        },
        { timeout: 60_000 },
      );
      await undoing;
      expect([(await documents(store, kind)).at(-1).status, await count(kept.id)]).toEqual(['open', 1]);
      expect((await itemsOf(early)).map((i) => i.revert_status)).toEqual(['blocked']);
    }
  });

  it('el asiento que ya no se puede revertir deja su documento como estaba', async () => {
    const { store, supplier } = await ready();
    const job = await run(store, [payables([doc('FC-1', supplier.tax_id, 400_000)])]);
    await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity }, data: { status: 'closed' } });
    await undo(store, job);
    expect((await documents(store, 'accounts_payable'))[0]).toMatchObject({ status: 'open' });
    expect(await booked(store, '2205')).toBe(-400_000);
  });

  it('balance y cartera en la misma importación: sin responder D17 no carga; «No» publica los dos; «Sí» crea los documentos sin asiento', async () => {
    const { store, customer } = await ready();
    const sheets = [balance([dc('110505', 500), dc('370505', null, 500)]), receivables([doc('FV-1', customer.document_number, 100)])];
    const asked = await run(store, sheets);
    expect((await errorsOf(asked)).map((e) => [e.code, e.message])).toContainEqual(['decision_required', expect.stringContaining('falta decir si ya incluyen la cartera de clientes')]);
    expect(await documents(store, 'accounts_receivable')).toEqual([]);

    const no = await ready();
    const both = [sheets[0], receivables([doc('FV-1', no.customer.document_number, 100)])];
    const job = await createRun(no.store, both);
    expect((await preview(no.store, job)).cards.map((c) => c.kind)).toEqual([]);
    await answerSubledgers(no.store, job, 'no');
    await execute(no.store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect((await entriesOf(no.store)).map((e) => [e.source_type, e.entry_date.toISOString().slice(0, 10)])).toEqual([['import_opening', '2026-12-31'], ['import_opening_receivable', '2026-12-31']]);

    const yes = await ready();
    const done = await run(yes.store, [balance([dc('130505', 100), dc('370505', null, 100)]), receivables([doc('FV-1', yes.customer.document_number, 100)])], 'yes');
    expect(await errorsOf(done)).toEqual([]);
    expect((await entriesOf(yes.store)).map((e) => e.source_type)).toEqual(['import_opening']);
    expect(await db().import_run_effects.findMany({ where: { run_id: done.run_id, ref_table: 'accounts_receivable' }, select: { ref_status: true } })).toEqual([{ ref_status: 'skipped_by_decision' }]);
    expect(await booked(yes.store, '1305')).toBe(100);
    await undo(yes.store, done, { scope: 'all' });
    expect((await documents(yes.store, 'accounts_receivable'))[0].status).toBe('cancelled');
  });

  it('D17: el balance de la importación o el que ya está publicado abre la pregunta; sin balance no hay nada que preguntar', async () => {
    const { store, customer } = await ready();
    const sheet = receivables([doc('FV-1', customer.document_number, 100)]);
    const ask = async (sheets: Sheet[]) => {
      const job = await createRun(store, sheets);
      return subledgersOf(store, job);
    };
    expect(await ask([sheet])).toEqual([]);
    expect(await ask([balance(SQUARE)])).toEqual([]);
    expect(await ask([balance([dc('130505', 100), dc('370505', null, 100)]), sheet])).toMatchObject([{ column: 'receivables', suggested: 'yes:100.00:100.00' }]);
    expect(await ask([balance([dc('110505', 5), dc('370505', null, 5)]), sheet])).toMatchObject([{ column: 'receivables', suggested: 'no' }]);
    await load(store, [balance(SQUARE)]);
    expect(await ask([sheet])).toMatchObject([{ details: { books: [{ subject: expect.stringMatching(/^live:/) }] } }]);
  });

  it('D17 con los saldos iniciales sin encender: productos con stock y un balance manual vigente no preguntan nada', async () => {
    const { store } = await ready();
    await manual(store, SQUARE.map((r) => [r.account_code as string, Number(r.debit ?? 0), Number(r.credit ?? 0)]), { source_type: 'import_opening' });
    const job = await createRun(store, [{ target: 'products', rows: [{ name: 'Café', stock_quantity: 5 }] }]);
    const ask = () => subledgersOf(store, job);
    expect(await ask()).toMatchObject([{ column: 'stock', details: { books: [{ subject: expect.stringMatching(/^live:/) }] } }]);
    // `useImportScope` puts the list back.
    (IMPORT_DEFERRED_KINDS as Record<string, unknown>).opening_balances = 'O5';
    expect(await ask()).toEqual([]);
  });

  /** A product to load stock of; `created` makes it one that the import created. */
  async function stockable(store: SpecStore) {
    await db().inventory_locations.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Bodega', code: `B-${tag}-${++sequence}`, type: 'store', is_active: true, is_default: true },
    });
    const sku = `S-${tag}-${++sequence}`;
    const product = await db().products.create({ data: { store_id: store.store_id, name: 'Café', slug: sku.toLowerCase(), sku, base_price: 10, state: 'active', track_inventory: true } });
    const created = async (job: ImportApplyJobData) => {
      const { id: table_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: 'inventory_adjustments' } });
      await db().import_run_items.create({
        data: { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, table_id, entity: 'products', entity_id: product.id, action: 'created' },
      });
    };
    return { sku, product, created };
  }
  /** The real accounting engine answers the events of the stock. */
  function postStockEntries() {
    const engine = new AutoEntryService(prisma, module.get(AccountMappingService), module.get(FiscalScopeService), { isSubflowEnabled: async () => true, isAreaEnabled: async () => true } as never, { recordSkip: jest.fn(), recordFailure: jest.fn(), resolveFor: jest.fn() } as never);
    jest.spyOn(events, 'emitAsync').mockImplementation(async (name, event) => (name === 'inventory.adjusted' ? [await engine.onInventoryAdjusted(event)] : []));
  }

  it('el asiento de un ajuste en un mes abierto se revierte en su mismo periodo y con su misma fecha', async () => {
    const { store } = await ready();
    const { sku, created } = await stockable(store);
    const job = await createRun(store, [stock([{ sku, quantity: 6, unit_cost: 10 }])]);
    await created(job);
    postStockEntries();
    await execute(store, job);
    const [original] = await entriesOf(store);
    expect(original).toMatchObject({ source_type: 'inventory.adjusted', status: 'posted' });
    await undo(store, job, { scope: 'modules', modules: ['inventory_adjustments'] as any });
    const [voided, reversal] = await entriesOf(store);
    expect(voided).toMatchObject({ id: original.id, status: 'voided' });
    expect(reversal).toMatchObject({
      reversal_of_entry_id: original.id, status: 'posted', fiscal_period_id: original.fiscal_period_id, entry_date: original.entry_date,
    });
  });

  /** The organization stock with everything real: the target, its accounts and the engine that posts. */
  function orgStock(): OrgInventoryAdjustmentsImportTarget {
    if (!registry.get('org_inventory_adjustments')) {
      const check = new ImportStockEntryCheck(
        prisma, registry, module.get(AccountMappingService), module.get(FiscalScopeService), { isSubflowEnabled: async () => true } as never,
      );
      new OrgAdjustmentsImportTargetsRegistrar(
        registry, prisma, module.get(InventoryAdjustmentsService), module.get(OperatingScopeService), check, module.get(ModuleRef),
      ).onModuleInit();
    }
    return registry.get('org_inventory_adjustments') as unknown as OrgInventoryAdjustmentsImportTarget;
  }

  it('D17 con el stock de dos tiendas: la tarjeta nombra solo la que tiene balance, y las demás hacen su asiento', async () => {
    const { store: a } = await ready();
    const c = await createStore({ of: a.organization_id });
    await december(c);
    orgStock();
    const nameOf = async (store: SpecStore) => (await db().stores.findUniqueOrThrow({ where: { id: store.store_id } })).name as string;
    const rowOf = async (store: SpecStore) => {
      const { sku, product } = await stockable(store);
      const { code } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
      return { row: { sku, location: code, quantity: 6, unit_cost: 10 }, product };
    };
    const orgRun = async () => {
      const [inA, inC] = [await rowOf(a), await rowOf(c)];
      const job = await createRun(a, [{ target: 'org_inventory_adjustments', rows: [inA.row, inC.row] }]);
      await db().import_runs.update({ where: { id: job.run_id }, data: { context: { scope: 'organization' } } });
      return { job, card: (await subledgersOf(a, job))[0] as SubledgersCard | undefined };
    };
    // Nobody has a balance: nothing to ask.
    expect((await orgRun()).card).toBeUndefined();

    await load(c, [balance([dc('143505', 60), dc('370505', null, 60)])]);
    const { job, card } = await orgRun();
    expect(card?.details).toMatchObject({
      message: expect.stringContaining(await nameOf(c)),
      stores: [{ id: c.store_id, name: await nameOf(c) }],
      without: [],
      books: [{ stores: [c.store_id], account: '1435', balance: '60.00', coming: '60.00', difference: '0.00' }],
    });
    expect((card?.details as { message: string }).message).not.toContain(await nameOf(a));

    await answerSubledgers(a, job, 'yes');
    postStockEntries();
    await execute(a, job);
    expect(await errorsOf(job)).toEqual([]);
    expect(await statusOf(job)).toBe('completed');
    const stockEntries = (store: SpecStore) => entriesOf(store, { source_type: 'inventory.adjusted' });
    expect([(await stockEntries(a)).length, (await stockEntries(c)).length]).toEqual([1, 0]);
    expect(await booked(a, '1435')).toBe(60);
  });

  describe('D17 y lo que entra como conteo: una tienda con balance y existencias', () => {
    /** Two stores; `shared`: one accounting for both. */
    async function twoStores(shared: boolean) {
      let a: SpecStore;
      if (shared) {
        const store = await createStore({ puc: false });
        await db().organizations.update({ where: { id: store.organization_id }, data: { fiscal_scope: 'ORGANIZATION', tax_id: `5${Date.now() % 100_000_000}` } });
        const books = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id: store.organization_id, store_id: store.store_id });
        a = { ...store, entity: books.id };
        await inStore(a, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id: a.organization_id, store_id: a.store_id }));
        await december(a);
      } else a = (await ready()).store;
      const c = await createStore({ of: a.organization_id, puc: !shared });
      if (!shared) await december(c);
      return { a, c };
    }
    /** A sheet of the organization, reviewed as «Revisar» leaves it: one product per store, with what it already has. */
    async function reviewed(a: SpecStore, places: { store: SpecStore; has: number }[], before: Sheet[] = []) {
      const org = orgStock();
      const products: { id: number; location_id: number }[] = [];
      const rows: Row[] = [];
      for (const { store, has } of places) {
        const { sku, product } = await stockable(store);
        const location = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id }, orderBy: { id: 'desc' } });
        if (has > 0) {
          await db().stock_levels.create({
            data: { product_id: product.id, location_id: location.id, quantity_on_hand: has, quantity_reserved: 0, quantity_available: has, cost_per_unit: 10 },
          });
        }
        products.push({ id: product.id, location_id: location.id });
        rows.push({ sku, location: location.code, quantity: 15, unit_cost: 10 });
      }
      const job = await createRun(a, [...before, { target: 'org_inventory_adjustments', rows }]);
      await db().import_runs.update({ where: { id: job.run_id }, data: { context: { scope: 'organization' } } });
      const { id: table_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: 'org_inventory_adjustments' } });
      const staged = await db().import_staging_rows.findMany({ where: { table_id }, orderBy: { id: 'asc' } });
      const checked = await inStore(a, () =>
        org.validateRows(
          staged.map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id), issues: [] })),
          { table_id: String(table_id), run_id: job.run_id, movement: 'initial_stock' } as never,
        ));
      for (const row of checked) {
        await db().import_staging_rows.update({ where: { id: row.row_id }, data: { status: row.status, action: row.action, errors: row.issues as any } });
      }
      const card = async () => (await subledgersOf(a, job))[0] as SubledgersCard | undefined;
      const stock = async () => {
        const out: (number | null)[] = [];
        for (const p of products) {
          const level = await db().stock_levels.findFirst({ where: { product_id: p.id, location_id: p.location_id } });
          out.push(level ? Number(level.quantity_on_hand) : null);
        }
        return out;
      };
      return { job, card, stock, codes: checked.map((r) => r.issues.map((i) => i.code)) };
    }
    const codesOf = async (job: { run_id: number }) => (await errorsOf(job)).filter((e) => e.severity !== 'warning').map((e) => e.code);

    it('A sin balance y C con balance y existencias: no se pregunta nada, y la de C carga como conteo', async () => {
      const { a, c } = await twoStores(false);
      await load(c, [balance(SQUARE)]);
      const { job, card, stock, codes } = await reviewed(a, [{ store: a, has: 0 }, { store: c, has: 10 }]);
      expect(codes).toEqual([[], ['count_fallback']]);
      expect(await card()).toBeUndefined();
      postStockEntries();
      await execute(a, job);
      expect(await codesOf(job)).toEqual([]);
      expect([await statusOf(job), await stock()]).toEqual(['completed', [15, 15]]);
      expect([(await entriesOf(a, { source_type: 'inventory.adjusted' })).length, (await entriesOf(c, { source_type: 'inventory.adjusted' })).length]).toEqual([1, 1]);
    });

    it('una sola contabilidad para las dos: la tarjeta nombra a A, y la de C carga como conteo', async () => {
      const { a, c } = await twoStores(true);
      await manual(a, [['143505', 150, 0], ['370505', 0, 150]], { source_type: 'import_opening' });
      const { job, card, stock } = await reviewed(a, [{ store: a, has: 0 }, { store: c, has: 10 }]);
      const asked = await card();
      expect(asked?.details).toMatchObject({ stores: [{ id: a.store_id }] });
      await answerSubledgers(a, job, 'yes');
      postStockEntries();
      await execute(a, job);
      expect(await codesOf(job)).toEqual([]);
      expect(await stock()).toEqual([15, 15]);
      // Only the count posts: the balance already includes the stock of A.
      expect(await entriesOf(a, { source_type: 'inventory.adjusted' })).toHaveLength(1);
    });

    it('C con balance, sin existencias y sin respuesta: la fila sigue esperando la pregunta y no escribe', async () => {
      const { a, c } = await twoStores(false);
      const { job, card, stock } = await reviewed(a, [{ store: a, has: 0 }, { store: c, has: 0 }]);
      expect(await card()).toBeUndefined();
      // Published after the review.
      await load(c, [balance(SQUARE)]);
      postStockEntries();
      await execute(a, job);
      expect(await codesOf(job)).toEqual(['opening_unanswered']);
      expect(await stock()).toEqual([15, null]);
      // Once the row is validated again, it is asked about.
      await db().import_staging_rows.updateMany({ where: { run_id: job.run_id, status: 'error' }, data: { status: 'valid', errors: [] } });
      expect((await card())?.details).toMatchObject({ stores: [{ id: c.store_id }] });
    });

    it('«Sí» y el balance de A se deshace antes de cargar: lo de A no entra y lo de C sí, con su asiento (u5-39)', async () => {
      const { a, c } = await twoStores(false);
      const books = await load(a, [balance([dc('143505', 150), dc('370505', null, 150)])]);
      const { job, stock } = await reviewed(a, [{ store: a, has: 0 }, { store: c, has: 0 }]);
      await answerSubledgers(a, job, 'yes');
      await undo(a, books);
      postStockEntries();
      await execute(a, job);
      expect(await codesOf(job)).toEqual(['opening_unanswered']);
      expect(await stock()).toEqual([null, 15]);
      expect([(await entriesOf(a, { source_type: 'inventory.adjusted' })).length, (await entriesOf(c, { source_type: 'inventory.adjusted' })).length]).toEqual([0, 1]);
    });

    it('una sola contabilidad: dos importaciones con «Sí», desde tiendas distintas, contra el mismo balance → la segunda se frena (u5-39)', async () => {
      const { a, c } = await twoStores(true);
      await manual(a, [['143505', 150, 0], ['370505', 0, 150]], { source_type: 'import_opening' });
      const [one, two] = [await reviewed(a, [{ store: a, has: 0 }]), await reviewed(a, [{ store: c, has: 0 }])];
      for (const { job } of [one, two]) await answerSubledgers(a, job, 'yes');
      postStockEntries();
      await execute(a, one.job);
      await execute(a, two.job);
      expect([await codesOf(one.job), await codesOf(two.job)]).toEqual([[], ['opening_unanswered']]);
      expect([await one.stock(), await two.stock()]).toEqual([[15], [null]]);
    });

    it('un archivo que solo son conteos no pregunta por los saldos de la tienda que importa', async () => {
      const { a, c } = await twoStores(false);
      await load(a, [balance(SQUARE)]);
      const { job, card, stock } = await reviewed(a, [{ store: a, has: 10 }, { store: c, has: 10 }]);
      expect(await card()).toBeUndefined();
      postStockEntries();
      await execute(a, job);
      expect(await codesOf(job)).toEqual([]);
      expect(await stock()).toEqual([15, 15]);
    });

    it('u5-57 · se reemplaza el balance de la otra tienda y se deshace la importación: avisa por los libros de esa tienda', async () => {
      const { a, c } = await twoStores(false);
      const books = [balance([dc('143505', 150), dc('370505', null, 150)])];
      await load(c, books);
      const { job, stock } = await reviewed(a, [{ store: c, has: 0 }]);
      await answerSubledgers(a, job, 'yes');
      postStockEntries();
      await execute(a, job);
      expect([await codesOf(job), await stock()]).toEqual([[], [15]]);
      const notice = async () => JSON.stringify(await inStore(a, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true }));
      expect(await notice()).toContain('siguen trayendo este inventario por $150');
      const other = await load(c, books, { opening_exists: first });
      expect(await errorsOf(other)).toEqual([]);
      expect(await notice()).toContain('siguen trayendo este inventario por $150');
    });

    it('u5-57 · el balance de la importación se queda y otra tienda contó con el suyo: al deshacer el inventario avisa por el de esa tienda', async () => {
      const { a, c } = await twoStores(false);
      const books = [balance([dc('143505', 150), dc('370505', null, 150)])];
      await load(c, books);
      const { job, stock } = await reviewed(a, [{ store: a, has: 0 }, { store: c, has: 0 }], books);
      await answerSubledgers(a, job, 'yes');
      postStockEntries();
      await execute(a, job);
      expect([await codesOf(job), await stock()]).toEqual([[], [15, 15]]);
      const seen = JSON.stringify(await inStore(a, () => reverts.preview(job.public_id, { scope: 'modules', modules: ['org_inventory_adjustments'] as any }), { is_super_admin: true }));
      expect(seen).toContain('siguen trayendo este inventario por $150');
    });

    it('u5-57 · los turnos se piden por contabilidad, en un solo orden, venga como venga el archivo', async () => {
      const { a, c } = await twoStores(false);
      const asked: number[][] = [];
      for (const stores of [[a.store_id, c.store_id], [c.store_id, a.store_id]]) {
        const taken: number[] = [];
        const tx = { $executeRaw: async (sql: any, ...values: any[]) => (taken.push(...[a.entity, c.entity].filter((id) => [...(sql.values ?? []), ...values].includes(openingLockKey(id)))), 0) };
        const spied = new Proxy(db(), { get: (of: any, key) => (key === '$executeRaw' || key === '$queryRaw' ? tx.$executeRaw : of[key]) });
        await inStore(a, () => target().takeTurns(spied as never, { store_id: a.store_id, organization_id: a.organization_id }, stores));
        asked.push(taken);
      }
      expect(asked).toEqual([[a.entity, c.entity], [a.entity, c.entity]]);
    });

    it('u5-57 · dos cargas con las tiendas en orden cruzado: toman los turnos en un solo orden y terminan las dos', async () => {
      const { a, c } = await twoStores(false);
      for (const store of [a, c]) await load(store, [balance([dc('143505', 900), dc('370505', null, 900)])]);
      const [one, two] = [await reviewed(a, [{ store: a, has: 0 }, { store: c, has: 0 }]), await reviewed(a, [{ store: c, has: 0 }, { store: a, has: 0 }])];
      for (const { job } of [one, two]) await answerSubledgers(a, job, 'yes');
      postStockEntries();
      const deadlocks = async () => {
        await db().$queryRawUnsafe('SELECT pg_stat_clear_snapshot()::text');
        return Number((await db().$queryRawUnsafe('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()'))[0].deadlocks);
      };
      const before = await deadlocks();
      // Each one writes in its first store before going on to the second.
      const Stock = InventoryAdjustmentsImportTarget as any;
      const real = Stock.prototype.stockOf;
      let writing = 0;
      jest.spyOn(Stock.prototype, 'stockOf').mockImplementation(async function (this: unknown, ...args: unknown[]) {
        if ((writing += 1) <= 2) for (let i = 0; i < 80 && writing < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
        return real.apply(this, args);
      });
      await Promise.all([execute(a, one.job), execute(a, two.job, 'all', otherRunner)]);
      // The counter of Postgres takes up to a second to show.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(await deadlocks()).toBe(before);
      // Whoever went second counts on what the first one left: it is asked again, and nothing hangs.
      const codes = [...(await codesOf(one.job)), ...(await codesOf(two.job))];
      expect(new Set(codes)).toEqual(new Set(['opening_unanswered']));
      expect([...(await one.stock()), ...(await two.stock())].filter((n) => n === 15)).toHaveLength(2);
    });

    it('u5-57 · «Sí» en la tarjeta, por el servicio de decisiones: la fila que frenaba la cuenta pasa de error a válida', async () => {
      const { a } = await twoStores(false);
      await load(a, [balance([dc('143505', 150), dc('370505', null, 150)])]);
      const { id: parent_id } = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: a.entity, code: '1435' } });
      const broken = await db().chart_of_accounts.create({
        data: {
          organization_id: a.organization_id, accounting_entity_id: a.entity, code: '143598', name: 'Inventario sin uso', account_type: 'asset', nature: 'debit',
          level: 5, parent_id, accepts_entries: true, is_active: false,
        },
      });
      await db().accounting_account_mappings.create({ data: { organization_id: a.organization_id, store_id: a.store_id, mapping_key: 'inventory.adjusted.inventory', account_id: broken.id, origin: 'user', is_active: true } });
      const { job, codes } = await reviewed(a, [{ store: a, has: 0 }]);
      expect(codes).toEqual([['accounts_not_ready']]);
      const { validation, access, decisions, staging } = stagingServices();
      await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'ready' } });
      const { id: table_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
      await asAnalyzed(table_id);
      const extra = { is_super_admin: true };
      const row = async () => (await db().import_staging_rows.findFirstOrThrow({ where: { run_id: job.run_id } })).status;
      await inStore(a, async () => {
        await validation.revalidateStockSheets(await access.reload({ id: job.run_id } as any), null);
        await decisions.settle(await access.reload({ id: job.run_id } as any));
      }, extra);
      expect(await row()).toBe('error');
      const card = await db().import_decisions.findFirstOrThrow({ where: { run_id: job.run_id, kind: D17, status: 'open' } });
      const { revision } = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
      await inStore(a, () => staging.decide(job.public_id, card.id, { revision, value: (card.options as any[])[0].value, typed_confirmation: 'CARGAR' }), extra);
      expect(await row()).toBe('valid');
    });
  });

  /** «Revisar» with the services of its routes. */
  function stagingServices() {
    const repo = new ImportStagingRepository(prisma);
    const access = new ImportRunAccessService(prisma);
    const decisions = new ImportStagingDecisionsService(prisma);
    const validation = new ImportStagingValidationService(prisma, repo, registry, decisions);
    const view = new ImportRunViewService(prisma, repo, registry, decisions, access, { forStore: async () => ({}) } as any, undefined, undefined, undefined, undefined, undefined, validation, module.get(FiscalScopeService));
    const staging = new ImportStagingService(prisma, repo, registry, access, view, validation, decisions);
    return { access, decisions, validation, staging, view };
  }
  /** As the analysis leaves a sheet: the cells and the field of each column. */
  async function asAnalyzed(id: bigint): Promise<void> {
    const rows = await db().import_staging_rows.findMany({ where: { table_id: id } });
    const fields = Object.keys(rows[0].data);
    await db().import_tables.update({ where: { id }, data: { column_map: fields.map((f, i) => ({ column_index: i, header: f, field: f, decided_by: 'user' })) } });
    for (const row of rows) await db().import_staging_rows.update({ where: { id: row.id }, data: { raw: { cells: fields.map((f) => String(row.data[f] ?? '')) } } });
  }

  /** Balance, stock of a product the run created, and portfolio, in one import. */
  async function everything(d17: 'yes' | 'no', inventory: number) {
    const { store, customer } = await ready();
    const { sku, product, created } = await stockable(store);
    const job = await createRun(store, [
      stock([{ sku, quantity: 6, unit_cost: 10 }]),
      balance(d17 === 'yes'
        ? [dc('143505', 60), dc('130505', 100), dc('370505', null, 160)]
        : [dc('110505', 500), dc('370505', null, 500)]),
      receivables([doc('FV-1', customer.document_number, 100)]),
    ]);
    await created(job);
    expect((await preview(store, job)).cards.map((c) => c.kind)).toEqual([]);
    expect((await answerSubledgers(store, job, d17)).map((c) => c.column)).toEqual(['stock', 'receivables']);
    postStockEntries();
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect(await statusOf(job)).toBe('completed');
    expect((await db().stock_levels.findMany({ where: { product_id: product.id } })).map((s: any) => Number(s.quantity_on_hand))).toEqual([6]);
    const check = new ImportStockEntryCheck(prisma, registry, module.get(AccountMappingService), module.get(FiscalScopeService), {} as never);
    expect(await inStore(store, () => check.reconciliation({ ...store, public_id: job.public_id }))).toEqual({
      inventory: '60.00', account_code: '1435', balance: inventory.toFixed(2), matches: true,
    });
    return { store };
  }

  it('balance, stock y cartera en una importación con «Sí»: un solo asiento, y el inventario valorizado es igual al saldo de 1435', async () => {
    const { store } = await everything('yes', 60);
    expect((await entriesOf(store)).map((e) => e.source_type)).toEqual(['import_opening']);
    expect([await booked(store, '1305'), await booked(store, '3705')]).toEqual([100, -160]);
  });

  it('las tres con «No»: cada una publica lo suyo y el stock de la misma importación no abre el doble conteo', async () => {
    const { store } = await everything('no', 60);
    expect((await entriesOf(store)).map((e) => [e.source_type, e.status]).sort()).toEqual([
      ['import_opening', 'posted'], ['import_opening_receivable', 'posted'], ['inventory.adjusted', 'posted'],
    ]);
    expect([await booked(store, '1105'), await booked(store, '1305')]).toEqual([500, 100]);
  });

  it('D17 «Sí» sin ningún balance publicado: la cartera no carga y dice qué hacer', async () => {
    const { store, customer } = await ready();
    // The balance does not square: nothing of it is posted.
    const job = await run(store, [balance([dc('130505', 100), dc('370505', null, 90)]), receivables([doc('FV-1', customer.document_number, 100)])], 'yes');
    expect((await errorsOf(job)).map((e) => e.message)).toContainEqual(expect.stringContaining('no hay ningún balance publicado'));
    expect([await documents(store, 'accounts_receivable'), await entriesOf(store)]).toEqual([[], []]);
  });

  it('un efecto de la importación con el mismo número que un asiento previo, pero de otra tabla, no lo esconde', async () => {
    const { store, customer } = await ready();
    await run(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
    const [previous] = await entriesOf(store);
    const job = await createRun(store, [balance([dc('130505', 100), dc('370505', null, 100)])]);
    const { id: table_id } = await tableOf(job);
    const own = { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id };
    const item = await db().import_run_items.create({ data: { ...own, table_id, entity: 'inventory_adjustments', entity_id: 1, action: 'stock_set' } });
    await db().import_run_effects.create({ data: { ...own, item_id: item.id, kind: 'accounting_entry', ref_table: 'inventory_adjustments', ref_id: previous.id, ref_status: 'pending' } });
    expect((await preview(store, job)).cards.map((c) => c.kind)).toContain(DOUBLE);
  });

  it('deshacer una cartera que un balance posterior descontó avisa que contabilidad quedará corta', async () => {
    const { store, customer } = await ready();
    const cartera = await run(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
    const notices = async () => JSON.stringify(await inStore(store, () => reverts.preview(cartera.public_id, { scope: 'all' }), { is_super_admin: true }));
    expect(await notices()).not.toContain('descontando esta cartera');
    await load(store, [balance([dc('110505', 50), dc('130505', 100), dc('370505', null, 150)])], discount);
    expect(await notices()).toContain('descontando esta cartera');
  });

  it('stock con el asiento del motor y balance después: «Descontar» deja 1435 y 3705 como el archivo, y deshacer el stock avisa', async () => {
    const { store } = await ready();
    const { sku, created } = await stockable(store);
    const loaded = await createRun(store, [stock([{ sku, quantity: 6, unit_cost: 10 }])]);
    await created(loaded);
    postStockEntries();
    await execute(store, loaded);
    expect(await errorsOf(loaded)).toEqual([]);
    expect((await entriesOf(store)).map((e) => e.source_type)).toEqual(['inventory.adjusted']);
    expect(await booked(store, '1435')).toBe(60);
    const notices = async () => JSON.stringify(await inStore(store, () => reverts.preview(loaded.public_id, { scope: 'all' }), { is_super_admin: true }));
    expect(await notices()).not.toContain('descontando este inventario');

    const job = await load(store, [balance([dc('110505', 50), dc('143505', 60), dc('370505', null, 110)])], { ...discount, opening_overlap: 'load_anyway' });
    expect(await errorsOf(job)).toEqual([]);
    expect([await booked(store, '1105'), await booked(store, '1435'), await booked(store, '3705')]).toEqual([50, 60, -110]);
    expect(await notices()).toContain('descontando este inventario');
  });

  it('el balance llega después de la cartera: pregunta, y «Descontar» deja 1305 como dice el archivo', async () => {
    const { store, customer } = await ready();
    await run(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
    const file = [balance([dc('110505', 50), dc('130505', 100), dc('370505', null, 150)])];
    const blocked = await createRun(store, file);
    await execute(store, blocked);
    expect((await errorsOf(blocked))[0]).toMatchObject({ code: 'decision_required', message: expect.stringContaining('Ya registraste cartera con asiento') });
    const job = await load(store, file, discount);
    expect(await errorsOf(job)).toEqual([]);
    expect(linesOf((await openingsOf(store))[0])).toEqual([['110505', 50, 0], ['370505', 0, 50]]);
    expect([await booked(store, '1305'), await booked(store, '3705')]).toEqual([100, -150]);
  });

  it('la cartera deshecha ya no cuenta; un conteo tampoco; una carga inicial de inventario sí, una sola vez', async () => {
    const { store, customer } = await ready();
    const gone = await run(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
    await undo(store, gone);
    const location = await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Bodega', code: `B-${tag}-${++sequence}`, type: 'store' } });
    const product = await db().products.create({ data: { store_id: store.store_id, name: 'Café', slug: `cafe-${tag}-${++sequence}`, base_price: 10 } });
    const adjust = async (adjustment_type: string, amount: number) => {
      const { id } = await db().inventory_adjustments.create({
        data: { organization_id: store.organization_id, product_id: product.id, location_id: location.id, adjustment_type, quantity_before: 0, quantity_after: 1, quantity_change: 1 },
      });
      await manual(store, [['143505', amount, 0], ['370505', 0, amount]], { source_type: 'inventory.adjusted', source_id: id, entry_type: 'adjustment' });
    };
    await adjust('count_variance', 7);
    const file = [balance([dc('143505', 90), dc('370505', null, 90)])];
    const kinds = async () => (await preview(store, await createRun(store, file))).cards.map((c) => c.kind);
    // The count is only one more entry before the cut-off.
    expect(await kinds()).toEqual(['opening_overlap']);
    await adjust('initial_load', 60);
    expect(await kinds()).toEqual(['opening_overlap', DOUBLE]);
    await load(store, file, { ...discount, opening_overlap: 'load_anyway' });
    expect(linesOf((await openingsOf(store))[0])).toEqual([['143505', 30, 0], ['370505', 0, 30]]);
  });

  it('una carga inicial revertida no cuenta y, restablecida, cuenta una sola vez', async () => {
    const { store } = await ready();
    const location = await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Bodega', code: `B-${tag}-${++sequence}`, type: 'store' } });
    const product = await db().products.create({ data: { store_id: store.store_id, name: 'Café', slug: `cafe-${tag}-${++sequence}`, base_price: 10 } });
    const { id: source_id } = await db().inventory_adjustments.create({
      data: { organization_id: store.organization_id, product_id: product.id, location_id: location.id, adjustment_type: 'initial_load', quantity_before: 0, quantity_after: 1, quantity_change: 1 },
    });
    const { id: entry_id } = await manual(store, [['143505', 60, 0], ['370505', 0, 60]], { source_type: 'inventory.adjusted', source_id, entry_type: 'adjustment' });
    const file = [balance([dc('143505', 90), dc('370505', null, 90)])];
    const kinds = async () => (await preview(store, await createRun(store, file))).cards.map((c) => c.kind);
    const adapter = new ImportEntryReversalAdapter();
    const move = async (goal: 'revert' | 'restore') => {
      const done = await inStore(store, () =>
        withEntryReversalRetry((attempt) => db().$transaction((tx: any) =>
          adapter[goal]({ entry_id, organization_id: store.organization_id, accounting_entity_id: store.entity, user_id: store.user_id, run_number: 1 }, { tx, revert_public_id: 'spec', attempt } as never),
        )));
      expect(done).toMatchObject({ status: 'reverted' });
    };
    await move('revert');
    expect(await kinds()).not.toContain(DOUBLE);
    await move('restore');
    expect(await kinds()).toContain(DOUBLE);
    expect(await booked(store, '1435')).toBe(60);
    await load(store, file, { ...discount, opening_overlap: 'load_anyway' });
    expect(linesOf((await openingsOf(store))[0])).toEqual([['143505', 30, 0], ['370505', 0, 30]]);
  });

  it('`puc_seed = exclude`: la cartera tampoco carga', async () => {
    const store = await createStore({ puc: false });
    const { customer } = await people(store);
    const job = await run(store, [chart([{ code: '110505', name: 'Caja' }]), receivables([doc('FV-1', customer.document_number, 100)])], null, 'all', { puc_seed: 'exclude' });
    expect([await documents(store, 'accounts_receivable'), await entriesOf(store), await errorsOf(job)]).toEqual([[], [], []]);
  });

  it('«Cuentas por cobrar» en una cuenta mayor: no carga y dice dónde se arregla', async () => {
    const { store, customer } = await ready();
    const group = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, code: '1305' } });
    await db().accounting_account_mappings.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key: 'payment.received.accounts_receivable', account_id: group.id, origin: 'user', is_active: true },
    });
    const job = await run(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
    expect((await errorsOf(job))[0].message).toBe('La cuenta de Cuentas por cobrar apunta a 1305, que no acepta movimiento: elige una subcuenta en Contabilidad → Mapeo de cuentas');
    expect(await documents(store, 'accounts_receivable')).toEqual([]);
  });

  it('dos asientos en un solo llamado con la cuenta creada en la misma transacción: el índice único los acepta', async () => {
    const { store } = await ready();
    const open = await db().fiscal_periods.findFirst({ where: { accounting_entity_id: store.entity } });
    const parent = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, code: '1305' } });
    const equity = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, code: '370505' } });
    await inStore(store, () => db().$transaction(async (tx: any) => {
      const account = await tx.chart_of_accounts.create({
        data: { organization_id: store.organization_id, accounting_entity_id: store.entity, code: '130598', name: 'Clientes nuevos', account_type: 'asset', nature: 'debit', parent_id: parent.id, level: 4, accepts_entries: true },
      });
      const entry = (amount: number) => ({
        reference: `R${amount}`, entry_date: '2026-12-31', fiscal_period_id: open.id, description: `Cartera ${amount}`,
        lines: [{ account_id: account.id, debit_amount: amount, credit_amount: 0 }, { account_id: equity.id, debit_amount: 0, credit_amount: amount }],
      });
      await entries.importEntries([entry(10), entry(20)] as never, { tx, post: true, source_type: 'import_opening_receivable', source_id: [9_001, 9_002] } as never);
    }));
    expect((await entriesOf(store)).map((e) => [e.source_id, e.status])).toEqual([[9_001, 'posted'], [9_002, 'posted']]);
    expect(await booked(store, '130598')).toBe(30);
  });

  it('contabilidad de la organización: cartera y PUC piden también el permiso de la organización, al cargar y al deshacer', async () => {
    const store = await createStore({ puc: false });
    await db().organizations.update({ where: { id: store.organization_id }, data: { fiscal_scope: 'ORGANIZATION', tax_id: `7${Date.now() % 100_000_000}` } });
    const shared = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id: store.organization_id, store_id: store.store_id });
    const one = { ...store, entity: shared.id };
    await inStore(one, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id: one.organization_id, store_id: one.store_id }));
    await december(one);
    const { customer } = await people(one);
    const accounts = () => db().chart_of_accounts.count({ where: { accounting_entity_id: one.entity, is_active: true } });
    const before = await accounts();
    const cartera = [receivables([doc('FV-1', customer.document_number, 100)])];
    const puc = [chart([{ code: '110597', name: 'Caja norte' }])];

    for (const sheets of [cartera, puc]) {
      const refused = await run(one, sheets, null, PERMISSIONS);
      expect((await errorsOf(refused))[0]).toMatchObject({ http_status: 403 });
    }
    expect([await documents(one, 'accounts_receivable'), await entriesOf(one), await accounts()]).toEqual([[], [], before]);

    const loaded = [await run(one, cartera, null, SHARED.permissions), await run(one, puc, null, SHARED.permissions)];
    expect([(await documents(one, 'accounts_receivable')).length, await accounts()]).toEqual([1, before + 1]);
    for (const [i, key] of (['receivables_opening', 'chart_of_accounts'] as const).entries()) {
      const asked = async (extra?: Partial<RequestContext>) => (await inStore(one, () => reverts.preview(loaded[i].public_id, { scope: 'all' }), extra)).preview.missing_permissions;
      expect(await asked()).toEqual([{ target: key }]);
      expect(await asked(SHARED)).toEqual([]);
      await expect(inStore(one, () => reverts.start(loaded[i].public_id, { scope: 'all' }))).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    }
    expect([(await documents(one, 'accounts_receivable'))[0].status, await accounts()]).toEqual(['open', before + 1]);
  });

  const rowsOf = async (job: { run_id: number }, target_key: string): Promise<any[]> => {
    const { source_id, table_key } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key } });
    return db().import_row_outcomes.findMany({ where: { run_id: job.run_id, source_id, table_key }, orderBy: { row_number: 'asc' } });
  };
  /** What the preview leaves in the rows once the person answered (`revalidateTable`). */
  async function reviewed(store: SpecStore, job: ImportApplyJobData, target_key: string) {
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key } });
    const rows = (await db().import_staging_rows.findMany({ where: { table_id: table.id }, orderBy: { row_number: 'asc' } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
    const decisions = await new ImportApplyRepository().tableDecisions(db(), store.store_id, job.run_id, table.id);
    const checked: any[] = await inStore(store, () => (registry.require(target_key as any) as any).validateRows(rows, { table_id: String(table.id), decisions, pass: new Map() }));
    for (const { row_id, action, status, issues } of checked) await db().import_staging_rows.update({ where: { id: BigInt(row_id) }, data: { action, status, errors: issues } });
  }
  /** What the preview leaves in the rows of the customers sheet: the real decision about repeated records, and «Actualizar» for the ones it finds. */
  async function matched(job: { run_id: number }, known: { id: number; email: string; document_number?: string | null }): Promise<void> {
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: 'customers' } });
    const record: ExistingCandidate = { id: known.id, label: 'Luz Mora', here: true, active: true };
    for (const row of await db().import_staging_rows.findMany({ where: { table_id: table.id } })) {
      const { document_number, email, first_name } = row.data;
      const verdict = decideRow({
        noun: 'cliente',
        keys: [
          ...(document_number ? [{ by: 'document' as const, field: 'document_number', value: document_number, candidates: documentKey(document_number) === documentKey(known.document_number) ? [record] : [] }] : []),
          ...(email ? [{ by: 'email' as const, field: 'email', value: email, candidates: textKey(email) === textKey(known.email) ? [record] : [] }] : []),
        ],
        name: { field: 'first_name', value: first_name },
        homonyms: [record],
      });
      const existing_id = verdict && 'existing_id' in verdict ? verdict.existing_id : null;
      await db().import_staging_rows.update({ where: { id: row.id }, data: { existing_id, action: existing_id ? 'update' : 'create' } });
    }
  }
  /** Cards of the receivables as the preview shows them. */
  async function portfolioCards(store: SpecStore, job: ImportApplyJobData, decisions: Record<string, string> = {}) {
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: 'receivables_opening' } });
    const scope = { table_id: String(table.id), decisions, pass: new Map() } as any;
    const own = registry.require('receivables_opening') as any;
    const cards: any[] = await inStore(store, () => own.decisionCards(scope));
    const rows = (await db().import_staging_rows.findMany({ where: { table_id: table.id }, orderBy: { row_number: 'asc' } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
    const checked: any[] = await inStore(store, () => own.validateRows(rows, scope));
    return { table, cards, issues: checked.map((r) => r.issues.map((i: any) => i.code)) };
  }

  describe('Lo que quedó pendiente (u5-32)', () => {
    it('«Lo importado» trae todas las filas del balance y cada una lleva a su asiento', async () => {
      const store = await createStore();
      const job = await createRun(store, [balance([...SQUARE, dc('143505', 0)])]);
      expect(await respond(store, job, { period: first })).toEqual([]);
      await reviewed(store, job, 'opening_balances');
      await execute(store, job);
      const [entry] = await openingsOf(store);
      const [item] = await db().import_run_items.findMany({ where: { run_id: job.run_id } });
      expect(item.normalized_row.map((r: any) => r.data.account_code)).toEqual(['110505', '220505', '310505']);
      expect((await rowsOf(job, 'opening_balances')).map((r) => [r.outcome, r.entity_id, r.failure_code])).toEqual([...Array(3).fill(['created', entry.id, null]), ['excluded', null, 'zero_balance']]);
    });

    it('balance con un documento de 51 caracteres: no carga y el motivo está en su fila', async () => {
      const store = await createStore();
      const job = await load(store, [balance([dc('110505', 100, null, { third_party_tax_id: '9'.repeat(51) }), dc('310505', null, 100)])]);
      expect(await entriesOf(store)).toEqual([]);
      const [first_] = await db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } });
      expect(first_.errors).toContainEqual(expect.objectContaining({ field: 'third_party_tax_id', message: expect.stringContaining('más de 50 caracteres') }));
    });

    it('factura repetida: igual en el archivo, importada antes o nacida de una venta, pide confirmación y sin ella no carga; cancelada no cuenta', async () => {
      const { store, customer } = await ready();
      const twice = [receivables([doc('FV-1', customer.document_number, 100), doc('FV-1', customer.document_number, 100)])];
      const refused = await run(store, twice);
      expect((await errorsOf(refused))[0]).toMatchObject({ code: 'decision_required', message: expect.stringContaining('deja la deuda dos veces') });
      expect([await documents(store, 'accounts_receivable'), await entriesOf(store)]).toEqual([[], []]);

      const answered = async (sheets: Sheet[], value: string) => {
        const job = await createRun(store, sheets);
        const { table, cards } = await portfolioCards(store, job);
        expect(cards.map((c) => c.kind)).toEqual([DOUBLE]);
        await answer({ id: job.run_id, ...store }, table.id, DOUBLE, value, cards[0].details);
        await reviewed(store, job, 'receivables_opening');
        await execute(store, job);
        expect((await errorsOf(job)).filter((e) => e.severity !== 'warning')).toEqual([]);
        return job;
      };
      const left = await answered(twice, 'exclude');
      expect((await documents(store, 'accounts_receivable')).map((d) => d.document_number)).toEqual(['FV-1']);
      expect((await rowsOf(left, 'receivables_opening')).map((r) => [r.outcome, r.failure_code])).toEqual([['created', null], ['excluded', 'excluded_by_decision']]);

      // The one already loaded, and one born from a sale.
      await db().accounts_receivable.create({
        data: { store_id: store.store_id, organization_id: store.organization_id, customer_id: customer.id, source_type: 'credit_sale', source_id: 1, document_number: 'FV-2', original_amount: 80, balance: 80, issue_date: new Date('2026-11-15'), due_date: new Date('2027-01-30') },
      });
      const again = [receivables([doc('FV-1', customer.document_number, 100), doc('fv-2', customer.document_number, 80)])];
      expect((await errorsOf(await run(store, again)))[0]).toMatchObject({ code: 'decision_required', message: expect.stringContaining('2 documentos ya están en Cartera') });
      await answered(again, 'load_anyway');
      expect(await documents(store, 'accounts_receivable')).toHaveLength(4);

      await db().accounts_receivable.updateMany({ where: { store_id: store.store_id }, data: { status: 'cancelled' } });
      expect(await portfolioCards(store, await createRun(store, again))).toMatchObject({ cards: [], issues: [[], []] });
    });

    it('proveedores: la factura que ya entró por una compra también pide confirmación', async () => {
      const { store, supplier } = await ready();
      await db().accounts_payable.create({
        data: { organization_id: store.organization_id, supplier_id: supplier.id, source_type: 'purchase_order', source_id: 1, document_number: 'FC-1', original_amount: 40, balance: 40, issue_date: new Date('2026-11-15'), due_date: new Date('2027-01-30') },
      });
      const job = await run(store, [payables([doc('FC-1', supplier.tax_id, 40)])]);
      expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
      expect(await documents(store, 'accounts_payable')).toHaveLength(1);
    });

    it.each([
      ['receivables_opening', 'la abonan', { balance: 60 }],
      ['receivables_opening', 'la cancelan', { status: 'cancelled' }],
      ['payables_opening', 'le cambian el vencimiento', { due_date: new Date('2027-03-30') }],
    ] as const)('«No cargar los repetidos» vale aunque la otra ya no sea idéntica al cargar: %s, %s', async (target, _what, change) => {
      const { store, customer, supplier } = await ready();
      const theirs = target === 'receivables_opening';
      const kind = theirs ? 'accounts_receivable' : 'accounts_payable';
      const party = theirs ? { customer_id: customer.id } : { supplier_id: supplier.id };
      await db()[kind].create({
        data: { ...party, store_id: store.store_id, organization_id: store.organization_id, source_type: theirs ? 'credit_sale' : 'purchase_order', source_id: 1, document_number: 'FV-1', original_amount: 100, balance: 100, issue_date: new Date('2026-11-15'), due_date: new Date('2027-01-30') },
      });
      const tax_id = theirs ? customer.document_number : supplier.tax_id;
      const sheet = [doc('FV-1', tax_id, 100), doc('FV-2', tax_id, 30)];
      const job = await createRun(store, [theirs ? receivables(sheet) : payables(sheet)]);
      const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
      const cards: any[] = await inStore(store, () => (registry.require(target) as any).decisionCards({ table_id: String(table.id), decisions: {}, pass: new Map() }));
      expect(cards.map((c) => c.kind)).toEqual([DOUBLE]);
      await answer({ id: job.run_id, ...store }, table.id, DOUBLE, 'exclude', cards[0].details);
      await reviewed(store, job, target);
      await db()[kind].updateMany({ where: { store_id: store.store_id }, data: change });
      await execute(store, job);
      expect(await statusOf(job)).toBe('completed');
      expect((await documents(store, kind)).map((d) => d.document_number)).toEqual(['FV-1', 'FV-2']);
      expect(await entriesOf(store)).toHaveLength(1);
      expect((await rowsOf(job, target)).map((r) => [r.outcome, r.failure_code])).toEqual([['excluded', 'excluded_by_decision'], ['created', null]]);
    });

    it('un repetido que llegó después de responder vuelve a preguntar', async () => {
      const { store, customer } = await ready();
      const job = await createRun(store, [receivables([doc('FV-1', customer.document_number, 100), doc('FV-1', customer.document_number, 100), doc('FV-2', customer.document_number, 80)])]);
      const { table, cards } = await portfolioCards(store, job);
      await answer({ id: job.run_id, ...store }, table.id, DOUBLE, 'load_anyway', cards[0].details);
      await db().accounts_receivable.create({
        data: { store_id: store.store_id, organization_id: store.organization_id, customer_id: customer.id, source_type: 'credit_sale', source_id: 1, document_number: 'FV-2', original_amount: 80, balance: 80, issue_date: new Date('2026-11-15'), due_date: new Date('2027-01-30') },
      });
      await execute(store, job);
      expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
      expect(await documents(store, 'accounts_receivable')).toHaveLength(1);
    });

    it.each([['exclude', 1], ['load_anyway', 2]])('el cliente llega en la misma importación y su factura viene repetida: «%s» vale al cargar', async (value, loaded) => {
      const { store } = await ready();
      const n = ++sequence;
      const document_number = `91${String(n).padStart(6, '0')}`;
      const job = await createRun(store, [
        { target: 'customers' as any, rows: [{ email: `n-${tag}-${n}@harness.test`, first_name: 'Nora', last_name: 'Paz', document_type: 'CC', document_number }] },
        receivables([doc('FV-1', document_number, 100), doc('FV-1', document_number, 100)]),
      ]);
      const { table, cards } = await portfolioCards(store, job);
      expect(cards.map((c) => c.kind)).toEqual([DOUBLE]);
      await answer({ id: job.run_id, ...store }, table.id, DOUBLE, value, cards[0].details);
      await reviewed(store, job, 'receivables_opening');
      // The sheet of customers goes first and leaves the person in the store; its target is not in this harness.
      const role = await db().roles.findFirstOrThrow({ where: { name: 'customer', organization_id: null } });
      const nora = await db().users.create({
        data: { organization_id: store.organization_id, username: `n-${tag}-${n}`, email: `n-${tag}-${n}@harness.test`, first_name: 'Nora', last_name: 'Paz', password: 'not-a-real-hash', document_number, user_roles: { create: { role_id: role.id } } },
      });
      await db().store_users.create({ data: { store_id: store.store_id, user_id: nora.id } });
      await db().import_tables.updateMany({ where: { run_id: job.run_id, target_key: 'customers' }, data: { status: 'applied' } });
      await execute(store, job);
      expect((await errorsOf(job)).filter((e) => e.severity !== 'warning')).toEqual([]);
      expect(await documents(store, 'accounts_receivable')).toHaveLength(loaded);
      expect(await entriesOf(store)).toHaveLength(loaded);
    });

    it('abonada en Vendix: con otro saldo en el archivo, solo aviso; con el que le queda o el que tenía, pregunta (PERLA-U532 C)', async () => {
      const { store, customer } = await ready();
      await db().accounts_receivable.create({
        data: { store_id: store.store_id, organization_id: store.organization_id, customer_id: customer.id, source_type: 'credit_sale', source_id: 1, document_number: 'FV-3', original_amount: 100, balance: 40, issue_date: new Date('2026-11-15'), due_date: new Date('2027-01-30') },
      });
      const seen = async (balance: number) => portfolioCards(store, await createRun(store, [receivables([doc('FV-3', customer.document_number, balance)])]));
      expect(await seen(70)).toMatchObject({ cards: [], issues: [['document_repeated']] });
      for (const balance of [40, 100]) expect((await seen(balance)).cards.map((c) => c.kind)).toEqual([DOUBLE]);
    });

    it('con el repetido sin responder no queda un periodo abierto y vacío; al responder, se crea', async () => {
      const store = await createStore();
      const { customer } = await people(store);
      const periods = () => db().fiscal_periods.count({ where: { organization_id: store.organization_id } });
      const before = await periods();
      const job = await createRun(store, [receivables([doc('FV-1', customer.document_number, 100), doc('FV-1', customer.document_number, 100)])]);
      const { table, cards } = await portfolioCards(store, job);
      const period = cards.find((c) => c.kind === 'period')!;
      expect(cards.map((c) => c.kind)).toContain(DOUBLE);
      await answer({ id: job.run_id, ...store }, table.id, 'period', first(period), period.details);
      await execute(store, job);
      expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
      expect([await periods(), await documents(store, 'accounts_receivable')]).toEqual([before, []]);
      const other = await createRun(store, [receivables([doc('FV-1', customer.document_number, 100), doc('FV-1', customer.document_number, 100)])]);
      const again = await portfolioCards(store, other);
      await answer({ id: other.run_id, ...store }, again.table.id, 'period', first(period), period.details);
      await answer({ id: other.run_id, ...store }, again.table.id, DOUBLE, 'exclude', again.cards.find((c) => c.kind === DOUBLE)!.details);
      await execute(store, other);
      expect((await errorsOf(other)).filter((e) => e.severity !== 'warning')).toEqual([]);
      expect([await periods(), (await documents(store, 'accounts_receivable')).length]).toEqual([before + 1, 1]);
    });

    it('saldos iniciales: con otra tarjeta sin responder no queda un periodo abierto y vacío, y el motivo es esa tarjeta', async () => {
      const store = await createStore();
      const periods = () => db().fiscal_periods.count({ where: { organization_id: store.organization_id } });
      const before = await periods();
      const job = await createRun(store, [balance([dc('110505', 100), dc('310505', null, 70)])]);
      expect(await respond(store, job, { period: first })).toEqual(['opening_plug']);
      await execute(store, job);
      expect((await errorsOf(job)).filter((e) => e.severity !== 'warning')[0]).toMatchObject({ code: 'decision_required', message: expect.stringContaining('no cuadra') });
      expect([await periods(), await entriesOf(store)]).toEqual([before, []]);
      const other = await createRun(store, [balance([dc('110505', 100), dc('310505', null, 70)])]);
      expect(await respond(store, other, { period: first, opening_plug: first })).toEqual([]);
      await execute(store, other);
      expect([await periods(), (await openingsOf(store)).length]).toEqual([before + 1, 1]);
    });

    it('tres cuotas del mismo número: solo aviso, y entran las tres', async () => {
      const { store, customer } = await ready();
      const sheet = receivables(['2027-01-30', '2027-02-28', '2027-03-30'].map((due_date) => doc('FV-1', customer.document_number, 100, { due_date })));
      expect(await portfolioCards(store, await createRun(store, [sheet]))).toMatchObject({ cards: [], issues: Array(3).fill(['document_repeated']) });
      expect(await errorsOf(await run(store, [sheet]))).toEqual([]);
      expect([(await documents(store, 'accounts_receivable')).length, (await entriesOf(store)).length]).toEqual([3, 3]);
    });

    it('emitida después del corte: con asiento entra con aviso y a la fecha de corte; con D17 = «Sí» no entra y dice por qué', async () => {
      const { store, customer } = await ready();
      const later = doc('FV-9', customer.document_number, 70, { issue_date: '2027-01-05' });
      const sheet = receivables([later]);
      expect((await portfolioCards(store, await createRun(store, [sheet]))).issues).toEqual([['issued_after_cutoff']]);
      expect(await errorsOf(await run(store, [sheet]))).toEqual([]);
      const [entry] = await entriesOf(store);
      expect([entry.entry_date.toISOString().slice(0, 10), linesOf(entry)]).toEqual(['2026-12-31', [['130505', 70, 0], ['370505', 0, 70]]]);

      const yes = await ready();
      const mine = receivables([doc('FV-1', yes.customer.document_number, 100), doc('FV-9', yes.customer.document_number, 70, { issue_date: '2027-01-05' })]);
      const both = await createRun(yes.store, [balance([dc('130505', 100), dc('370505', null, 100)]), mine]);
      // The document after the cut-off is not in what loads: the balance has exactly the other one.
      expect((await answerSubledgers(yes.store, both, 'yes'))[0].suggested).toBe('yes:100.00:100.00');
      await reviewed(yes.store, both, 'receivables_opening');
      await execute(yes.store, both);
      expect((await documents(yes.store, 'accounts_receivable')).map((d) => d.document_number)).toEqual(['FV-1']);
      expect((await rowsOf(both, 'receivables_opening')).map((r) => [r.outcome, r.failure_code])).toEqual([['created', null], ['excluded', 'issued_after_cutoff']]);
      const check = await createRun(yes.store, [receivables(mine.rows.slice(1))]);
      const { table } = await portfolioCards(yes.store, check);
      const scope = { table_id: String(table.id), decisions: { [`${D17}:receivables`]: 'yes:100.00:0.00' }, pass: new Map() } as any;
      await inStore(yes.store, () => (registry.require('receivables_opening') as any).decisionCards(scope));
      expect([...scope.pass.get('receivables_opening').plan.rows.values()].map((r: any) => [r.action, r.issues[0].message])).toEqual([['skip', expect.stringContaining('registra el documento como venta')]]);
    });

    it('una fila mala y una buena: 0 documentos y 0 asientos', async () => {
      const { store, customer } = await ready();
      const job = await run(store, [receivables([doc('FV-1', customer.document_number, 100), doc('FV-2', customer.document_number, -5)])]);
      expect((await errorsOf(job)).map((e) => e.message)).toContain('El saldo debe ser mayor que cero.');
      expect([await documents(store, 'accounts_receivable'), await entriesOf(store)]).toEqual([[], []]);
    });

    it('D17 «Sí» y un balance que ya estaba todo registrado: lo dice, no que falta un balance', async () => {
      const { store, customer } = await ready();
      await run(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
      const job = await createRun(store, [balance([dc('130505', 100), dc('370505', null, 100)]), receivables([doc('FV-2', customer.document_number, 40)])]);
      expect(await respond(store, job, discount)).toEqual([]);
      await answer({ id: job.run_id, ...store }, null, D17, 'yes:100.00:40.00', { message: 'x' }, 'receivables');
      await execute(store, job);
      const said = (await errorsOf(job)).map((e) => e.message).join('\n');
      expect(said).toContain('tu balance no publicó ningún asiento: todo lo que traía ya estaba registrado');
      expect(said).not.toContain('no hay ningún balance publicado');
      expect(await documents(store, 'accounts_receivable')).toHaveLength(1);
    });

    it('deshacer una importación con su propio balance no avisa que otro descontó su stock', async () => {
      const { store, customer } = await ready();
      await run(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
      const { sku, created } = await stockable(store);
      const job = await createRun(store, [stock([{ sku, quantity: 6, unit_cost: 10 }]), balance([dc('110505', 50), dc('130505', 100), dc('370505', null, 150)])]);
      await created(job);
      expect(await respond(store, job, discount)).toEqual([]);
      await answerSubledgers(store, job, 'no');
      postStockEntries();
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      const notices = async (of: ImportApplyJobData) => JSON.stringify(await inStore(store, () => reverts.preview(of.public_id, { scope: 'all' }), { is_super_admin: true }));
      const [stocked, opening] = [(await entriesOf(store, { source_type: 'inventory.adjusted' }))[0], (await openingsOf(store))[0]];
      expect(stocked.id).toBeLessThan(opening.id);
      expect(await notices(job)).not.toContain('descontando este inventario');
    });

    it('el mismo NIT en sus formas: un solo tercero en el auxiliar entre balance y cartera, y el descuento cae en su fila', async () => {
      const { store } = await ready();
      const supplier = await db().suppliers.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Andina', code: `A-${tag}-${++sequence}`, tax_id: '900123456-8' } });
      await run(store, [payables([doc('FC-1', '900.123.456', 100)])]);
      const party = { third_party_tax_id: '9001234568', third_party_name: 'Andina' };
      const job = await load(store, [balance([dc('110505', 150), dc('220505', null, 130, party), dc('370505', null, 20)])], discount);
      expect(await errorsOf(job)).toEqual([]);
      const own = (await entriesOf(store)).flatMap((e) => e.accounting_entry_lines).filter((l: any) => l.account.code === '220505');
      expect(own.map((l: any) => [l.third_party_tax_id, l.third_party_dv, l.third_party_id, Number(l.credit_amount)])).toEqual([['900123456', '8', supplier.id, 100], ['900123456', '8', supplier.id, 30]]);
      expect(await booked(store, '2205')).toBe(-130);
    });

    it('un cliente sin documento que también viene en la hoja de clientes no sale «ambiguo»; dos personas distintas sí', async () => {
      const { store } = await ready();
      const role = await db().roles.findFirstOrThrow({ where: { name: 'customer', organization_id: null } });
      const n = ++sequence;
      const luz = await db().users.create({
        data: { organization_id: store.organization_id, username: `l-${tag}-${n}`, email: `l-${tag}-${n}@harness.test`, first_name: 'Luz', last_name: 'Mora', password: 'not-a-real-hash', user_roles: { create: { role_id: role.id } } },
      });
      await db().store_users.create({ data: { store_id: store.store_id, user_id: luz.id } });
      const sheets = (extra: Row): Sheet[] => [
        { target: 'customers' as any, rows: [{ first_name: 'luz', last_name: ' MORA', ...extra }] },
        receivables([{ document_number: 'FV-1', party_name: 'Luz Mora', due_date: '2027-01-30', balance: 10 }]),
      ];
      const issues = async (extra: Row) => {
        const job = await createRun(store, sheets(extra));
        await matched(job, luz);
        return (await portfolioCards(store, job)).issues;
      };
      expect(await issues({})).toEqual([[]]);
      expect(await issues({ document_number: '77' })).toEqual([['party_ambiguous']]);
      // Q (u5-32 b): Luz has an email in the store and the file brings another one: they are two people…
      expect(await issues({ email: 'otra-luz@harness.test' })).toEqual([['party_ambiguous']]);
      // …and with her own email she is only one, also when the file gives her a document she did not have.
      expect(await issues({ email: luz.email })).toEqual([[]]);
      expect(await issues({ email: luz.email, document_number: '78' })).toEqual([[]]);
    });

    describe.each([
      ['clientes', 'customers', 'document_number', 'receivables_opening'],
      ['proveedores', 'suppliers', 'tax_id', 'payables_opening'],
    ] as const)('%s: el archivo cambia el documento de alguien que ya existe (u5-33)', (_name, party, field, target) => {
      /** What the portfolio of `document` says while the row of that person, with a new one, has this choice. */
      async function said(choice: 'update' | 'keep', document: 'old' | 'new', named = true): Promise<string[]> {
        const { store, customer, supplier } = await ready();
        const person = party === 'customers' ? { id: customer.id, name: 'Ana Ruiz', old: customer.document_number } : { id: supplier.id, name: supplier.name, old: supplier.tax_id };
        const next = '79123456';
        const data = party === 'customers' ? { first_name: 'Ana', last_name: 'Ruiz', email: customer.email, document_number: next } : { name: person.name, code: supplier.code, tax_id: next };
        const row = doc('F-1', document === 'new' ? next : person.old, 10, named ? { party_name: person.name } : {});
        const job = await createRun(store, [{ target: party as any, rows: [data] }, target === 'receivables_opening' ? receivables([row]) : payables([row])]);
        const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: party } });
        // As «Revisar» leaves the row with each answer.
        await db().import_staging_rows.updateMany({
          where: { table_id: table.id },
          data: {
            existing_id: person.id, matched_by: party === 'customers' ? 'email' : 'code', existing_choice: choice, status: 'warning',
            action: choice === 'update' ? 'update' : 'skip',
            raw: choice === 'update' ? { shown: { changes: changeOf(field, person.old, next) } } : {},
          },
        });
        const own = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: target } });
        const rows = (await db().import_staging_rows.findMany({ where: { table_id: own.id } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
        const checked: any[] = await inStore(store, () => (registry.require(target) as any).validateRows(rows, { table_id: String(own.id), decisions: {}, pass: new Map() }));
        return checked.flatMap((r) => r.issues.map((i: any) => i.code));
      }

      it('«Actualizar»: la cartera lo encuentra por el documento nuevo, con nombre o sin él, y ya no por el anterior', async () => {
        expect(await said('update', 'new')).toEqual([]);
        expect(await said('update', 'new', false)).toEqual([]);
        expect(await said('update', 'old')).toEqual(['party_missing']);
      });

      it('«Dejar como está»: vale el que ya tenía', async () => {
        expect(await said('keep', 'old')).toEqual([]);
        expect(await said('keep', 'new')).toEqual(['party_missing']);
      });
    });

    it('un cliente nuevo sin documento en dos filas que su hoja carga como uno (dos direcciones) no sale «ambiguo»; dos clientes con el mismo nombre sí', async () => {
      const { store } = await ready();
      const issues = async (emails: string[]) => {
        const job = await createRun(store, [
          { target: 'customers' as any, rows: emails.map((email) => ({ first_name: 'Luz', last_name: 'Mora', email })) },
          receivables([{ document_number: 'FV-1', party_name: 'Luz Mora', due_date: '2027-01-30', balance: 10 }]),
        ]);
        const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: 'customers' } });
        // The review of that sheet leaves in the row what makes two of them the same person.
        for (const [i, match_key] of emails.entries()) await db().import_staging_rows.updateMany({ where: { table_id: table.id, row_number: i + 1 }, data: { match_key } });
        return (await portfolioCards(store, job)).issues;
      };
      expect(await issues(['luz@harness.test', 'luz@harness.test'])).toEqual([[]]);
      expect(await issues(['luz@harness.test', 'otra@harness.test'])).toEqual([['party_ambiguous']]);
    });

    it.each([['por defecto', null, '130505'], ['remapeada', '130510', '130510']])('el castigo de una CxC de apertura usa la misma cuenta de la apertura: %s', async (_name, code, expected) => {
      const { store, customer } = await ready();
      await period(store, 'Todo 2027', '2027-01-01', '2027-12-31');
      if (code) {
        const { id: account_id } = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, code } });
        await db().accounting_account_mappings.create({ data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key: 'payment.received.accounts_receivable', account_id, origin: 'user', is_active: true } });
      }
      await run(store, [receivables([doc('FV-1', customer.document_number, 1_000)])]);
      expect(await booked(store, expected)).toBe(1_000);
      const [ar] = await documents(store, 'accounts_receivable');
      await inStore(store, () => module.get(AccountsReceivableService).writeOff(ar.id, store.user_id));
      const sent = (events.emit.mock.calls as unknown as [string, any][]).filter(([n]) => n === 'ar.written_off').at(-1)![1];
      const engine = new AutoEntryService(prisma, module.get(AccountMappingService), module.get(FiscalScopeService), { isSubflowEnabled: async () => true, isAreaEnabled: async () => true } as never, { recordSkip: jest.fn(), recordFailure: jest.fn(), resolveFor: jest.fn() } as never);
      await inStore(store, () => engine.onArWrittenOff(sent));
      expect(await booked(store, expected)).toBe(0);
    });

    it('una CxP de apertura con el número de una compra a cuotas ajena no toca nada; la de la compra se actualiza', async () => {
      const { store, supplier } = await ready();
      const job = await run(store, [payables([doc('FC-1', supplier.tax_id, 400, { due_date: '2027-12-30' })])]);
      const location = await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Bodega', code: `Q-${tag}-${++sequence}`, type: 'store' } });
      // The purchase has the number of the import.
      await db().purchase_orders.create({ data: { id: job.run_id, organization_id: store.organization_id, supplier_id: supplier.id, location_id: location.id, order_number: `OC-${tag}-${++sequence}` } });
      const quota = { purchase_order_id: job.run_id, scheduled_date: new Date('2027-02-01'), amount: 400, status: 'materialized' };
      await db().purchase_order_payment_schedules.create({ data: quota });
      const [opening] = await documents(store, 'accounts_payable');
      const bought = await db().accounts_payable.create({
        data: { organization_id: store.organization_id, store_id: store.store_id, supplier_id: supplier.id, source_type: 'purchase_order', source_id: job.run_id, document_number: 'OC', original_amount: 400, balance: 400, issue_date: new Date('2026-11-15'), due_date: new Date('2027-12-30') },
      });
      for (const { id } of [opening, bought]) await db().ap_payment_schedules.create({ data: { accounts_payable_id: id, scheduled_date: quota.scheduled_date, amount: 400 } });
      const refresh = (id: number) => refreshInstallmentDueDate(db(), id, { payment_due_date: null, payment_due_rule: 'next_installment' }, new Date('2027-03-01T15:00:00Z'));
      expect(await refresh(opening.id)).toBeNull();
      expect((await documents(store, 'accounts_payable'))[0]).toEqual(opening);
      expect(await db().purchase_order_payment_schedules.count({ where: { purchase_order_id: job.run_id, ap_payment_schedule_id: { not: null } } })).toBe(0);
      expect(await refresh(bought.id)).toMatchObject({ status: 'overdue', due_date: quota.scheduled_date });
    });
  });

  // ── Condiciones de Perla antes de encender los asientos históricos (u5-33) ──
  //
  // Como contador, quiero cargar mis saldos y mi cartera mientras otra persona
  // cierra el mes, y que entre todo antes del cierre o no entre nada.
  //
  // Pasos en pantalla: Importador → Cargar; a la vez, Contabilidad → Periodos →
  // «Cerrar» diciembre → el importador dice qué mes se cerró, o el cierre espera.
  describe('Condiciones de Perla (u5-33)', () => {
    const closeMonth = async (store: SpecStore, name: string) => {
      const { id } = await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, name } });
      return inStore(store, () => module.get(FiscalPeriodLifecycleService).closePeriod(id, { source: 'accounting' } as any), { is_super_admin: true });
    };
    const monthOf = async (store: SpecStore, name: string) =>
      (await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, name } })).status;
    /** `then` runs once, with the entries written and the load still open. */
    const onceWritten = (then: () => Promise<unknown>) => {
      const write = entries.importEntries.bind(entries);
      jest.spyOn(entries, 'importEntries').mockImplementationOnce(async (list, options) => {
        const out = await write(list, options);
        await then();
        return out;
      });
    };
    const kinds = ['saldos iniciales', 'clientes', 'proveedores'] as const;
    async function sheetOf(kind: (typeof kinds)[number]) {
      const { store, customer, supplier } = await ready();
      const sheet = { 'saldos iniciales': balance(SQUARE), clientes: receivables([doc('FV-1', customer.document_number, 100)]), proveedores: payables([doc('FC-1', supplier.tax_id, 40)]) }[kind];
      const written = async () => [(await entriesOf(store)).length, (await documents(store, 'accounts_receivable')).length + (await documents(store, 'accounts_payable')).length];
      return { store, job: await createRun(store, [sheet]), written };
    }

    it.each(kinds)('Q1 · %s: el mes se cierra mientras carga → no entra nada y dice qué mes', async (kind) => {
      const { store, job, written } = await sheetOf(kind);
      onceWritten(() => closeMonth(store, 'Diciembre 2026'));
      await execute(store, job);
      expect(await monthOf(store, 'Diciembre 2026')).toBe('closed');
      expect(await written()).toEqual([0, 0]);
      expect((await errorsOf(job))[0]).toMatchObject({ message: expect.stringContaining('Diciembre 2026') });
      expect((await errorsOf(job))[0].message).not.toContain('inventario');
    });

    it.each(kinds)('Q1 · %s: la carga ya tiene el mes → el cierre espera, y termina con todo adentro', async (kind) => {
      const { store, job, written } = await sheetOf(kind);
      const renumber = entries.renumberProvisionalEntries.bind(entries);
      let closing: Promise<unknown> | undefined;
      jest.spyOn(entries, 'renumberProvisionalEntries').mockImplementationOnce(async (...args) => {
        closing = closeMonth(store, 'Diciembre 2026');
        closing.catch(() => undefined);
        await until(() => waitingOn('%fiscal_year_lock%'));
        return renumber(...args);
      });
      await execute(store, job);
      await closing;
      expect((await errorsOf(job)).filter((e) => e.severity !== 'warning')).toEqual([]);
      expect(await statusOf(job)).toBe('completed');
      expect([await monthOf(store, 'Diciembre 2026'), await written()]).toEqual(['closed', [1, kind === 'saldos iniciales' ? 0 : 1]]);
    });

    it('Q1 · «Reemplazar»: el mes del balance anterior se cierra mientras carga → el anterior sigue vigente, sin reversión', async () => {
      const store = await createStore();
      await period(store, 'Noviembre 2026', '2026-11-01', '2026-11-30');
      await december(store);
      const before = await load(store, [balance(SQUARE, '30/11/2026')]);
      const job = await createRun(store, [balance(NEW)]);
      expect(await respond(store, job, { opening_exists: first })).toEqual([]);
      onceWritten(() => closeMonth(store, 'Noviembre 2026'));
      await execute(store, job);
      expect((await errorsOf(job))[0]).toMatchObject({ message: expect.stringContaining('Noviembre 2026') });
      expect([await statusOf(before), await monthOf(store, 'Noviembre 2026')]).toEqual(['completed', 'closed']);
      expect((await entriesOf(store)).map((e) => [e.source_id, e.status])).toEqual([[before.run_id, 'posted']]);
    });

    it('Q1 · «Reemplazar» retiene los dos meses en una sola llamada, antes de anular el anterior', async () => {
      const store = await createStore();
      await period(store, 'Noviembre 2026', '2026-11-01', '2026-11-30');
      await december(store);
      await load(store, [balance(SQUARE, '30/11/2026')]);
      const job = await createRun(store, [balance(NEW)]);
      expect(await respond(store, job, { opening_exists: first })).toEqual([]);
      const order: string[] = [];
      const hold = entryPeriods.holdEntryPeriods;
      jest.spyOn(entryPeriods, 'holdEntryPeriods').mockImplementation(async (tx, scope, ids, also) => {
        order.push(`hold:${ids.length}`);
        return hold(tx, scope, ids, also);
      });
      const undo_ = ImportEntryReversalAdapter.prototype.revert;
      jest.spyOn(ImportEntryReversalAdapter.prototype, 'revert').mockImplementation(async function (this: ImportEntryReversalAdapter, ...args) {
        order.push('revert');
        return undo_.apply(this, args);
      });
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      expect(order).toEqual(['hold:2', 'revert']);
    });

    it.each([
      ['responde que conserva los que tiene', { action: 'skip' }],
      ['deja por fuera todas las filas', { excluded: true, status: 'excluded' }],
    ])('C3 · «Reemplazar» se cae después de escribir y la persona %s: el balance anterior sigue vigente', async (_what, rows) => {
      const store = await createStore();
      const before = await load(store, [balance(SQUARE)]);
      const job = await createRun(store, [balance(NEW)]);
      expect(await respond(store, job, { opening_exists: first })).toEqual([]);
      const add = ImportApplyRepository.prototype.addCounters;
      let failed = 0;
      jest.spyOn(ImportApplyRepository.prototype, 'addCounters').mockImplementation(async function (this: ImportApplyRepository, ...args) {
        failed += 1;
        if (failed === 1) throw new Error('se cortó la base de datos');
        return add.apply(this, args);
      });
      await execute(store, job).catch(() => undefined);
      expect(failed).toBeGreaterThan(0);
      jest.restoreAllMocks();
      expect((await entriesOf(store)).map((e) => e.status)).toEqual(['posted']);
      const table = await tableOf(job);
      await db().import_decisions.updateMany({ where: { table_id: table.id, kind: 'opening_exists' }, data: { chosen: { value: 'skip' } } });
      await db().import_staging_rows.updateMany({ where: { table_id: table.id }, data: { status: 'valid', errors: [], ...rows } });
      await db().import_tables.update({ where: { id: table.id }, data: { status: 'ready', apply_cursor: Prisma.DbNull } });
      await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });
      await execute(store, job);
      expect((await entriesOf(store)).map((e) => [e.source_id, e.status])).toEqual([[before.run_id, 'posted']]);
      expect(await statusOf(before)).toBe('completed');
    });

    it('u5-32 (a) · respondió «Cancelar» y alguien anula el balance anterior antes de cargar: el archivo no carga', async () => {
      const store = await createStore();
      const before = await load(store, [balance(SQUARE)]);
      const job = await createRun(store, [balance(NEW)]);
      expect(await respond(store, job, { opening_exists: 'skip' })).toEqual([]);
      await reviewed(store, job, 'opening_balances');
      const [old] = await openingsOf(store);
      await db().$transaction(async (tx: any) => {
        const entry = await tx.accounting_entries.findFirst({ where: { id: old.id }, include: { accounting_entry_lines: true } });
        await voidEntryWithReversal(tx, entry, { organization_id: store.organization_id, user_id: store.user_id });
      });
      await execute(store, job);
      expect((await entriesOf(store, { source_id: job.run_id, source_type: 'import_opening' }))).toEqual([]);
      expect((await rowsOf(job, 'opening_balances')).map((r) => [r.outcome, r.failure_code])).toEqual(NEW.map(() => ['excluded', 'excluded_by_decision']));
      expect(await statusOf(before)).toBe('completed');
    });

    // ── Factura repetida contra una cartera que ya se movió (PERLA-U532 C) ──

    const portfolios = [
      ['clientes', 'receivables_opening', 'accounts_receivable'],
      ['proveedores', 'payables_opening', 'accounts_payable'],
    ] as const;
    /** One document of 100 in the portfolio, as `change` left it, and the file with `extra`. */
    async function against([, target, kind]: readonly [string, 'receivables_opening' | 'payables_opening', 'accounts_receivable' | 'accounts_payable'], change: Row, extra: Row = {}) {
      const { store, customer, supplier } = await ready();
      const theirs = target === 'receivables_opening';
      await db()[kind].create({
        data: {
          ...(theirs ? { customer_id: customer.id } : { supplier_id: supplier.id }), store_id: store.store_id, organization_id: store.organization_id,
          source_type: theirs ? 'credit_sale' : 'purchase_order', source_id: 1, document_number: 'FV-1', original_amount: 100, balance: 100,
          issue_date: new Date('2026-11-15'), due_date: new Date('2027-01-30'), ...change,
        },
      });
      const { balance: amount = 100, ...rest } = extra;
      const rows = [doc('FV-1', theirs ? customer.document_number : supplier.tax_id, amount as number, rest)];
      const job = await createRun(store, [theirs ? receivables(rows) : payables(rows)]);
      const { cards, issues } = await cardsOf(store, job, target);
      return { store, job, cards, said: issues.flat() };
    }
    /** Cards and what every row says, with the answers given so far. */
    async function cardsOf(store: SpecStore, job: ImportApplyJobData, target_key: string, decisions: Record<string, string> = {}) {
      const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key } });
      const own = registry.require(target_key as any) as any;
      const scope = { table_id: String(table.id), decisions, pass: new Map() } as any;
      const cards: any[] = await inStore(store, () => own.decisionCards(scope));
      const rows = (await db().import_staging_rows.findMany({ where: { table_id: table.id }, orderBy: { row_number: 'asc' } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
      const checked: any[] = await inStore(store, () => own.validateRows(rows, scope));
      return { table, cards, issues: checked.map((r) => r.issues) as any[][] };
    }
    /** The person answers the cards of a sheet one by one, and the preview is left written. */
    async function decide(store: SpecStore, job: ImportApplyJobData, target_key: string, choices: Record<string, (card: any) => string>): Promise<any[]> {
      const decisions: Record<string, string> = {};
      const asked: any[] = [];
      for (let pass = 0; pass < 6; pass += 1) {
        const { table, cards } = await cardsOf(store, job, target_key, decisions);
        const card = cards.find((c) => !(c.kind in decisions));
        if (!card) break;
        asked.push(card);
        if (!choices[card.kind]) throw new Error(`nobody answered ${card.kind}: ${card.message}`);
        decisions[card.kind] = choices[card.kind](card);
        await answer({ id: job.run_id, ...store }, table.id, card.kind, decisions[card.kind], card.details);
      }
      await reviewed(store, job, target_key);
      return asked;
    }

    describe.each(portfolios)('u5-32 (c) · %s', (...kind) => {
      it.each([
        ['pagada', { status: 'paid', balance: 0, paid_amount: 100 }, 'ya está en Cartera y se pagó'],
        ['con un abono', { status: 'partial', balance: 60, paid_amount: 40 }, 'ya está en Cartera y tiene abonos'],
        ['castigada', { status: 'written_off', balance: 0 }, 'ya está en Cartera y se castigó'],
      ])('%s: con su valor original pide CARGAR y dice por qué', async (_what, change, said) => {
        const found = await against(kind, change);
        expect(found.cards.map((c) => c.kind)).toEqual([DOUBLE]);
        expect(found.said).toContainEqual(expect.objectContaining({ code: 'document_repeated', message: expect.stringContaining(said) }));
        // Without an answer nothing loads.
        await execute(found.store, found.job);
        expect((await errorsOf(found.job))[0]).toMatchObject({ code: 'decision_required' });
        expect(await documents(found.store, kind[2])).toHaveLength(1);
      });

      it('con el saldo que le queda hoy también pide CARGAR', async () => {
        const found = await against(kind, { status: 'partial', balance: 60, paid_amount: 40 }, { balance: 60 });
        expect(found.cards.map((c) => c.kind)).toEqual([DOUBLE]);
      });

      it.each([
        ['cancelada', { status: 'cancelled' }, {}, []],
        ['otra cuota', { status: 'paid', balance: 0, paid_amount: 100 }, { due_date: '2027-02-28' }, ['warning']],
        ['otro saldo', { status: 'partial', balance: 60, paid_amount: 40 }, { balance: 70 }, ['warning']],
      ])('%s: no pregunta', async (_what, change, extra, said) => {
        const found = await against(kind, change, extra);
        expect([found.cards, found.said.map((i) => i.severity)]).toEqual([[], said]);
        const why = { paid: ' y se pagó', partial: ' y tiene abonos' }[(change as Row).status as string];
        if (why) expect(found.said[0].message).toContain(`en Cartera${why}, con vencimiento`);
      });
    });

    // ── Cartera y asientos históricos (PERLA-O6 c.9, PERLA-CARTERA Q4) ──────

    const OVERLAP = 'portfolio_overlap';
    const journal = (rows: Row[]): Sheet => ({ target: 'journal_entries', rows });
    /** What the previous system had in the account of the portfolio, by 15/12/2026. */
    const past = (account: string, amount: number, other = '110505'): Sheet =>
      journal([
        { voucher: 'SI-1', entry_date: '15/12/2026', account_code: account, debit: account.startsWith('1') ? amount : null, credit: account.startsWith('1') ? null : amount },
        { voucher: 'SI-1', entry_date: '15/12/2026', account_code: other, debit: account.startsWith('1') ? null : amount, credit: account.startsWith('1') ? amount : null },
      ]);
    const sides = [
      ['clientes', 'receivables_opening', '1305', '130505', 1],
      ['proveedores', 'payables_opening', '2205', '220505', -1],
    ] as const;
    async function owing([, target]: readonly [string, 'receivables_opening' | 'payables_opening', ...unknown[]]) {
      const { store, customer, supplier } = await ready();
      const file = (amount = 100) => (target === 'receivables_opening' ? receivables([doc('FV-1', customer.document_number, amount)]) : payables([doc('FC-1', supplier.tax_id, amount)]));
      const loaded = async () => (await documents(store, target === 'receivables_opening' ? 'accounts_receivable' : 'accounts_payable')).filter((d) => d.status !== 'cancelled').length;
      return { store, file, loaded };
    }
    const done = async (store: SpecStore, job: ImportApplyJobData) => {
      await execute(store, job);
      expect((await errorsOf(job)).filter((e) => e.severity !== 'warning')).toEqual([]);
      expect(await statusOf(job)).toBe('completed');
      return job;
    };
    const included = (card: any): string => card.options.find((o: any) => o.value.startsWith('included:')).value;
    const posted = (card: any): string => card.options.find((o: any) => o.value.startsWith('post:')).value;
    async function loadPast(store: SpecStore, sheet_: Sheet) {
      const job = await createRun(store, [sheet_]);
      expect(await decide(store, job, 'journal_entries', {})).toEqual([]);
      return done(store, job);
    }

    describe.each(sides)('cartera y asientos históricos · %s', (...side) => {
      const [, target, prefix, account, sign] = side;

      it('en la misma importación: pregunta con los dos valores, y «Sí» deja el saldo una vez', async () => {
        const { store, file, loaded } = await owing(side);
        const job = await createRun(store, [file(), past(account, 100)]);
        expect(await decide(store, job, 'journal_entries', {})).toEqual([]);
        const [card] = await decide(store, job, target, { [OVERLAP]: included });
        expect(card).toMatchObject({ kind: OVERLAP, details: { account: prefix, history: '100.00', documents: '100.00', difference: '0.00' } });
        expect(card.message).toContain('$100');
        await done(store, job);
        expect([await booked(store, prefix), await loaded()]).toEqual([100 * sign, 1]);
      });

      it('en otra importación, primero los históricos: también pregunta; sin responder no carga; «No» deja los dos', async () => {
        const { store, file, loaded } = await owing(side);
        await loadPast(store, past(account, 100));
        const silent = await createRun(store, [file()]);
        await execute(store, silent);
        expect((await errorsOf(silent))[0]).toMatchObject({ code: 'decision_required' });
        expect([await booked(store, prefix), await loaded()]).toEqual([100 * sign, 0]);
        const job = await createRun(store, [file()]);
        expect((await decide(store, job, target, { [OVERLAP]: included })).map((c) => c.kind)).toEqual([OVERLAP]);
        await done(store, job);
        expect([await booked(store, prefix), await loaded()]).toEqual([100 * sign, 1]);
        // Undoing it says that the books keep it, and nothing of the entries is touched.
        const seen = JSON.stringify(await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true }));
        expect(seen).toContain('Tus asientos históricos seguirán mostrando esta cartera por $100');
        const other = await createRun(store, [{ ...file(), rows: [{ ...file().rows[0], document_number: 'F-2' }] }]);
        await decide(store, other, target, { [OVERLAP]: posted });
        await done(store, other);
        expect([await booked(store, prefix), await loaded()]).toEqual([200 * sign, 2]);
      });

      it('en otra importación, primero la cartera: los asientos preguntan, y «No cargar esos asientos» deja el saldo una vez', async () => {
        const { store, file, loaded } = await owing(side);
        await done(store, await createRun(store, [file()]));
        const before = (await entriesOf(store)).length;
        const silent = await createRun(store, [past(account, 100)]);
        await execute(store, silent);
        expect((await errorsOf(silent))[0]).toMatchObject({ code: 'decision_required' });
        const job = await createRun(store, [past(account, 100)]);
        const [card] = await decide(store, job, 'journal_entries', { [OVERLAP]: () => 'exclude' });
        expect(card).toMatchObject({ kind: OVERLAP, details: { count: 1, accounts: [{ account: prefix, portfolio: '100.00', entries: '100.00' }] } });
        await execute(store, job);
        expect([await booked(store, prefix), await loaded(), (await entriesOf(store)).length]).toEqual([100 * sign, 1, before]);
        expect((await rowsOf(job, 'journal_entries')).map((r) => r.failure_code)).toEqual(['excluded_by_decision', 'excluded_by_decision']);
      });

      it('históricos que no tocan esa cuenta: no pregunta; cartera deshecha: tampoco cuenta', async () => {
        const { store, file } = await owing(side);
        await loadPast(store, past('510506', 70));
        const job = await createRun(store, [file()]);
        expect(await decide(store, job, target, {})).toEqual([]);
        await done(store, job);
        expect((await cardsOf(store, await createRun(store, [past(account, 100)]), 'journal_entries')).cards.map((c) => c.kind)).toContain(OVERLAP);
        await undo(store, job);
        expect((await cardsOf(store, await createRun(store, [past(account, 100)]), 'journal_entries')).cards.map((c) => c.kind)).not.toContain(OVERLAP);
      });
    });

    // ── Por grupo de cuenta, antes de encender la cartera (PERLA-CARTERA Q1, N1, N2 y N3; u5-39) ──
    //
    // Como contador, quiero que Vendix me muestre lo que trae mi balance frente a
    // lo que cargo, para que nada quede por fuera de mis libros ni dos veces.

    describe('balance y lo ya registrado, por grupo de cuenta (u5-39)', () => {
      const [people_, owe] = [sides[0], sides[1]];
      const file = (accounts: [string, number][]) => {
        const net = accounts.reduce((sum, [, n]) => sum + n, 0);
        return balance([...accounts, ['370505', -net] as [string, number]].map(([code, n]) => dc(code, n > 0 ? n : null, n < 0 ? -n : null)));
      };
      const mapTo = async (store: SpecStore, mapping_key: string, code: string) => {
        const { id: account_id } = await leaf(store, code);
        await db().accounting_account_mappings.create({ data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key, account_id, origin: 'user', is_active: true } });
      };
      /** A postable subaccount, created when the chart does not bring it. */
      async function leaf(store: SpecStore, code: string): Promise<{ id: number }> {
        const found = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, code } });
        if (found) return found;
        const parent = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, code: code.slice(0, 4) } });
        return db().chart_of_accounts.create({
          data: {
            organization_id: store.organization_id, accounting_entity_id: store.entity, code, name: `Subcuenta ${code}`, account_type: parent.account_type, nature: parent.nature,
            level: 5, parent_id: parent.id, accepts_entries: true, is_active: true,
          },
        });
      }
      /** 120 of stock already in the books, in the account of the mapping. */
      async function stocked(store: SpecStore): Promise<void> {
        const { sku, created } = await stockable(store);
        const job = await createRun(store, [stock([{ sku, quantity: 12, unit_cost: 10 }])]);
        await created(job);
        postStockEntries();
        await execute(store, job);
        expect(await errorsOf(job)).toEqual([]);
        expect(await booked(store, '1435')).toBe(120);
      }

      it('N1: balance con 1435 y sin 1305: no se puede declarar incluida, y la cartera genera su asiento', async () => {
        const { store, customer } = await ready();
        const job = await createRun(store, [file([['143505', 500]]), receivables([doc('FV-1', customer.document_number, 100)])]);
        const [card] = await subledgersOf(store, job);
        expect(card).toMatchObject({ column: 'receivables', options: [{ value: 'no' }], suggested: 'no', details: { books: [{ account: '1305', balance: '0.00', coming: '100.00', difference: '100.00' }] } });
        expect(card.details.message).toMatch(/no trae saldo de Cuentas por cobrar \(1305\).*\(\$100\) se carga con su asiento/);
        await answerSubledgers(store, job, 'no');
        await done(store, job);
        expect([await booked(store, '1435'), await booked(store, '1305')]).toEqual([500, 100]);
      });

      it.each(sides)('N1 · %s: si alguien declara incluido lo que el balance no trae, no carga y lo dice', async (...side) => {
        const { store, file: documents_, loaded } = await owing(side);
        const job = await createRun(store, [file([['143505', 500]]), documents_()]);
        await answer({ id: job.run_id, ...store }, null, D17, 'yes:100.00:100.00', { message: 'x' }, side[1].split('_')[0]);
        await execute(store, job);
        expect(await errorsOf(job)).toContainEqual(expect.objectContaining({ code: 'decision_required', message: expect.stringContaining('no trae ese saldo') }));
        expect(await loaded()).toBe(0);
      });

      it.each(sides)('N1 · %s: balance con 80 y cartera de 100 → la diferencia de 20 y confirmación escrita', async (...side) => {
        const [, , prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        const job = await createRun(store, [file([['110505', 500], [account, 80 * sign]]), documents_()]);
        const [card] = await answerSubledgers(store, job, 'yes');
        expect(card).toMatchObject({ suggested: null, details: { books: [{ account: prefix, balance: '80.00', coming: '100.00', difference: '20.00' }] } });
        expect(card.details.message).toContain('Al balance le faltan $20');
        expect([yesOf(card), isTypedSubledgersYes(yesOf(card)!)]).toEqual(['yes:80.00:100.00', true]);
        await done(store, job);
        expect([await booked(store, prefix), await loaded()]).toEqual([80 * sign, 1]);
      });

      it('N1: cada pregunta va por su lado: «Sí» al inventario no deja la cartera por fuera de los libros', async () => {
        const { store, customer, supplier } = await ready();
        const { sku, created } = await stockable(store);
        const job = await createRun(store, [
          stock([{ sku, quantity: 6, unit_cost: 10 }]), file([['143505', 60], ['220505', -40]]),
          receivables([doc('FV-1', customer.document_number, 100)]), payables([doc('FC-1', supplier.tax_id, 40)]),
        ]);
        await created(job);
        const cards = await answerSubledgers(store, job, { stock: 'yes', receivables: 'no', payables: 'yes' });
        expect(cards.map((c) => [c.column, c.options.length])).toEqual([['stock', 2], ['receivables', 1], ['payables', 2]]);
        postStockEntries();
        await done(store, job);
        expect((await entriesOf(store)).map((e) => e.source_type).sort()).toEqual(['import_opening', 'import_opening_receivable']);
        expect([await booked(store, '1435'), await booked(store, '1305'), await booked(store, '2205')]).toEqual([60, 100, -40]);
      });

      it.each([['clientes', 'receivables_opening', '1305', '130505', 1, '130510'], ['proveedores', 'payables_opening', '2205', '220505', -1, '220510']] as const)(
        'N1 · %s: el saldo está en otra subcuenta del grupo → sugiere «Sí» y avisa la cuenta',
        async (...side) => {
          const [, , prefix, mapped, sign, other] = side;
          const { store, file: documents_, loaded } = await owing(side as never);
          await leaf(store, other);
          const job = await createRun(store, [file([['110505', 500], [other, 100 * sign]]), documents_()]);
          const [card] = await answerSubledgers(store, job, 'yes');
          expect(card.suggested).toBe('yes:100.00:100.00');
          expect(card.details.message).toMatch(new RegExp(`Tu balance usa la cuenta ${other} y tu mapeo la ${mapped}`));
          await done(store, job);
          expect([await booked(store, prefix), await loaded()]).toEqual([100 * sign, 1]);
        },
      );

      it('N1: el inventario de una tienda se compara con su valor, y si difiere pide confirmación', async () => {
        const { store } = await ready();
        orgStock();
        const { sku } = await stockable(store);
        const { code } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
        await load(store, [file([['143505', 50]])]);
        const job = await createRun(store, [{ target: 'org_inventory_adjustments', rows: [{ sku, location: code, quantity: 6, unit_cost: 10 }] }]);
        await db().import_runs.update({ where: { id: job.run_id }, data: { context: { scope: 'organization' } } });
        const [card] = await subledgersOf(store, job);
        expect(card).toMatchObject({ column: 'stock', details: { books: [{ balance: '50.00', coming: '60.00', difference: '10.00' }] } });
        expect(isTypedSubledgersYes(yesOf(card)!)).toBe(true);
      });

      it('N1: el balance que se revisó ya no es el de los libros → no carga y vuelve a preguntar', async () => {
        const { store, customer } = await ready();
        const first_ = await load(store, [file([['130505', 100]])]);
        const job = await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
        await answerSubledgers(store, job, 'yes');
        await undo(store, first_);
        await load(store, [file([['130505', 70]])]);
        await execute(store, job);
        expect(await errorsOf(job)).toContainEqual(expect.objectContaining({ code: 'decision_required', message: expect.stringMatching(/ahora traen \$70 .*\$100 que revisaste/) }));
        expect(await documents(store, 'accounts_receivable')).toEqual([]);
      });

      it('N1: el saldo del balance que ya usó otra cartera no se ofrece dos veces', async () => {
        const { store, customer } = await ready();
        await load(store, [file([['130505', 100]])]);
        const a = await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
        await answerSubledgers(store, a, 'yes');
        await done(store, a);
        const [card] = await subledgersOf(store, await createRun(store, [receivables([doc('FV-2', customer.document_number, 100)])]));
        expect([card.suggested, yesOf(card)]).toEqual(['no', undefined]);
        expect(card.details.message).toContain('ya corresponden a lo que cargaste antes');
      });

      it('N2: 143505 registrado con 120 y 143501 en el archivo con 120 → la ofrece sin elegirla, y el grupo queda en 120', async () => {
        const { store } = await ready();
        await mapTo(store, 'inventory.adjusted.inventory', '143505');
        await leaf(store, '143501');
        await stocked(store);
        const job = await createRun(store, [file([['143501', 120]])]);
        const asked = (await preview(store, job, { [DOUBLE]: 'discount' })).plan.pending!;
        expect(asked).toMatchObject({ column: 'account:143505', details: { group: '1435', in_group: '120.00' } });
        expect(asked.options.map((o) => o.value)).toEqual(['143501', 'not_in_file']);
        expect(asked.message).toContain('trae $120 en 143501, de la misma cuenta 1435');
        expect(await respond(store, job, { ...discount, [`${DOUBLE}:account:143505`]: '143501' })).toEqual([]);
        await execute(store, job);
        expect(await booked(store, '1435')).toBe(120);
      });

      it.each([[...people_, '130510'], [...owe, '220510']] as const)('N2 · %s: la subcuenta hermana se ofrece y el grupo queda una vez', async (...side) => {
        const [, , prefix, mapped, sign, other] = side;
        const { store, file: documents_ } = await owing(side as never);
        await leaf(store, other);
        await done(store, await createRun(store, [documents_()]));
        const job = await createRun(store, [file([['110505', 500], [other, 100 * sign]])]);
        const asked = (await preview(store, job, { [DOUBLE]: 'discount' })).plan.pending!;
        expect(asked.options.map((o) => o.value)).toEqual([other, 'not_in_file']);
        expect(await respond(store, job, { ...discount, [`${DOUBLE}:account:${mapped}`]: other })).toEqual([]);
        await execute(store, job);
        expect(await booked(store, prefix)).toBe(100 * sign);
      });

      it('N2: dice que no está y el archivo trae saldo en ese grupo → se muestra antes de cuadrar contra patrimonio', async () => {
        const { store } = await ready();
        await mapTo(store, 'inventory.adjusted.inventory', '143505');
        await leaf(store, '143501');
        await stocked(store);
        const job = await createRun(store, [file([['143501', 120]])]);
        const { plan } = await preview(store, job, { [DOUBLE]: 'discount', [`${DOUBLE}:account:143505`]: 'not_in_file' });
        expect(plan.cards.find((c) => c.kind === 'opening_plug')?.message).toMatch(/^Dijiste que 143505 no está en tu archivo, pero trae \$120 en 143501, de la misma cuenta 1435: .*Al no descontar 143505/);
      });

      it('N2: dice que ni el inventario ni su contrapartida están: cuadra, pero avisa antes de cargarlo dos veces', async () => {
        const { store } = await ready();
        await mapTo(store, 'inventory.adjusted.inventory', '143505');
        await leaf(store, '143501');
        await stocked(store);
        const [{ accounting_entry_lines }] = await entriesOf(store, { source_type: 'inventory.adjusted' });
        const others = accounting_entry_lines.map((l: any) => l.account.code).filter((code: string) => code !== '143505');
        const job = await createRun(store, [balance([dc('143501', 120), dc('220505', null, 120)])]);
        const absent = Object.fromEntries(['143505', ...others].map((code) => [`${DOUBLE}:account:${code}`, 'not_in_file']));
        expect(await respond(store, job, { ...discount, ...absent })).toEqual([`${DOUBLE}:absent`]);
        const { plan } = await preview(store, job, { [DOUBLE]: 'discount', ...absent });
        expect(plan.cards.map((c) => c.kind)).not.toContain('opening_plug');
        expect(plan.pending!.message).toContain('Dijiste que 143505 no está en tu archivo, pero trae $120 en 143501, de la misma cuenta 1435');
        await execute(store, job);
        expect(await booked(store, '1435')).toBe(120);
      });

      it('N3: corte al 31/12 y stock del 10/01 → la tarjeta dice desde qué fecha coinciden los reportes', async () => {
        const { store } = await ready();
        await stocked(store);
        const card = async () => (await preview(store, await createRun(store, [file([['143505', 120]])]))).cards.find((c) => c.kind === DOUBLE)!;
        // Its entry has the date of today, whichever it is.
        const stockOn = (day: string) => db().accounting_entries.updateMany({ where: { accounting_entity_id: store.entity, source_type: 'inventory.adjusted' }, data: { entry_date: new Date(day) } });
        await stockOn('2026-12-31');
        expect((await card()).message).not.toContain('coinciden con tu balance desde');
        await stockOn('2027-01-10');
        const later = await card();
        expect(later.message).toContain('tus reportes coinciden con tu balance desde el 10/01/2027');
        expect(later.details).toMatchObject({ matches_from: '2027-01-10' });
      });

      it.each(sides)('Q1 · %s: deshacer la cartera sin asiento se permite con permiso de tienda, no cambia los libros y avisa', async (...side) => {
        const [, , prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        await load(store, [file([['110505', 500], [account, 100 * sign]])]);
        const job = await createRun(store, [documents_()]);
        await answerSubledgers(store, job, 'yes');
        await done(store, job);
        const before = await entriesOf(store);
        const seen: any = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }));
        // Without reading entries it warns the same, only without the amount.
        expect(JSON.stringify(seen)).toContain('Tus saldos iniciales siguen trayendo esta cartera aunque la deshagas');
        expect(JSON.stringify(await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true }))).toContain('siguen trayendo esta cartera por $100');
        expect((seen.preview ?? seen).missing_permissions).toEqual([]);
        await undo(store, job);
        expect([await loaded(), await booked(store, prefix)]).toEqual([0, 100 * sign]);
        expect(await entriesOf(store)).toEqual(before);
      });

      // ── Cartera en varias partes contra los históricos (revisiones de u5-33) ──

      const other = (sheet: Sheet, document_number: string, amount: number): Sheet => ({ ...sheet, rows: [{ ...sheet.rows[0], document_number, balance: amount }] });
      const overlapOf = async (store: SpecStore, job: ImportApplyJobData, target_key: string): Promise<{ table_id: bigint; card: any }[]> => {
        const out: { table_id: bigint; card: any }[] = [];
        for (const table of await db().import_tables.findMany({ where: { run_id: job.run_id, target_key }, orderBy: { id: 'asc' } })) {
          const cards: any[] = await inStore(store, () => (registry.require(target_key as any) as any).decisionCards({ table_id: String(table.id), decisions: {}, pass: new Map() }));
          out.push({ table_id: table.id, card: cards.find((c) => c.kind === OVERLAP) });
        }
        return out;
      };
      const saySo = async (store: SpecStore, job: ImportApplyJobData, target_key: string) => {
        const asked = await overlapOf(store, job, target_key);
        for (const { table_id, card } of asked) await answer({ id: job.run_id, ...store }, table_id, OVERLAP, included(card), card.details);
        await done(store, job);
        return asked.map(({ card }) => card);
      };

      it.each(sides)('%s: históricos con 100, cartera A de 100 con «Sí» y luego B de 100 → B no dice «Coinciden» ni recomienda «Sí»', async (...side) => {
        const [, target_key, prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        await loadPast(store, past(account, 100));
        await saySo(store, await createRun(store, [documents_()]), target_key);
        const b = await createRun(store, [other(documents_(), 'B-1', 100)]);
        const [{ table_id, card }] = await overlapOf(store, b, target_key);
        expect(JSON.stringify(card)).not.toMatch(/Coinciden|Recomendada|included:/);
        expect(card.message).toContain('de los que $100 ya son de la cartera que cargaste antes');
        // With its own entry the books have the two, as Cartera does.
        await answer({ id: b.run_id, ...store }, table_id, OVERLAP, posted(card), card.details);
        await done(store, b);
        expect([await booked(store, prefix), await loaded()]).toEqual([200 * sign, 2]);
      });

      it.each(sides)('%s: cartera partida en 60 y 40, en dos importaciones → ninguna dice que sobra y la segunda coincide', async (...side) => {
        const [, target_key, prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        await loadPast(store, past(account, 100));
        const [first_] = await saySo(store, await createRun(store, [other(documents_(), 'A-1', 60)]), target_key);
        const [second] = await saySo(store, await createRun(store, [other(documents_(), 'B-1', 40)]), target_key);
        expect(JSON.stringify([first_, second])).not.toMatch(/de más|sobra/);
        expect(first_.options[0].description).toContain('quedan $40 sin documentos');
        expect(second.options[0]).toMatchObject({ value: 'included:40.00:40.00', description: expect.stringContaining('Coinciden') });
        expect([await booked(store, prefix), await loaded()]).toEqual([100 * sign, 2]);
      });

      it.each(sides)('%s: dos hojas de la misma importación: 60 y 40 coinciden entre las dos; 100 y 100 no', async (...side) => {
        const [, target_key, prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        await loadPast(store, past(account, 100));
        const twice = await overlapOf(store, await createRun(store, [other(documents_(), 'A-1', 100), other(documents_(), 'B-1', 100)]), target_key);
        for (const { card } of twice) {
          expect(JSON.stringify(card)).not.toMatch(/Coinciden|Recomendada/);
          expect(card.options[0].value).toBe('included:100.00:200.00');
        }
        const split = await saySo(store, await createRun(store, [other(documents_(), 'A-2', 60), other(documents_(), 'B-2', 40)]), target_key);
        for (const card of split) expect(card.options[0]).toMatchObject({ value: 'included:100.00:100.00', description: expect.stringContaining('Coinciden en total entre todas las hojas') });
        expect([await booked(store, prefix), await loaded()]).toEqual([100 * sign, 2]);
      });

      // ── Lo que cambió entre Revisar y Cargar (revisión 1 de u5-39) ──

      /** A sheet with the initial stock of new products of the store, in its warehouse. */
      async function stockRun(store: SpecStore, items: { quantity: number; unit_cost: number }[], before: Sheet[] = []): Promise<{ job: ImportApplyJobData; units: () => Promise<number> }> {
        const { sku, product, created } = await stockable(store);
        // Always the same warehouse: with two, the load would ask which one.
        const { id: warehouse } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id }, orderBy: { id: 'asc' } });
        await db().inventory_locations.deleteMany({ where: { store_id: store.store_id, id: { not: warehouse } } });
        const products = [{ id: product.id as number, sku }];
        for (let n = 1; n < items.length; n += 1) {
          const code = `${sku}-${n}`;
          const { id } = await db().products.create({ data: { store_id: store.store_id, name: `Café ${n}`, slug: code.toLowerCase(), sku: code, base_price: 10, state: 'active', track_inventory: true } });
          products.push({ id, sku: code });
        }
        const job = await createRun(store, [...before, stock(items.map((item, n) => ({ sku: products[n].sku, ...item })))]);
        await created(job);
        const { id: table_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: 'inventory_adjustments' } });
        await db().import_run_items.createMany({
          data: products.slice(1).map(({ id }) => ({ run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, table_id, entity: 'products', entity_id: id, action: 'created' })),
        });
        ownersOf.set(job.run_id, new Map(products.map((p) => [textKey(p.sku)!, { sku: p.sku, name: 'Café', tracks: true, cost: 0, product_cost: 0, variant_skus: null }])));
        jest.spyOn(ImportRunStockPreview.prototype, 'read').mockImplementation(async (_store, run_id) => ({ owners: ownersOf.get(run_id) ?? new Map(), column: [] }));
        const units = async () =>
          (await db().stock_levels.findMany({ where: { product_id: { in: products.map((p) => p.id) } } })).reduce((sum: number, l: any) => sum + Number(l.quantity_on_hand), 0);
        return { job, units };
      }
      /** What «Revisar» knows of the products of each import: here they are already in the store, so there is no sheet of Products to read. */
      const ownersOf = new Map<number, RunStockCatalog['owners']>();
      const failedOf = async (job: { run_id: number }) => (await errorsOf(job)).filter((e) => e.severity !== 'warning');
      const holding = (amount: number) => file([['143505', amount]]);

      it('inventario · «Sí» y el balance se deshace antes de cargar: no entra ninguna existencia ni ningún asiento', async () => {
        const { store } = await ready();
        const books = await load(store, [holding(60)]);
        const { job, units } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }]);
        await answerSubledgers(store, job, 'yes');
        await undo(store, books);
        const before = await entriesOf(store);
        postStockEntries();
        await execute(store, job);
        expect(await failedOf(job)).toEqual([expect.objectContaining({ code: 'opening_unanswered', message: expect.stringContaining('ya no están en tu contabilidad') })]);
        expect([await units(), await entriesOf(store)]).toEqual([0, before]);
      });

      // ── u5-61 · lo que Perla pide antes de encender los asientos ──

      const sheetOf = (job: { run_id: number }, target_key: string) => db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key } });
      const READ = 'store:accounting:journal_entries:read';
      const ORG_READ = 'organization:accounting:journal_entries:read';
      const LOAD_STOCK = 'store:inventory:adjustments:create';

      it('u5-61 · inventario · «Sí» y el balance de la importación falló: no entra y dice cómo seguir; corregido el balance, al reintentar sí', async () => {
        const { store } = await ready();
        const { job, units } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }], [holding(60)]);
        await answerSubledgers(store, job, 'yes');
        await db().import_tables.update({ where: { id: (await sheetOf(job, 'opening_balances')).id }, data: { status: 'failed' } });
        postStockEntries();
        await execute(store, job);
        const [error, ...others] = await failedOf(job);
        expect([error.code, others]).toEqual(['IMPORT_ROW_INVALID', []]);
        expect(error.message).toMatch(/no hay ningún balance publicado.*Corrige el balance y usa «Corregir ahora» para cargar las dos hojas, o responde «No»/);
        expect([await units(), await entriesOf(store)]).toEqual([0, []]);

        const { data } = await db().import_staging_rows.findFirstOrThrow({ where: { run_id: job.run_id, table_id: (await sheetOf(job, 'inventory_adjustments')).id } });
        const child = await createRun(store, [holding(60), stock([data])]);
        await db().import_runs.update({ where: { id: child.run_id }, data: { parent_run_id: job.run_id } });
        ownersOf.set(child.run_id, ownersOf.get(job.run_id)!);
        expect((await answerSubledgers(store, child, 'yes')).map((c) => c.suggested)).toEqual(['yes:60.00:60.00']);
        await done(store, child);
        expect([await units(), await booked(store, '1435'), (await entriesOf(store)).map((e) => e.source_type)]).toEqual([6, 60, ['import_opening']]);

        // What already has its stock is not loaded again, whoever retries it.
        const again = await createRun(store, [stock([data])]);
        await db().import_runs.update({ where: { id: again.run_id }, data: { parent_run_id: child.run_id } });
        await execute(store, again);
        expect([await units(), await booked(store, '1435')]).toEqual([6, 60]);
      });

      it.each([['en la primera carga', false], ['al reintentar con «Sí» lo que se cargó con «No»', true]] as const)('u5-61 · inventario · «Sí» y el balance falla en la misma carga, %s: el inventario va después y no entra', async (_name, retried) => {
        const { store } = await ready();
        const { job, units } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }], [holding(60)]);
        await answerSubledgers(store, job, 'yes');
        // «Corregir ahora» copies the order of the original, where the stock went first.
        if (retried) for (const [target_key, apply_order] of [['inventory_adjustments', 1], ['opening_balances', 2]] as const) await db().import_tables.update({ where: { id: (await sheetOf(job, target_key)).id }, data: { apply_order } });
        // The month closes between «Revisar» and the load.
        await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity }, data: { status: 'closed' } });
        postStockEntries();
        await execute(store, job);
        expect((await sheetOf(job, 'opening_balances')).status).toBe('failed');
        expect((await failedOf(job)).map((e) => e.message)).toContainEqual(expect.stringMatching(/no hay ningún balance publicado.*«Corregir ahora»/));
        expect([await units(), await entriesOf(store)]).toEqual([0, []]);
      });

      it('u5-61 · inventario · el balance va primero solo con «Sí»', async () => {
        const { store } = await ready();
        const orderOf = async (say: 'yes' | 'no') => {
          const { job } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }], [holding(60)]);
          await answerSubledgers(store, job, say);
          await inStore(store, async () => runner.plan(db(), await new ImportApplyRepository().loadRun(db(), store.store_id, job.run_id) as any, 'all'));
          return (await db().import_tables.findMany({ where: { run_id: job.run_id }, orderBy: { apply_order: 'asc' } })).map((t: any) => t.target_key);
        };
        expect(await orderOf('yes')).toEqual(['opening_balances', 'inventory_adjustments']);
        expect(await orderOf('no')).toEqual(['inventory_adjustments', 'opening_balances']);
      });

      // ── u5-61 · «Corregir ahora» de verdad: sin simular lo que «Revisar» sabe de los productos ──

      /** The button of the result: the child with the rows that failed, read again as its route does. */
      async function fixNow(store: SpecStore, job: ImportApplyJobData): Promise<ImportApplyJobData> {
        const none = {} as any;
        const control = new ImportRunControlService(none, new PrismaImportApplyTransactions(prisma), new ImportApplyRepository(), none, none, none, { log: async () => undefined } as any, none, none, none);
        const extra = { is_super_admin: true };
        await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'partial' } });
        const { public_id } = await inStore(store, () => control.retryErrors(job.public_id), extra);
        await inStore(store, () => stagingServices().staging.reviewRetried(public_id), extra);
        const { id: run_id } = await db().import_runs.findUniqueOrThrow({ where: { public_id } });
        return { ...job, public_id, run_id };
      }
      /** «Cargar» on it, as `createRun` leaves the others. */
      const confirmed = async (job: ImportApplyJobData): Promise<ImportApplyJobData> => {
        const { revision } = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
        await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB, confirmed_revision: revision, confirmed_at: new Date() } });
        return job;
      };
      /** An import that created its products (their sheet loaded well) and whose sheets are `sheets_`, all read by the real preview. */
      async function createdWith(store: SpecStore, sheets_: (sku: string) => Sheet[]) {
        const { sku, product, created } = await stockable(store);
        const job = await createRun(store, sheets_(sku));
        await created(job);
        for (const { id, target_key } of await db().import_tables.findMany({ where: { run_id: job.run_id } })) {
          await asAnalyzed(id);
          // The date the person chose goes with the retry; the header of the file does not.
          if (target_key !== 'opening_balances') continue;
          await db().import_tables.update({ where: { id }, data: { document_header: Prisma.DbNull } });
          await answer({ id: job.run_id, ...store }, id, 'period', '2026-12-31');
        }
        const units = async () => (await db().stock_levels.findMany({ where: { product_id: product.id }, orderBy: { id: 'asc' } })).map((l: any) => Number(l.quantity_on_hand));
        return { sku, product, job, units };
      }
      /** The rows of a sheet that the load left with an error. */
      const failSheet = async (job: { run_id: number }, target_key: string, code = 'IMPORT_ROW_INVALID') => {
        const { id } = await sheetOf(job, target_key);
        await db().import_tables.update({ where: { id }, data: { status: 'failed' } });
        await db().import_staging_rows.updateMany({ where: { table_id: id }, data: { status: 'error', errors: [{ code, message: 'No cargó', severity: 'error', stage: 'apply' }] } });
      };
      const cardsOf = async (job: { run_id: number }): Promise<any[]> =>
        db().import_decisions.findMany({ where: { run_id: job.run_id, kind: D17, status: { in: ['open', 'resolved'] } }, orderBy: { id: 'asc' } });
      const announced = (store: SpecStore, job: { run_id: number }) =>
        inStore(store, async () => {
          const check = new ImportStockEntryCheck(prisma, registry, module.get(AccountMappingService), module.get(FiscalScopeService), { isSubflowEnabled: async () => true } as never);
          return check.preview((await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })) as any);
        });

      it('u5-61 · «Corregir ahora» tras fallar el balance: la tarjeta compara $60 con $60 y el «Sí» entra sin asiento propio', async () => {
        const { store } = await ready();
        const { job, units } = await createdWith(store, (sku) => [holding(60), stock([{ sku, quantity: 6, unit_cost: 10 }])]);
        await failSheet(job, 'opening_balances');
        await failSheet(job, 'inventory_adjustments');
        const child = await fixNow(store, job);
        const [card, ...others] = await cardsOf(child);
        expect(others).toEqual([]);
        expect(card.suggested).toMatchObject({ value: 'yes:60.00:60.00', details: { books: [{ balance: '60.00', coming: '60.00', difference: '0.00' }] } });
        expect(JSON.stringify(card.options)).toContain('Coinciden en total');
        expect(JSON.stringify([card.options, card.suggested])).not.toMatch(/\$0\b/);

        postStockEntries();
        await answerSubledgers(store, child, 'yes');
        await done(store, await confirmed(child));
        expect([await units(), await booked(store, '1435'), (await entriesOf(store)).map((e) => e.source_type)]).toEqual([[6], 60, ['import_opening']]);
      });

      it('u5-61 · «Corregir ahora» y «No»: el resumen anuncia su asiento y revisa las cuentas antes de cargar', async () => {
        const { store } = await ready();
        const { job, units } = await createdWith(store, (sku) => [file([['110505', 500]]), stock([{ sku, quantity: 6, unit_cost: 10 }])]);
        await failSheet(job, 'opening_balances');
        await failSheet(job, 'inventory_adjustments');
        const child = await fixNow(store, job);
        await answerSubledgers(store, child, 'no');
        expect(await announced(store, child)).toMatchObject({ applies: true, entries_count: 1, total: '60.00', block: null });
        postStockEntries();
        await done(store, await confirmed(child));
        expect([await units(), await booked(store, '1435')]).toEqual([[6], 60]);
      });

      it('u5-61 · «Corregir ahora» sin ningún balance: también anuncia el asiento, y una cuenta que no sirve lo frena', async () => {
        const { store } = await ready();
        const { job } = await createdWith(store, (sku) => [stock([{ sku, quantity: 6, unit_cost: 10 }])]);
        await failSheet(job, 'inventory_adjustments', 'record_busy');
        const child = await fixNow(store, job);
        expect([await cardsOf(child), await announced(store, child)]).toEqual([[], expect.objectContaining({ applies: true, entries_count: 1, total: '60.00', block: null })]);
        // The merchant sends the inventory to an account of income: it does not mean it.
        const income = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, account_type: 'revenue', accepts_entries: true, is_active: true } });
        const mapping_key = canonicalMappingKey('inventory.adjusted.inventory');
        await db().accounting_account_mappings.deleteMany({ where: { organization_id: store.organization_id, store_id: store.store_id, mapping_key } });
        await db().accounting_account_mappings.create({
          data: { organization_id: store.organization_id, store_id: store.store_id, accounting_entity_id: store.entity, mapping_key, account_id: income.id, origin: 'user' },
        });
        expect((await announced(store, child))?.block).not.toBeNull();
      });

      it('u5-61 · «Sí» y el balance se deshizo: el error manda a «Corregir ahora», y sin balance entra con su asiento', async () => {
        const { store } = await ready();
        const books = await load(store, [holding(60)]);
        const { job, units } = await createdWith(store, (sku) => [stock([{ sku, quantity: 6, unit_cost: 10 }])]);
        await answerSubledgers(store, job, 'yes');
        await undo(store, books);
        postStockEntries();
        await execute(store, job);
        const [error] = await failedOf(job);
        expect(error).toMatchObject({ code: 'opening_unanswered', message: expect.stringMatching(/ya no están en tu contabilidad\. Vuelve a cargar tu balance y usa «Corregir ahora».*sin balance, «Corregir ahora» lo carga con su asiento$/) });

        const child = await fixNow(store, job);
        expect(await cardsOf(child)).toEqual([]);
        expect((await db().import_staging_rows.findMany({ where: { run_id: child.run_id } })).map((r: any) => r.status)).toEqual(['valid']);
        expect(await announced(store, child)).toMatchObject({ entries_count: 1, total: '60.00' });
        await done(store, await confirmed(child));
        expect([await units(), (await entriesOf(store, { source_type: 'inventory.adjusted' })).length]).toEqual([[6], 1]);
      });

      it('u5-61 · «Corregir ahora» con una bodega que ya entró y otra que falló: carga y anuncia solo la que falta', async () => {
        const { store } = await ready();
        const { sku, job, units } = await createdWith(store, (code) => [stock([{ sku: code, quantity: 6, unit_cost: 10, location: 'Bodega' }])]);
        const [other] = await warehouses(store, 1);
        postStockEntries();
        await done(store, job);
        expect(await units()).toEqual([6]);
        const { table_id, id: _id, ...first } = await db().import_staging_rows.findFirstOrThrow({ where: { run_id: job.run_id } });
        const data = { sku, quantity: 4, unit_cost: 10, location: other };
        await db().import_staging_rows.create({
          data: { ...first, table_id, row_ref: `${first.row_ref}-2`, row_number: 2, data, raw: { cells: Object.keys(first.data as object).map((f) => String((data as any)[f])) }, status: 'error', errors: [{ code: 'record_busy', message: 'Otra operación', severity: 'error' }] } as any,
        });
        const child = await fixNow(store, job);
        expect(await announced(store, child)).toMatchObject({ entries_count: 1, total: '40.00' });
        await done(store, await confirmed(child));
        expect([await units(), await booked(store, '1435')]).toEqual([[6, 4], 100]);
        // Retried whole, what is already in its warehouse does not come in twice.
        const again = await createRun(store, [stock([{ sku, quantity: 6, unit_cost: 10, location: 'Bodega' }, data])]);
        await db().import_runs.update({ where: { id: again.run_id }, data: { parent_run_id: child.run_id } });
        await execute(store, again);
        expect([await units(), await booked(store, '1435')]).toEqual([[6, 4], 100]);
      });

      it('u5-61 · lo que el reintento sabe de lo que creó la importación anterior: variantes, costo de la tienda, y nada de lo que otro movió', async () => {
        const { store } = await ready();
        const { sku, product, job } = await createdWith(store, (code) => [stock([{ sku: code, quantity: 1, unit_cost: 10 }])]);
        await db().products.update({ where: { id: product.id }, data: { cost_price: 7 } });
        const { id: variant } = await db().product_variants.create({ data: { product_id: product.id, sku: `${sku}-M`, name: 'M', cost_price: 9 } });
        const { table_id } = await sheetOf(job, 'inventory_adjustments').then((t: any) => ({ table_id: t.id }));
        await db().import_run_items.create({ data: { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, table_id, entity: 'product_variants', entity_id: variant, action: 'created' } });
        const child = await createRun(store, [stock([{ sku: ` ${sku.toLowerCase()} `, quantity: 1 }, { sku: `${sku}-M`, quantity: 1 }])]);
        const read = async (of: { run_id: number }) => (await inStore(store, () => new ImportRunStockPreview(prisma, registry).read(store.store_id, of.run_id))).owners;
        // Another import, without the link, knows nothing of it.
        expect((await read(child)).size).toBe(0);
        await db().import_runs.update({ where: { id: child.run_id }, data: { parent_run_id: job.run_id } });
        expect([...(await read(child)).values()]).toEqual([
          { sku, name: 'Café', tracks: true, cost: 7, product_cost: 0, variant_skus: [`${sku}-M`] },
          { sku: `${sku}-M`, product_sku: sku, name: 'M', tracks: true, cost: 9, product_cost: 7, variant_skus: null },
        ]);
        const { id: location_id } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
        await db().stock_levels.create({ data: { product_id: product.id, product_variant_id: variant, location_id, quantity_on_hand: 3, quantity_available: 3, quantity_reserved: 0 } });
        expect((await read(child)).size).toBe(0);
      });

      /** An import whose balance failed, so none of its stock came in, and its retry with `sheets_`. */
      async function retryOf(store: SpecStore, sheets_: (sku: string) => Sheet[], amount: number, variants: string[] = []) {
        const { sku, product, created } = await stockable(store);
        const job = await createRun(store, [stock([{ sku, quantity: 1, unit_cost: 10 }])]);
        await created(job);
        for (const variant of variants) {
          const { id } = await db().product_variants.create({ data: { product_id: product.id, sku: variant, name: variant } });
          const { table_id } = await db().import_run_items.findFirstOrThrow({ where: { run_id: job.run_id } });
          await db().import_run_items.create({ data: { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, table_id, entity: 'product_variants', entity_id: id, action: 'created' } });
        }
        await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'partial' } });
        const child = await createRun(store, [holding(amount), ...sheets_(sku)]);
        await db().import_runs.update({ where: { id: child.run_id }, data: { parent_run_id: job.run_id } });
        ownersOf.set(child.run_id, new Map((variants.length ? variants : [sku]).map((own) => [textKey(own)!, { sku: own, name: 'Café', tracks: true, cost: 0, product_cost: 0, variant_skus: null }])));
        jest.spyOn(ImportRunStockPreview.prototype, 'read').mockImplementation(async (_store, run_id) => ({ owners: ownersOf.get(run_id) ?? new Map(), column: [] }));
        const levels = async () => (await db().stock_levels.findMany({ where: { product_id: product.id }, orderBy: { id: 'asc' } })).map((l: any) => Number(l.quantity_on_hand));
        return { sku, product, child, levels };
      }
      const warehouses = async (store: SpecStore, n: number): Promise<string[]> => {
        const names = Array.from({ length: n }, (_, i) => `Local ${i + 1}`);
        for (const name of names) await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name, code: `L-${tag}-${++sequence}`, type: 'store', is_active: true } });
        return names;
      };

      it('u5-61 · reintento · un producto en dos bodegas, cada una en su hoja: entran las dos, con el total del balance', async () => {
        const { store } = await ready();
        const [north, south] = await warehouses(store, 2);
        const { child, levels } = await retryOf(store, (sku) => [north, south].map((location) => stock([{ sku, quantity: 6, unit_cost: 10, location }])), 120);
        await answerSubledgers(store, child, 'yes');
        await done(store, child);
        expect([await levels(), await booked(store, '1435')]).toEqual([[6, 6], 120]);
      });

      it('u5-61 · reintento · un producto en 120 bodegas de una sola hoja, en dos páginas: entran todas', async () => {
        const { store } = await ready();
        const names = await warehouses(store, 120);
        const { child, levels } = await retryOf(store, (sku) => [stock(names.map((location) => ({ sku, quantity: 1, unit_cost: 10, location })))], 1_200);
        await answerSubledgers(store, child, 'yes');
        await done(store, child);
        expect((await levels()).filter((n: number) => n === 1)).toHaveLength(120);
      });

      it('u5-61 · reintento · dos variantes del mismo producto, cada una en su hoja: entran las dos', async () => {
        const { store } = await ready();
        const [north] = await warehouses(store, 1);
        const skus = ['S', 'M'].map((size) => `T-${tag}-${++sequence}-${size}`);
        const { child, levels } = await retryOf(store, () => skus.map((sku) => stock([{ sku, quantity: 6, unit_cost: 10, location: north }])), 120, skus);
        await answerSubledgers(store, child, 'yes');
        await done(store, child);
        expect((await levels()).filter((n: number) => n > 0)).toEqual([6, 6]);
      });

      it.each([['con movimiento', true], ['sin movimiento', false]] as const)('u5-61 · reintento · lo que otro ya movió (%s) sigue sin tocarse, aunque el reintento cargue otra bodega', async (_name, moved) => {
        const { store } = await ready();
        const [north, south] = await warehouses(store, 2);
        const { product, child, levels } = await retryOf(store, (sku) => [stock([{ sku, quantity: 6, unit_cost: 10, location: north }])], 60);
        const { id: location_id } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id, name: south } });
        await db().stock_levels.create({ data: { product_id: product.id, location_id, quantity_on_hand: 3, quantity_available: 3 } });
        if (moved) await db().inventory_movements.create({ data: { organization_id: store.organization_id, product_id: product.id, to_location_id: location_id, quantity: 3, movement_type: 'adjustment' } });
        await answerSubledgers(store, child, 'yes');
        await execute(store, child);
        expect(await levels()).toEqual([3]);
      });

      it('u5-61 · inventario · el balance falló y dijo que no: entra con su asiento', async () => {
        const { store } = await ready();
        const { job, units } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }], [holding(60)]);
        await answerSubledgers(store, job, 'no');
        await db().import_tables.update({ where: { id: (await sheetOf(job, 'opening_balances')).id }, data: { status: 'failed' } });
        postStockEntries();
        await execute(store, job);
        expect([await failedOf(job), await units(), await booked(store, '1435')]).toEqual([[], 6, 60]);
      });

      it('u5-61 · inventario · «Sí» con un balance vivo en los libros: entra sin asiento', async () => {
        const { store } = await ready();
        await load(store, [holding(60)]);
        const { job, units } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }]);
        await answerSubledgers(store, job, 'yes');
        postStockEntries();
        await done(store, job);
        expect([await units(), await booked(store, '1435')]).toEqual([6, 60]);
      });

      it('u5-61 · inventario · el balance cargó sin publicar nada: «Sí» tampoco entra', async () => {
        const { store } = await ready();
        const { job, units } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }], [holding(60)]);
        await answerSubledgers(store, job, 'yes');
        await db().import_tables.update({ where: { id: (await sheetOf(job, 'opening_balances')).id }, data: { status: 'applied' } });
        postStockEntries();
        await execute(store, job);
        expect([(await failedOf(job)).map((e) => e.code), await units()]).toEqual([['opening_unanswered'], 0]);
      });

      /** The card as `permissions` see it, by the service of its route. */
      const cardFor = async (store: SpecStore, job: { run_id: number }, permissions: string[]) => {
        const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
        const { decisions } = await inStore(store, () => stagingServices().view.decisionsOf(run), { permissions });
        return decisions.find((d) => d.kind === D17 && d.status !== 'obsolete')!;
      };
      const saying = async (store: SpecStore, job: ImportApplyJobData, value: string, permissions: string[], as: Partial<RequestContext> = {}) => {
        const { revision } = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
        const { id } = await db().import_decisions.findFirstOrThrow({ where: { run_id: job.run_id, kind: D17, status: { in: ['open', 'resolved'] } } });
        return inStore(store, () => stagingServices().staging.decide(job.public_id, id, { revision, value, typed_confirmation: 'CARGAR' }), { permissions, ...as });
      };

      it('u5-61 · tarjeta sin permiso de ver los asientos: ni montos ni «Sí»; con él, los montos y «Coinciden en total»', async () => {
        const { store } = await ready();
        await load(store, [holding(100)]);
        const [equal, other] = [await stockRun(store, [{ quantity: 10, unit_cost: 10 }]), await stockRun(store, [{ quantity: 4, unit_cost: 10 }])];
        for (const { job } of [equal, other]) await reviewAgain(store, job, 'inventory_adjustments');
        const full = await cardFor(store, equal.job, [READ]);
        expect(full.options.map((o) => o.value)).toEqual(['yes:100.00:100.00', 'no']);
        expect([full.details!.message, full.options[0].description]).toEqual([expect.stringMatching(/\$100 .*Coinciden en total\./), expect.stringContaining('Coinciden en total')]);
        expect(full.details).not.toHaveProperty('general');
        for (const { job } of [equal, other]) {
          const blind = await cardFor(store, job, []);
          expect(JSON.stringify(blind)).not.toMatch(/\$|yes:|\d+[.,]\d\d/);
          expect(blind).toMatchObject({ options: [{ value: 'no' }], suggested: null, requires_typed_confirmation: false, details: { message: expect.stringContaining('Lo tiene que responder quien pueda ver los asientos de tu contabilidad') } });
          expect((blind.details!.message as string).includes('no coincide')).toBe(job === other.job);
        }
        // The value is not a secret to guess: without the permission nobody says «Sí».
        for (const guess of ['yes:100.00:100.00', 'yes:90.00:100.00']) await expect(saying(store, equal.job, guess, [])).rejects.toMatchObject({ message: expect.stringContaining('No tienes permiso para ver los asientos') });
        await saying(store, equal.job, 'yes:100.00:100.00', [READ]);
        expect(await cardFor(store, equal.job, [READ])).toMatchObject({ status: 'resolved', chosen: 'yes:100.00:100.00' });
        const told = await cardFor(store, equal.job, []);
        expect(told).toMatchObject({ status: 'resolved', chosen: null, details: { message: expect.stringContaining('Ya se respondió que sí los incluyen') } });
        expect(JSON.stringify(told)).not.toMatch(/\$|yes:/);
        // Nor changes for a blind «No» the «Sí» of who saw the figures.
        await expect(saying(store, equal.job, 'no', [])).rejects.toMatchObject({ message: expect.stringContaining('no puedes cambiar esa respuesta') });
        expect(await cardFor(store, equal.job, [READ])).toMatchObject({ status: 'resolved', chosen: 'yes:100.00:100.00' });
        await saying(store, equal.job, 'no', [READ]);
        await saying(store, other.job, 'no', []);
        expect(await cardFor(store, other.job, [])).toMatchObject({ status: 'resolved', chosen: 'no' });
      });

      it('u5-61 · dos personas: quien ve los libros no puede responder la importación de otra, y la tarjeta dice la salida que sí existe', async () => {
        const { store } = await ready();
        await load(store, [holding(100)]);
        const { job } = await stockRun(store, [{ quantity: 10, unit_cost: 10 }]);
        await reviewAgain(store, job, 'inventory_adjustments');
        const slug = `cont-${tag}-${++sequence}`;
        const { id: accountant } = await db().users.create({ data: { organization_id: store.organization_id, username: slug, email: `${slug}@harness.test`, first_name: 'Contador', last_name: 'B', password: 'not-a-real-hash' } });
        // §11.1: only the author answers.
        await expect(saying(store, job, 'yes:100.00:100.00', [READ, 'store:imports:read'], { user_id: accountant })).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_AUTHOR_ONLY' });
        const way_out = 'pide ese permiso al administrador, o pide a quien lo tenga que haga esta importación';
        expect((await cardFor(store, job, [])).details!.message).toContain(way_out);
        await expect(saying(store, job, 'yes:100.00:100.00', [])).rejects.toMatchObject({ message: expect.stringContaining(way_out) });
        // With the permission, the author answers.
        await saying(store, job, 'yes:100.00:100.00', [READ]);
        expect(await cardFor(store, job, [READ])).toMatchObject({ status: 'resolved', chosen: 'yes:100.00:100.00' });
      });

      it('u5-61 · contabilidad compartida: con permiso solo en la tienda no se ven los libros de las otras', async () => {
        const { store } = await ready();
        await load(store, [holding(100)]);
        const { job } = await stockRun(store, [{ quantity: 10, unit_cost: 10 }]);
        await reviewAgain(store, job, 'inventory_adjustments');
        const scope = module.get(FiscalScopeService);
        jest.spyOn(scope, 'getFiscalScope').mockResolvedValue('ORGANIZATION');
        expect(JSON.stringify(await cardFor(store, job, [READ]))).not.toMatch(/\$|yes:/);
        await expect(saying(store, job, 'yes:100.00:100.00', [READ])).rejects.toMatchObject({ message: expect.stringContaining('No tienes permiso') });
        expect(JSON.stringify(await cardFor(store, job, [READ, ORG_READ]))).toContain('yes:100.00:100.00');
      });

      it.each([['sin', [], false], ['con', [READ], true]] as const)('u5-61 · errores al cargar %s permiso de ver los asientos', async (_name, extra, sees) => {
        const { store, customer } = await ready();
        await load(store, [file([['143505', 60], ['130505', 60]])]);
        const late = await stockRun(store, [{ quantity: 6, unit_cost: 10 }]);
        const owed_ = await createRun(store, [receivables([doc('FV-1', customer.document_number, 60)])]);
        for (const job of [late.job, owed_]) await answerSubledgers(store, job, 'yes');
        const before = [await stockRun(store, [{ quantity: 2, unit_cost: 10 }]), { job: await createRun(store, [receivables([doc('FV-2', customer.document_number, 20)])]) }];
        postStockEntries();
        for (const { job } of before) {
          await answerSubledgers(store, job, 'yes');
          await done(store, job);
        }
        for (const job of [late.job, owed_]) {
          await execute(store, job, [...PERMISSIONS, LOAD_STOCK, ...extra]);
          const [{ message }] = await failedOf(job);
          expect(message).toMatch(sees ? /ahora traen \$40 para (él|ella) y no los \$60 que revisaste/ : /no coincide con lo que revisaste.*Lo tiene que responder quien pueda ver los asientos/);
          expect(message.includes('$')).toBe(sees);
          // Whoever opens the import later sees it with their own permission.
          const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
          const { id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
          const page = await inStore(store, () => stagingServices().view.rowsPage(run, id, { action: undefined } as any), { permissions: [] });
          expect(JSON.stringify(page.rows.map((r: any) => r.issues ?? r.errors))).not.toContain('$');
        }
      });

      /** «Revisar» goes through a sheet again, with the services of its routes: the open questions about the balance. */
      async function reviewAgain(store: SpecStore, job: { run_id: number }, target_key: string): Promise<any[]> {
        const { access, decisions, validation } = stagingServices();
        await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'ready' } });
        const { id: table_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key } });
        await db().import_tables.update({ where: { id: table_id }, data: { status: 'ready' } });
        await asAnalyzed(table_id);
        await inStore(store, async () => {
          await validation.revalidateTable(await access.reload({ id: job.run_id } as any), table_id);
          await decisions.settle(await access.reload({ id: job.run_id } as any));
        }, { is_super_admin: true });
        return db().import_decisions.findMany({ where: { run_id: job.run_id, kind: D17, status: 'open' } });
      }

      it('inventario · dos importaciones de 100 con «Sí» contra un balance de 100: la segunda se frena', async () => {
        const { store } = await ready();
        await load(store, [holding(100)]);
        const [a, b] = [await stockRun(store, [{ quantity: 10, unit_cost: 10 }]), await stockRun(store, [{ quantity: 10, unit_cost: 10 }])];
        for (const { job } of [a, b]) {
          const [card] = await answerSubledgers(store, job, 'yes');
          expect(card).toMatchObject({ suggested: 'yes:100.00:100.00', details: { message: expect.stringContaining('Coinciden'), books: [{ balance: '100.00', used: '0.00', coming: '100.00' }] } });
        }
        postStockEntries();
        await done(store, a.job);
        await execute(store, b.job);
        expect(await failedOf(b.job)).toEqual([expect.objectContaining({ code: 'opening_unanswered', message: expect.stringContaining('ya no les queda saldo de inventario') })]);
        expect([await a.units(), await b.units(), await booked(store, '1435')]).toEqual([10, 0, 100]);
        // Reviewed again by the services of its routes, it is asked again and «Sí» is no longer there.
        const open = await reviewAgain(store, b.job, 'inventory_adjustments');
        expect(open.map((d: any) => d.options.map((o: any) => o.value))).toEqual([['no']]);
        expect((await db().import_runs.findUniqueOrThrow({ where: { id: b.job.run_id } })).status).not.toBe('ready');
      });

      it('inventario · dos cargas con «Sí» y costos con centavos contra el mismo balance: la segunda coincide y entra', async () => {
        const { store } = await ready();
        await load(store, [holding(100)]);
        postStockEntries();
        // 3 × 1,10 is 3.3000000000000003 in the stock writer.
        const a = await stockRun(store, [{ quantity: 3, unit_cost: 1.1 }]);
        expect((await answerSubledgers(store, a.job, 'yes'))[0].details.books[0]).toMatchObject({ coming: '3.30', difference: '-96.70' });
        await done(store, a.job);
        const b = await stockRun(store, [{ quantity: 1, unit_cost: 96.7 }]);
        const [card] = await answerSubledgers(store, b.job, 'yes');
        expect(card).toMatchObject({ suggested: 'yes:96.70:96.70', details: { message: expect.stringContaining('Coinciden') } });
        await done(store, b.job);
        expect([await a.units(), await b.units(), await booked(store, '1435')]).toEqual([3, 1, 100]);
      });

      // ── Dos saldos iniciales que se quedan juntos (revisión 2 de u5-39) ──

      const two = async (store: SpecStore, own: [string, number][], inBooks: [string, number][], sheet: Sheet) => {
        await manual(store, [...inBooks, ['370505', -inBooks.reduce((sum, [, n]) => sum + n, 0)] as [string, number]].map(([code, n]) => [code, Math.max(n, 0), Math.max(-n, 0)]), { source_type: 'manual_opening' });
        return createRun(store, [file(own), sheet]);
      };
      it.each(sides)('%s: el balance que ya estaba la trae y el nuevo no («Cargar igual») → se puede decir que sí, y no queda dos veces', async (...side) => {
        const [, , prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        const job = await two(store, [['110505', 500]], [[account, 100 * sign]], documents_());
        // Until the person says what happens to the other one, there is nothing to compare.
        expect(await subledgersOf(store, job)).toEqual([]);
        expect(await respond(store, job, { opening_exists: 'load_anyway' })).toEqual([]);
        const [card] = await answerSubledgers(store, job, 'yes');
        expect(card).toMatchObject({ suggested: 'yes:100.00:100.00', details: { books: [{ balance: '100.00', coming: '100.00', subject: expect.stringMatching(/^live:\d+\+run$/) }] } });
        expect(card.details.message).toContain('y los que ya tenías');
        await done(store, job);
        expect([await loaded(), await booked(store, prefix), await booked(store, '1105')]).toEqual([1, 100 * sign, 500]);
        // Without the balance of the import, the older one still brings it: undoing the documents says so.
        await undo(store, job, { scope: 'modules', modules: ['opening_balances'] as any });
        const seen = await inStore(store, () => reverts.preview(job.public_id, { scope: 'modules', modules: [side[1]] as any }));
        expect(JSON.stringify(seen)).toContain('Tus saldos iniciales siguen trayendo esta cartera');
      });

      it('inventario: entre los dos balances suman lo que se carga → coincide y entra sin asiento', async () => {
        const { store } = await ready();
        await manual(store, [['143505', 60, 0], ['370505', 0, 60]], { source_type: 'manual_opening' });
        const { job, units } = await stockRun(store, [{ quantity: 10, unit_cost: 10 }], [holding(40)]);
        expect(await respond(store, job, { opening_exists: 'load_anyway' })).toEqual([]);
        expect((await answerSubledgers(store, job, 'yes'))[0].suggested).toBe('yes:100.00:100.00');
        postStockEntries();
        await done(store, job);
        expect([await units(), await booked(store, '1435')]).toEqual([10, 100]);
      });

      it('inventario: el balance que ya estaba se anula antes de cargar → vuelve a preguntar', async () => {
        const { store } = await ready();
        await manual(store, [['143505', 60, 0], ['370505', 0, 60]], { source_type: 'manual_opening' });
        const { job, units } = await stockRun(store, [{ quantity: 10, unit_cost: 10 }], [holding(40)]);
        expect(await respond(store, job, { opening_exists: 'load_anyway' })).toEqual([]);
        await answerSubledgers(store, job, 'yes');
        await db().accounting_entries.updateMany({ where: { accounting_entity_id: store.entity, source_type: 'manual_opening' }, data: { status: 'voided' } });
        postStockEntries();
        await execute(store, job);
        expect(await failedOf(job)).toContainEqual(expect.objectContaining({ code: 'opening_unanswered', message: expect.stringContaining('ya no son los que revisaste') }));
        expect(await units()).toBe(0);
      });

      it('el balance anterior se reemplaza: solo cuenta el nuevo', async () => {
        const { store, customer } = await ready();
        await load(store, [file([['130505', 100]])]);
        const job = await createRun(store, [file([['110505', 500]]), receivables([doc('FV-1', customer.document_number, 100)])]);
        expect(await respond(store, job, { opening_exists: first })).toEqual([]);
        const [card] = await answerSubledgers(store, job, 'no');
        expect(card).toMatchObject({ options: [{ value: 'no' }], details: { books: [{ balance: '0.00', subject: 'run' }] } });
        await done(store, job);
        expect(await booked(store, '1305')).toBe(100);
      });

      it('inventario · toma el turno de los saldos iniciales antes de escribir la primera fila', async () => {
        const { store } = await ready();
        await load(store, [holding(100)]);
        const { job, units } = await stockRun(store, [{ quantity: 10, unit_cost: 10 }]);
        await answerSubledgers(store, job, 'yes');
        const calls: string[] = [];
        const Stock = InventoryAdjustmentsImportTarget as any;
        for (const [name, tag_] of [['balanceNow', 'turno'], ['stockOf', 'fila']] as const) {
          const real = Stock.prototype[name];
          jest.spyOn(Stock.prototype, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
            calls.push(tag_);
            return real.apply(this, args);
          });
        }
        postStockEntries();
        await done(store, job);
        expect(calls[0]).toBe('turno');
        expect(await units()).toBe(10);
      });

      it('inventario · las dos a la vez: entra una sola', async () => {
        const { store } = await ready();
        await load(store, [holding(100)]);
        const two = [await stockRun(store, [{ quantity: 10, unit_cost: 10 }]), await stockRun(store, [{ quantity: 10, unit_cost: 10 }])];
        for (const { job } of two) await answerSubledgers(store, job, 'yes');
        postStockEntries();
        let loading: Promise<unknown> | undefined;
        await db().$transaction(
          async (tx: any) => {
            await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1::text))`, openingLockKey(store.entity));
            loading = Promise.all([execute(store, two[0].job), execute(store, two[1].job, 'all', otherRunner)]);
            await until(() => waitingOn('%pg_advisory_xact_lock%accounting_entities%', 2));
          },
          { timeout: 60_000 },
        );
        await loading;
        expect([(await two[0].units()) + (await two[1].units()), await booked(store, '1435')]).toEqual([10, 100]);
      });

      it('inventario · «Sí» con 120 productos, en varias páginas: entra completo y no se cuenta contra sí mismo', async () => {
        const { store } = await ready();
        await load(store, [holding(120)]);
        const { job, units } = await stockRun(store, Array.from({ length: 120 }, () => ({ quantity: 1, unit_cost: 1 })));
        await answerSubledgers(store, job, 'yes');
        postStockEntries();
        await done(store, job);
        expect([await units(), await booked(store, '1435')]).toEqual([120, 120]);
      });

      it('inventario · «No» porque el balance no lo traía, y al cargar hay uno que sí: vuelve a preguntar; con el mismo balance entra con su asiento', async () => {
        const { store } = await ready();
        const books = await load(store, [file([['110505', 500]])]);
        const [same, late] = [await stockRun(store, [{ quantity: 6, unit_cost: 10 }]), await stockRun(store, [{ quantity: 6, unit_cost: 10 }])];
        for (const { job } of [same, late]) expect((await answerSubledgers(store, job, 'no'))[0].options).toHaveLength(1);
        postStockEntries();
        await done(store, same.job);
        expect([await same.units(), await booked(store, '1435')]).toEqual([6, 60]);
        await undo(store, books);
        await load(store, [holding(60)], { [DOUBLE]: 'load_anyway' });
        await execute(store, late.job);
        expect(await failedOf(late.job)).toEqual([expect.objectContaining({ code: 'opening_unanswered', message: expect.stringContaining('ahora sí lo traen') })]);
        expect([await late.units(), await booked(store, '1435')]).toEqual([0, 120]);
        // «No» with that balance in sight is an answer about it.
        await db().import_decisions.deleteMany({ where: { run_id: late.job.run_id } });
        const seen = await stockRun(store, [{ quantity: 1, unit_cost: 10 }]);
        expect((await answerSubledgers(store, seen.job, 'no'))[0].options).toHaveLength(2);
        await done(store, seen.job);
        expect([await seen.units(), await booked(store, '1435')]).toEqual([1, 130]);
      });

      it.each(sides)('%s · «No» porque el balance no la traía, y al cargar hay uno que sí: vuelve a preguntar', async (...side) => {
        const [, , prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        const books = await load(store, [file([['110505', 500]])]);
        const job = await createRun(store, [documents_()]);
        expect((await answerSubledgers(store, job, 'no'))[0].options).toHaveLength(1);
        await undo(store, books);
        await load(store, [file([['110505', 500], [account, 100 * sign]])]);
        await execute(store, job);
        expect(await failedOf(job)).toContainEqual(expect.objectContaining({ code: 'decision_required', message: expect.stringContaining('ahora traen $100') }));
        expect([await loaded(), await booked(store, prefix)]).toEqual([0, 100 * sign]);
        const seen = await createRun(store, [documents_()]);
        expect((await answerSubledgers(store, seen, 'no'))[0].options).toHaveLength(2);
        await done(store, seen);
        expect([await loaded(), await booked(store, prefix)]).toEqual([1, 200 * sign]);
      });

      it.each([['con permiso', true], ['sin permiso', false]] as const)('Q1 · inventario: deshacerlo no cambia los libros y avisa; %s de leer asientos', async (_name, may_read) => {
        const { store } = await ready();
        await load(store, [holding(60)]);
        const { job, units } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }]);
        await answerSubledgers(store, job, 'yes');
        postStockEntries();
        await done(store, job);
        const before = await entriesOf(store);
        const seen = JSON.stringify(await inStore(store, () => reverts.preview(job.public_id, { scope: 'modules', modules: ['inventory_adjustments'] as any }), { is_super_admin: may_read }));
        expect(seen).toContain(`Tus saldos iniciales siguen trayendo este inventario${may_read ? ' por $60' : ''} aunque lo deshagas`);
        await undo(store, job, { scope: 'modules', modules: ['inventory_adjustments'] as any });
        expect([await units(), await entriesOf(store)]).toEqual([0, before]);
      });

      it.each(sides)('%s: una hoja que no cargó cambia el total de la otra → lo dice, sin culpar a los asientos', async (...side) => {
        const [, target_key, , account] = side;
        const { store, file: documents_, loaded } = await owing(side);
        await loadPast(store, past(account, 100));
        const job = await createRun(store, [other(documents_(), 'A-1', 60), other(documents_(), 'B-1', 40)]);
        const asked = await overlapOf(store, job, target_key);
        for (const { table_id, card } of asked) await answer({ id: job.run_id, ...store }, table_id, OVERLAP, included(card), card.details);
        await db().import_tables.update({ where: { id: asked[0].table_id }, data: { status: 'failed' } });
        await execute(store, job);
        const [{ code, message }] = await failedOf(job);
        expect(code).toBe('decision_required');
        expect(message).toContain('tus asientos dejan $100');
        expect(message).toContain('suma $40');
        expect(message).not.toMatch(/no quedaron en tu contabilidad|corrige lo que dice la hoja de asientos/);
        expect(await loaded()).toBe(0);
      });

      /** «Revisar» with the services of its routes: the cards of every sheet, answered one by one. */
      async function inReview(store: SpecStore, job: ImportApplyJobData, target_key: string) {
        const extra = { is_super_admin: true };
        const { access, decisions, validation, staging } = stagingServices();
        await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'ready' } });
        const tables = await db().import_tables.findMany({ where: { run_id: job.run_id, target_key }, orderBy: { id: 'asc' } });
        for (const { id } of tables) await asAnalyzed(id);
        const again = (id: bigint) => inStore(store, async () => {
          await validation.revalidateTable(await access.reload({ id: job.run_id } as any), id);
          await decisions.settle(await access.reload({ id: job.run_id } as any));
        }, extra);
        for (const { id } of tables) await again(id);
        const cards = async (): Promise<any[]> => {
          const found = await db().import_decisions.findMany({ where: { run_id: job.run_id, kind: OVERLAP, status: { not: 'obsolete' } } });
          return tables.map((t: any) => found.find((c: any) => c.table_id === t.id));
        };
        return {
          cards,
          status: async () => (await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).status as string,
          async say(n: number, value: 'included' | 'post'): Promise<void> {
            const card = (await cards())[n];
            const { revision } = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
            const picked = (card.options as any[]).find((o) => o.value.startsWith(`${value}:`)).value;
            await inStore(store, () => staging.decide(job.public_id, card.id, { revision, value: picked, typed_confirmation: 'CARGAR' }), extra);
          },
        };
      }

      it.each(sides.flatMap((side) => ([
        ['dos hojas con «No»', ['post', 'post'], 2],
        ['tres hojas con «No»', ['post', 'post', 'post'], 3],
        // A «No» takes that sheet out of the total: only the «Sí» are asked again.
        ['tres hojas, «Sí», «No» y «Sí»', ['included', 'post', 'included'], 4],
        ['tres hojas, «Sí», «Sí» y «No»', ['included', 'included', 'post'], 5],
      ] as const).map(([name, says, answers]) => [name, side[0], side, says, answers] as const)))('en Revisar, %s de %s: se responde y termina', async (_name, _who, side, says, answers) => {
        const [, target_key, , account] = side;
        const { store, file: documents_ } = await owing(side);
        await loadPast(store, past(account, 100));
        const job = await createRun(store, [60, 40, 30].slice(0, says.length).map((amount, n) => other(documents_(), `H-${n}`, amount)));
        const review = await inReview(store, job, target_key);
        expect((await review.cards()).map((c) => c.status)).toEqual(says.map(() => 'open'));
        let given = 0;
        for (; given < 12; given += 1) {
          const n = (await review.cards()).findIndex((c) => c.status === 'open');
          if (n < 0) break;
          await review.say(n, says[n]);
        }
        expect(given).toBe(answers);
        expect((await review.cards()).map((c) => c.chosen.value.split(':')[0])).toEqual([...says]);
        expect(await review.status()).toBe('ready');
      });

      // ── Menores antes de encender lo contable (u5-57) ──

      const asked = (d: { message: string }) => expect.objectContaining({ code: 'opening_unanswered', message: expect.stringContaining(d.message) });
      let onTestEnd: (() => unknown) | null = null;
      afterEach(() => {
        onTestEnd?.();
        onTestEnd = null;
      });
      /** A balance in the books (60) and the one of the import (40) beside it: the stock of 100 counts on both. */
      async function onBoth() {
        const { store } = await ready();
        await manual(store, [['143505', 60, 0], ['370505', 0, 60]], { source_type: 'manual_opening' });
        const { job, units } = await stockRun(store, [{ quantity: 10, unit_cost: 10 }], [holding(40)]);
        expect(await respond(store, job, { opening_exists: 'load_anyway' })).toEqual([]);
        const [card] = await answerSubledgers(store, job, 'yes');
        expect(card.details.books[0]).toMatchObject({ balance: '100.00', coming: '100.00', live: '60.00' });
        postStockEntries();
        return { store, job, units };
      }

      it('u5-57 · inventario sobre dos balances: otra importación usa parte del que ya estaba → no entra y vuelve a preguntar', async () => {
        const { store, job, units } = await onBoth();
        const other_ = await stockRun(store, [{ quantity: 2, unit_cost: 10 }]);
        await answerSubledgers(store, other_.job, 'yes');
        await done(store, other_.job);
        await execute(store, job);
        expect(await failedOf(job)).toEqual([asked({ message: 'ahora traen $40 para él y no los $60 que revisaste' })]);
        expect([await units(), await other_.units()]).toEqual([0, 2]);
      });

      it.each([['con permiso', true], ['sin permiso', false]] as const)('u5-57 · deshacer todo con un balance anterior: avisa por el que se queda, %s de leer asientos', async (_name, may_read) => {
        const { store, job } = await onBoth();
        await done(store, job);
        const seen = JSON.stringify(await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: may_read }));
        expect(seen).toContain(`Tus saldos iniciales siguen trayendo este inventario${may_read ? ' por $60' : ''} aunque lo deshagas`);
        if (!may_read) expect(seen).not.toContain('$60');
      });

      it('u5-57 · deshacer todo cuando solo contaba el balance de la misma importación: sin aviso', async () => {
        const { store } = await ready();
        const { job } = await stockRun(store, [{ quantity: 4, unit_cost: 10 }], [holding(40)]);
        await answerSubledgers(store, job, 'yes');
        postStockEntries();
        await done(store, job);
        const seen = JSON.stringify(await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true }));
        expect(seen).not.toContain('siguen trayendo');
      });

      it.each(sides)('u5-57 · %s: una hoja que falló cuenta lo que sí cargó, y nada de lo que no', async (...side) => {
        const [, target_key, , account] = side;
        const { store, file: documents_ } = await owing(side);
        await loadPast(store, past(account, 100));
        const job = await createRun(store, [other(documents_(), 'A-1', 60), other(documents_(), 'B-1', 40)]);
        const [a, b] = await db().import_tables.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
        for (const { id } of [a, b]) await answer({ id: job.run_id, ...store }, id, OVERLAP, 'included:100.00:100.00', { account: side[2] });
        await done(store, job);
        // The sheet A as one that stopped half way: this row never got to load.
        await db().import_tables.update({ where: { id: a.id }, data: { status: 'failed' } });
        await db().import_staging_rows.create({
          data: { store_id: store.store_id, organization_id: store.organization_id, run_id: job.run_id, table_id: a.id, row_ref: 'x:s1:9', row_number: 9, action: 'create', status: 'error', data: { ...documents_().rows[0], document_number: 'A-9', balance: 25 } as any },
        });
        const [, { card }] = await overlapOf(store, job, target_key);
        expect(card.options[0].value).toBe('included:100.00:100.00');
        // Another import has nothing left either.
        const next = await createRun(store, [other(documents_(), 'C-1', 10)]);
        expect(JSON.stringify((await overlapOf(store, next, target_key))[0].card)).toMatch(/de los que \$100 ya son/);
      });

      it.each(sides)('u5-57 · %s: la gemela de una fila que quedó por fuera se cancela antes de cargar → no frena la otra hoja', async (...side) => {
        const [, target_key, prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        const kind = target_key === 'receivables_opening' ? 'accounts_receivable' : 'accounts_payable';
        await done(store, await createRun(store, [other(documents_(), 'G-1', 40)]));
        // Only the document matters here: its entry is not part of the question.
        await db().accounting_entries.updateMany({ where: { accounting_entity_id: store.entity }, data: { status: 'draft' } });
        await loadPast(store, past(account, 100));
        const twin = { ...other(documents_(), 'H-1', 40), rows: [other(documents_(), 'H-1', 40).rows[0], other(documents_(), 'G-1', 40).rows[0]] };
        const job = await createRun(store, [other(documents_(), 'B-1', 60), twin]);
        const tables = await db().import_tables.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
        await answer({ id: job.run_id, ...store }, tables[1].id, DOUBLE, 'exclude');
        await db().import_staging_rows.updateMany({ where: { table_id: tables[1].id, row_number: 2 }, data: { action: 'skip' } });
        for (const { id } of tables) await answer({ id: job.run_id, ...store }, id, OVERLAP, 'included:100.00:100.00', { account: prefix });
        await db()[kind].updateMany({ where: { organization_id: store.organization_id }, data: { status: 'cancelled' } });
        await done(store, job);
        expect([await loaded(), await booked(store, prefix)]).toEqual([2, 100 * sign]);
      });

      it.each([[50, false], [120, true]] as const)('u5-57 · 143505 con 120 y 143501 con 50 ya registrados, y el archivo con %s en 143501: «quedará dos veces» = %s', async (inFile, warns) => {
        const { store } = await ready();
        await mapTo(store, 'inventory.adjusted.inventory', '143505');
        const { id: account_id } = await leaf(store, '143501');
        await stocked(store);
        const { sku, created } = await stockable(store);
        const more = await createRun(store, [stock([{ sku, quantity: 5, unit_cost: 10, location: (await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id }, orderBy: { id: 'desc' } })).code }])]);
        await created(more);
        await execute(store, more);
        const [, last] = await entriesOf(store, { source_type: 'inventory.adjusted' });
        await db().accounting_entry_lines.updateMany({ where: { entry_id: last.id, debit_amount: { gt: 0 } }, data: { account_id } });
        const job = await createRun(store, [file([['143501', inFile]])]);
        const { plan } = await preview(store, job, { [DOUBLE]: 'discount', [`${DOUBLE}:account:143505`]: 'not_in_file' });
        const said = JSON.stringify(plan.cards);
        expect(said.includes('quedará dos veces')).toBe(warns);
        if (warns) expect(said).toContain('todavía carga $70 en 143501');
      });

      it.each([['ya estaba todo registrado', false], ['falló', true]] as const)('u5-57 · el balance de la importación no dejó asiento porque %s y otro trae la cartera', async (_why, fails) => {
        const { store, customer } = await ready();
        await stocked(store);
        await manual(store, [['130505', fails ? 60 : 100, 0], ['370505', 0, fails ? 60 : 100]], { source_type: 'manual_opening' });
        const job = await createRun(store, [file([['143505', 120], ...(fails ? [['130505', 40] as [string, number]] : [])]), receivables([doc('FV-1', customer.document_number, 100)])]);
        expect(await respond(store, job, { opening_exists: 'load_anyway', ...discount })).toEqual([]);
        const [card] = await answerSubledgers(store, job, { receivables: 'yes' });
        expect(yesOf(card)).toBe('yes:100.00:100.00');
        if (fails) {
          await db().import_tables.updateMany({ where: { run_id: job.run_id, target_key: 'opening_balances' }, data: { status: 'failed' } });
          await execute(store, job);
          expect(await failedOf(job)).toContainEqual(expect.objectContaining({ code: 'decision_required' }));
          expect(await documents(store, 'accounts_receivable')).toEqual([]);
          return;
        }
        await done(store, job);
        expect(await openingsOf(store)).toEqual([]);
        expect([(await documents(store, 'accounts_receivable')).length, await booked(store, '1305')]).toEqual([1, 100]);
      });

      it('u5-57 · inventario en $0: no se pregunta y la carga no lo exige; si al cargar ya vale algo, sí', async () => {
        const { store } = await ready();
        await load(store, [holding(60)]);
        const [free, later] = [await stockRun(store, [{ quantity: 6, unit_cost: 0 }]), await stockRun(store, [{ quantity: 6, unit_cost: undefined as never }])];
        for (const { job } of [free, later]) expect(await subledgersOf(store, job)).toEqual([]);
        // A product the review does not know has no value yet, which is not $0.
        const owners = ownersOf.get(later.job.run_id)!;
        ownersOf.set(later.job.run_id, new Map());
        expect(await subledgersOf(store, later.job)).toMatchObject([{ column: 'stock', details: { books: [{ coming: '0.00' }] } }]);
        ownersOf.set(later.job.run_id, owners);
        postStockEntries();
        await done(store, free.job);
        expect(await free.units()).toBe(6);
        await db().products.updateMany({ where: { store_id: store.store_id }, data: { cost_price: 10 } });
        await execute(store, later.job);
        expect(await failedOf(later.job)).toEqual([asked({ message: 'falta decir si ya incluyen el inventario' })]);
        expect(await later.units()).toBe(0);
      });

      it.each(sides)('u5-57 · %s: con todas las filas por fuera no se pregunta y la importación termina', async (...side) => {
        const { store, file: documents_, loaded } = await owing(side);
        await load(store, [file([['110505', 500], [side[3], 100 * side[4]]])]);
        const job = await createRun(store, [documents_()]);
        await db().import_staging_rows.updateMany({ where: { run_id: job.run_id }, data: { excluded: true, status: 'excluded' } });
        expect(await subledgersOf(store, job)).toEqual([]);
        await done(store, job);
        expect(await loaded()).toBe(0);
      });

      it.each(sides)('u5-57 · %s: solo documentos posteriores al corte, que el balance no puede traer: no se pregunta y entran con su asiento', async (...side) => {
        const { store, file: documents_, loaded } = await owing(side);
        await load(store, [file([['110505', 500], [side[3], 100 * side[4]]])]);
        const late = documents_();
        const job = await createRun(store, [{ ...late, rows: [{ ...late.rows[0], issue_date: '2027-01-10' }] }]);
        expect(await subledgersOf(store, job)).toEqual([]);
        await done(store, job);
        expect([await loaded(), await booked(store, side[2])]).toEqual([1, 200 * side[4]]);
      });

      it.each(sides)('u5-57 · %s: hoja al 30/11, balance al 31/12 y un documento del 10/12 que el balance ya trae → pregunta por él', async (...side) => {
        const [, , prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        await period(store, 'Noviembre 2026', '2026-11-01', '2026-11-30');
        await load(store, [file([['110505', 500], [account, 100 * sign]])]);
        const sheet = documents_();
        const between = (): Sheet => ({ ...sheet, date: '2026-11-30', rows: [{ ...sheet.rows[0], issue_date: '2026-12-10' }] });
        const silent = await createRun(store, [between()]);
        await execute(store, silent);
        expect(await failedOf(silent)).toEqual([expect.objectContaining({ code: 'decision_required' })]);
        expect([await loaded(), await booked(store, prefix)]).toEqual([0, 100 * sign]);
        const [open] = await reviewAgain(store, silent, side[1]);
        expect(open.options.map((o: any) => o.value)).toEqual(['yes:100.00:100.00', 'no']);
        // «Sí»: the sheet still says it is after its own cut-off, so it does not load with an entry of its own.
        const yes = await createRun(store, [between()]);
        expect(await answerSubledgers(store, yes, 'yes')).toMatchObject([{ suggested: 'yes:100.00:100.00', details: { books: [{ balance: '100.00', coming: '100.00' }] } }]);
        await reviewed(store, yes, side[1]);
        await execute(store, yes);
        expect([await loaded(), await booked(store, prefix)]).toEqual([0, 100 * sign]);
        expect((await rowsOf(yes, side[1])).map((r) => [r.outcome, r.failure_code])).toEqual([['excluded', 'issued_after_cutoff']]);
        // «No», with that balance in sight, is what the person says.
        const no = await createRun(store, [between()]);
        expect((await answerSubledgers(store, no, 'no'))[0].options).toHaveLength(2);
        await done(store, no);
        expect([await loaded(), await booked(store, prefix)]).toEqual([1, 200 * sign]);
      });

      it.each(sides)('u5-57 · %s: el balance al 31/12 va en la misma importación que la hoja al 30/11 → también pregunta', async (...side) => {
        const { store, file: documents_ } = await owing(side);
        await period(store, 'Noviembre 2026', '2026-11-01', '2026-11-30');
        const sheet = documents_();
        const job = await createRun(store, [file([['110505', 500], [side[3], 100 * side[4]]]), { ...sheet, date: '2026-11-30', rows: [{ ...sheet.rows[0], issue_date: '2026-12-10' }] }]);
        expect(await subledgersOf(store, job)).toMatchObject([{ suggested: 'yes:100.00:100.00' }]);
      });

      it('u5-57 · inventario · «No» con un balance propio que no lo trae, y antes de cargar se publica otro que sí: vuelve a preguntar', async () => {
        const { store } = await ready();
        const { job, units } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }], [file([['110505', 500]])]);
        expect((await answerSubledgers(store, job, 'no'))[0].options).toHaveLength(1);
        await manual(store, [['143505', 60, 0], ['370505', 0, 60]], { source_type: 'manual_opening' });
        expect(await respond(store, job, { opening_exists: 'load_anyway' })).toEqual([]);
        postStockEntries();
        await execute(store, job);
        expect(await failedOf(job)).toEqual([asked({ message: 'ahora sí lo traen' })]);
        expect([await units(), await booked(store, '1435')]).toEqual([0, 60]);
      });

      it.each(sides)('u5-57 · %s · «No» con un balance propio que no la trae, y antes de cargar se publica otro que sí: vuelve a preguntar', async (...side) => {
        const [, , prefix, account, sign] = side;
        const { store, file: documents_, loaded } = await owing(side);
        const job = await createRun(store, [file([['110505', 500]]), documents_()]);
        expect((await answerSubledgers(store, job, 'no'))[0].options).toHaveLength(1);
        await manual(store, sign > 0 ? [[account, 100, 0], ['370505', 0, 100]] : [['370505', 100, 0], [account, 0, 100]], { source_type: 'manual_opening' });
        expect(await respond(store, job, { opening_exists: 'load_anyway' })).toEqual([]);
        await execute(store, job);
        expect(await failedOf(job)).toContainEqual(expect.objectContaining({ code: 'decision_required', message: expect.stringContaining('ahora traen $100') }));
        expect([await loaded(), await booked(store, prefix)]).toEqual([0, 100 * sign]);
      });

      it('u5-57 · una fila que carga como conteo, o una hoja que se dejó por fuera, no hace preguntar aunque no se sepa su valor', async () => {
        const { store } = await ready();
        await load(store, [holding(60)]);
        const { job } = await stockRun(store, [{ quantity: 6, unit_cost: 10 }]);
        ownersOf.set(job.run_id, new Map());
        const cards = async () => (await subledgersOf(store, job)).length;
        expect(await cards()).toBe(1);
        const { id: table_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
        await db().import_staging_rows.updateMany({ where: { table_id }, data: { errors: [{ code: 'count_fallback', message: 'x', severity: 'warning' }] } });
        expect(await cards()).toBe(0);
        await db().import_staging_rows.updateMany({ where: { table_id }, data: { errors: [] } });
        await answer({ id: job.run_id, ...store }, table_id, 'approval', 'exclude');
        expect(await cards()).toBe(0);
      });

      it('u5-57 · N3: cartera al 31/12 y stock del 10/01 → «posterior al corte» nombra solo el inventario', async () => {
        const { store, customer } = await ready();
        await done(store, await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]));
        await stocked(store);
        await db().accounting_entries.updateMany({ where: { accounting_entity_id: store.entity, source_type: 'inventory.adjusted' }, data: { entry_date: new Date('2027-01-10') } });
        const { cards } = await preview(store, await createRun(store, [file([['143505', 120], ['130505', 100]])]));
        const { message } = cards.find((c) => c.kind === DOUBLE)!;
        expect(message).toContain('Ya registraste inventario y cartera con asiento');
        expect(message).toContain('Hay inventario con asiento posterior al corte');
      });

      it('u5-57 · D17 con una tabla de Productos y su columna «Cantidad»: lo que se va a cargar es lo del archivo', async () => {
        const { store } = await ready();
        await stockable(store);
        const { id: warehouse } = await db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id }, orderBy: { id: 'desc' } });
        await db().inventory_locations.deleteMany({ where: { store_id: store.store_id, id: { not: warehouse } } });
        await load(store, [holding(60)]);
        // Only here: the other cases have no sheet of Products.
        const { handlers } = registry as unknown as { handlers: Map<string, unknown> };
        onTestEnd = () => handlers.delete('products');
        registry.register(new ProductsImportTargetAdapter({ entity: 'products' } as never, prisma, {} as never, new BulkColumnMapperService()));
        const [one, two_] = [`P-${tag}-${++sequence}`, `P-${tag}-${++sequence}`];
        // A service, a product without inventory and one the store already had bring no initial stock.
        const none = await createRun(store, [{
          target: 'products',
          rows: [
            { name: 'Corte', sku: `${one}-s`, base_price: 20, product_type: 'service', stock_quantity: 3 },
            { name: 'Bolsa', sku: `${one}-b`, base_price: 20, track_inventory: false, stock_quantity: 3 },
            { name: 'Arepa', sku: `${one}-a`, base_price: 20, stock_quantity: 5 },
          ],
        }]);
        await db().import_staging_rows.updateMany({ where: { run_id: none.run_id, row_number: 3 }, data: { action: 'update' } });
        expect(await subledgersOf(store, none)).toEqual([]);
        const job = await createRun(store, [{
          target: 'products',
          rows: [
            { name: 'Pan', sku: one, base_price: 20, cost_price: 7.5, stock_quantity: 4 },
            { name: 'Queso', sku: two_, base_price: 30, cost_price: 10, stock_quantity: 2 },
            { name: 'Sin contar', sku: `${two_}-x`, base_price: 30, cost_price: 10 },
          ],
        }]);
        const [card] = await subledgersOf(store, job);
        expect(card).toMatchObject({ column: 'stock', suggested: null, details: { books: [{ balance: '60.00', coming: '50.00', difference: '-10.00' }] } });
      });
    });

    it('históricos en 130505 y «Cuentas por cobrar» en 130510: también pregunta', async () => {
      const { store, customer } = await ready();
      const { id: account_id } = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, code: '130510' } });
      await db().accounting_account_mappings.create({ data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key: 'payment.received.accounts_receivable', account_id, origin: 'user', is_active: true } });
      await loadPast(store, past('130505', 100));
      const job = await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
      const asked = await decide(store, job, 'receivables_opening', { [OVERLAP]: included });
      expect(asked.map((c) => c.kind)).toEqual([OVERLAP]);
      expect(asked[0].message).toContain('Tus asientos usan la cuenta 130505 y tu cartera la 130510');
      await done(store, job);
      expect(await booked(store, '1305')).toBe(100);
    });

    it('cartera en 130510 y luego históricos en 130505: la tarjeta de los asientos también dice las dos cuentas; en la misma, no', async () => {
      const { store, customer } = await ready();
      const { id: account_id } = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, code: '130510' } });
      await db().accounting_account_mappings.create({ data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key: 'payment.received.accounts_receivable', account_id, origin: 'user', is_active: true } });
      await done(store, await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]));
      const said = async (account: string) =>
        (await cardsOf(store, await createRun(store, [past(account, 100)]), 'journal_entries')).cards.find((c) => c.kind === OVERLAP).message;
      expect(await said('130505')).toContain('Tus asientos usan la cuenta 130505 y tu cartera la 130510');
      expect(await said('130510')).not.toContain('Tus asientos usan');
    });

    it.each(sides)('%s: respondió «Sí» y la hoja de asientos de la misma importación falla → la cartera no entra con asiento, y dice por qué', async (...side) => {
      const [, target, , account] = side;
      const { store, file, loaded } = await owing(side);
      const job = await createRun(store, [file(), past(account, 100)]);
      await decide(store, job, 'journal_entries', {});
      await decide(store, job, target, { [OVERLAP]: included });
      const write = entries.importEntries.bind(entries);
      jest.spyOn(entries, 'importEntries').mockImplementation(async (list, options) => {
        if (options?.source_type === 'import_journal') throw new Error('se cortó');
        return write(list, options);
      });
      await execute(store, job);
      expect([await entriesOf(store), await loaded()]).toEqual([[], 0]);
      expect(await errorsOf(job)).toContainEqual(
        expect.objectContaining({ code: 'decision_required', message: expect.stringMatching(/esos asientos no quedaron en tu contabilidad.*«Corregir ahora»/) }),
      );
      jest.restoreAllMocks();
      // On its own, it asks nothing about entries that are not there, and loads with its entry.
      const alone = await createRun(store, [file()]);
      expect(await decide(store, alone, target, {})).toEqual([]);
      await done(store, alone);
      expect([(await entriesOf(store)).length, await loaded()]).toEqual([1, 1]);
    });

    /** Two sheets that load at the same time: `first` holds the openings until the other one waits. */
    it.each([
      ['primero la cartera', 'receivables_opening'],
      ['primero los asientos', 'journal_entries'],
    ])('cartera e históricos a la vez, %s: el segundo espera, y no entra sin preguntar', async (_name, first_in) => {
      const { store, customer } = await ready();
      const jobs = {
        receivables_opening: await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]),
        journal_entries: await createRun(store, [past('130505', 100)]),
      };
      for (const [key, job] of Object.entries(jobs)) expect(await decide(store, job, key, {})).toEqual([]);
      const second_in = first_in === 'journal_entries' ? 'receivables_opening' : 'journal_entries';
      const [one, two] = [jobs[first_in as keyof typeof jobs], jobs[second_in]];
      const write = entries.importEntries.bind(entries);
      let other: Promise<unknown> | undefined;
      jest.spyOn(entries, 'importEntries').mockImplementationOnce(async (list, options) => {
        const out = await write(list, options);
        other = execute(store, two, 'all', otherRunner);
        other.catch(() => undefined);
        await until(() => waitingOn('%pg_advisory_xact_lock%accounting_entities%'));
        return out;
      });
      await execute(store, one);
      await other;
      expect(await statusOf(one)).toBe('completed');
      expect(await errorsOf(two)).toContainEqual(expect.objectContaining({ code: 'decision_required' }));
      expect(await entriesOf(store)).toHaveLength(1);
      expect(await booked(store, '1305')).toBe(100);
    });

    it('si los históricos cambian después de responder, vuelve a preguntar y no carga', async () => {
      const { store, customer } = await ready();
      await loadPast(store, past('130505', 100));
      const job = await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
      await decide(store, job, 'receivables_opening', { [OVERLAP]: included });
      await loadPast(store, journal([{ voucher: 'SI-2', entry_date: '16/12/2026', account_code: '130505', debit: 30, credit: null }, { voucher: 'SI-2', entry_date: '16/12/2026', account_code: '110505', debit: null, credit: 30 }]));
      await execute(store, job);
      expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
      expect(await documents(store, 'accounts_receivable')).toEqual([]);
    });

    // ── Una respuesta de otra tarjeta deja asientos por fuera (revisión 1b, M1) ──
    //
    // Como contador, quiero contestar las tarjetas en el orden que quiera y que
    // lo que Revisar da por listo cargue sin volver a preguntar.

    const NOVEMBER = '15/11/2026';
    const REPEATED = 'journal_repeated';
    const AUTOS = 'auto_entries_overlap';
    const entry = (voucher: string, entry_date: string, debit: string, credit: string, amount: number): Row[] => [
      { voucher, entry_date, account_code: debit, debit: amount, credit: null },
      { voucher, entry_date, account_code: credit, debit: null, credit: amount },
    ];
    const loading = (card: any): string => card.options.find((o: any) => o.value.startsWith('load')).value;
    const november = (store: SpecStore) => period(store, 'Noviembre 2026', '2026-11-01', '2026-11-30');
    /** Something Vendix posted by itself in November. */
    const automatic = async (store: SpecStore) => {
      const { id: fiscal_period_id } = await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, name: 'Noviembre 2026' } });
      await manual(store, [['510506', 5, 0], ['110505', 0, 5]], { entry_type: 'auto_expense', source_type: 'expense.paid', fiscal_period_id, entry_date: new Date('2026-11-20') });
    };
    /**
     * Answers the cards of the sheet in `order`; one whose answer is no longer
     * among its options is asked again, as «Revisar» does. Returns what was asked, in order.
     */
    async function inOrder(store: SpecStore, job: ImportApplyJobData, order: readonly string[], choices: Record<string, (card: any) => string>): Promise<any[]> {
      const decisions: Record<string, string> = {};
      const asked: any[] = [];
      for (let pass = 0; ; pass += 1) {
        if (pass > 8) throw new Error('the cards never end');
        const { table, cards } = await cardsOf(store, job, 'journal_entries', decisions);
        const open = cards.filter((c) => !c.options.some((o: any) => o.value === decisions[c.kind]));
        const card = order.map((kind) => open.find((c) => c.kind === kind)).find(Boolean) ?? open[0];
        if (!card) break;
        asked.push(card);
        decisions[card.kind] = choices[card.kind](card);
        await db().import_decisions.deleteMany({ where: { table_id: table.id, kind: card.kind } });
        await answer({ id: job.run_id, ...store }, table.id, card.kind, decisions[card.kind], card.details);
      }
      await reviewed(store, job, 'journal_entries');
      return asked;
    }
    const written = async (store: SpecStore) => (await entriesOf(store, { source_type: 'import_journal', status: 'posted' })).map((e) => `${e.description.replace('Origen: ', '')}=${Number(e.total_debit)}`);
    const figure = (card: any): string => card.details.accounts[0].entries;
    /** 70 of the portfolio in two months, and an entry of November that has nothing to do with it. */
    const history = () => journal([...entry('SI-1', NOVEMBER, '130505', '110505', 40), ...entry('SI-2', '15/12/2026', '130505', '110505', 30), ...entry('CE-9', NOVEMBER, '510506', '110505', 10)]);

    describe.each([
      ['A · excluir los periodos con asientos automáticos', AUTOS, async (store: SpecStore) => { await november(store); await automatic(store); }],
      ['B · no crear el periodo', 'period', async () => undefined],
    ] as const)('cargar la cartera y %s', (_what, other, prepare) => {
      it.each([
        ['primero la cartera: la vuelve a preguntar con $30', [OVERLAP, other], [OVERLAP, other, OVERLAP], ['70.00', '30.00']],
        ['primero la otra: la cartera ya dice $30', [other, OVERLAP], [other, OVERLAP], ['30.00']],
      ])('%s, y carga lo que se aceptó', async (_order, order, asked, figures) => {
        const { store, customer } = await ready();
        await prepare(store);
        await done(store, await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]));
        const job = await createRun(store, [history()]);
        const seen = await inOrder(store, job, order, { [OVERLAP]: loading, [other]: () => 'exclude' });
        expect(seen.map((c) => c.kind)).toEqual(asked);
        expect(seen.filter((c) => c.kind === OVERLAP).map(figure)).toEqual(figures);
        await done(store, job);
        expect([await written(store), await booked(store, '1305')]).toEqual([['SI-2=30'], 130]);
      });
    });

    describe('C · cargar los repetidos otra vez y excluir los periodos con asientos automáticos', () => {
      const file = () => journal([...entry('CE-1', NOVEMBER, '510506', '110505', 40), ...entry('CE-2', '15/12/2026', '510506', '110505', 30), ...entry('CE-9', NOVEMBER, '510506', '110505', 10)]);
      it.each([
        ['primero los repetidos: los vuelve a preguntar, y ya es 1', [REPEATED, AUTOS], [REPEATED, AUTOS, REPEATED], [2, 1]],
        ['primero los periodos: los repetidos ya son 1', [AUTOS, REPEATED], [AUTOS, REPEATED], [1]],
      ])('%s, y carga lo que se aceptó', async (_order, order, asked, counts) => {
        const { store } = await ready();
        await november(store);
        await loadPast(store, journal(file().rows.slice(0, 4)));
        await automatic(store);
        const job = await createRun(store, [file()]);
        const seen = await inOrder(store, job, order, { [REPEATED]: loading, [AUTOS]: () => 'exclude' });
        expect(seen.map((c) => c.kind)).toEqual(asked);
        expect(seen.filter((c) => c.kind === REPEATED).map((c) => c.details.count)).toEqual(counts);
        await done(store, job);
        expect(await written(store)).toEqual(['CE-1=40', 'CE-2=30', 'CE-2=30']);
      });
    });

    it.each([['cargarlos otra vez', loading], ['excluirlos', () => 'exclude']])('respondió «%s» y después llega otro repetido: vuelve a preguntar y no carga', async (_what, choice) => {
      const { store } = await ready();
      const rows = [...entry('CE-1', '15/12/2026', '510506', '110505', 40), ...entry('CE-2', '15/12/2026', '510506', '110505', 30)];
      await loadPast(store, journal(rows.slice(0, 2)));
      const job = await createRun(store, [journal(rows)]);
      expect((await inOrder(store, job, [REPEATED], { [REPEATED]: choice })).map((c) => c.details.count)).toEqual([1]);
      await loadPast(store, journal(rows.slice(2)));
      await execute(store, job);
      expect((await errorsOf(job)).filter((e) => e.severity === 'error')[0]).toMatchObject({ code: 'decision_required' });
      expect(await written(store)).toEqual(['CE-1=40', 'CE-2=30']);
    });

    it.each([['cargarlos', loading], ['no cargarlos', () => 'exclude']])('respondió «%s» a la cartera de clientes y después carga la de proveedores: vuelve a preguntar y no carga', async (_what, choice) => {
      const { store, customer, supplier } = await ready();
      await done(store, await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]));
      const job = await createRun(store, [journal([...entry('SI-1', '15/12/2026', '130505', '110505', 40), ...entry('SI-2', '15/12/2026', '110505', '220505', 30)])]);
      expect((await inOrder(store, job, [OVERLAP], { [OVERLAP]: choice })).map((c) => c.details.accounts.map((a: any) => a.account))).toEqual([['1305']]);
      await done(store, await createRun(store, [payables([doc('FC-1', supplier.tax_id, 30)])]));
      await execute(store, job);
      expect((await errorsOf(job)).filter((e) => e.severity === 'error')[0]).toMatchObject({ code: 'decision_required' });
      expect(await written(store)).toEqual([]);
    });

    it('el aviso al deshacer asientos nombra la cartera solo si esos asientos mueven su cuenta', async () => {
      const { store, customer } = await ready();
      const moves = await loadPast(store, past('130505', 100));
      const other = await loadPast(store, journal(entry('CE-9', '15/12/2026', '510506', '110505', 10)));
      const job = await createRun(store, [receivables([doc('FV-1', customer.document_number, 100)])]);
      await decide(store, job, 'receivables_opening', { [OVERLAP]: included });
      await done(store, job);
      const said = async (of: ImportApplyJobData) => (await inStore(store, () => reverts.preview(of.public_id, { scope: 'all' }), { is_super_admin: true })).preview.notices.filter((n) => n.includes('Cargaste cartera'));
      expect([await said(moves), await said(other)]).toEqual([[expect.stringContaining('por $100 sin asiento')], []]);
    });

    // ── La salida cuando no se puede deshacer (Q5) ──────────────────────────

    it('Q5 · el bloqueo dice mes, asiento, valor y salida; deshaciendo primero el inventario de verdad, los asientos se deshacen', async () => {
      const store = await createStore();
      // The stock posts with the date of today in Colombia, whenever this runs; the history is of the month before.
      const now = new Date(Date.now() - 5 * 60 * 60 * 1000);
      const month = (offset: number) => [0, 1].map((end) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + end, end ? 0 : 1)).toISOString().slice(0, 10)) as [string, string];
      const [from, to] = month(-1);
      await period(store, 'Mes del histórico', from, to);
      await period(store, 'Mes del inventario', ...month(0));
      const { sku, product, created } = await stockable(store);
      const loaded = await createRun(store, [stock([{ sku, quantity: 6, unit_cost: 10 }])]);
      await created(loaded);
      postStockEntries();
      await execute(store, loaded);
      const [initial] = await entriesOf(store, { source_type: 'inventory.adjusted' });
      expect([initial.status, await booked(store, '1435')]).toEqual(['posted', 60]);

      const day = from.split('-').reverse().join('/');
      const line = (account_code: string, debit: number | null, credit: number | null): Row => ({ voucher: 'FC-1', entry_date: day, account_code, debit, credit });
      const job = await createRun(store, [journal([line('143505', 60, null), line('220505', null, 60)])]);
      await decide(store, job, 'journal_entries', { auto_entries_overlap: (card) => card.options.find((o: any) => o.value.startsWith('revert=')).value });
      await done(store, job);
      expect(await booked(store, '1435')).toBe(60);
      await closeMonth(store, 'Mes del inventario');

      const blocked = async () => (await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true })).preview.blocked_records!;
      const [said] = await blocked();
      expect(said.message).toContain(`asiento ${initial.entry_number} por $60`);
      expect(said.message).toContain('Mes del inventario');
      expect(said.message).toContain('Deshaz primero la importación del inventario y después estos asientos');
      await undo(store, job);
      expect([(await itemsOf(job)).filter((i) => i.entity === 'journal_entries').map((i) => [i.revert_status, i.revert_reason]), await booked(store, '1435')]).toEqual([[['blocked', 'period_closed']], 60]);

      await undo(store, loaded, { scope: 'modules', modules: ['inventory_adjustments'] as any });
      expect((await db().stock_levels.findMany({ where: { product_id: product.id } })).map((s: any) => Number(s.quantity_on_hand))).toEqual([0]);
      expect(await blocked()).toEqual([]);
      await undo(store, job);
      expect((await itemsOf(job)).filter((i) => i.entity === 'journal_entries').map((i) => i.revert_status)).toEqual(['reverted']);
      expect([await booked(store, '1435'), await monthOf(store, 'Mes del inventario')]).toEqual([0, 'closed']);
    });
  });
});
