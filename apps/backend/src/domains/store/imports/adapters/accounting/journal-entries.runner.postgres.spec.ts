/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import * as ExcelJS from 'exceljs';
import { Client as PgClient } from 'pg';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { DEFAULT_STORE_TIMEZONE, localDateString } from '@common/utils/store-timezone.util';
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
import { JournalEntriesService } from '../../../accounting/journal-entries/journal-entries.service';
import { JournalEntryFlowService } from '../../../accounting/journal-entries/journal-entry-flow.service';
import { AccountingReportsService } from '../../../accounting/reports/accounting-reports.service';
import { InventoryReconciliationService } from '../../../accounting/reports/inventory-reconciliation.service';
import { ImportEntryReversalAdapter, withEntryReversalRetry } from '../../accounting/import-entry-reversal.adapter';
import { INITIAL_STOCK_IN_TABLE_MAX, InitialStockEntries } from '../../accounting/initial-stock-entries';
import { INITIAL_STOCK_REGISTER } from '../../accounting/initial-stock-period';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportReportsService } from '../../reports/import-reports.service';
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
import { ImportRunControlService } from '../../runs/import-run-control.service';
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../../staging/import-staging.repository';
import { ImportStagingService } from '../../staging/import-staging.service';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { ChartOfAccountsImportTargetsRegistrar } from './chart-of-accounts.import-target';
import { JournalEntriesImportTargetsRegistrar } from './journal-entries-import-targets.registrar';
import type { JournalEntriesImportTarget } from './journal-entries.import-target';
import type { JournalCard, JournalPlan } from './journal-entries.plan';
import { OpeningBalancesImportTargetsRegistrar } from './opening-balances.import-target';

/**
 * u3-11 · asientos históricos por el runner real
 * (odd/tasks/importador-universal.md §6.5, §6.5.1, §6.6).
 *
 * Como contador que se pasa a Vendix, quiero cargar los asientos de mi sistema
 * anterior y poder deshacerlos, sin que la mercancía de la carga inicial
 * cuente dos veces ni quede por fuera, aunque la carga se corte a la mitad.
 *
 * Pasos en pantalla: Importador → subir los asientos → responder las tarjetas
 * → «Cargar» → Contabilidad → Asientos. Después, «Deshacer».
 *
 * The REAL registrars, writers, load, undo and reports over a disposable
 * Postgres. Doubles: Redis, cache, permissions reader and the queue of the
 * undo. Run it like `opening-balances.runner.postgres.spec.ts`.
 */

const JOB = 'import-apply-u311-l1';
const VOID = 'store:accounting:journal_entries:void';
const VOID_SHARED = 'organization:accounting:journal_entries:void';
const PERMISSIONS = [
  'store:imports:revert',
  'store:accounting:chart_of_accounts:create',
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:post',
  VOID,
  'store:accounting:fiscal_periods:create',
];
/** The same person with the accounting of the organization (§5.5). */
const SHARED = {
  permissions: [
    ...PERMISSIONS,
    'organization:accounting:journal_entries:create',
    'organization:accounting:journal_entries:post',
    VOID_SHARED,
    'organization:accounting:fiscal_periods:create',
  ],
};
const REVERSAL_REASON = 'El inventario inicial ya viene en los asientos';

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
type Row = Record<string, unknown>;
type Target = 'journal_entries' | 'chart_of_accounts' | 'opening_balances' | 'inventory_adjustments' | 'org_inventory_adjustments';
interface Sheet {
  target: Target;
  rows: Row[];
  date?: string;
}
type Choice = string | ((card: JournalCard) => string);

const line = (voucher: string, account_code: string, debit: number | null, credit: number | null = null, entry_date = '15/10/2026', extra: Row = {}): Row =>
  ({ voucher, account_code, debit, credit, entry_date, ...extra });
const pair = (voucher: string, amount: number, date = '15/10/2026', [debit, credit] = ['510506', '110505']): Row[] =>
  [line(voucher, debit, amount, null, date), line(voucher, credit, null, amount, date)];
const purchase = (voucher: string, amount: number, date = '05/10/2026') => pair(voucher, amount, date, ['143505', '220505']);
const sheet = (rows: Row[]): Sheet => ({ target: 'journal_entries', rows });

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

/** Stops the load after `left` questions between pages, as a deploy or «Descartar» does. */
class CountedSignals extends ManualSignals {
  left = Infinity;
  way: 'shutdown' | 'cancel' = 'shutdown';
  arm(left: number, way: 'shutdown' | 'cancel'): void {
    Object.assign(this, { left, way });
  }
  async cancelRequested(): Promise<boolean> {
    this.left -= 1;
    return this.way === 'cancel' && this.left < 0;
  }
  shutdownRequested(): boolean {
    return this.way === 'shutdown' && this.left < 0;
  }
}

describeDestructiveE2E('u3-11 · asientos históricos por el runner real (Postgres)', () => {
  jest.setTimeout(1_200_000);
  useImportScope();

  const tag = `${process.pid}${Date.now().toString(36)}`;
  let sequence = 0;
  let module: TestingModule;
  let prisma: StorePrismaService;
  let runner: ImportApplyRunner;
  let registry: ImportTargetRegistry;
  let reverts: ImportRevertService;
  let revertRunner: ImportRevertRunner;
  let entries: JournalEntriesService;
  const current = new FixedPermissions('all');
  const signals = new CountedSignals();
  const queue = new MemoryQueue();

  const db = () => prisma.withoutScope() as any;
  const target = () => registry.require('journal_entries') as unknown as JournalEntriesImportTarget;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>, extra: Partial<RequestContext> = {}): Promise<T> =>
    RequestContextService.runIsolated(
      {
        organization_id: store.organization_id, store_id: store.store_id, user_id: store.user_id,
        app_type: 'STORE_ADMIN', is_super_admin: false, is_owner: false, roles: [], permissions: PERMISSIONS, ...extra,
      } as unknown as RequestContext,
      fn,
    );

  /** `shared`: the books are of the organization. `sister`: another store of its organization. */
  async function createStore({ puc = true, shared = false, sister }: { puc?: boolean; shared?: boolean; sister?: SpecStore } = {}): Promise<SpecStore> {
    const slug = `u311-${tag}-${++sequence}`;
    const organization_id = sister?.organization_id
      ?? (await db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test`, ...(shared ? { fiscal_scope: 'ORGANIZATION', tax_id: `8${Date.now() % 100_000_000}${sequence}` } : {}) } })).id;
    const store = await db().stores.create({ data: { organization_id, name: slug, slug: `s-${slug}`, tax_id: `9${Date.now() % 100_000_000}${sequence}` } });
    const user = await db().users.create({
      data: { organization_id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Contador', last_name: 'A', password: 'not-a-real-hash' },
    });
    const entity = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id, store_id: store.id });
    const out = { organization_id, store_id: store.id, user_id: user.id, entity: entity.id };
    if (puc) await inStore(out, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id, store_id: store.id }));
    return out;
  }
  /** A store with its chart and October to December open. */
  async function readyStore(options: { shared?: boolean } = {}): Promise<SpecStore> {
    const store = await createStore(options);
    await period(store, 'Octubre 2026', '2026-10-01', '2026-10-31');
    await period(store, 'Noviembre 2026', '2026-11-01', '2026-11-30');
    return store;
  }
  const period = (store: SpecStore, name: string, start: string, end: string, status = 'open') =>
    db().fiscal_periods.create({
      data: { organization_id: store.organization_id, accounting_entity_id: store.entity, name, start_date: new Date(start), end_date: new Date(end), status },
    });
  const october = (store: SpecStore) => db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, name: 'Octubre 2026' } });

  async function createRun(store: SpecStore, sheets: Sheet[], decided: Record<string, string> = {}): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0, confirmed_at: new Date() },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'asientos.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    for (const [n, one] of sheets.entries()) {
      const key = `s${n + 1}`;
      const table = await db().import_tables.create({
        data: {
          ...tenant, run_id: run.id, source_id: source.id, table_key: key, target_key: one.target,
          movement: { journal_entries: 'journal_entry', chart_of_accounts: 'chart_upsert', opening_balances: 'opening_balance', inventory_adjustments: 'initial_stock', org_inventory_adjustments: 'initial_stock' }[one.target],
          status: 'ready', row_ledger: { first_row: 1, last_row: one.rows.length }, ...(one.date ? { document_header: [{ key: 'date', value: one.date }] } : {}),
        },
      });
      for (let at = 0; at < one.rows.length; at += 5_000) {
        await db().import_staging_rows.createMany({
          data: one.rows.slice(at, at + 5_000).map((data, i) => ({
            ...tenant, run_id: run.id, table_id: table.id, row_ref: `${source.id}:${key}:${at + i + 1}`, row_number: at + i + 1,
            action: 'create', status: 'valid', data: data as Prisma.InputJsonValue,
          })),
        });
      }
      if (one.target === 'chart_of_accounts') for (const [kind, value] of Object.entries(decided)) await answer(store, run.id, table.id, kind, value);
    }
    return {
      run_id: run.id, public_id: run.public_id, ...tenant, user_id: store.user_id, roles: [], permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }

  const answer = (store: SpecStore, run_id: number, table_id: bigint, kind: string, value: string, details?: object) =>
    db().import_decisions.create({
      data: {
        store_id: store.store_id, organization_id: store.organization_id, run_id, table_id, kind, impact: 'high',
        chosen: { value }, chosen_by: 'user', status: 'resolved', ...(details ? { suggested: { value: null, column: null, details } } : {}),
      },
    });
  /** Sheets of entries of the import, in the order of the file. */
  const tablesOf = (job: { run_id: number }): Promise<any[]> => db().import_tables.findMany({ where: { run_id: job.run_id, target_key: 'journal_entries' }, orderBy: { id: 'asc' } });
  const tableOf = async (job: { run_id: number }, n = 0) => (await tablesOf(job))[n];

  async function preview(store: SpecStore, job: ImportApplyJobData, decisions: Record<string, string> = {}, extra?: Partial<RequestContext>, n = 0) {
    const table = await tableOf(job, n);
    const scope = { table_id: String(table.id), decisions, pass: new Map<string, unknown>() } as any;
    const cards = await inStore(store, () => target().decisionCards(scope), extra);
    return { table, cards, scope, plan: scope.pass.get('journal_entries') as JournalPlan };
  }

  /** Answers the cards and leaves the staging as the validation does. */
  async function respond(store: SpecStore, job: ImportApplyJobData, choices: Record<string, Choice> = {}, extra?: Partial<RequestContext>): Promise<string[]> {
    const open: string[] = [];
    for (const n of (await tablesOf(job)).keys()) open.push(...(await respondSheet(store, job, choices, n, extra)));
    return open;
  }
  async function respondSheet(store: SpecStore, job: ImportApplyJobData, choices: Record<string, Choice>, n: number, extra?: Partial<RequestContext>): Promise<string[]> {
    const decisions: Record<string, string> = {};
    for (let pass = 0; pass < 6; pass += 1) {
      const { table, plan, scope } = await preview(store, job, decisions, extra, n);
      const card = plan.pending;
      const choice = card && choices[card.kind];
      if (!card || !choice) {
        const rows = (await db().import_staging_rows.findMany({ where: { table_id: table.id }, orderBy: { row_number: 'asc' } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
        for (const row of await inStore(store, () => target().validateRows(rows, scope), extra)) {
          if (row.action === 'create') continue;
          await db().import_staging_rows.update({ where: { id: BigInt(row.row_id) }, data: { action: row.action, status: row.status, errors: row.issues } });
        }
        return card ? [card.kind] : [];
      }
      decisions[card.kind] = typeof choice === 'string' ? choice : choice(card);
      await answer(store, job.run_id, table.id, card.kind, decisions[card.kind], card.details);
    }
    throw new Error('the cards never end');
  }
  const first: Choice = (card) => card.options[0].value;

  const execute = async (store: SpecStore, job: ImportApplyJobData, now: readonly string[] | 'all' = 'all') => {
    current.granted = now;
    try {
      return await inStore(store, () => runner.execute(job, JOB));
    } finally {
      current.granted = 'all';
      signals.arm(Infinity, 'shutdown');
    }
  };
  async function load(store: SpecStore, sheets: Sheet[], choices: Record<string, Choice> = {}, extra?: Partial<RequestContext>): Promise<ImportApplyJobData> {
    const job = await createRun(store, sheets);
    expect(await respond(store, job, choices, extra)).toEqual([]);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect(await statusOf(job)).toBe('completed');
    return job;
  }

  const entriesOf = (store: SpecStore, where: object = {}): Promise<any[]> =>
    db().accounting_entries.findMany({
      where: { accounting_entity_id: store.entity, ...where },
      include: { accounting_entry_lines: { include: { account: true }, orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    });
  const historical = (store: SpecStore, status = 'posted') => entriesOf(store, { source_type: 'import_journal', status });
  const statusOf = async (job: { run_id: number }) => (await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).status;
  const itemsOf = (job: { run_id: number }): Promise<any[]> =>
    db().import_run_items.findMany({ where: { run_id: job.run_id, entity: 'journal_entries' }, orderBy: { id: 'asc' } });
  const errorsOf = async (job: { run_id: number }): Promise<any[]> =>
    (await db().import_staging_rows.findMany({ where: { run_id: job.run_id, status: 'error' }, orderBy: { id: 'asc' } })).flatMap((r: any) => r.errors ?? []);
  const registerOf = (job: { run_id: number }): Promise<any[]> =>
    db().import_run_effects.findMany({ where: { run_id: job.run_id, item: { entity: INITIAL_STOCK_REGISTER } }, orderBy: { id: 'asc' } });
  const undo = async (store: SpecStore, job: ImportApplyJobData, request: ImportRevertRequest = { scope: 'all' }) => {
    await inStore(store, () => reverts.start(job.public_id, request), { is_super_admin: true });
    const { data, id } = queue.jobs[queue.jobs.length - 1];
    return inStore(store, () => revertRunner.execute(data, id), { is_super_admin: true });
  };

  /** Inventory in the trial balance and in the inventory reconciliation: the two reports of the accountant. */
  async function inventory(store: SpecStore): Promise<number> {
    const { id } = await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, name: 'Octubre 2026' } });
    return inStore(store, async () => {
      const trial = await module.get(AccountingReportsService).getTrialBalance({ fiscal_period_id: id } as any);
      const { accounting_side } = await module.get(InventoryReconciliationService).getInventoryReconciliation({ fiscal_period_id: id } as any);
      const balance = trial.accounts.filter((a: any) => a.account_code.startsWith('1435')).reduce((sum: number, a: any) => sum + a.total_debit - a.total_credit, 0);
      expect(trial.totals.is_balanced).toBe(true);
      expect(Number(accounting_side.total_balance)).toBeCloseTo(balance, 2);
      return balance;
    });
  }

  // ── Initial stock ─────────────────────────────────────────────────────────

  /** `n` initial loads with the entry the module posts (`onInventoryAdjusted`), in October. */
  async function stock(store: SpecStore, amounts: number[], { day = '2026-10-20', imported = true, posted = true } = {}) {
    const slug = `p-${tag}-${++sequence}`;
    const product = await db().products.create({ data: { store_id: store.store_id, name: slug, slug, base_price: 1 } });
    const location = await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: slug, code: `L${sequence}` } });
    const adjustments: { id: number }[] = await db().inventory_adjustments.createManyAndReturn({
      data: amounts.map(() => ({
        organization_id: store.organization_id, product_id: product.id, location_id: location.id, adjustment_type: 'initial_load', quantity_before: 0, quantity_after: 1, quantity_change: 1,
      })),
      select: { id: true },
    });
    const accounts = await db().chart_of_accounts.findMany({ where: { accounting_entity_id: store.entity, code: { in: ['143505', '370505'] } } });
    const account = (code: string) => accounts.find((a: any) => a.code === code).id;
    const covering = await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, start_date: { lte: new Date(day) }, end_date: { gte: new Date(day) } } });
    const written: { id: number }[] = !posted ? [] : await db().accounting_entries.createManyAndReturn({
      data: amounts.map((amount, i) => ({
        organization_id: store.organization_id, store_id: store.store_id, accounting_entity_id: store.entity, entry_number: `AE-2026-${String(500_000 + sequence * 10_000 + i)}`,
        entry_type: 'auto_inventory', source_type: 'inventory.adjusted', source_id: adjustments[i].id, status: 'posted', posted_at: new Date(),
        fiscal_period_id: covering.id, entry_date: new Date(day), total_debit: amount, total_credit: amount, description: `Carga inicial de inventario #${adjustments[i].id}`,
      })),
      select: { id: true },
    });
    await db().accounting_entry_lines.createMany({
      data: written.flatMap(({ id }, i) => [
        { entry_id: id, account_id: account('143505'), debit_amount: amounts[i], credit_amount: 0 },
        { entry_id: id, account_id: account('370505'), debit_amount: 0, credit_amount: amounts[i] },
      ]),
    });
    if (imported) await stockRun(store, adjustments.map((a) => a.id), 'posted');
    return { adjustments: adjustments.map((a) => a.id), entries: written.map((e) => e.id) };
  }
  /** What the import of the stock leaves written: an item and its effects per load. */
  async function stockRun(store: SpecStore, adjustments: number[], ref_status: string, run_id?: number): Promise<void> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = run_id ? { id: run_id } : await db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'completed', completed_at: new Date() } });
    const source = await db().import_sources.create({ data: { ...tenant, run_id: run.id, file_name: 'stock.xlsx', sha256: 'b'.repeat(64), size_bytes: 1, storage_status: 'stored' } });
    const table = await db().import_tables.create({ data: { ...tenant, run_id: run.id, source_id: source.id, table_key: 'stock', target_key: 'inventory_adjustments', movement: 'initial_stock', status: 'applied' } });
    const items: { id: bigint }[] = await db().import_run_items.createManyAndReturn({
      data: adjustments.map((id) => ({ ...tenant, run_id: run.id, table_id: table.id, entity: 'inventory_adjustments', entity_id: id, action: 'stock_set' })),
      select: { id: true },
    });
    await db().import_run_effects.createMany({
      data: items.flatMap((item, i) => [
        { ...tenant, run_id: run.id, item_id: item.id, kind: 'inventory_adjustment', ref_table: 'inventory_adjustments', ref_id: adjustments[i] },
        { ...tenant, run_id: run.id, item_id: item.id, kind: 'accounting_entry', ref_table: 'accounting_entries', amount: 100, ref_status },
      ]),
    });
  }
  /** Voids an entry as another flow would: with its reversal. */
  const reverse = (store: SpecStore, entry_id: number) =>
    withEntryReversalRetry((attempt) =>
      db().$transaction((tx: any) =>
        new ImportEntryReversalAdapter().revert(
          { entry_id, organization_id: store.organization_id, accounting_entity_id: store.entity, user_id: store.user_id, run_number: 1 },
          { tx, revert_public_id: 'other', now: new Date(), attempt },
        ), { isolationLevel: 'Serializable' }),
    );
  /** What undoing the stock import does to its entry and to its record. */
  async function undoStock(store: SpecStore, loads: { adjustments: number[]; entries: number[] }): Promise<void> {
    for (const [i, entry_id] of loads.entries.entries()) {
      await reverse(store, entry_id);
      await db().import_run_effects.updateMany({ where: { kind: 'inventory_adjustment', ref_id: loads.adjustments[i] }, data: { compensated_by_ref_id: loads.adjustments[i] } });
    }
  }
  /** Reversals of an original, wherever its chain goes. */
  async function chainOf(id: number): Promise<string[]> {
    const out: string[] = [];
    for (let at: number | null = id; at !== null; ) {
      const found: any[] = await db().accounting_entries.findMany({ where: { reversal_of_entry_id: at } });
      expect(found.length).toBeLessThanOrEqual(1);
      if (found[0]) out.push(found[0].status);
      at = found[0]?.id ?? null;
    }
    return out;
  }
  const chainsOf = async (ids: number[]): Promise<Record<string, number>> => {
    const direct = await db().accounting_entries.findMany({ where: { reversal_of_entry_id: { in: ids } }, select: { id: true, reversal_of_entry_id: true } });
    const again = await db().accounting_entries.count({ where: { reversal_of_entry_id: { in: direct.map((e: any) => e.id) } } });
    return { originals: ids.length, reversed: direct.length, different: new Set(direct.map((e: any) => e.reversal_of_entry_id)).size, restored: again };
  };
  const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const start = Date.now();
    const out = await fn();
    process.stdout.write(`[u3-11] ${label}: ${Date.now() - start} ms\n`);
    return out;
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
        ChartOfAccountsService, JournalEntriesService, JournalEntryFlowService, FiscalPeriodLifecycleService, FiscalPeriodsService, FiscalProcessReadinessService,
        AccountingReportsService, InventoryReconciliationService,
        ImportTargetRegistry, ChartOfAccountsImportTargetsRegistrar, OpeningBalancesImportTargetsRegistrar, JournalEntriesImportTargetsRegistrar,
        { provide: ImportRunTransitionHooks, useValue: { afterMove: async () => undefined } },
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
    for (const name of ['accounting_entries_entity_number_uidx', 'accounting_entries_source_entity_uq']) expect(INDEXES.some((sql) => sql.includes(name))).toBe(true);
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    const locks = () => new ImportApplyLockService(new FakeRedis() as never);
    runner = new ImportApplyRunner(new ImportApplyRepository(), locks(), registry, new PrismaImportApplyTransactions(prisma), current, signals, clock);
    revertRunner = new ImportRevertRunner(engine, revertStore, revertTx, locks(), new FixedPermissions('all'), new ManualSignals(), clock);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    signals.arm(Infinity, 'shutdown');
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  // ── Cargar ───────────────────────────────────────────────────────────────

  it('tres asientos de la misma contabilidad: los 3 publicados, cada uno con el id de su ítem, su número final y su origen', async () => {
    const store = await readyStore();
    const job = await load(store, [sheet([...pair('CE-1', 100), ...pair('CE-2', 200), ...pair('CE-3', 300)])]);
    const [items, found] = [await itemsOf(job), await historical(store)];
    expect(found).toHaveLength(3);
    expect(items.map((i) => [i.entity_id, i.action])).toEqual(found.map((e) => [e.id, 'posted']));
    expect(found.map((e) => e.source_id)).toEqual(items.map((i) => Number(i.id)));
    for (const [i, e] of found.entries()) {
      expect(e).toMatchObject({ entry_type: 'manual', store_id: store.store_id, description: `Origen: CE-${i + 1}` });
      expect(e.entry_number).toMatch(/^AE-\d{4}-\d{6}$/);
      expect(e.entry_date.toISOString().slice(0, 10)).toBe('2026-10-15');
    }
    expect(await db().import_run_effects.count({ where: { run_id: job.run_id, kind: 'accounting_entry', ref_id: { in: found.map((e) => e.id) } } })).toBe(3);
  });

  it('1.204 cuadrados y 3 descuadrados: carga los 1.204, los 3 quedan con su motivo; deshacer crea 1.204 reversiones', async () => {
    const store = await readyStore();
    const file = Array.from({ length: 1_204 }, (_, i) => pair(`CE-${i}`, 100 + i)).flat();
    for (const n of [1, 2, 3]) file.push(line(`X-${n}`, '510506', 100), line(`X-${n}`, '110505', null, 90));
    const job = await timed('1.204 asientos, cargar', () => load(store, [sheet(file)]));
    expect(await historical(store)).toHaveLength(1_204);
    expect(await db().accounting_entries.count({ where: { accounting_entity_id: store.entity, entry_number: { startsWith: 'IMP-' } } })).toBe(0);
    const outcomes = await db().import_row_outcomes.groupBy({ by: ['outcome', 'failure_code'], where: { run_id: job.run_id }, _count: true });
    expect(outcomes.map((o: any) => [o.outcome, o.failure_code, o._count]).sort()).toEqual([['created', null, 2_408], ['excluded', 'unbalanced', 6]]);

    await timed('1.204 asientos, deshacer', () => undo(store, job));
    expect(await statusOf(job)).toBe('reverted');
    expect(await historical(store)).toEqual([]);
    expect(await db().accounting_entries.count({ where: { accounting_entity_id: store.entity, source_type: 'reversal', status: 'posted' } })).toBe(1_204);
  });

  it('un ítem con id 2.147.483.648: IMPORT_TABLE_SOURCE_ID_RANGE y 0 asientos', async () => {
    const store = await readyStore();
    const job = await createRun(store, [sheet(pair('CE-1', 100))]);
    expect(await respond(store, job)).toEqual([]);
    const [{ last }] = await db().$queryRawUnsafe(`SELECT last_value AS last FROM "import_run_items_id_seq"`);
    try {
      await db().$executeRawUnsafe(`SELECT setval('"import_run_items_id_seq"', 2147483647)`);
      await execute(store, job);
    } finally {
      await db().$executeRawUnsafe(`SELECT setval('"import_run_items_id_seq"', ${last})`);
    }
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_TABLE_SOURCE_ID_RANGE' });
    expect([await entriesOf(store), await itemsOf(job)]).toEqual([[], []]);
  });

  it('contabilidad sin preparar: tarjeta que bloquea y, si se intenta, 0 asientos', async () => {
    const store = await createStore({ puc: false });
    const job = await createRun(store, [sheet(pair('CE-1', 100))]);
    expect((await preview(store, job)).plan.pending).toMatchObject({ kind: 'fiscal_not_ready', options: [], details: { missing: [expect.any(String)] } });
    await execute(store, job);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_FISCAL_NOT_READY' });
    expect(await entriesOf(store)).toEqual([]);
  });

  it('PUC y asientos en la misma importación, con el periodo creado antes de la primera página', async () => {
    const store = await createStore({ puc: false });
    const job = await createRun(store, [{ target: 'chart_of_accounts', rows: [{ code: '110598', name: 'Caja sede' }] }, sheet(pair('CE-1', 100, '15/08/2026', ['510506', '110598']))], { puc_seed: 'seed', puc_intermediate: 'create' });
    expect((await preview(store, job)).cards.map((c) => c.kind)).toEqual(['period']);
    expect(await respond(store, job, { period: first })).toEqual([]);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    const [entry] = await historical(store);
    expect(entry.fiscal_period_id).toBe((await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, name: 'Agosto 2026' } })).id);
  });

  it('`puc_seed = exclude`: ninguna fila carga y cada una dice por qué, también después', async () => {
    const store = await createStore({ puc: false });
    const job = await createRun(store, [{ target: 'chart_of_accounts', rows: [{ code: '110505', name: 'Caja' }] }, sheet(pair('CE-1', 100))], { puc_seed: 'exclude' });
    expect(await respond(store, job)).toEqual([]);
    await execute(store, job);
    expect(await entriesOf(store)).toEqual([]);
    const { table_key } = await tableOf(job);
    expect((await db().import_row_outcomes.findMany({ where: { run_id: job.run_id, table_key } })).map((o: any) => [o.outcome, o.failure_code])).toEqual(Array(2).fill(['excluded', 'excluded_by_decision']));
  });

  it('saldo inicial y asientos en la misma importación: los anteriores al corte se excluyen', async () => {
    const store = await readyStore();
    const opening: Sheet = { target: 'opening_balances', date: '31/10/2026', rows: [{ account_code: '110505', debit: 500, credit: null }, { account_code: '310505', debit: null, credit: 500 }] };
    const job = await createRun(store, [opening, sheet([...pair('OCT', 10), ...pair('NOV', 20, '15/11/2026')])]);
    expect((await preview(store, job)).plan.pending).toMatchObject({ kind: 'opening_overlap', details: { count: 1, cutoff_date: '2026-10-31' } });
    expect(await respond(store, job, { opening_overlap: 'exclude' })).toEqual([]);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect((await historical(store)).map((e) => e.description)).toEqual(['Origen: NOV']);
  });

  it('si algo cambió desde la vista previa, la tabla no carga: todo o nada', async () => {
    const store = await readyStore();
    const job = await createRun(store, [sheet([...pair('OCT', 10), ...pair('NOV', 20, '15/11/2026')])]);
    expect(await respond(store, job)).toEqual([]);
    await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity, name: 'Noviembre 2026' }, data: { status: 'closed' } });
    await execute(store, job);
    expect(await entriesOf(store)).toEqual([]);
    expect((await errorsOf(job)).map((e) => e.message).join()).toContain('Noviembre 2026 está cerrado');
  });

  // ── Deshacer ─────────────────────────────────────────────────────────────

  async function reconcile(store: SpecStore, entry_id: number, way: 'directa' | 'agrupada' | 'ajuste' = 'directa', client: any = db(), closed = false): Promise<void> {
    const bank = await client.bank_accounts.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Banco', account_number: String(++sequence), bank_name: 'Banco' } });
    const movement = await client.bank_transactions.create({ data: { bank_account_id: bank.id, transaction_date: new Date('2026-10-15'), description: 'x', amount: 1, type: 'credit' } });
    const reconciliation = await client.bank_reconciliations.create({ data: { bank_account_id: bank.id, period_start: new Date('2026-10-01'), period_end: new Date('2026-10-31'), opening_balance: 0, statement_balance: 0, ...(closed ? { status: 'completed', completed_at: new Date(), closing_basis: 'ledger' } : {}) } });
    if (way === 'ajuste') {
      await client.bank_reconciliation_adjustments.create({ data: { reconciliation_id: reconciliation.id, concept: 'comision', status: 'approved', amount: 1, accounting_entry_id: entry_id } });
      return;
    }
    await client.bank_reconciliation_matches.create({
      data: {
        reconciliation_id: reconciliation.id, bank_transaction_id: movement.id, match_type: 'manual',
        ...(way === 'directa' ? { accounting_entry_id: entry_id } : { items: { create: [{ accounting_entry_id: entry_id, amount: 1 }] } }),
      },
    });
  }

  it('deshacer uno solo; después el resto: el conciliado queda bloqueado con su motivo', async () => {
    const store = await readyStore();
    const job = await load(store, [sheet([...pair('CE-1', 100), ...pair('CE-2', 200), ...pair('CE-3', 300)])]);
    const [one, two] = await itemsOf(job);
    await undo(store, job, { scope: 'items', item_ids: [Number(one.id)] });
    expect((await itemsOf(job)).map((i) => i.revert_status)).toEqual(['reverted', 'pending', 'pending']);
    expect(await statusOf(job)).toBe('partially_reverted');
    await reconcile(store, two.entity_id);
    await undo(store, job);
    expect((await itemsOf(job)).map((i) => [i.revert_status, i.revert_reason])).toEqual([['reverted', null], ['blocked', 'entry_reconciled'], ['reverted', null]]);
    expect((await historical(store)).map((e) => e.id)).toEqual([two.entity_id]);
  });

  it('con declaración presentada queda bloqueado; uno que ya se anuló a mano sale como «ya revertido» sin otra reversión', async () => {
    const store = await readyStore();
    const job = await load(store, [sheet([...pair('OCT', 100), ...pair('NOV', 200, '15/11/2026')])]);
    const [oct] = await itemsOf(job);
    await reverse(store, oct.entity_id);
    await db().tax_declaration_drafts.create({
      data: {
        organization_id: store.organization_id, store_id: store.store_id, accounting_entity_id: store.entity, declaration_type: 'vat',
        status: 'submitted', period_year: 2026, period_start: new Date('2026-11-01'), period_end: new Date('2026-11-30'),
      },
    });
    await undo(store, job);
    expect((await itemsOf(job)).map((i) => [i.revert_status, i.revert_reason])).toEqual([['reverted', 'already_reverted'], ['blocked', 'declaration_presented']]);
    expect(await db().accounting_entries.count({ where: { accounting_entity_id: store.entity, source_type: 'reversal' } })).toBe(1);
  });

  // ── Inventario inicial (§6.5.1) ──────────────────────────────────────────

  const REVERT: Record<string, Choice> = { auto_entries_overlap: (card) => card.options.find((o) => o.value.startsWith('revert='))!.value };

  it('compra histórica + carga inicial: el inventario cuenta una vez; deshacer lo deja como estaba y deshacer el stock lo deja en 0', async () => {
    const store = await readyStore();
    const loads = await stock(store, [600, 400]);
    expect(await inventory(store)).toBe(1_000);
    const job = await load(store, [sheet(purchase('FC-1', 1_000))], REVERT);
    expect(await inventory(store)).toBe(1_000);
    expect(await Promise.all(loads.entries.map(chainOf))).toEqual([['posted'], ['posted']]);
    const [reversal] = await entriesOf(store, { reversal_of_entry_id: loads.entries[0] });
    expect(reversal).toMatchObject({ source_type: 'reversal', fiscal_period_id: (await october(store)).id, description: expect.stringContaining(REVERSAL_REASON) });
    expect(reversal.entry_date.toISOString().slice(0, 10)).toBe('2026-10-20');
    expect((await registerOf(job)).map((e) => [e.ref_id, e.compensated_by_ref_id])).toEqual(loads.entries.map((id) => [id, null]));
    // The register is neither something to undo nor something it loaded.
    const { preview: seen } = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
    expect(JSON.stringify(seen)).toContain('vuelve a contar');

    await undo(store, job);
    expect(await statusOf(job)).toBe('reverted');
    expect(await inventory(store)).toBe(1_000);
    expect(await Promise.all(loads.entries.map(chainOf))).toEqual([['voided', 'posted'], ['voided', 'posted']]);
    await undoStock(store, loads);
    expect(await inventory(store)).toBe(0);
  });

  it('deshacer solo una parte no lo restablece y lo dice; con el último asiento de inventario vuelve a contar, una sola vez', async () => {
    const store = await readyStore();
    const loads = await stock(store, [1_000]);
    const job = await load(store, [sheet([...purchase('FC-1', 700), ...purchase('FC-2', 300), ...pair('CE-1', 50)])], REVERT);
    const [one, two, plain] = await itemsOf(job);
    const request: ImportRevertRequest = { scope: 'items', item_ids: [Number(one.id)] };
    const { preview: seen } = await inStore(store, () => reverts.preview(job.public_id, request), { is_super_admin: true });
    expect(JSON.stringify(seen)).toContain('El inventario inicial sigue revertido porque queda 1 asiento que lo incluye');
    await undo(store, job, request);
    expect([await inventory(store), await chainOf(loads.entries[0])]).toEqual([300, ['posted']]);
    // In the transaction of the last entry: the step at the end of the undo has nothing to do.
    const settle = jest.spyOn(target(), 'settle').mockResolvedValue({ restored: 0, waiting: 0 });
    await undo(store, job, { scope: 'items', item_ids: [Number(two.id)] });
    expect(settle).toHaveBeenCalled();
    expect([await inventory(store), await chainOf(loads.entries[0])]).toEqual([1_000, ['voided', 'posted']]);
    await undo(store, job, { scope: 'items', item_ids: [Number(plain.id)] });
    expect([await inventory(store), await chainOf(loads.entries[0])]).toEqual([1_000, ['voided', 'posted']]);
  });

  it('archivo sin cuentas de inventario: ni tarjeta ni reversiones', async () => {
    const store = await readyStore();
    const loads = await stock(store, [1_000]);
    const job = await load(store, [sheet(pair('CE-1', 100))]);
    expect([await chainOf(loads.entries[0]), await registerOf(job)]).toEqual([[], []]);
  });

  it('valores distintos: la diferencia se ve en la tarjeta y ningún asiento lleva una línea de cuadre', async () => {
    const store = await readyStore();
    await stock(store, [800], { imported: false });
    const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
    const [card] = (await preview(store, job)).cards;
    expect(card.options[0]).toMatchObject({
      value: expect.stringMatching(new RegExp(`^revert=d20261020s${store.store_id}!~[0-9a-f]{12}$`)), description: expect.stringContaining('diferencia 200'),
    });
    expect(await respond(store, job, REVERT)).toEqual([]);
    await execute(store, job);
    expect(await inventory(store)).toBe(1_000);
    const [entry] = await historical(store);
    expect(entry.accounting_entry_lines.map((l: any) => [l.account.code, Number(l.debit_amount), Number(l.credit_amount)])).toEqual([['143505', 1_000, 0], ['220505', 0, 1_000]]);
  });

  it('saldo contrario: no se ofrece revertir', async () => {
    const store = await readyStore();
    await stock(store, [1_000]);
    const job = await createRun(store, [sheet(pair('FV-1', 300, '05/10/2026', ['510506', '143505']))]);
    const [card] = (await preview(store, job)).cards;
    expect(card.options.map((o) => o.value)).toEqual(['keep']);
    expect(card.message).toContain('dejaría el inventario en −300');
  });

  it('una de varias en un mes cerrado del mismo año: no se ofrece, y si se cierra después de responder no se escribe nada', async () => {
    const store = await readyStore();
    await period(store, 'Septiembre 2026', '2026-09-01', '2026-09-30');
    const early = await stock(store, [400], { day: '2026-09-20' });
    const late = await stock(store, [600]);
    const file = [sheet(purchase('FC-1', 1_000, '05/10/2026'))];
    const answered = await createRun(store, file);
    expect(await respond(store, answered, REVERT)).toEqual([]);
    await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity, name: 'Septiembre 2026' }, data: { status: 'closed' } });

    const [card] = (await preview(store, await createRun(store, file))).cards;
    expect(card.options.map((o) => o.value)).toEqual(['keep']);
    expect(card.message).toContain('Septiembre 2026 está cerrado');

    const before = await db().accounting_entries.count({ where: { accounting_entity_id: store.entity } });
    await execute(store, answered);
    expect((await errorsOf(answered)).length).toBeGreaterThan(0);
    expect(await db().accounting_entries.count({ where: { accounting_entity_id: store.entity } })).toBe(before);
    expect(await Promise.all([...early.entries, ...late.entries].map(chainOf))).toEqual([[], []]);
  });

  it.each(['directa', 'agrupada', 'ajuste'] as const)('carga inicial en una conciliación (%s): no se ofrece sacarla y dice por qué (u5-25)', async (way) => {
    const store = await readyStore();
    const loads = await stock(store, [600, 400]);
    await reconcile(store, loads.entries[1], way);
    const [card] = (await preview(store, await createRun(store, [sheet(purchase('FC-1', 1_000))]))).cards;
    expect(card.options.map((o) => o.value)).toEqual(['keep']);
    expect(card.message).toContain('conciliación');
  });

  it('la conciliación de una carga inicial se completa entre el chequeo y la escritura: la tabla completa se devuelve y ningún asiento cambia (u5-25)', async () => {
    const store = await readyStore();
    const loads = await stock(store, [600, 400]);
    const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    const adapter = ImportEntryReversalAdapter.prototype as any;
    const real = adapter.decide;
    let raced = false;
    jest.spyOn(adapter, 'decide').mockImplementation(async function (this: unknown, ...args: unknown[]) {
      const decision = await real.apply(this, args);
      if (!raced && decision.kind === 'revertible') {
        raced = true;
        await reconcile(store, loads.entries[0], 'directa', args[2], true);
      }
      return decision;
    });
    await execute(store, job);
    expect(raced).toBe(true);
    expect((await errorsOf(job)).map((e) => e.message).join()).toContain('conciliación bancaria');
    expect([await historical(store), await Promise.all(loads.entries.map(chainOf)), await registerOf(job)]).toEqual([[], [[], []], []]);
  });

  it('conciliada después de responder: la tabla completa se devuelve', async () => {
    const store = await readyStore();
    const loads = await stock(store, [600, 400]);
    const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    await reconcile(store, loads.entries[1]);
    await execute(store, job);
    expect((await errorsOf(job)).length).toBeGreaterThan(0);
    expect([await historical(store), await Promise.all(loads.entries.map(chainOf)), await registerOf(job)]).toEqual([[], [[], []], []]);
  });

  it('sin permiso para anular asientos al cargar: 403 y nada cambia', async () => {
    const store = await readyStore();
    const loads = await stock(store, [1_000]);
    const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    await execute(store, job, PERMISSIONS.filter((p) => p !== VOID));
    expect((await errorsOf(job))[0]).toMatchObject({ http_status: 403 });
    expect([await historical(store), await chainOf(loads.entries[0])]).toEqual([[], []]);
  });

  it('una carga inicial que llegó después de responder vuelve a preguntar', async () => {
    const store = await readyStore();
    await stock(store, [1_000]);
    const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    await stock(store, [50]);
    await execute(store, job);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
    expect(await historical(store)).toEqual([]);
  });

  it('inventario de la misma importación sin contabilizar todavía: no carga y lo dice', async () => {
    const store = await readyStore();
    await stock(store, [1_000]);
    const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    const { adjustments } = await stock(store, [70], { imported: false, posted: false });
    await stockRun(store, adjustments, 'emit_pending', job.run_id);
    await execute(store, job);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'IMPORT_TABLE_INITIAL_STOCK_PENDING' });
    expect(await historical(store)).toEqual([]);
    // The reconciler of another spec would find it in the same database.
    await db().import_run_effects.updateMany({ where: { run_id: job.run_id, ref_status: 'emit_pending' }, data: { ref_status: 'posted' } });
  });

  it('inventario de la misma importación: si contabilidad lo dejó por fuera no espera; si su asiento falló, lo dice', async () => {
    const store = await readyStore();
    await stock(store, [1_000]);
    const failure = (source_id: number, error_message: string, event_payload: object) =>
      db().accounting_entry_failures.create({
        data: { organization_id: store.organization_id, store_id: store.store_id, handler_key: 'inventory.adjusted', source_type: 'inventory.adjusted', source_id, error_message, event_payload },
      });
    const run = async (error_message: string, event_payload: object) => {
      const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
      expect(await respond(store, job, REVERT)).toEqual([]);
      const { adjustments } = await stock(store, [70], { imported: false, posted: false });
      await stockRun(store, adjustments, 'pending', job.run_id);
      await failure(adjustments[0], error_message, event_payload);
      await execute(store, job);
      return errorsOf(job);
    };
    expect((await run('Falta la cuenta', {}))[0]).toMatchObject({ code: 'IMPORT_TABLE_INITIAL_STOCK_PENDING', message: expect.stringContaining('resuélvelo en Contabilidad') });
    expect(await historical(store)).toEqual([]);
    expect(await run('SKIPPED_FLOW_OFF', { skip_cause: 'flow_disabled' })).toEqual([]);
    expect(await historical(store)).toHaveLength(1);
  });

  it('inventario y asientos en la misma importación: la respuesta de la vista previa vale cuando la carga inicial ya está en los libros', async () => {
    // The stock of this import is posted today, so the history has to reach this month to be compared with it.
    const today = localDateString(new Date(), DEFAULT_STORE_TIMEZONE);
    const [year, month, day] = today.split('-');
    const store = await createStore();
    await period(store, 'Mes actual', `${year}-${month}-01`, new Date(Date.UTC(Number(year), Number(month), 0)).toISOString().slice(0, 10));
    const job = await createRun(store, [{ target: 'inventory_adjustments', rows: [{ sku: 'A' }] }, sheet(purchase('FC-1', 1_000, `${day}/${month}/${year}`))]);
    const [card] = (await preview(store, job)).cards;
    expect(card.options[0].description).toContain('se compara al cargar');
    expect(await respond(store, job, REVERT)).toEqual([]);
    // What the module of the stock leaves when its table loads, before this one.
    await db().import_tables.updateMany({ where: { run_id: job.run_id, target_key: 'inventory_adjustments' }, data: { status: 'applied' } });
    const loads = await stock(store, [600, 400], { imported: false, day: today });
    await stockRun(store, loads.adjustments, 'posted', job.run_id);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect([(await historical(store)).length, await Promise.all(loads.entries.map(chainOf))]).toEqual([1, [['posted'], ['posted']]]);
  });

  it('dos hojas: se comparan juntas, la carga inicial sale una vez y vuelve con el último asiento de las dos', async () => {
    const store = await readyStore();
    const loads = await stock(store, [600, 400]);
    const file = [sheet(purchase('FC-1', 700)), sheet([...purchase('FC-2', 300), ...pair('CE-1', 10)])];
    const [card] = (await preview(store, await createRun(store, file))).cards;
    expect(card.options[0].value).not.toContain('!');
    expect(card.options[0].description).toContain('coinciden');
    const job = await load(store, file, REVERT);
    expect([await inventory(store), await chainsOf(loads.entries)]).toEqual([1_000, { originals: 2, reversed: 2, different: 2, restored: 0 }]);
    const [one, two] = await itemsOf(job);
    expect(one.table_id).not.toEqual(two.table_id);

    const notice = async (request: ImportRevertRequest) => JSON.stringify((await inStore(store, () => reverts.preview(job.public_id, request), { is_super_admin: true })).preview.notices);
    const request: ImportRevertRequest = { scope: 'items', item_ids: [Number(one.id)] };
    expect(await notice(request)).toContain('queda 1 asiento que lo incluye');
    await undo(store, job, request);
    // The other sheet still says that inventory: the loads stay out, and so they do after the reconciler.
    expect(await inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }))).toEqual({ restored: 0, waiting: 0 });
    expect([await inventory(store), await chainsOf(loads.entries)]).toEqual([300, { originals: 2, reversed: 2, different: 2, restored: 0 }]);
    expect(await notice({ scope: 'all' })).toContain('vuelve a contar');
    await undo(store, job);
    expect(await statusOf(job)).toBe('reverted');
    expect([await inventory(store), await chainsOf(loads.entries)]).toEqual([1_000, { originals: 2, reversed: 2, different: 2, restored: 2 }]);
  });

  it('101 asientos de inventario y una carga inicial que ya no cabe: la vista previa lo dice y no se deshace ninguno', async () => {
    const store = await readyStore();
    const loads = await stock(store, [1_010], { day: '2026-11-10' });
    const file = Array.from({ length: 101 }, (_, i) => purchase(`FC-${i}`, 10)).flat();
    const job = await load(store, [sheet([...file, ...pair('CE-1', 10)])], REVERT);
    await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity, name: 'Noviembre 2026' }, data: { status: 'closed' } });
    const { preview: seen } = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
    expect([seen.to_revert, seen.blocked_total]).toEqual([1, 101]);
    await undo(store, job);
    const items = await itemsOf(job);
    expect(items.filter((i) => i.revert_status === 'blocked' && i.revert_reason === 'period_closed')).toHaveLength(101);
    expect([await historical(store), await chainOf(loads.entries[0])]).toEqual([expect.objectContaining({ length: 101 }), ['posted']]);
  });

  // ── Contabilidad de la organización (§5.5, §6.6) ──────────────────────────

  it('contabilidad de la organización: solo con permisos de tienda no se carga ni se deshace nada; con sus pares sí', async () => {
    const mine = await readyStore({ shared: true });
    await createStore({ puc: false, sister: mine });
    const file = [sheet(pair('CE-1', 10))];
    const job = await createRun(mine, file);
    expect(await respond(mine, job)).toEqual([]);
    await execute(mine, job, PERMISSIONS);
    expect((await errorsOf(job))[0]).toMatchObject({ http_status: 403 });
    expect(await entriesOf(mine)).toEqual([]);

    const done = await createRun(mine, file);
    expect(await respond(mine, done)).toEqual([]);
    await execute(mine, done, SHARED.permissions);
    expect([await errorsOf(done), (await historical(mine)).length]).toEqual([[], 1]);

    const asked = async (extra?: Partial<RequestContext>) => (await inStore(mine, () => reverts.preview(done.public_id, { scope: 'all' }), extra)).preview;
    const seen = await asked();
    expect(seen.missing_permissions).toEqual([{ target: 'journal_entries' }]);
    expect(JSON.stringify(seen.notices)).toContain('Esta reversión afecta la contabilidad de 2 tiendas');
    await expect(inStore(mine, () => reverts.start(done.public_id, { scope: 'all' }))).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(await historical(mine)).toHaveLength(1);
    expect((await asked(SHARED)).missing_permissions).toEqual([]);
    await undo(mine, done);
    expect(await statusOf(done)).toBe('reverted');
  });

  it('contabilidad de la organización: crear un periodo y revertir cargas iniciales también piden el par', async () => {
    const mine = await readyStore({ shared: true });
    const other = await createStore({ puc: false, sister: mine });
    expect(other.entity).toBe(mine.entity);
    const [here, there] = [await stock(mine, [600]), await stock(other, [400])];

    const august = [sheet(pair('CE-1', 10, '15/08/2026'))];
    const without = { permissions: SHARED.permissions.filter((p) => p !== 'organization:accounting:fiscal_periods:create') };
    const closed = await preview(mine, await createRun(mine, august), {}, without);
    expect(closed.cards).toEqual([]);
    expect(JSON.stringify([...closed.plan.rows.values()])).toContain('no tienes permiso para crear el periodo Agosto 2026');
    expect((await preview(mine, await createRun(mine, august), {}, SHARED)).cards.map((c) => c.kind)).toEqual(['period']);

    const file = [sheet(purchase('FC-1', 1_000))];
    const denied = await preview(mine, await createRun(mine, file));
    expect(denied.cards[0].options.map((o) => o.value)).toEqual(['keep']);
    expect(denied.cards[0].message).toContain('permiso para anular asientos de la organización');
    expect(denied.plan.notices.map((n) => n.key)).toContain('imports.notice.organization_accounting');

    // May load in the books of the organization, but not void there.
    const job = await createRun(mine, file);
    expect(await respond(mine, job, REVERT, SHARED)).toEqual([]);
    await execute(mine, job, SHARED.permissions.filter((p) => p !== VOID_SHARED));
    expect((await errorsOf(job))[0]).toMatchObject({ http_status: 403 });
    expect([await historical(mine), await chainOf(here.entries[0]), await chainOf(there.entries[0])]).toEqual([[], [], []]);

    const done = await load(mine, file, REVERT, SHARED);
    expect([await chainOf(here.entries[0]), await chainOf(there.entries[0])]).toEqual([['posted'], ['posted']]);
    await undo(mine, done);
    expect([await chainOf(here.entries[0]), await chainOf(there.entries[0])]).toEqual([['voided', 'posted'], ['voided', 'posted']]);
  });

  it('stock inicial de varias tiendas en la misma importación: la vista previa pregunta por cada una y la respuesta vale al cargar', async () => {
    const today = localDateString(new Date(), DEFAULT_STORE_TIMEZONE);
    const [year, month, day] = today.split('-');
    const mine = await createStore({ shared: true });
    const other = await createStore({ puc: false, sister: mine });
    await period(mine, 'Mes actual', `${year}-${month}-01`, new Date(Date.UTC(Number(year), Number(month), 0)).toISOString().slice(0, 10));
    await db().inventory_locations.create({ data: { organization_id: mine.organization_id, store_id: null, name: 'Central', code: `CEN${sequence}` } });
    const get = registry.get.bind(registry);
    jest.spyOn(registry, 'get').mockImplementation((key) => (key === 'org_inventory_adjustments' ? ({ affectedStoreIds: async () => [mine.store_id, other.store_id] } as any) : get(key)));

    const bring = (rows: Row[]) => createRun(mine, [{ target: 'org_inventory_adjustments', rows }, sheet(purchase('FC-1', 1_000, `${day}/${month}/${year}`))]);
    const central = await preview(mine, await bring([{ sku: 'A', location: 'central' }]), {}, SHARED);
    expect(central.cards[0].options[0].value).toContain('s0');

    const job = await bring([{ sku: 'A' }]);
    const [card] = (await preview(mine, job, {}, SHARED)).cards;
    for (const { store_id } of [mine, other]) expect(card.options[0].value).toContain(`r${job.run_id}s${store_id}`);
    expect(card.options[0].value).not.toContain(`r${job.run_id}s0`);
    expect(await respond(mine, job, REVERT, SHARED)).toEqual([]);
    await db().import_tables.updateMany({ where: { run_id: job.run_id, target_key: 'org_inventory_adjustments' }, data: { status: 'applied' } });
    const loads = [await stock(mine, [600], { imported: false, day: today }), await stock(other, [400], { imported: false, day: today })];
    await stockRun(mine, loads.flatMap((l) => l.adjustments), 'posted', job.run_id);
    await execute(mine, job);
    expect(await errorsOf(job)).toEqual([]);
    expect(await Promise.all(loads.map((l) => chainOf(l.entries[0])))).toEqual([['posted'], ['posted']]);
  });

  it('una carga que otra persona anuló a mano mientras se revertían: la importación no la vuelve a contar', async () => {
    const store = await readyStore();
    const loads = await stock(store, Array(INITIAL_STOCK_IN_TABLE_MAX + 1).fill(10));
    const job = await createRun(store, [sheet(purchase('FC-1', 5_010))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    const takeOut = InitialStockEntries.prototype.takeOut;
    let voided = false;
    jest.spyOn(InitialStockEntries.prototype, 'takeOut').mockImplementation(async function (this: InitialStockEntries, ...args) {
      if (!voided) {
        voided = true;
        await reverse(store, loads.entries[0]);
      }
      return takeOut.apply(this, args);
    });
    await execute(store, job);
    // The figures the person accepted changed: it asks again, and what this import took out comes back.
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
    expect([await chainOf(loads.entries[0]), await chainOf(loads.entries[1])]).toEqual([['posted'], ['voided', 'posted']]);
    expect(await inventory(store)).toBe(5_000);
  });

  it('otra carga a mano del mismo día y la misma tienda después de responder: vuelve a preguntar', async () => {
    const store = await readyStore();
    const loads = await stock(store, [1_000], { imported: false });
    const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    const late = await stock(store, [50], { imported: false });
    await execute(store, job);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
    expect(await Promise.all([...loads.entries, ...late.entries].map(chainOf))).toEqual([[], []]);
  });

  it('un asiento que la vista previa dejó por fuera sigue por fuera aunque su periodo se haya abierto', async () => {
    const store = await readyStore();
    const november = { where: { accounting_entity_id: store.entity, name: 'Noviembre 2026' } };
    await db().fiscal_periods.updateMany({ ...november, data: { status: 'closed' } });
    await stock(store, [1_000]);
    const job = await createRun(store, [sheet([...purchase('FC-1', 1_000), ...purchase('FC-2', 500, '05/11/2026')])]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    await db().fiscal_periods.updateMany({ ...november, data: { status: 'open' } });
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect((await historical(store)).map((e) => e.description)).toEqual(['Origen: FC-1']);
  });

  it('una carga que no cabe no frena a las demás; la hoja avisa hasta que vuelve, y el mes no se cierra mientras falte', async () => {
    const store = await readyStore();
    const [oct, nov] = [await stock(store, [600]), await stock(store, [400], { day: '2026-11-10' })];
    const job = await load(store, [sheet(purchase('FC-1', 1_000))], REVERT);
    // The undo of the entry was cut before its last step.
    const [entry] = await historical(store);
    await reverse(store, entry.id);
    const close = async () => {
      const { id } = await october(store);
      return inStore(store, () => module.get(FiscalPeriodLifecycleService).closePeriod(id, { source: 'accounting' } as any), { is_super_admin: true });
    };
    await expect(close()).rejects.toMatchObject({ message: expect.stringContaining('Inventario inicial revertido') });
    const november = { where: { accounting_entity_id: store.entity, name: 'Noviembre 2026' } };
    await db().fiscal_periods.updateMany({ ...november, data: { status: 'closed' } });
    const settle = () => inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }));
    const waiting = async () => ((await tableOf(job)).decided_by?.notices ?? []).filter((n: any) => n.key === 'imports.notice.initial_stock_waiting');
    expect(await settle()).toEqual({ restored: 1, waiting: 1 });
    expect([await chainOf(oct.entries[0]), await chainOf(nov.entries[0])]).toEqual([['voided', 'posted'], ['posted']]);
    expect(await waiting()).toEqual([expect.objectContaining({ params: expect.objectContaining({ loads: '1', message: expect.stringContaining('Falta 1 carga') }) })]);
    expect(await settle()).toEqual({ restored: 0, waiting: 1 });
    expect(await waiting()).toHaveLength(1);

    await db().fiscal_periods.updateMany({ ...november, data: { status: 'open' } });
    expect(await settle()).toEqual({ restored: 1, waiting: 0 });
    expect([await chainOf(nov.entries[0]), await waiting()]).toEqual([['voided', 'posted'], []]);
    await close();
    expect((await october(store)).status).toBe('closed');
  });

  it('un asiento histórico anulado y restablecido a mano sigue contando: la carga inicial no vuelve', async () => {
    const store = await readyStore();
    const loads = await stock(store, [1_000]);
    const job = await load(store, [sheet(purchase('FC-1', 1_000))], REVERT);
    const [entry] = await historical(store);
    await reverse(store, entry.id);
    await withEntryReversalRetry((attempt) =>
      db().$transaction((tx: any) =>
        new ImportEntryReversalAdapter().restore(
          { entry_id: entry.id, organization_id: store.organization_id, accounting_entity_id: store.entity, user_id: store.user_id, run_number: 1 },
          { tx, revert_public_id: 'other', now: new Date(), attempt },
        ), { isolationLevel: 'Serializable' }),
    );
    expect(await inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }))).toEqual({ restored: 0, waiting: 0 });
    expect([await inventory(store), await chainOf(loads.entries[0])]).toEqual([1_000, ['posted']]);
    const { id } = await october(store);
    await inStore(store, () => module.get(FiscalPeriodLifecycleService).closePeriod(id, { source: 'accounting' } as any), { is_super_admin: true });
    expect((await october(store)).status).toBe('closed');
  });

  it('el stock se deshizo mientras tanto: deshacer los asientos no lo vuelve a contar', async () => {
    const store = await readyStore();
    const loads = await stock(store, [1_000]);
    const job = await load(store, [sheet(purchase('FC-1', 1_000))], REVERT);
    await undoStock(store, loads);
    expect(await inventory(store)).toBe(1_000);
    await undo(store, job);
    expect(await inventory(store)).toBe(0);
    expect(await chainOf(loads.entries[0])).toEqual(['posted']);
  });

  it('si la carga inicial ya no cabe en su fecha, los asientos que la incluyen no se deshacen', async () => {
    const store = await readyStore();
    const loads = await stock(store, [1_000], { day: '2026-11-10' });
    const job = await load(store, [sheet([...purchase('FC-1', 1_000), ...pair('CE-1', 10)])], REVERT);
    await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity, name: 'Noviembre 2026' }, data: { status: 'closed' } });
    await undo(store, job);
    expect((await itemsOf(job)).map((i) => [i.revert_status, i.revert_reason])).toEqual([['blocked', 'period_closed'], ['reverted', null]]);
    expect(await chainOf(loads.entries[0])).toEqual(['posted']);
  });

  it('las cargas de otra organización ni se ven ni se tocan', async () => {
    const [mine, other] = [await readyStore(), await readyStore()];
    const theirs = await stock(other, [1_000]);
    const job = await load(mine, [sheet(purchase('FC-1', 1_000))]);
    expect([await registerOf(job), await chainOf(theirs.entries[0])]).toEqual([[], []]);
  });

  it(`${INITIAL_STOCK_IN_TABLE_MAX} cargas: entran en la transacción de los asientos y vuelven en la del último`, async () => {
    const store = await readyStore();
    const loads = await stock(store, Array(INITIAL_STOCK_IN_TABLE_MAX).fill(10));
    const job = await timed('500 cargas en la transacción, cargar', () => load(store, [sheet(purchase('FC-1', 5_000))], REVERT));
    expect(await chainsOf(loads.entries)).toEqual({ originals: 500, reversed: 500, different: 500, restored: 0 });
    expect(await inventory(store)).toBe(5_000);
    await timed('500 cargas en la transacción, deshacer', () => undo(store, job));
    expect(await statusOf(job)).toBe('reverted');
    expect([await chainsOf(loads.entries), await inventory(store)]).toEqual([{ originals: 500, reversed: 500, different: 500, restored: 500 }, 5_000]);
  });

  it('5.000 cargas: cortada a la mitad sigue donde iba, sin reversiones dobles, y el mes no se cierra mientras tanto', async () => {
    const store = await readyStore();
    const loads = await stock(store, Array(5_000).fill(10));
    const job = await createRun(store, [sheet(purchase('FC-1', 50_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    signals.arm(20, 'shutdown');
    expect(await timed('5.000 cargas, primera mitad', () => execute(store, job))).toBe('chained');
    const half = await chainsOf(loads.entries);
    expect(half.reversed).toBeGreaterThan(500);
    expect(half.reversed).toBeLessThan(5_000);
    expect(await historical(store)).toEqual([]);
    const { id } = await october(store);
    const closing = inStore(store, () => module.get(FiscalPeriodLifecycleService).closePeriod(id, { source: 'accounting' } as any), { is_super_admin: true });
    await expect(closing).rejects.toMatchObject({ message: expect.stringContaining('Inventario inicial revertido, falta publicar los asientos') });

    await timed('5.000 cargas, segunda mitad y publicar', () => execute(store, job));
    expect(await errorsOf(job)).toEqual([]);
    expect(await statusOf(job)).toBe('completed');
    expect([await chainsOf(loads.entries), await inventory(store)]).toEqual([{ originals: 5_000, reversed: 5_000, different: 5_000, restored: 0 }, 50_000]);

    await timed('5.000 cargas, deshacer', () => undo(store, job));
    expect(await statusOf(job)).toBe('reverted');
    expect([await chainsOf(loads.entries), await inventory(store)]).toEqual([{ originals: 5_000, reversed: 5_000, different: 5_000, restored: 5_000 }, 50_000]);
  });

  it('más de 500 y se descarta a la mitad: todas vuelven a contar y no queda rastro', async () => {
    const store = await readyStore();
    const loads = await stock(store, Array(700).fill(10));
    const job = await createRun(store, [sheet(purchase('FC-1', 7_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    signals.arm(3, 'cancel');
    expect(await execute(store, job)).toBe('cancelled');
    const { reversed, restored } = await chainsOf(loads.entries);
    expect(reversed).toBeGreaterThan(0);
    expect(restored).toBe(reversed);
    expect([await inventory(store), await historical(store), await registerOf(job)]).toEqual([7_000, [], []]);
  });

  it('más de 500 y la tabla falla al publicar: vuelven a contar y el mes se puede cerrar', async () => {
    const store = await readyStore();
    const loads = await stock(store, Array(600).fill(10));
    const job = await createRun(store, [sheet(purchase('FC-1', 6_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    jest.spyOn(entries, 'renumberProvisionalEntries').mockRejectedValue(new Error('se cortó'));
    await execute(store, job);
    expect([await chainsOf(loads.entries), await inventory(store)]).toEqual([{ originals: 600, reversed: 600, different: 600, restored: 600 }, 6_000]);
    const { id } = await october(store);
    await inStore(store, () => module.get(FiscalPeriodLifecycleService).closePeriod(id, { source: 'accounting' } as any), { is_super_admin: true });
    expect((await october(store)).status).toBe('closed');
  });

  // ── Lo que quedó pendiente (u5-32) ───────────────────────────────────────

  const reportsOf = () => {
    const access = {
      visible: (public_id: string) => db().import_runs.findFirstOrThrow({ where: { public_id } }),
      context: () => ({ ...RequestContextService.getContext(), is_super_admin: true }),
    };
    return new ImportReportsService(prisma, access as any, registry);
  };
  const downloaded = async (store: SpecStore, job: ImportApplyJobData): Promise<string[][]> => {
    const { buffer } = await inStore(store, () => reportsOf().imported(job.public_id));
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(buffer as any);
    const out: string[][] = [];
    book.worksheets[0].eachRow((row) => out.push((row.values as unknown[]).slice(1).map((v) => String(v ?? ''))));
    return out.slice(1);
  };
  const outcomesOf = async (job: { run_id: number }): Promise<any[]> => db().import_row_outcomes.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } });

  it('«Lo importado» y su descarga traen todas las líneas de cada asiento, y cada fila lleva a su asiento', async () => {
    const store = await readyStore();
    const job = await load(store, [sheet([...pair('CE-1', 100), ...pair('CE-2', 200), ...pair('CE-3', 300)])]);
    const ids = (await historical(store)).map((e) => e.id);
    const items = await itemsOf(job);
    expect(items.map((i) => i.normalized_row.map((r: any) => r.data.account_code))).toEqual(Array(3).fill(['510506', '110505']));
    const file = await downloaded(store, job);
    expect(file.map((r) => r[1].split(':').at(-1))).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(file.every((r) => r[3] === 'Vigente')).toBe(true);
    expect((await outcomesOf(job)).map((r) => [r.outcome, r.entity, r.entity_id])).toEqual(ids.flatMap((id) => Array(2).fill(['created', 'journal_entries', id])));
    // The undo reads the same items: every line says so.
    await undo(store, job);
    expect((await downloaded(store, job)).map((r) => r[3])).toEqual(Array(6).fill('Deshecho'));
  });

  it('documento de 51 caracteres: solo su asiento queda por fuera, con motivo; un nombre de 300 se recorta', async () => {
    const store = await readyStore();
    const party = { third_party_tax_id: '9'.repeat(51), third_party_name: 'Largo' };
    const named = { third_party_tax_id: '900123456-8', third_party_name: 'N'.repeat(300) };
    const job = await load(store, [sheet([
      line('CE-1', '510506', 100, null, undefined, party), line('CE-1', '110505', null, 100),
      line('CE-2', '510506', 50, null, undefined, named), line('CE-2', '110505', null, 50),
    ])]);
    const found = await historical(store);
    expect(found.map((e) => e.description)).toEqual(['Origen: CE-2']);
    expect(found[0].accounting_entry_lines[0]).toMatchObject({ third_party_name: 'N'.repeat(255), third_party_tax_id: '900123456', third_party_dv: '8' });
    expect((await outcomesOf(job)).map((r) => [r.outcome, r.failure_code])).toEqual([
      ['excluded', 'third_party_too_long'], ['excluded', 'third_party_too_long'], ['created', null], ['created', null],
    ]);
  });

  it('CE-1 de 2025 descuadrado y CE-1 de 2026 cuadrado: carga el de 2026', async () => {
    const store = await readyStore();
    await period(store, 'Octubre 2025', '2025-10-01', '2025-10-31');
    await load(store, [sheet([line('CE-1', '510506', 100, null, '10/10/2025'), line('CE-1', '110505', null, 90, '10/10/2025'), ...pair('CE-1', 50)])]);
    expect((await historical(store)).map((e) => [e.entry_date.toISOString().slice(0, 10), Number(e.total_debit)])).toEqual([['2026-10-15', 50]]);
  });

  it('con la tarjeta del inventario sin responder no se crea ningún periodo', async () => {
    const store = await readyStore();
    await stock(store, [1_000]);
    const file = [sheet([...purchase('FC-1', 1_000), ...pair('CE-1', 10, '10/12/2026')])];
    const job = await createRun(store, file);
    expect(await respond(store, job, { ...REVERT, period: 'create' })).toEqual([]);
    await stock(store, [50]);
    await execute(store, job);
    expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
    expect(await db().fiscal_periods.count({ where: { accounting_entity_id: store.entity } })).toBe(2);
    // Answered, it is created as before.
    const again = await load(store, file, { ...REVERT, period: 'create' });
    expect([await statusOf(again), await db().fiscal_periods.count({ where: { accounting_entity_id: store.entity } })]).toEqual(['completed', 3]);
  });

  it('asientos automáticos que llegan después de responder: la hoja no carga y dice qué pasó y qué hacer', async () => {
    const store = await readyStore();
    const job = await createRun(store, [sheet(pair('CE-1', 100))]);
    expect(await respond(store, job)).toEqual([]);
    const { id } = await october(store);
    await db().accounting_entries.create({
      data: {
        organization_id: store.organization_id, store_id: store.store_id, accounting_entity_id: store.entity, entry_number: 'AE-2026-900001', entry_type: 'auto_inventory',
        source_type: 'inventory.adjusted', source_id: 2_000_000_000, status: 'posted', posted_at: new Date(), fiscal_period_id: id, entry_date: new Date('2026-10-20'), total_debit: 5, total_credit: 5,
      },
    });
    await execute(store, job);
    const [error] = await errorsOf(job);
    expect(error).toMatchObject({ code: 'decision_required' });
    expect(error.message).toContain('Después de que revisaste, Vendix contabilizó 1 asiento automático en Octubre 2026');
    expect(error.message).toContain('Revisa la importación y vuelve a cargar');
    expect(await historical(store)).toEqual([]);
  });

  it('con un flujo activo: los mismos eventos, números y orden, con pocas consultas mientras la numeración está tomada', async () => {
    const store = await readyStore();
    const scope = { store_id: store.store_id };
    const flow = await db().workflow_definitions.create({ data: { ...scope, organization_id: store.organization_id, key: 'asientos', name: 'Asientos', status: 'active', created_by_user_id: store.user_id } });
    const version = await db().workflow_versions.create({
      data: { ...scope, definition_id: flow.id, version: 1, schema_version: 'vendix.workflow/v1', definition: {}, definition_hash: '0'.repeat(64), published_by_user_id: store.user_id },
    });
    await db().workflow_definitions.update({ where: { id: flow.id }, data: { published_version_id: version.id } });
    const COUNT = 120;
    const sent = jest.spyOn(PgClient.prototype, 'query');
    const real = entries.renumberProvisionalEntries.bind(entries);
    let queries = 0;
    jest.spyOn(entries, 'renumberProvisionalEntries').mockImplementation(async (...args) => {
      const before = sent.mock.calls.length;
      const out = await real(...args);
      queries = sent.mock.calls.length - before;
      return out;
    });
    await load(store, [sheet(Array.from({ length: COUNT }, (_, i) => pair(`CE-${i + 1}`, 10 + i)).flat())]);
    process.stdout.write(`[u5-32] consultas con la numeración tomada, ${COUNT} asientos: ${queries}\n`);
    const found = await historical(store);
    expect(found.map((e) => [Number(e.total_debit), Number(e.entry_number.split('-')[2])])).toEqual(Array.from({ length: COUNT }, (_, i) => [10 + i, i + 1]));
    const events = await db().workflow_outbox.findMany({ where: scope, orderBy: { id: 'asc' } });
    expect(events.map((e: any) => [e.payload.event, e.payload.business_id, e.payload.context.entry_number])).toEqual(found.map((e) => ['journal_entry.posted', String(e.id), e.entry_number]));
    expect(queries).toBeGreaterThan(0);
    expect(queries).toBeLessThan(COUNT);
  });

  it('más de 500 ya revertidas y se cancela: todas vuelven una sola vez, renovando los candados entre páginas', async () => {
    const store = await readyStore();
    const loads = await stock(store, Array(700).fill(10));
    const job = await createRun(store, [sheet(purchase('FC-1', 7_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    const renew = jest.spyOn(ImportApplyLockService.prototype, 'renewAll');
    let settled = 0;
    const settle = target().settle.bind(target());
    jest.spyOn(target(), 'settle').mockImplementation(async (...args) => {
      const before = renew.mock.calls.length;
      const out = await settle(...args);
      settled = renew.mock.calls.length - before;
      return out;
    });
    // One look at «Cancelar» per page of 100 loads.
    signals.arm(7, 'cancel');
    expect(await execute(store, job)).toBe('cancelled');
    const { reversed, restored } = await chainsOf(loads.entries);
    expect(reversed).toBeGreaterThan(500);
    expect([restored, await inventory(store), await registerOf(job)]).toEqual([reversed, 7_000, []]);
    expect(settled).toBeGreaterThanOrEqual(5);
  });

  it('se corta mientras las devuelve: lo que falta queda para el reconciliador, y vuelve una sola vez', async () => {
    const store = await readyStore();
    const loads = await stock(store, Array(600).fill(10));
    const job = await createRun(store, [sheet(purchase('FC-1', 6_000))]);
    expect(await respond(store, job, REVERT)).toEqual([]);
    jest.spyOn(entries, 'renumberProvisionalEntries').mockRejectedValue(new Error('se cortó'));
    const real = ImportApplyLockService.prototype.renewAll;
    let settling = false;
    const settle = target().settle.bind(target());
    jest.spyOn(target(), 'settle').mockImplementation(async (...args) => {
      settling = true;
      return settle(...args);
    });
    let asked = 0;
    // Another process took a lock after two pages.
    jest.spyOn(ImportApplyLockService.prototype, 'renewAll').mockImplementation(function (this: ImportApplyLockService, ...args) {
      if (settling && (asked += 1) > 1) return Promise.resolve(1);
      return real.apply(this, args);
    });
    await execute(store, job);
    const half = await chainsOf(loads.entries);
    expect([half.reversed, half.restored]).toEqual([600, 200]);
    jest.restoreAllMocks();
    // What the reconciler calls.
    expect(await inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }))).toEqual({ restored: 400, waiting: 0 });
    expect([await chainsOf(loads.entries), await inventory(store)]).toEqual([{ originals: 600, reversed: 600, different: 600, restored: 600 }, 6_000]);
  });

  it('una tienda inactiva no cuenta en «afecta a N tiendas»', async () => {
    const store = await readyStore({ shared: true });
    const sister = await createStore({ puc: false, sister: store });
    const job = await createRun(store, [sheet(pair('CE-1', 100))]);
    const stores = async () => {
      const { scope } = await preview(store, job, {}, SHARED);
      return (await inStore(store, () => target().tableNotices(scope), SHARED)).find((n) => n.key === 'imports.notice.organization_accounting')?.params?.stores;
    };
    expect(await stores()).toBe('2');
    await db().stores.update({ where: { id: sister.store_id }, data: { is_active: false } });
    expect(await stores()).toBe('1');
    // Still shared: it keeps asking for the permission of the organization.
    await execute(store, job, PERMISSIONS);
    expect(await historical(store)).toEqual([]);
  });

  it('el mismo NIT en sus tres formas es un solo tercero en los asientos', async () => {
    const store = await readyStore();
    const forms = ['900123456-8', '900.123.456', '9001234568', '1020304050'];
    await load(store, [sheet(forms.flatMap((third_party_tax_id, i) => [line(`CE-${i}`, '510506', 10, null, undefined, { third_party_tax_id }), line(`CE-${i}`, '110505', null, 10)]))]);
    expect((await historical(store)).map((e) => e.accounting_entry_lines[0].third_party_tax_id)).toEqual(['900123456', '900123456', '900123456', '1020304050']);
  });

  // ── Condiciones de Perla antes de encender (u5-33) ───────────────────────
  //
  // Como contador, quiero cargar mis asientos históricos mientras otra persona
  // cierra el mes, y deshacerlos, sin que el inventario cuente nunca dos veces.
  //
  // Pasos en pantalla: Importador → Cargar; a la vez, Contabilidad → Periodos →
  // «Cerrar» → el importador dice qué mes se cerró, o el cierre espera. Después,
  // «Deshacer» o «Corregir ahora».
  describe('Condiciones de Perla (u5-33)', () => {
    const monthNamed = (store: SpecStore, name: string) => db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, name } });
    const closeMonth = async (store: SpecStore, name = 'Octubre 2026') => {
      const { id } = await monthNamed(store, name);
      return inStore(store, () => module.get(FiscalPeriodLifecycleService).closePeriod(id, { source: 'accounting' } as any), { is_super_admin: true });
    };
    const setMonth = (store: SpecStore, name: string, status: 'open' | 'closed') => db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity, name }, data: { status } });
    const isClosed = async (store: SpecStore, name = 'Octubre 2026') => (await monthNamed(store, name)).status === 'closed';
    const noticesOf = async (job: { run_id: number }, key: string, n = 0): Promise<string[]> =>
      ((await tableOf(job, n)).decided_by?.notices ?? []).filter((x: any) => x.key === `imports.notice.${key}`).map((x: any) => x.params.message);
    /** Inventory in the books at the end of a day, reversals included. */
    async function inventoryAt(store: SpecStore, day: string): Promise<number> {
      const found = await entriesOf(store, { status: { in: ['posted', 'voided'] }, entry_date: { lte: new Date(day) } });
      return found.flatMap((e) => e.accounting_entry_lines).filter((l: any) => l.account.code.startsWith('1435')).reduce((sum: number, l: any) => sum + Number(l.debit_amount) - Number(l.credit_amount), 0);
    }
    /** `then` runs once, with the entries written and the load still open. */
    const onceWritten = (then: () => Promise<unknown>) => {
      const write = entries.importEntries.bind(entries);
      jest.spyOn(entries, 'importEntries').mockImplementationOnce(async (list, options) => {
        const out = await write(list, options);
        await then();
        return out;
      });
    };
    const waitingOn = async (pattern: string): Promise<boolean> => {
      const client = new PgClient({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      try {
        const { rows } = await client.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [pattern]);
        return rows.length > 0;
      } finally {
        await client.end();
      }
    };
    /** The month closes in another session once the load has it: resolves when that close is waiting. */
    const closeWhileNumbering = (store: SpecStore, name: string) => {
      const renumber = entries.renumberProvisionalEntries.bind(entries);
      const out: { closing?: Promise<unknown> } = {};
      jest.spyOn(entries, 'renumberProvisionalEntries').mockImplementationOnce(async (...args) => {
        out.closing = closeMonth(store, name);
        out.closing.catch(() => undefined);
        for (let i = 0; !(await waitingOn('%fiscal_year_lock%')); i += 1) {
          if (i > 200) throw new Error('the close never waited');
          await new Promise((r) => setTimeout(r, 50));
        }
        return renumber(...args);
      });
      return out;
    };
    /** What «Corregir ahora» creates: another import that says which one it comes from. */
    async function retry(store: SpecStore, of: ImportApplyJobData, sheets: Sheet[], choices: Record<string, Choice> = REVERT): Promise<ImportApplyJobData> {
      const job = await createRun(store, sheets);
      await db().import_runs.update({ where: { id: job.run_id }, data: { parent_run_id: of.run_id } });
      expect(await respond(store, job, choices)).toEqual([]);
      return job;
    }
    const loadRetry = async (store: SpecStore, of: ImportApplyJobData, sheets: Sheet[], choices: Record<string, Choice> = REVERT) => {
      const job = await retry(store, of, sheets, choices);
      await execute(store, job);
      expect((await errorsOf(job)).filter((e) => e.severity !== 'warning')).toEqual([]);
      return job;
    };

    // ── Q1 ──

    it('Q1 · el mes se cierra mientras carga: 0 asientos y dice qué mes', async () => {
      const store = await readyStore();
      const job = await createRun(store, [sheet([...pair('OCT', 10), ...pair('NOV', 20, '15/11/2026')])]);
      expect(await respond(store, job)).toEqual([]);
      onceWritten(() => closeMonth(store, 'Noviembre 2026'));
      await execute(store, job);
      expect([await isClosed(store, 'Noviembre 2026'), await entriesOf(store)]).toEqual([true, []]);
      const [{ message }] = await errorsOf(job);
      expect(message).toContain('Noviembre 2026');
      expect(message).not.toContain('inventario inicial');
    });

    it('Q1 · la carga ya tiene el mes: el cierre espera y termina con los asientos adentro', async () => {
      const store = await readyStore();
      const job = await createRun(store, [sheet([...pair('OCT', 10), ...pair('NOV', 20, '15/11/2026')])]);
      expect(await respond(store, job)).toEqual([]);
      const other = closeWhileNumbering(store, 'Noviembre 2026');
      await execute(store, job);
      await other.closing;
      expect([await statusOf(job), await isClosed(store, 'Noviembre 2026'), (await historical(store)).length]).toEqual(['completed', true, 2]);
    });

    it('Q1 · se cierra el mes de la carga inicial, que es otro: 0 asientos, la carga sigue contando y dice el mes', async () => {
      const store = await readyStore();
      const loads = await stock(store, [1_000], { day: '2026-11-10' });
      const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
      expect(await respond(store, job, REVERT)).toEqual([]);
      onceWritten(() => closeMonth(store, 'Noviembre 2026'));
      await execute(store, job);
      expect([await historical(store), await chainOf(loads.entries[0]), await inventoryAt(store, '2026-12-31')]).toEqual([[], [], 1_000]);
      expect((await errorsOf(job))[0].message).toContain('Noviembre 2026');
    });

    // ── Q2 ──

    /** 700 and 300 against 1.000; the second sheet does not load. */
    async function halfLoaded(known?: SpecStore, [first, second] = ['FC-1', 'FC-2']) {
      const store = known ?? (await readyStore());
      const loads = await stock(store, [1_000]);
      const job = await createRun(store, [sheet(purchase(first, 700)), sheet(purchase(second, 300))]);
      expect(await respond(store, job, REVERT)).toEqual([]);
      const write = entries.importEntries.bind(entries);
      jest.spyOn(entries, 'importEntries').mockImplementation(async (list, options) => {
        if (list.some((e) => e.reference === second)) throw new Error('se cortó');
        return write(list, options);
      });
      await execute(store, job);
      jest.restoreAllMocks();
      expect((await tablesOf(job)).map((t) => t.status)).toEqual(['applied', 'failed']);
      return { store, loads, job };
    }
    const DIFFERENCE: Choice = (card) => card.options[0].value;

    it('Q2 · la segunda hoja falla: aviso con lo que falta y el mes no se cierra; al cargar la hoja que falta, sí', async () => {
      const { store, loads, job } = await halfLoaded();
      expect(await inventory(store)).toBe(700);
      expect([await noticesOf(job, 'initial_stock_missing', 0), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual([[], [expect.stringContaining('Faltan $300')]]);
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringContaining('$300') });
      expect(await isClosed(store)).toBe(false);

      await loadRetry(store, job, [sheet(purchase('FC-2', 300))]);
      expect([await inventory(store), await chainOf(loads.entries[0]), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual([1_000, ['posted'], []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('Q2 · faltantes en dos cuentas: la hoja dice los dos, cada uno con su cuenta, y guarda un texto sin cifras', async () => {
      const { store, job } = await halfLoaded();
      const [item] = await db().import_run_items.findMany({ where: { run_id: job.run_id, entity: 'initial_stock_entries' } });
      const { id, ...copy } = item;
      // A register is of one sheet: the other one took out the loads of another account.
      const second = await db().import_run_items.create({ data: { ...copy, table_id: (await tableOf(job, 1)).id, group_key: '14' } });
      for (const { id: _id, item_id: _item, ...effect } of await db().import_run_effects.findMany({ where: { item_id: id } })) {
        // A line covers one account only, the most specific (u5-61): the other one says its own.
        await db().import_run_effects.create({ data: { ...effect, item_id: second.id, value_before: 300 } });
      }
      const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
      await (target() as any).tellMissing(db(), run);
      expect(await noticesOf(job, 'initial_stock_missing', 1)).toEqual([
        expect.stringMatching(new RegExp(`^Faltan \\$300 de inventario en la cuenta ${copy.group_key}:`)),
        expect.stringMatching(/^Faltan \$300 de inventario en la cuenta 14:/),
      ]);
      const { decided_by } = await tableOf(job, 1);
      expect(decided_by.notices[0].params.general).toMatch(/^Falta inventario en tu contabilidad: .*No podrás cerrar ese mes/);
      expect(decided_by.notices[0].params.general).not.toMatch(/\$|AE-/);
    });

    it('Q2 · deshacer la importación también libera el mes', async () => {
      const { store, loads, job } = await halfLoaded();
      await undo(store, job);
      expect([await inventory(store), await chainOf(loads.entries[0]), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual([1_000, ['voided', 'posted'], []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('Q2 · descartar la hoja y aceptar la diferencia: el mes se cierra; con otra diferencia vuelve a preguntar', async () => {
      const { store, job } = await halfLoaded();
      const child = await createRun(store, [sheet(purchase('FC-2', 300))]);
      await db().import_runs.update({ where: { id: child.run_id }, data: { parent_run_id: job.run_id } });
      await db().import_staging_rows.updateMany({ where: { run_id: child.run_id }, data: { excluded: true, status: 'excluded' } });
      const [card] = (await preview(store, child)).cards;
      expect(card).toMatchObject({ kind: 'stock_difference', details: { missing: '300.00' } });
      expect(card.options.map((o) => o.value)).toEqual(['accept:300.00']);
      expect((await preview(store, child, { stock_difference: 'accept:200.00' })).plan.pending?.kind).toBe('stock_difference');
      expect(await respond(store, child, { stock_difference: DIFFERENCE })).toEqual([]);
      await execute(store, child);
      expect(await statusOf(child)).toBe('completed');
      expect([await inventory(store), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual([700, []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    /** «Corregir ahora», «Excluir filas», las tarjetas y «Cargar», con los servicios de las rutas. */
    function screen(store: SpecStore) {
      const extra = { is_super_admin: true };
      const repo = new ImportStagingRepository(prisma);
      const access = new ImportRunAccessService(prisma);
      const decisions = new ImportStagingDecisionsService(prisma);
      const validation = new ImportStagingValidationService(prisma, repo, registry, decisions);
      const view = new ImportRunViewService(prisma, repo, registry, decisions, access, { forStore: async () => ({}) } as any, undefined, undefined, undefined, undefined, undefined, validation);
      const staging = new ImportStagingService(prisma, repo, registry, access, view, validation, decisions);
      const launched: string[] = [];
      const lifecycle = new ImportRunLifecycleService(
        prisma, {} as any, access, view, decisions, {} as any, { launch: async (run: any) => void launched.push(run.public_id) } as any, { secure: async () => [], discardIfEnded: async () => undefined } as any,
      );
      const none = {} as any;
      const control = new ImportRunControlService(none, new PrismaImportApplyTransactions(prisma), new ImportApplyRepository(), none, none, none, { log: async () => undefined } as any, none, none, none);
      const runOf = (public_id: string) => db().import_runs.findUniqueOrThrow({ where: { public_id } });
      return {
        /** The child, with its rows read again. */
        async retry(of: ImportApplyJobData): Promise<string> {
          const { public_id } = await inStore(store, () => control.retryErrors(of.public_id), extra);
          await inStore(store, () => staging.reviewRetried(public_id), extra);
          return public_id;
        },
        /** Answers the open cards, one at a time, typing CARGAR. */
        async answer(public_id: string, choices: Record<string, (options: { value: string }[]) => string>): Promise<string[]> {
          const asked: string[] = [];
          for (let pass = 0; pass < 8; pass += 1) {
            const run = await runOf(public_id);
            const [card] = await db().import_decisions.findMany({ where: { run_id: run.id, status: 'open' }, orderBy: { id: 'asc' } });
            if (!card) return asked;
            asked.push(card.kind);
            const value = choices[card.kind](card.options);
            await expect(inStore(store, () => staging.decide(public_id, card.id, { revision: run.revision, value }), extra)).rejects.toThrow('Escribe CARGAR');
            await inStore(store, () => staging.decide(public_id, card.id, { revision: run.revision, value, typed_confirmation: 'cargar' }), extra);
          }
          throw new Error('the cards never end');
        },
        async leaveOut(public_id: string): Promise<void> {
          const run = await runOf(public_id);
          for (const row of await db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } })) {
            const { revision } = await runOf(public_id);
            await inStore(store, () => staging.setRowExcluded(public_id, row.table_id, row.row_ref, revision, true), extra);
          }
        },
        /** «Cargar», and the load it queues. */
        async load(public_id: string): Promise<ImportApplyJobData> {
          const { revision } = await runOf(public_id);
          await inStore(store, () => lifecycle.confirm(public_id, { revision }), extra);
          expect(launched).toEqual([public_id]);
          const run = await db().import_runs.update({ where: { public_id }, data: { apply_job_id: JOB } });
          const job = { run_id: run.id, public_id, store_id: store.store_id, organization_id: store.organization_id, user_id: store.user_id, roles: [], permissions: PERMISSIONS, request_id: `import-run-${public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString() } as ImportApplyJobData;
          await execute(store, job);
          return job;
        },
      };
    }
    /** What the file of `halfLoaded` has: the retry reads its cells again. */
    async function withCells(job: { run_id: number }): Promise<void> {
      const fields = ['voucher', 'entry_date', 'account_code', 'debit', 'credit'];
      await db().import_tables.updateMany({ where: { run_id: job.run_id }, data: { layout: 'grid', column_map: fields.map((field, column_index) => ({ column_index, header: field, field })) } });
      for (const row of await db().import_staging_rows.findMany({ where: { run_id: job.run_id } })) {
        await db().import_staging_rows.update({ where: { id: row.id }, data: { raw: { cells: fields.map((f) => (row.data[f] === null ? '' : String(row.data[f]))) } } });
      }
    }

    it('Q2 · por los botones: «Corregir ahora» y «Cargar» traen la hoja que falta, y el mes se cierra', async () => {
      const { store, job } = await halfLoaded();
      await withCells(job);
      const at = screen(store);
      const child = await at.retry(job);
      expect(await at.answer(child, {})).toEqual([]);
      const loaded = await at.load(child);
      expect([await errorsOf(loaded), await statusOf(loaded), await inventory(store), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual([[], 'completed', 1_000, []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('Q2 · por los botones: excluir las filas que fallaron y aceptar la diferencia escribiendo CARGAR también lo cierra', async () => {
      const { store, job } = await halfLoaded();
      await withCells(job);
      const at = screen(store);
      const child = await at.retry(job);
      await at.leaveOut(child);
      expect(await at.answer(child, { stock_difference: ([accept]) => accept.value })).toEqual(['stock_difference']);
      const loaded = await at.load(child);
      expect([await statusOf(loaded), await inventory(store), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual(['completed', 700, []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('Q2 · vencidos los 7 días, el cierre ya no ofrece botones que no sirven: dice la salida que queda', async () => {
      const { store, loads, job } = await halfLoaded();
      await db().import_runs.update({ where: { id: job.run_id }, data: { undo_until: new Date(Date.now() - 60_000) } });
      const refused: any = await closeMonth(store).catch((e) => e);
      expect(refused.message).toMatch(/Ya pasaron los 7 días.*anula la reversión de la carga inicial.*contador/);
      expect(refused.message).not.toMatch(/Reintentar|Continuar|deshaz/);
      // That way out works.
      const [reversal] = await db().accounting_entries.findMany({ where: { reversal_of_entry_id: loads.entries[0] } });
      await inStore(store, () => module.get(JournalEntryFlowService).void(reversal.id));
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('u5-51 · vencidos los 7 días y anulada a mano la reversión: el aviso desaparece y el mes se cierra', async () => {
      const { store, loads, job } = await halfLoaded();
      await db().import_runs.update({ where: { id: job.run_id }, data: { undo_until: new Date(Date.now() - 60_000) } });
      const [reversal] = await db().accounting_entries.findMany({ where: { reversal_of_entry_id: loads.entries[0] } });
      await inStore(store, () => module.get(JournalEntryFlowService).void(reversal.id));
      // As the reconciler does.
      await inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }));
      expect([await noticesOf(job, 'initial_stock_missing', 0), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual([[], []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('u5-51 · se deshace el inventario con una hoja faltante: el mes sigue frenado, y el aviso y «Aceptar la diferencia» siguen ahí', async () => {
      const { store, loads, job } = await halfLoaded();
      await undoStock(store, loads);
      await inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }));
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringMatching(/\$300.*aceptar la diferencia/) });
      expect(await noticesOf(job, 'initial_stock_missing', 1)).toEqual([expect.stringContaining('Faltan $300')]);

      const child = await createRun(store, [sheet(purchase('FC-2', 300))]);
      await db().import_runs.update({ where: { id: child.run_id }, data: { parent_run_id: job.run_id } });
      await db().import_staging_rows.updateMany({ where: { run_id: child.run_id }, data: { excluded: true, status: 'excluded' } });
      expect((await preview(store, child)).cards.map((c) => c.kind)).toEqual(['stock_difference']);
      expect(await respond(store, child, { stock_difference: DIFFERENCE })).toEqual([]);
      await execute(store, child);
      expect([await statusOf(child), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual(['completed', []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('u5-51 · la cuenta de inventario cambia a mitad de la importación: la carga ya revertida no sale como que cuenta, y lo que falta se sigue preguntando', async () => {
      const { store, loads, job } = await halfLoaded();
      const other = await db().chart_of_accounts.findFirstOrThrow({
        where: { accounting_entity_id: store.entity, code: { startsWith: '14' }, NOT: { code: { startsWith: '1435' } }, accepts_entries: true, is_active: true }, orderBy: { code: 'asc' },
      });
      const mappings = module.get(AccountMappingService);
      const resolve = mappings.resolve.bind(mappings);
      jest.spyOn(mappings, 'resolve').mockImplementation(async (input: any) => {
        const found: any = await resolve(input);
        return /inventory/.test(input.mapping_key) && found?.account_code?.startsWith('1435') ? { ...found, account_id: other.id, account_code: other.code } : found;
      });
      // The sheet of the same import that is still to load: its load was already taken out, under the other account.
      const own = (await preview(store, job, {}, undefined, 1)).plan;
      expect(own.notices.filter((n) => n.key.endsWith('initial_stock_elsewhere'))).toEqual([]);
      const excluded = await createRun(store, [sheet(purchase('FC-2', 300))]);
      await db().import_runs.update({ where: { id: excluded.run_id }, data: { parent_run_id: job.run_id } });
      await db().import_staging_rows.updateMany({ where: { run_id: excluded.run_id }, data: { excluded: true, status: 'excluded' } });
      const { plan } = await preview(store, excluded);
      expect(plan.notices.filter((n) => n.key.endsWith('initial_stock_elsewhere'))).toEqual([]);
      expect(plan.pending).toMatchObject({ kind: 'stock_difference', details: { missing: '300.00' } });
      expect(await respond(store, excluded, { stock_difference: DIFFERENCE })).toEqual([]);
      await execute(store, excluded);
      expect([await statusOf(excluded), await chainOf(loads.entries[0]), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual(['completed', ['posted'], []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it.each([['en cero', 0, []], ['con otra diferencia', 50, ['decision_required']]] as const)('u5-57 · se acepta la diferencia de una cuenta y aparece otra pendiente %s: solo pregunta si falta algo más', async (_name, more, asks) => {
      const { store, job } = await halfLoaded();
      const [apart] = await itemsOf(await load(store, [sheet(pair('CE-8', 10))]));
      const child = await createRun(store, [sheet([...pair('CE-9', 10), ...purchase('FC-2', 300)])]);
      await db().import_runs.update({ where: { id: child.run_id }, data: { parent_run_id: job.run_id } });
      // Without the inventory: only the other entry loads.
      await db().import_staging_rows.updateMany({ where: { run_id: child.run_id, row_number: { gte: 3 } }, data: { excluded: true, status: 'excluded' } });
      expect(await respond(store, child, { stock_difference: DIFFERENCE })).toEqual([]);
      const [{ id, ...copy }] = await db().import_run_items.findMany({ where: { run_id: job.run_id, entity: 'initial_stock_entries' } });
      const [{ id: _item, ...written }] = await db().import_run_items.findMany({ where: { run_id: job.run_id, entity: 'journal_entries' } });
      const filled = (row: object) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
      // A register is of one sheet: another one of the import, which loaded an entry without inventory.
      const { id: _table, ...sheet_ } = await tableOf(job, 0);
      const { id: table_id } = await db().import_tables.create({ data: { ...sheet_, table_key: 'x:s9' } });
      await db().import_run_items.create({ data: { ...filled(written), table_id, entity_id: apart.entity_id } });
      const second = await db().import_run_items.create({ data: { ...copy, table_id, group_key: '1298' } });
      for (const { id: _id, item_id: _item, ...effect } of await db().import_run_effects.findMany({ where: { item_id: id } })) {
        await db().import_run_effects.create({ data: { ...effect, item_id: second.id, value_before: more } });
      }
      // A sheet left out afterwards had said yes to the difference of the other account.
      const { id: _own, ...left } = await tableOf(child, 0);
      const { id: other_id } = await db().import_tables.create({ data: { ...filled(left), table_key: 'x:s8', status: 'skipped' } });
      const [{ id: _card, ...said }] = await db().import_decisions.findMany({ where: { run_id: child.run_id, kind: 'stock_difference' } });
      await db().import_decisions.create({ data: { ...filled(said), table_id: other_id, suggested: { ...said.suggested, details: { ...said.suggested?.details, account: '1298' } } } });
      await execute(store, child);
      expect([...new Set((await errorsOf(child)).map((e) => e.code))]).toEqual(asks);
      const accepted = async (item_id: bigint) => (await db().import_run_effects.findMany({ where: { item_id } })).map((e: any) => (e.value_after === null ? null : Number(e.value_after)));
      expect([await accepted(id), await accepted(second.id)]).toEqual([[asks.length ? null : 300], [null]]);
      if (asks.length === 0) {
        await closeMonth(store);
        expect(await isClosed(store)).toBe(true);
      }
    });

    it('u5-57 · una sola cuenta pendiente que ya no es la de hoy: la tarjeta y el resultado la nombran', async () => {
      const { store, job } = await halfLoaded();
      const other = await db().chart_of_accounts.findFirstOrThrow({
        where: { accounting_entity_id: store.entity, code: { startsWith: '14' }, NOT: { code: { startsWith: '1435' } }, accepts_entries: true, is_active: true }, orderBy: { code: 'asc' },
      });
      const child = await createRun(store, [sheet(purchase('FC-2', 300))]);
      await db().import_runs.update({ where: { id: child.run_id }, data: { parent_run_id: job.run_id } });
      await db().import_staging_rows.updateMany({ where: { run_id: child.run_id }, data: { excluded: true, status: 'excluded' } });
      const card = async () => (await preview(store, child)).cards.find((c) => c.kind === 'stock_difference')!.message;
      const told = async () => {
        await inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }));
        return (await noticesOf(job, 'initial_stock_missing', 1))[0];
      };
      expect([await card(), await told()]).toEqual([expect.not.stringContaining('en la cuenta'), expect.not.stringContaining('en la cuenta')]);
      const mappings = module.get(AccountMappingService);
      const resolve = mappings.resolve.bind(mappings);
      jest.spyOn(mappings, 'resolve').mockImplementation(async (input: any) => {
        const found: any = await resolve(input);
        return /inventory/.test(input.mapping_key) && found?.account_code?.startsWith('1435') ? { ...found, account_id: other.id, account_code: other.code } : found;
      });
      expect([await card(), await told()]).toEqual([expect.stringContaining('$300 menos en la cuenta 1435'), expect.stringContaining('Faltan $300 de inventario en la cuenta 1435')]);
    });

    // ── u5-61 · lo que Perla pide antes de encender los asientos ──

    /** $300 missing in 14 and in `deep`, which 14 contains. */
    async function owingInTwo(deep: string) {
      const { store, job } = await halfLoaded();
      const [{ id, ...copy }] = await db().import_run_items.findMany({ where: { run_id: job.run_id, entity: 'initial_stock_entries' } });
      await db().import_run_items.update({ where: { id }, data: { group_key: deep } });
      const second = await db().import_run_items.create({ data: { ...copy, table_id: (await tableOf(job, 1)).id, group_key: '14' } });
      for (const { id: _id, item_id: _item, ...effect } of await db().import_run_effects.findMany({ where: { item_id: id } })) {
        await db().import_run_effects.create({ data: { ...effect, item_id: second.id, value_before: 300 } });
      }
      const child = async (amount: number) => {
        const created = await createRun(store, [sheet(purchase('FC-2', amount))]);
        await db().import_runs.update({ where: { id: created.run_id }, data: { parent_run_id: job.run_id } });
        return created;
      };
      return { store, job, child };
    }

    it.each(['143505', '1435'])('u5-61 · $300 sobre faltantes de $300 en 14 y %s: cubren la más específica y faltan $300 en 14', async (deep) => {
      const { store, job, child } = await owingInTwo(deep);
      const run = await child(300);
      const { plan } = await preview(store, run);
      expect(plan.pending).toMatchObject({ kind: 'stock_difference', details: { missing: '300.00', account: '14' }, message: expect.stringContaining('$300 menos en la cuenta 14') });
      expect(plan.pending!.message).not.toContain(deep);
      // The other sheet is still the one that failed: it says what is left in the account above.
      expect(await respond(store, run, { stock_difference: DIFFERENCE })).toEqual([]);
      await execute(store, run);
      expect(await statusOf(run)).toBe('completed');
      const accepted = Object.fromEntries((await db().import_run_effects.findMany({ where: { run_id: job.run_id, item: { entity: INITIAL_STOCK_REGISTER } }, include: { item: true } })).map((e: any) => [e.item.group_key, e.value_after && Number(e.value_after)]));
      expect(accepted).toEqual({ [deep]: null, 14: 300 });
      await db().import_run_effects.updateMany({ where: { run_id: job.run_id }, data: { value_after: null } });
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringContaining('le faltan $300') });
      await inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }));
      expect(await noticesOf(job, 'initial_stock_missing', 1)).toEqual([expect.stringMatching(/^Faltan \$300 de inventario en la cuenta 14:/)]);
    });

    it.each(['143505', '1435'])('u5-61 · $600 sobre faltantes de $300 en 14 y %s: no falta ni sobra nada', async (deep) => {
      const { store, job, child } = await owingInTwo(deep);
      const run = await child(600);
      expect(await respond(store, run)).toEqual([]);
      await execute(store, run);
      expect([await errorsOf(run), await statusOf(run), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual([[], 'completed', []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('u5-61 · un asiento de la importación que se anula a mano después no vuelve a faltar', async () => {
      const { store, job } = await halfLoaded();
      await loadRetry(store, job, [sheet(purchase('FC-2', 300))]);
      const last = (await historical(store)).at(-1);
      await inStore(store, () => module.get(JournalEntryFlowService).void(last.id));
      await inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }));
      expect(await noticesOf(job, 'initial_stock_missing', 1)).toEqual([]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    /** An entry the accountant writes in Contabilidad → Asientos and posts. */
    async function byHand(store: SpecStore, debit: number, { day = '2026-10-31', codes = ['143505', '370505'], type = 'adjustment' } = {}): Promise<number> {
      const accounts = await db().chart_of_accounts.findMany({ where: { accounting_entity_id: store.entity, code: { in: codes } } });
      const { id: fiscal_period_id } = await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, start_date: { lte: new Date(day) }, end_date: { gte: new Date(day) } } });
      const [on, off] = codes.map((code) => accounts.find((a: any) => a.code === code).id);
      return inStore(store, async () => {
        const created: any = await entries.create({
          entry_type: type, fiscal_period_id, entry_date: day, description: 'Ajuste del inventario inicial',
          lines: [{ account_id: on, debit_amount: debit, credit_amount: 0 }, { account_id: off, debit_amount: 0, credit_amount: debit }],
        } as any);
        await module.get(JournalEntryFlowService).post(created.id);
        return created.id;
      }, { is_super_admin: true });
    }
    const overdue = (job: { run_id: number }) => db().import_runs.update({ where: { id: job.run_id }, data: { undo_until: new Date(Date.now() - 60_000) } });

    it.each(['adjustment', 'manual'])('u5-61 · a los 7 días con el inventario ya deshecho: manda al ajuste del contador, y ese asiento (%s) libera el mes', async (type) => {
      const { store, loads, job } = await halfLoaded();
      await undoStock(store, loads);
      await overdue(job);
      const settle = () => inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }));
      await settle();
      const refused: any = await closeMonth(store).catch((e) => e);
      const [notice] = await noticesOf(job, 'initial_stock_missing', 1);
      for (const text of [refused.message, notice]) {
        expect(text).toMatch(/pide a tu contador un ajuste por el faltante \(\$300\) en la cuenta de inventario \(1435\), en un solo asiento con fecha de Octubre 2026/);
        expect(text).toMatch(/No anules la reversión de la carga inicial: ese inventario \(\$1\.000\) ya lo deshiciste en bodega y volvería a tus libros sin que lo tengas/);
        expect(text).not.toMatch(/Corregir ahora|Continuar|, anula la reversión/);
      }
      const { general } = (await tableOf(job, 1)).decided_by.notices[0].params;
      expect(general).toMatch(/pide a tu contador un ajuste por el faltante en la cuenta de inventario/);
      expect(general).not.toContain('$');

      // Another amount, another month or another account is not that adjustment.
      await byHand(store, 299, { type });
      await byHand(store, 300, { type, day: '2026-11-30' });
      await byHand(store, 300, { type, codes: ['510506', '110505'] });
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringContaining('$300') });

      const id = await byHand(store, 300, { type });
      await settle();
      expect(await noticesOf(job, 'initial_stock_missing', 1)).toEqual([]);
      // Voided, it does not count any more.
      await inStore(store, () => module.get(JournalEntryFlowService).void(id));
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringContaining('$300') });
      await byHand(store, 300, { type });
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it.each([['parte', 300, true], ['todo', 0, false]] as const)('u5-61 · a los 7 días, con el inventario deshecho y los asientos anulados a mano, trajeron %s: nunca aconseja anular la reversión', async (_name, owes, waits) => {
      const { store, loads, job } = await halfLoaded();
      if (!waits) await loadRetry(store, job, [sheet(purchase('FC-2', 300))]);
      for (const { id } of await historical(store)) await inStore(store, () => module.get(JournalEntryFlowService).void(id));
      await undoStock(store, loads);
      // In time there are still buttons: it waits as ever.
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringContaining('deshaz la importación en el Importador') });
      await db().import_runs.updateMany({ where: { store_id: store.store_id }, data: { undo_until: new Date(Date.now() - 60_000) } });
      if (waits) {
        const refused: any = await closeMonth(store).catch((e) => e);
        expect(refused.message).toMatch(/un ajuste por el faltante \(\$300\).*No anules la reversión de la carga inicial/);
        await byHand(store, owes);
      }
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('u5-61 · a los 7 días, con una parte deshecha, otra en bodega y los asientos anulados a mano: manda a traer solo la que sigue en bodega, y eso libera el mes', async () => {
      const store = await readyStore();
      const [gone, kept] = [await stock(store, [600]), await stock(store, [400])];
      const job = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
      expect(await respond(store, job, REVERT)).toEqual([]);
      await execute(store, job);
      for (const { id } of await historical(store)) await inStore(store, () => module.get(JournalEntryFlowService).void(id));
      await undoStock(store, gone);
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringContaining('deshaz la importación en el Importador') });
      await overdue(job);
      const refused: any = await closeMonth(store).catch((e) => e);
      expect(refused.message).toMatch(/anule solo la reversión de la carga inicial que sigue en bodega.*No anules la de lo que ya deshiciste en bodega \(\$600\)/);
      expect(refused.message).not.toMatch(/deshaz la importación|Corregir ahora/);

      const back = await db().accounting_entries.findFirstOrThrow({ where: { reversal_of_entry_id: kept.entries[0] } });
      await inStore(store, () => module.get(JournalEntryFlowService).void(back.id));
      await closeMonth(store);
      // «Anular» in Contabilidad keeps the month and takes the date of today: the reconciliation, by date, sees it later.
      const { id: fiscal_period_id } = await db().fiscal_periods.findFirstOrThrow({ where: { accounting_entity_id: store.entity, name: 'Octubre 2026' } });
      const { accounts } = await inStore(store, () => module.get(AccountingReportsService).getTrialBalance({ fiscal_period_id } as any));
      const left = accounts.filter((a: any) => a.account_code.startsWith('1435')).reduce((sum: number, a: any) => sum + a.total_debit - a.total_credit, 0);
      expect([await isClosed(store), left]).toEqual([true, 400]);
    });

    it('u5-61 · dos importaciones con el mismo faltante en el mismo mes: un ajuste libera una sola', async () => {
      const { store, loads, job } = await halfLoaded();
      const second = await halfLoaded(store, ['FC-3', 'FC-4']);
      for (const own of [loads, second.loads]) await undoStock(store, own);
      for (const own of [job, second.job]) await overdue(own);
      await byHand(store, 300);
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringContaining('le faltan $300') });
      await byHand(store, 300);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('u5-61 · antes de los 7 días, o con la mercancía todavía en bodega, un asiento a mano no reemplaza la hoja que falta', async () => {
      const inTime = await halfLoaded();
      await undoStock(inTime.store, inTime.loads);
      await byHand(inTime.store, 300);
      await expect(closeMonth(inTime.store)).rejects.toMatchObject({ message: expect.stringContaining('«Corregir ahora»') });
      const kept = await halfLoaded();
      await overdue(kept.job);
      await byHand(kept.store, 300);
      await expect(closeMonth(kept.store)).rejects.toMatchObject({ message: expect.stringContaining('anula la reversión de la carga inicial y pide a tu contador') });
    });

    it('Q2 · la carga se cancela entre dos hojas: el aviso y el cierre nombran «Continuar»', async () => {
      const store = await readyStore();
      await stock(store, [1_000]);
      const job = await createRun(store, [sheet(purchase('FC-1', 700)), sheet(purchase('FC-2', 300))]);
      expect(await respond(store, job, REVERT)).toEqual([]);
      // Cancelled as soon as the first sheet is in the books.
      onceWritten(async () => signals.arm(0, 'cancel'));
      await execute(store, job);
      expect([(await historical(store)).length, await statusOf(job), (await tablesOf(job)).map((t) => t.status)[0]]).toEqual([1, 'partial', 'applied']);
      expect([...(await noticesOf(job, 'initial_stock_missing', 0)), ...(await noticesOf(job, 'initial_stock_missing', 1))]).toEqual([expect.stringMatching(/Faltan \$300.*«Continuar»/)]);
      await expect(closeMonth(store)).rejects.toMatchObject({ message: expect.stringMatching(/\$300.*«Continuar»/) });
    });

    it('Q2 · tres hojas y falla la segunda: la tercera tampoco carga y dice que fue por la otra', async () => {
      const store = await readyStore();
      await stock(store, [1_000]);
      const job = await createRun(store, [sheet(purchase('FC-1', 500)), sheet(purchase('FC-2', 200)), sheet(purchase('FC-3', 300))]);
      for (const [i, t] of (await tablesOf(job)).entries()) await db().import_tables.update({ where: { id: t.id }, data: { locator: ['Enero', 'Febrero', 'Marzo'][i] } });
      expect(await respond(store, job, REVERT)).toEqual([]);
      const write = entries.importEntries.bind(entries);
      jest.spyOn(entries, 'importEntries').mockImplementation(async (list, options) => {
        if (list.some((e) => e.reference === 'FC-2')) throw new Error('se cortó');
        return write(list, options);
      });
      await execute(store, job);
      expect([(await tablesOf(job)).map((t) => t.status), await inventory(store)]).toEqual([['applied', 'failed', 'failed'], 500]);
      const third = (await tableOf(job, 2)).id;
      const [row] = await db().import_staging_rows.findMany({ where: { table_id: third, status: 'error' } });
      expect(row.errors.map((e: any) => e.message).join(' ')).toMatch(/antes falló otra hoja.*«Febrero».*Corregir ahora/);
    });

    it('Q2 · lo que ya estaba deshecho cuando salió la carga no cuenta como traído: sin «Sobran $700»', async () => {
      const { store, job } = await halfLoaded();
      const child = await createRun(store, [sheet(purchase('FC-2', 300))]);
      await db().import_runs.update({ where: { id: child.run_id }, data: { parent_run_id: job.run_id } });
      await undo(store, job);
      expect(await inventory(store)).toBe(1_000);
      expect(await respond(store, child, REVERT)).toEqual([]);
      await execute(store, child);
      expect([await errorsOf(child), await inventory(store)]).toEqual([[], 300]);
      expect([await noticesOf(child, 'initial_stock_missing'), await noticesOf(job, 'initial_stock_missing', 1)]).toEqual([[], []]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('cartera de otra tienda de los mismos libros: el aviso al deshacer también la cuenta; la de otra contabilidad no', async () => {
      const store = await createStore({ shared: true });
      await period(store, 'Octubre 2026', '2026-10-01', '2026-10-31');
      const job = await load(store, [sheet(pair('SI-1', 80, '15/10/2026', ['130505', '110505']))], {}, SHARED);
      const said = async () => (await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true })).preview.notices.filter((n) => n.includes('Cargaste cartera'));
      expect(await said()).toEqual([]);
      /** What a portfolio loaded without its entry, because the history had it, leaves written. */
      const portfolioOf = async (owner: SpecStore, amount: number) => {
        const tenant = { store_id: owner.store_id, organization_id: owner.organization_id };
        const run = await db().import_runs.create({ data: { ...tenant, user_id: owner.user_id, number: ++sequence, status: 'completed', completed_at: new Date() } });
        const source = await db().import_sources.create({ data: { ...tenant, run_id: run.id, file_name: 'cartera.xlsx', sha256: 'c'.repeat(64), size_bytes: 1, storage_status: 'stored' } });
        const table = await db().import_tables.create({ data: { ...tenant, run_id: run.id, source_id: source.id, table_key: 'c', target_key: 'receivables_opening', movement: 'opening_receivable', status: 'applied' } });
        const item = await db().import_run_items.create({ data: { ...tenant, run_id: run.id, table_id: table.id, entity: 'receivables_opening', entity_id: 1, action: 'created' } });
        await db().import_run_effects.create({ data: { ...tenant, run_id: run.id, item_id: item.id, kind: 'accounting_entry', ref_table: 'accounting_entries', amount, ref_status: 'skipped_by_decision' } });
        await answer(owner, run.id, table.id, 'portfolio_overlap', `included:${amount}:${amount}`, { account: '1305' });
      };
      await portfolioOf(await createStore({ puc: false }), 999);
      expect(await said()).toEqual([]);
      await portfolioOf(await createStore({ sister: store, puc: false }), 80);
      expect(await said()).toEqual([expect.stringContaining('por $80 sin asiento')]);
    });

    // ── Q3 y N3 ──

    /** Moves the debit of a load to another account, as with «Partidas por clasificar» or another mapping. */
    async function elsewhere(store: SpecStore, entry_id: number, code: string): Promise<void> {
      const { id: account_id } = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, code } });
      await db().accounting_entry_lines.updateMany({ where: { entry_id, debit_amount: { gt: 0 } }, data: { account_id } });
    }

    it('Q3 · una carga inicial fuera de la cuenta de inventario no se revierte y el aviso la nombra: sola y junto a una normal', async () => {
      const store = await readyStore();
      const lost = await stock(store, [400]);
      await elsewhere(store, lost.entries[0], '110505');
      const said = [expect.stringMatching(/1 carga inicial.*\$400.*110505.*Contabilidad/)];
      const alone = await createRun(store, [sheet(purchase('FC-1', 1_000))]);
      const seen = await preview(store, alone);
      expect(seen.cards).toEqual([]);
      expect(seen.plan.notices.filter((n) => n.key.endsWith('initial_stock_elsewhere')).map((n) => n.params?.message)).toEqual(said);
      // Also with a file that moves no inventory: its equity is there all the same.
      const plain = await preview(store, await createRun(store, [sheet(pair('CE-1', 10))]));
      expect(plain.plan.notices.filter((n) => n.key.endsWith('initial_stock_elsewhere'))).toHaveLength(1);

      const normal = await stock(store, [1_000]);
      const job = await load(store, [sheet(purchase('FC-1', 1_000))], REVERT);
      expect([await chainOf(lost.entries[0]), await chainOf(normal.entries[0]), await inventory(store)]).toEqual([[], ['posted'], 1_000]);
      expect(await noticesOf(job, 'initial_stock_elsewhere')).toEqual(said);
    });

    it('u5-57 · el aviso de la carga inicial en otra cuenta sigue mientras quede un asiento vivo, y se va cuando se deshacen todos', async () => {
      const store = await readyStore();
      const lost = await stock(store, [400]);
      await elsewhere(store, lost.entries[0], '110505');
      const job = await load(store, [sheet([...pair('CE-1', 10), ...pair('CE-2', 20, '10/11/2026')])]);
      const told = [expect.stringMatching(/1 carga inicial.*110505/)];
      expect([(await historical(store)).length, await noticesOf(job, 'initial_stock_elsewhere')]).toEqual([2, told]);
      await setMonth(store, 'Octubre 2026', 'closed');
      await undo(store, job);
      expect((await itemsOf(job)).map((i) => i.revert_status).sort()).toEqual(['blocked', 'reverted']);
      expect(await noticesOf(job, 'initial_stock_elsewhere')).toEqual(told);
      await setMonth(store, 'Octubre 2026', 'open');
      await undo(store, job);
      expect((await itemsOf(job)).map((i) => i.revert_status)).toEqual(['reverted', 'reverted']);
      expect(await noticesOf(job, 'initial_stock_elsewhere')).toEqual([]);
    });

    it('N3 · el archivo mueve inventario solo en otra cuenta del grupo: aviso con la cuenta y su valor, sin reversión', async () => {
      const store = await readyStore();
      const loads = await stock(store, [1_000]);
      const { code } = await db().chart_of_accounts.findFirstOrThrow({
        where: { accounting_entity_id: store.entity, code: { startsWith: '14' }, NOT: { code: { startsWith: '1435' } }, accepts_entries: true, is_active: true }, orderBy: { code: 'asc' },
      });
      const rows = [sheet(pair('FC-1', 250, '05/10/2026', [code, '220505']))];
      const { cards, plan } = await preview(store, await createRun(store, rows));
      expect(cards).toEqual([]);
      expect(plan.notices.filter((n) => n.key.endsWith('inventory_other_accounts')).map((n) => n.params?.message)).toEqual([expect.stringMatching(new RegExp(`${code}.*\\$250`))]);
      await load(store, rows);
      expect(await chainOf(loads.entries[0])).toEqual([]);
    });

    // ── N1 ──

    it('N1 · histórico de un mes cerrado y carga en uno abierto: bloqueado y nada escrito; al reabrir se deshace y cada corte cuenta una vez', async () => {
      const store = await readyStore();
      const loads = await stock(store, [1_000], { day: '2026-11-10' });
      const job = await load(store, [sheet([...purchase('FC-1', 1_000), ...pair('CE-1', 10)])], REVERT);
      const cuts = () => Promise.all(['2026-10-31', '2026-11-30', '2027-12-31'].map((day) => inventoryAt(store, day)));
      expect(await cuts()).toEqual([1_000, 1_000, 1_000]);
      await closeMonth(store);
      const seen = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
      const [entry] = await historical(store);
      // The other one may wait too, if no open month covers today.
      expect(seen.preview.blocked_records![0].message).toMatch(new RegExp(`${entry.entry_number}.*\\$1.000.*Octubre 2026.*Reabre Octubre 2026`));

      await undo(store, job);
      // The one that moves no inventory goes out as always, with the date of today or in its month.
      expect((await itemsOf(job)).map((i) => [i.revert_status, i.revert_reason])).toEqual([['blocked', 'period_closed'], expect.anything()]);
      expect([await cuts(), await chainOf(loads.entries[0]), await chainOf(entry.id)]).toEqual([[1_000, 1_000, 1_000], ['posted'], []]);

      await setMonth(store, 'Octubre 2026', 'open');
      await undo(store, job);
      expect((await itemsOf(job))[0].revert_status).toBe('reverted');
      expect([await cuts(), await chainOf(loads.entries[0])]).toEqual([[0, 1_000, 1_000], ['voided', 'posted']]);
    });

    // «Anular» y «Reabrir» de verdad, con el reloj en diciembre de 2026.
    describe('N1 · anulado a mano en Contabilidad', () => {
      const TODAY = '2026-12-15T15:00:00.000Z';
      beforeEach(() => {
        // Only the date: everything that waits keeps its own clock.
        jest.useFakeTimers({
          now: new Date(TODAY),
          doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
        });
      });
      afterEach(() => jest.useRealTimers());

      /** Contabilidad → Asientos → «Anular». */
      const annul = (store: SpecStore, entry_id: number) => inStore(store, () => module.get(JournalEntryFlowService).void(entry_id));
      /** Contabilidad → Periodos → «Reabrir». */
      const reopen = async (store: SpecStore, name: string) => {
        const { id } = await monthNamed(store, name);
        await inStore(store, () => module.get(FiscalPeriodLifecycleService).reopenPeriod(id, { source: 'accounting', reason: 'Se anuló un asiento con otra fecha' } as any), { is_owner: true });
        expect(await isClosed(store, name)).toBe(false);
      };
      const reversalOf = (id: number) => db().accounting_entries.findFirstOrThrow({ where: { reversal_of_entry_id: id } });
      const settle = (store: SpecStore, job: ImportApplyJobData) => inStore(store, () => target().settle({ id: job.run_id, store_id: store.store_id }));
      const see = async (store: SpecStore, job: ImportApplyJobData) => (await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true })).preview;
      const stateOf = async (job: ImportApplyJobData) => (await itemsOf(job)).map((i) => `${i.revert_status}${i.revert_reason ? `/${i.revert_reason}` : ''}`);
      /** Inventory at the end of October, of November and of today, by the date of the entries and by their fiscal period. */
      async function cuts(store: SpecStore): Promise<{ by_date: number[]; by_period: number[] }> {
        const found: any[] = await db().accounting_entries.findMany({
          where: { accounting_entity_id: store.entity, status: { in: ['posted', 'voided'] } },
          include: { fiscal_period: true, accounting_entry_lines: { include: { account: true } } },
        });
        const worth = (e: any): number => e.accounting_entry_lines.filter((l: any) => l.account.code.startsWith('1435')).reduce((sum: number, l: any) => sum + Number(l.debit_amount) - Number(l.credit_amount), 0);
        const until = (dayOf: (e: any) => Date) => ['2026-10-31', '2026-11-30', '2026-12-31'].map((day) => found.filter((e) => dayOf(e) <= new Date(`${day}T23:59:59Z`)).reduce((sum, e) => sum + worth(e), 0));
        return { by_date: until((e) => e.entry_date), by_period: until((e) => e.fiscal_period.start_date) };
      }
      const both = (...values: number[]) => ({ by_date: values, by_period: values });
      /** The load counts from November on, once, and nothing else is left. */
      const ONCE = both(0, 1_000, 1_000);

      /** 1.000 of October in the entries, instead of the initial load of 1.000 of November. */
      async function loaded(extra: Row[] = []) {
        const store = await readyStore();
        await period(store, 'Diciembre 2026', '2026-12-01', '2026-12-31');
        const loads = await stock(store, [1_000], { day: '2026-11-10' });
        const job = await load(store, [sheet([...purchase('FC-1', 1_000), ...extra])], REVERT);
        const [entry] = await historical(store);
        expect(await cuts(store)).toEqual(both(1_000, 1_000, 1_000));
        return { store, load: loads.entries[0], job, entry };
      }

      it('con octubre abierto: la reversión queda en octubre con fecha de hoy; la carga espera y, siguiendo el aviso, cuenta una vez', async () => {
        const { store, load: initial, job, entry } = await loaded();
        await annul(store, entry.id);
        const reversal = await reversalOf(entry.id);
        expect([reversal.fiscal_period_id, reversal.entry_date.toISOString().slice(0, 10)]).toEqual([entry.fiscal_period_id, '2026-12-15']);
        expect(await settle(store, job)).toEqual({ restored: 0, waiting: 1 });
        expect(await noticesOf(job, 'initial_stock_waiting')).toEqual([
          expect.stringMatching(new RegExp(`${entry.entry_number}.*Octubre 2026.*15/12/2026.*Reabre Octubre 2026.*anula en Contabilidad esa anulación \\(asiento ${reversal.entry_number}\\) y deshaz la importación`)),
        ]);
        // The load is not twice in November, by date either.
        expect([await cuts(store), await chainOf(initial)]).toEqual([{ by_date: [1_000, 1_000, 0], by_period: [0, 0, 0] }, ['posted']]);

        // «Deshacer» before that says the same and stays available.
        expect((await see(store, job)).blocked_records!.map((b) => b.message)).toEqual([expect.stringMatching(new RegExp(`${entry.entry_number} por \\$1\\.000 es de Octubre 2026.*anula en Contabilidad esa anulación`))]);
        await undo(store, job);
        expect([await stateOf(job), await chainOf(initial)]).toEqual([['blocked/changed_after_import'], ['posted']]);

        await annul(store, reversal.id);
        await undo(store, job);
        expect([await stateOf(job), await statusOf(job), await chainOf(initial), await cuts(store)]).toEqual([['reverted'], 'reverted', ['voided', 'posted'], ONCE]);
        expect(await noticesOf(job, 'initial_stock_waiting')).toEqual([]);
      });

      it('con octubre cerrado: la anulación queda en diciembre; al seguir el aviso, la reversa va a octubre y la carga cuenta una vez', async () => {
        const { store, load: initial, job, entry } = await loaded();
        await closeMonth(store);
        await annul(store, entry.id);
        const reversal = await reversalOf(entry.id);
        expect(reversal.fiscal_period_id).toBe((await monthNamed(store, 'Diciembre 2026')).id);
        expect(await settle(store, job)).toEqual({ restored: 0, waiting: 1 });
        expect(await noticesOf(job, 'initial_stock_waiting')).toEqual([expect.stringMatching(/Reabre Octubre 2026 y Diciembre 2026/)]);
        await undo(store, job);
        expect([await stateOf(job), await cuts(store)]).toEqual([['blocked/changed_after_import'], both(1_000, 1_000, 0)]);

        // The voiding is voided, but October is still closed: it says so and nothing moves.
        await annul(store, reversal.id);
        await undo(store, job);
        expect([await stateOf(job), await chainOf(entry.id), await chainOf(initial)]).toEqual([['blocked/period_closed'], ['voided', 'posted'], ['posted']]);
        expect((await see(store, job)).blocked_records!.map((b) => b.message)).toEqual([expect.stringContaining('Reabre Octubre 2026')]);

        await reopen(store, 'Octubre 2026');
        await undo(store, job);
        expect([await stateOf(job), await chainOf(initial), await cuts(store)]).toEqual([['reverted'], ['voided', 'posted'], ONCE]);
        const last = await db().accounting_entries.findFirstOrThrow({ where: { reversal_of_entry_id: (await reversalOf(reversal.id)).id } });
        expect([last.fiscal_period_id, last.entry_date]).toEqual([entry.fiscal_period_id, entry.entry_date]);
      });

      it('anulado con fecha de un mes que ya pasó: anular esa anulación no lo arregla, y el aviso manda al contador', async () => {
        const { store, load: initial, job, entry } = await loaded();
        jest.setSystemTime(new Date('2026-11-20T15:00:00Z'));
        await annul(store, entry.id);
        jest.setSystemTime(new Date(TODAY));
        expect(await settle(store, job)).toEqual({ restored: 0, waiting: 1 });
        const [said] = await noticesOf(job, 'initial_stock_waiting');
        expect(said).toMatch(/20\/11\/2026.*contador.*anula en Contabilidad la reversión de la carga inicial/);
        expect(said).not.toContain('deshaz la importación');
        await undo(store, job);
        expect([await stateOf(job), await chainOf(initial)]).toEqual([['reverted/already_reverted'], ['posted']]);
      });

      it('importación ya deshecha y el histórico vuelve a contar: se deshace otra vez, solo ese, y la carga cuenta una vez', async () => {
        const { store, load: initial, job, entry } = await loaded(pair('CE-1', 10));
        const other = (await historical(store))[1];
        await undo(store, job);
        expect([await statusOf(job), await cuts(store)]).toEqual(['reverted', ONCE]);
        await expect(undo(store, job)).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });

        await annul(store, (await reversalOf(entry.id)).id);
        expect((await cuts(store)).by_period).toEqual([1_000, 2_000, 2_000]);
        expect((await see(store, job)).blocked_records).toEqual([]);
        await undo(store, job);
        expect([await stateOf(job), await statusOf(job), await cuts(store)]).toEqual([['reverted', 'reverted'], 'reverted', ONCE]);
        // Neither the other entry nor the load was touched again.
        expect([await chainOf(other.id), await chainOf(initial), await chainOf(entry.id)]).toEqual([['posted'], ['voided', 'posted'], ['voided', 'voided', 'posted']]);
        await expect(undo(store, job)).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });
      });

      it('lo mismo con octubre cerrado: vuelve a contar en diciembre y sale de diciembre', async () => {
        const { store, load: initial, job, entry } = await loaded();
        await undo(store, job);
        await closeMonth(store);
        await annul(store, (await reversalOf(entry.id)).id);
        expect(await cuts(store)).toEqual(both(0, 1_000, 2_000));
        await undo(store, job);
        expect([await stateOf(job), await cuts(store), await chainOf(initial), await isClosed(store)]).toEqual([['reverted'], ONCE, ['voided', 'posted'], true]);
      });

      it('Q1 en el deshacer: el mes del histórico se cierra a la vez; el cierre espera y la reversión queda adentro', async () => {
        const { store, load: initial, job } = await loaded();
        const bringBack = InitialStockEntries.prototype.bringBack;
        let closing: Promise<unknown> | undefined;
        jest.spyOn(InitialStockEntries.prototype, 'bringBack').mockImplementationOnce(async function (this: InitialStockEntries, ...args: any[]) {
          closing = closeMonth(store);
          closing.catch(() => undefined);
          for (let i = 0; !(await waitingOn('%fiscal_year_lock%')); i += 1) {
            if (i > 200) throw new Error('the close never waited');
            await new Promise((r) => setTimeout(r, 50));
          }
          return (bringBack as any).apply(this, args);
        } as any);
        const holds = jest.spyOn(InitialStockEntries.prototype, 'holdPeriods');
        await undo(store, job);
        await closing;
        expect([await stateOf(job), await isClosed(store), await chainOf(initial), await cuts(store)]).toEqual([['reverted'], true, ['voided', 'posted'], ONCE]);
        // Both months, in one call; the one of `bringBack` only asks for what is already held.
        expect([holds.mock.calls[0][2].length, holds.mock.calls[0][3]?.length]).toEqual([1, 1]);
      });
    });

    // ── N2 ──

    it('N2 · original 700, hija 300, carga 1.000: deshacer la original no restablece; con la hija también, 1.000 una vez', async () => {
      const { store, loads, job } = await halfLoaded();
      const child = await loadRetry(store, job, [sheet(purchase('FC-2', 300))]);
      const seen = JSON.stringify(await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true }));
      expect(seen).toContain('queda 1 asiento que lo incluye');
      await undo(store, job);
      expect([await inventory(store), await chainOf(loads.entries[0])]).toEqual([300, ['posted']]);
      await undo(store, child);
      expect([await inventory(store), await chainOf(loads.entries[0])]).toEqual([1_000, ['voided', 'posted']]);
      await closeMonth(store);
      expect(await isClosed(store)).toBe(true);
    });

    it('N2 · primero la hija y después la original: también vuelve una sola vez', async () => {
      const { store, loads, job } = await halfLoaded();
      const child = await loadRetry(store, job, [sheet(purchase('FC-2', 300))]);
      await undo(store, child);
      expect([await inventory(store), await chainOf(loads.entries[0])]).toEqual([700, ['posted']]);
      await undo(store, job);
      expect([await inventory(store), await chainOf(loads.entries[0])]).toEqual([1_000, ['voided', 'posted']]);
    });

    it('N2 · la original se deshace mientras la hija carga: la hija no entra y el inventario cuenta una vez', async () => {
      const { store, loads, job } = await halfLoaded();
      const child = await retry(store, job, [sheet(purchase('FC-2', 300))]);
      onceWritten(() => undo(store, job));
      await execute(store, child);
      expect((await errorsOf(child))[0].message).toContain('volvió a contar');
      expect([await inventory(store), await chainOf(loads.entries[0]), await historical(store)]).toEqual([1_000, ['voided', 'posted'], []]);
    });

    it('N2 · otra importación de la misma contabilidad no bloquea, pero al deshacer se dice cuál es y cuánto inventario trae', async () => {
      const store = await readyStore();
      const loads = await stock(store, [1_000]);
      const job = await load(store, [sheet(purchase('FC-1', 1_000))], REVERT);
      const other = await load(store, [sheet(purchase('FC-9', 250))]);
      const { number } = await db().import_runs.findUniqueOrThrow({ where: { id: other.run_id } });
      const { preview: seen } = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
      expect(JSON.stringify(seen.notices)).toMatch(new RegExp(`importación #${number}[^"]*\\$250`));
      await undo(store, job);
      expect([await chainOf(loads.entries[0]), await inventory(store)]).toEqual([['voided', 'posted'], 1_250]);
    });

    // ── N4 ──

    it('N4 · un segundo archivo que incluye el primero: los repetidos se nombran y, al excluirlos, cada uno queda una vez', async () => {
      const store = await readyStore();
      const before = await load(store, [sheet([...pair('CE-1', 100), ...pair('CE-2', 200)])]);
      const { number } = await db().import_runs.findUniqueOrThrow({ where: { id: before.run_id } });
      const file = [sheet([...pair('CE-1', 100), ...pair('CE-2', 200), ...pair('CE-2', 200, '16/10/2026'), ...pair('CE-3', 300), ...pair('CE-4', 200)])];
      const job = await createRun(store, file);
      const [card] = (await preview(store, job)).cards;
      expect(card).toMatchObject({ kind: 'journal_repeated', details: { count: 2 } });
      expect(card.message).toContain('CE-1');
      expect(card.message).toContain(`importación #${number}`);
      expect((card.details as any).entries.map((e: any) => e.reference)).toEqual(['CE-1', 'CE-2']);
      const silent = await createRun(store, file);
      await execute(store, silent);
      expect((await errorsOf(silent))[0]).toMatchObject({ code: 'decision_required' });
      expect(await historical(store)).toHaveLength(2);

      expect(await respond(store, job, { journal_repeated: 'exclude' })).toEqual([]);
      await execute(store, job);
      expect((await historical(store)).map((e) => Number(e.total_debit)).sort((a, b) => a - b)).toEqual([100, 200, 200, 200, 300]);
      expect((await outcomesOf(job)).filter((r) => r.outcome === 'excluded')).toHaveLength(4);

      // Undone, they are not repeated any more; restored only by typing CARGAR while they are there.
      await undo(store, before);
      const free = await preview(store, await createRun(store, [sheet(pair('CE-1', 100))]));
      expect(free.cards).toEqual([]);
    });

    it('N4 · «Cargarlos otra vez» vale para los que la tarjeta nombró; si después llega otro igual, vuelve a preguntar', async () => {
      const store = await readyStore();
      await load(store, [sheet(pair('CE-1', 100))]);
      const file = [sheet([...pair('CE-1', 100), ...pair('CE-2', 200)])];
      const [again, stale] = [await createRun(store, file), await createRun(store, file)];
      for (const job of [again, stale]) expect(await respond(store, job, { journal_repeated: (card) => card.options[1].value })).toEqual([]);
      await execute(store, again);
      expect((await historical(store)).length).toBe(3);
      await execute(store, stale);
      expect((await errorsOf(stale))[0]).toMatchObject({ code: 'decision_required' });
      expect((await historical(store)).length).toBe(3);
    });

    it('u5-32 (d) · una línea sin fecha en un número de 2025 y 2026: los dos quedan por fuera y el motivo lo dice en las filas de ambos', async () => {
      const store = await readyStore();
      const rows = [...pair('CE-1', 100, '15/10/2025'), ...pair('CE-1', 200), { ...pair('CE-1', 5)[0], entry_date: null }, ...pair('CE-2', 10)];
      const { plan } = await preview(store, await createRun(store, [sheet(rows)]));
      const said = [...plan.rows.values()].map((r) => [r.action, r.issues.map((i) => i.message).join(' ')]);
      expect(said.slice(0, 5)).toEqual(Array(5).fill(['skip', expect.stringMatching(/sin fecha|no trae fecha.*2025 y 2026/)]));
      expect(said.slice(5).map(([action]) => action)).toEqual(['create', 'create']);
    });
  });
});
