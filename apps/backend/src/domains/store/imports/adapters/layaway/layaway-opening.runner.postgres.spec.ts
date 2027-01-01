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
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { LayawayOverdueJob } from '../../../../../jobs/layaway-overdue.job';
import { LayawayRemindersJob } from '../../../../../jobs/layaway-reminders.job';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';
import { ChartOfAccountsService } from '../../../accounting/chart-of-accounts/chart-of-accounts.service';
import { FiscalPeriodLifecycleService } from '../../../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService } from '../../../accounting/journal-entries/journal-entries.service';
import { AccountsPayableService } from '../../../accounts-payable/accounts-payable.service';
import { AccountsReceivableService } from '../../../accounts-receivable/accounts-receivable.service';
import { MovementsService } from '../../../cash-registers/movements/movements.service';
import { SessionsService } from '../../../cash-registers/sessions/sessions.service';
import { CostingMethodResolverService } from '../../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../../inventory/shared/services/costing.service';
import { InventoryTransactionsService } from '../../../inventory/transactions/inventory-transactions.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { LayawayService } from '../../../layaway/layaway.service';
import { WalletBalanceService } from '../../../wallet/services/wallet-balance.service';
import { WalletService } from '../../../wallet/wallet.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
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
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ADVANCES_KIND, importDecisionKey } from '../../staging/staging.types';
import { ChartOfAccountsImportTargetsRegistrar } from '../accounting/chart-of-accounts.import-target';
import { JournalEntriesImportTargetsRegistrar } from '../accounting/journal-entries-import-targets.registrar';
import { OpeningBalancesImportTargetsRegistrar } from '../accounting/opening-balances.import-target';
import { NOT_IN_FILE } from '../accounting/double-count.rule';
import { WALLET_ADVANCE_KEY, WalletsOpeningImportTargetsRegistrar, type WalletsOpeningImportTarget } from '../wallets/wallets-opening.import-target';
import { LAYAWAY_ADVANCE_KEY, LayawayOpeningImportTargetsRegistrar, type LayawayOpeningImportTarget } from './layaway-opening.import-target';

/**
 * u6-10 · planes separe vigentes por el runner real
 * (odd/tasks/importador-universal.md §18.3, §18.6.1, PERLA-O6).
 *
 * Como dueño que llega a Vendix con planes separe a medio pagar, quiero
 * cargarlos con lo que cada cliente ya abonó para seguir recibiendo sus cuotas
 * y entregarles aquí, sin que la caja del día cambie ni les llegue un aviso.
 *
 * Pasos en pantalla: Importador → subir el archivo de planes separe → responder
 * si el balance ya incluye lo abonado → «Cargar» → Planes separe muestra el de
 * Juan con saldo $180.000 y su producto apartado; se le abona y se entrega.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/layaway/layaway-opening.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u610-l1';
const PERMISSIONS = [
  'store:imports:revert',
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:post',
  'store:accounting:journal_entries:void',
  'store:accounting:journal_entries:read',
  'store:accounting:fiscal_periods:create',
  'store:wallets:adjust',
  'store:layaway:create',
  'store:layaway:update',
  'store:layaway:read',
  'store:wallets:read',
];
const SHARED = [
  ...PERMISSIONS,
  'organization:accounting:journal_entries:create',
  'organization:accounting:journal_entries:post',
  'organization:accounting:journal_entries:void',
  'organization:accounting:fiscal_periods:create',
];
const CUTOFF = '31/12/2026';

const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

const migration = (name: string): string =>
  fs.readFileSync(path.resolve(__dirname, `../../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
/** Partial indexes live only in the migrations (`db push` does not create them). */
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20260511170000_chart_of_accounts_per_entity_uniqueness').match(/CREATE UNIQUE INDEX IF NOT EXISTS[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
  ...(migration('20260517170000_add_invoice_accounting_entity_scope').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"[^;]*;/g) ?? []),
];

type Row = Record<string, unknown>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
  entity: number;
}
interface Customer {
  id: number;
  document_number: string;
}
interface Product {
  id: number;
  sku: string;
  location_id: number;
}
interface Sheet {
  target: 'layaway_opening' | 'wallets_opening' | 'opening_balances' | 'journal_entries';
  rows: Row[];
  date?: string;
}

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

describeDestructiveE2E('u6-10 · planes separe vigentes por el runner real (Postgres)', () => {
  jest.setTimeout(180_000);
  useImportScope();

  const tag = `${process.pid}${Date.now().toString(36)}`;
  let sequence = 0;
  let module: TestingModule;
  let prisma: StorePrismaService;
  let runner: ImportApplyRunner;
  const current = new FixedPermissions('all');
  let registry: ImportTargetRegistry;
  let reverts: ImportRevertService;
  let revertRunner: ImportRevertRunner;
  const queue = new MemoryQueue();
  const events = { emit: jest.fn(() => true), emitAsync: jest.fn(async () => []) };
  /** The cash drawer: nothing of the load may knock on it. */
  const drawer = { assertSessionForSales: jest.fn(async () => undefined), recordModuleCashMovement: jest.fn(async () => undefined) };
  /** Switches of accounting that are off in the store. */
  const off = new Set<string>();

  const db = () => prisma.withoutScope() as any;
  const layaways = () => module.get(LayawayService);
  const planTarget = () => registry.require('layaway_opening') as unknown as LayawayOpeningImportTarget;
  const wallets = () => registry.require('wallets_opening') as unknown as WalletsOpeningImportTarget;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>, extra: Partial<RequestContext> = {}): Promise<T> =>
    RequestContextService.runIsolated(
      {
        organization_id: store.organization_id, store_id: store.store_id, user_id: store.user_id,
        app_type: 'STORE_ADMIN', is_super_admin: false, is_owner: false, roles: [], permissions: PERMISSIONS, ...extra,
      } as unknown as RequestContext,
      fn,
    );

  async function createStore({ december = true, organization = false } = {}): Promise<SpecStore> {
    const slug = `u610-${tag}-${++sequence}`;
    const { id: organization_id } = await db().organizations.create({
      data: { name: slug, slug, email: `${slug}@harness.test`, ...(organization ? { fiscal_scope: 'ORGANIZATION', tax_id: `8${Date.now() % 100_000_000}` } : {}) },
    });
    const store = await db().stores.create({ data: { organization_id, name: slug, slug: `s-${slug}`, tax_id: `9${Date.now() % 100_000_000}${sequence}` } });
    const user = await db().users.create({
      data: { organization_id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Dueño', last_name: 'A', password: 'not-a-real-hash' },
    });
    const entity = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id, store_id: store.id });
    const out = { organization_id, store_id: store.id, user_id: user.id, entity: entity.id };
    await inStore(out, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id, store_id: store.id }));
    if (december) {
      await db().fiscal_periods.create({
        data: { organization_id, accounting_entity_id: entity.id, name: 'Diciembre 2026', start_date: new Date('2026-12-01'), end_date: new Date('2026-12-31'), status: 'open' },
      });
    }
    return out;
  }

  async function customerOf(store: SpecStore, first_name = 'Juan'): Promise<Customer> {
    const n = ++sequence;
    const role = (await db().roles.findFirst({ where: { name: 'customer', organization_id: null } })) ?? (await db().roles.create({ data: { name: 'customer', is_system_role: true } }));
    const customer = await db().users.create({
      data: {
        organization_id: store.organization_id, username: `c-${tag}-${n}`, email: `c-${tag}-${n}@harness.test`, first_name, last_name: 'Pérez', password: 'not-a-real-hash',
        document_number: `52${String(n).padStart(6, '0')}`, user_roles: { create: { role_id: role.id } },
      },
    });
    await db().store_users.create({ data: { store_id: store.store_id, user_id: customer.id } });
    return customer;
  }
  async function ready() {
    const store = await createStore();
    const tv = await productOf(store);
    return { store, juan: await customerOf(store), tv };
  }
  /** A product with `units` in the shop. */
  async function productOf(store: SpecStore, units = 5, data: object = {}): Promise<Product> {
    const n = `${tag}-${++sequence}`;
    const own = { store_id: store.store_id, is_default: true };
    const location =
      (await db().inventory_locations.findFirst({ where: own })) ??
      (await db().inventory_locations.create({ data: { ...own, organization_id: store.organization_id, name: 'Tienda', code: `B-${n}`, type: 'store', is_active: true } }));
    const product = await db().products.create({
      data: { store_id: store.store_id, name: `Televisor ${n}`, slug: `tv-${n}`, sku: `TV-${n}`, base_price: 300_000, cost_price: 100_000, state: 'active', track_inventory: true, stock_quantity: units, ...data },
    });
    if (units > 0) {
      await db().stock_levels.create({ data: { product_id: product.id, location_id: location.id, quantity_on_hand: units, quantity_available: units, quantity_reserved: 0, cost_per_unit: 100_000 } });
      await db().inventory_cost_layers.create({ data: { organization_id: store.organization_id, product_id: product.id, location_id: location.id, quantity_remaining: units, unit_cost: 100_000, received_at: new Date() } });
    }
    return { id: product.id, sku: product.sku, location_id: location.id };
  }

  const owes = (...list: [Customer, number][]): Sheet => ({
    target: 'wallets_opening', date: CUTOFF, rows: list.map(([c, balance]) => ({ party_tax_id: c.document_number, balance })),
  });
  /** One plan per row: $300.000 with $120.000 paid and one installment due in a month, unless it says otherwise. */
  const plans = (...rows: Row[]): Sheet => ({
    target: 'layaway_opening', date: CUTOFF, rows: rows.map((data, i) => ({ plan_number: `S-${i + 1}`, total: 300_000, paid: 120_000, installment_date: inDays(30), ...data })),
  });
  const of = (customer: Customer, product: Product, data: Row = {}): Row => ({ party_tax_id: customer.document_number, product_sku: product.sku, ...data });
  const accountOf = async (store: SpecStore, key: string = LAYAWAY_ADVANCE_KEY): Promise<string> =>
    (await inStore(store, () => module.get(AccountMappingService).resolveForPosting(store.organization_id, key, store.store_id)))!.account_code as string;
  /** A balance with `amount` of customer advances, on the side they are owed. */
  const balance = async (store: SpecStore, amount: number, code?: string): Promise<Sheet> => ({
    target: 'opening_balances', date: CUTOFF,
    rows: [{ account_code: '110505', debit: amount, credit: null }, { account_code: code ?? (await accountOf(store)), debit: null, credit: amount }],
  });
  /** What the previous system booked by 15/12/2026. */
  const history = async (store: SpecStore, amount: number): Promise<Sheet> => ({
    target: 'journal_entries',
    rows: [
      { voucher: 'RC-1', entry_date: '15/12/2026', account_code: '110505', debit: amount, credit: null },
      { voucher: 'RC-1', entry_date: '15/12/2026', account_code: await accountOf(store), debit: null, credit: amount },
    ],
  });

  /** A confirmed run with its tables, as «Cargar» leaves it. */
  async function createRun(store: SpecStore, sheets: Sheet[]): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0, confirmed_at: new Date() },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'saldos.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    for (const [n, sheet] of sheets.entries()) {
      const key = `s${n + 1}`;
      const table = await db().import_tables.create({
        data: {
          ...tenant, run_id: run.id, source_id: source.id, table_key: key, target_key: sheet.target,
          movement: sheet.target === 'journal_entries' ? 'journal_entry' : 'opening_balance',
          status: 'ready', row_ledger: { first_row: 1, last_row: sheet.rows.length },
          ...(sheet.date ? { document_header: [{ key: 'date', value: sheet.date }] } : {}),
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

  const answer = (job: { run_id: number; store_id: number; organization_id: number }, table_id: bigint | null, kind: string, value: string, card: { column?: string | null; details?: object; subject?: string } = {}) =>
    db().import_decisions.create({
      data: {
        store_id: job.store_id, organization_id: job.organization_id, run_id: job.run_id, table_id, kind, impact: 'high',
        chosen: { value }, chosen_by: 'user', status: 'resolved',
        suggested: { value: null, column: card.column ?? null, details: card.details ?? {}, subject: card.subject ?? null } as Prisma.InputJsonValue,
      },
    });

  /** Cards and outcome of every row of a sheet, written like the preview leaves them. */
  async function review(store: SpecStore, job: ImportApplyJobData, target_key: Sheet['target'], choices: Record<string, string | ((card: any) => string)> = {}, extra: Partial<RequestContext> = {}) {
    const handler = registry.require(target_key) as any;
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key } });
    const asked: any[] = [];
    let scope: any;
    for (let pass = 0; pass < 6; pass += 1) {
      const decisions = await new ImportApplyRepository().tableDecisions(db(), store.store_id, job.run_id, table.id);
      scope = { table_id: String(table.id), decisions, pass: new Map() };
      const cards: any[] = await inStore(store, () => handler.decisionCards(scope), extra);
      const card = cards.find((c) => !(importDecisionKey(c.kind, c.column) in decisions));
      if (!card) break;
      asked.push(card);
      const choice = choices[card.kind];
      if (choice === undefined) break;
      await answer(job, table.id, card.kind, typeof choice === 'string' ? choice : choice(card), card);
    }
    const rows = (await db().import_staging_rows.findMany({ where: { table_id: table.id }, orderBy: { row_number: 'asc' } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
    const checked: any[] = await inStore(store, () => handler.validateRows(rows, scope), extra);
    for (const { row_id, action, status, issues } of checked) await db().import_staging_rows.update({ where: { id: BigInt(row_id) }, data: { action, status, errors: issues } });
    const notices: any[] = handler.tableNotices ? await inStore(store, () => handler.tableNotices(scope), extra) : [];
    return { asked, notices, rows: checked.map((r) => [r.action, r.issues.map((i: any) => i.code)]), said: checked.flatMap((r) => r.issues.map((i: any) => i.message)) as string[] };
  }
  /** «¿Tu balance ya incluye los anticipos?», as the staging asks it, answered with `value`. */
  async function advances(store: SpecStore, job: ImportApplyJobData, value?: string, extra: Partial<RequestContext> = {}) {
    const cards = await inStore(store, () => wallets().advancesCards(store, job.run_id, [planTarget()]), extra);
    if (value) for (const card of cards) await answer(job, null, ADVANCES_KIND, value, card);
    return cards;
  }
  async function execute(store: SpecStore, job: ImportApplyJobData, now: readonly string[] | 'all' = 'all'): Promise<ImportApplyJobData> {
    current.granted = now;
    try {
      await inStore(store, () => runner.execute(job, JOB));
    } finally {
      current.granted = 'all';
    }
    return job;
  }
  const errorsOf = async (job: { run_id: number }): Promise<any[]> =>
    (await db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } })).flatMap((r: any) => r.errors ?? []).filter((e: any) => e.severity !== 'warning');
  const statusOf = async (job: { run_id: number }) => (await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).status;
  /** Reviews the balances, answers and loads; `value`: about the advances. */
  async function load(store: SpecStore, sheets: Sheet[], { value, choices = {} }: { value?: string; choices?: Record<string, string> } = {}): Promise<ImportApplyJobData> {
    const job = await createRun(store, sheets);
    const after = new Set<Sheet['target']>(['wallets_opening', 'layaway_opening']);
    for (const { target } of sheets) if (!after.has(target)) await review(store, job, target, choices);
    if (sheets.some((s) => after.has(s.target))) await advances(store, job, value);
    for (const { target } of sheets) if (after.has(target)) await review(store, job, target, choices);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect(await statusOf(job)).toBe('completed');
    return job;
  }
  /** Whether «Cargar» is offered with the rows as the preview left them (`confirm_mode` load and `can_confirm`). */
  async function canLoad(job: ImportApplyJobData): Promise<boolean> {
    const view = new ImportRunViewService(null as never, null as never, registry, null as never, { isEditable: () => true } as never, null as never);
    const run = { ...(await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })), status: 'ready' };
    const tables = (await db().import_tables.findMany({ where: { run_id: job.run_id } })).map((t: any) => ({
      ...t, column_map: ['party_tax_id', 'product_sku', 'total', 'paid', 'installment_date'].map((field, index) => ({ column: String(index), index, field })),
    }));
    const counts = new Map<string, any>();
    for (const { table_id, action } of await db().import_staging_rows.findMany({ where: { run_id: job.run_id } })) {
      const own = counts.get(String(table_id)) ?? { total: 0, create: 0, update: 0, skip: 0, error: 0, warning: 0, excluded: 0 };
      counts.set(String(table_id), { ...own, total: own.total + 1, [action]: own[action] + 1 });
    }
    return view.confirmMode(run, tables, [], counts) === 'load' && view.canConfirm(run, tables, [], [], counts);
  }
  const undo = async (store: SpecStore, job: ImportApplyJobData, request: ImportRevertRequest = { scope: 'all' }) => {
    await inStore(store, () => reverts.start(job.public_id, request), { is_super_admin: true });
    const { data, id } = queue.jobs[queue.jobs.length - 1];
    return inStore(store, () => revertRunner.execute(data, id), { is_super_admin: true });
  };
  const noticesOf = async (store: SpecStore, job: ImportApplyJobData, request: ImportRevertRequest = { scope: 'all' }): Promise<string[]> =>
    (await inStore(store, () => reverts.preview(job.public_id, request), { is_super_admin: true })).preview.notices;

  const entriesOf = (store: SpecStore, where: object = {}): Promise<any[]> =>
    db().accounting_entries.findMany({
      where: { accounting_entity_id: store.entity, ...where },
      include: { accounting_entry_lines: { include: { account: true }, orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    });
  /** Credit − debit of an account: what the books say is owed to the customers. */
  async function owed(store: SpecStore, code?: string): Promise<number> {
    const account = code ?? (await accountOf(store));
    return (await entriesOf(store, { status: { in: ['posted', 'voided'] } }))
      .flatMap((e) => e.accounting_entry_lines)
      .filter((l: any) => l.account.code === account)
      .reduce((sum: number, l: any) => sum + Number(l.credit_amount) - Number(l.debit_amount), 0);
  }
  const walletOf = (store: SpecStore, customer: Customer) => db().wallets.findUnique({ where: { store_id_customer_id: { store_id: store.store_id, customer_id: customer.id } } });
  const available = async (store: SpecStore, customer: Customer) => {
    const wallet = await walletOf(store, customer);
    return wallet ? Number(wallet.balance) - Number(wallet.held_balance) : null;
  };
  const money = async (store: SpecStore) => ({
    layaway_payments: await db().layaway_payments.count({ where: { layaway_plan: { store_id: store.store_id } } }),
    wallets: await db().wallets.count({ where: { store_id: store.store_id } }),
    payments: await db().payments.count({ where: { orders: { store_id: store.store_id } } }),
    movements: await db().cash_register_movements.count({ where: { store_id: store.store_id } }),
    notifications: await db().notifications.count({ where: { store_id: store.store_id } }),
  });
  const emitted = (store: SpecStore): string[] =>
    (events.emit.mock.calls as unknown as [string, any][]).filter(([, event]) => event?.store_id === store.store_id).map(([name]) => name);

  const plansOf = (store: SpecStore): Promise<any[]> =>
    db().layaway_plans.findMany({
      where: { store_id: store.store_id },
      include: { layaway_items: { orderBy: { id: 'asc' } }, layaway_installments: { orderBy: { installment_number: 'asc' } }, layaway_payments: true },
      orderBy: { id: 'asc' },
    });
  /** Units on hand, set aside and available. */
  const unitsOf = async (product: Product): Promise<number[]> => {
    const level = await db().stock_levels.findFirst({ where: { product_id: product.id, location_id: product.location_id } });
    return level ? [level.quantity_on_hand, level.quantity_reserved, level.quantity_available] : [0, 0, 0];
  };
  const reservations = (store: SpecStore, plan_id: number): Promise<any[]> =>
    db().stock_reservations.findMany({ where: { reserved_for_type: 'layaway', reserved_for_id: plan_id }, orderBy: { id: 'asc' } });
  /** The store takes cash: a payment says how the money came in (QUI-1498). */
  const cashOf = async (store: SpecStore): Promise<number> => {
    const known = await db().store_payment_methods.findFirst({ where: { store_id: store.store_id } });
    if (known) return known.id;
    const name = `efectivo-${store.store_id}`;
    const { id: system_payment_method_id } = await db().system_payment_methods.create({ data: { name, display_name: 'Efectivo', type: 'cash', provider: 'system' } });
    return (await db().store_payment_methods.create({ data: { store_id: store.store_id, system_payment_method_id } })).id;
  };
  const pay = async (store: SpecStore, plan_id: number, amount: number) => {
    const store_payment_method_id = await cashOf(store);
    return inStore(store, () => layaways().makePayment(plan_id, { amount, store_payment_method_id }));
  };

  /** An open month for today: the entries of what happens in Vendix carry the date of today. */
  async function openToday(store: SpecStore): Promise<void> {
    for (const [name, start, end] of [['Antes', '2020-01-01', '2026-11-30'], ['Después', '2027-01-01', '2039-12-31']]) {
      await db().fiscal_periods.create({
        data: { organization_id: store.organization_id, accounting_entity_id: store.entity, name, start_date: new Date(start), end_date: new Date(end), status: 'open' },
      });
    }
  }
  /** The real accounting engine answers what the plans of the store did, like its listener. */
  async function book(store: SpecStore): Promise<void> {
    const engine = new AutoEntryService(
      prisma, module.get(AccountMappingService), module.get(FiscalScopeService),
      { isSubflowEnabled: async () => true, isAreaEnabled: async () => true } as never,
      { recordSkip: jest.fn(), recordFailure: jest.fn(), resolveFor: jest.fn() } as never,
    );
    const calls = [...(events.emit.mock.calls as unknown as [string, any][])].filter(([, event]) => event?.store_id === store.store_id);
    events.emit.mockClear();
    for (const [name, event] of calls) {
      const data = { ...event, organization_id: store.organization_id };
      if (name === 'layaway.payment_received') await inStore(store, () => engine.onLayawayPaymentReceived(data));
      if (name === 'layaway.completed') await inStore(store, () => engine.onLayawayCompleted({ ...data, total_amount: Number(data.total_amount) }));
      if (name === 'layaway.cancelled') await inStore(store, () => engine.onLayawayCancelled(data));
    }
  }
  const sessionWaits = async (): Promise<boolean> =>
    (await db().$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%layaway_%'`))[0].n > 0;
  async function untilWaits(): Promise<void> {
    for (let i = 0; i < 100 && !(await sessionWaits()); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await sessionWaits()).toBe(true);
  }
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { open, opened };
  };
  const revertPreview = (store: SpecStore, job: ImportApplyJobData) =>
    inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true }).then(({ preview }) => preview);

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
        ImportTargetRegistry, ChartOfAccountsImportTargetsRegistrar, OpeningBalancesImportTargetsRegistrar, JournalEntriesImportTargetsRegistrar,
        AccountsReceivableService, AccountsPayableService, OperatingScopeService,
        WalletBalanceService, WalletService, WalletsOpeningImportTargetsRegistrar,
        CostingMethodResolverService, CostingService, InventoryTransactionsService, StockLevelManager,
        LayawayService, LayawayOpeningImportTargetsRegistrar,
        { provide: SessionsService, useValue: drawer },
        { provide: MovementsService, useValue: drawer },
        { provide: FiscalGateService, useValue: {
          isAreaEnabled: async () => !off.has('accounting'),
          isSubflowEnabled: async (_org: number, _store: number, flow: string) => !off.has('accounting') && !off.has(flow),
        } },
        { provide: EventEmitter2, useValue: events },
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
      .useMocker((token) => (typeof token === 'function' && token.name === 'PlanFeatureGateService' ? { isEnabled: async () => true } : {}))
      .compile();
    await module.init();
    prisma = module.get(StorePrismaService);
    registry = module.get(ImportTargetRegistry);
    reverts = module.get(ImportRevertService);
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    const locks = () => new ImportApplyLockService(new FakeRedis() as never);
    runner = new ImportApplyRunner(
      new ImportApplyRepository(), locks(), registry, new PrismaImportApplyTransactions(prisma), current, new ManualSignals(), clock,
    );
    revertRunner = new ImportRevertRunner(engine, revertStore, revertTx, locks(), new FixedPermissions('all'), new ManualSignals(), clock);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    events.emit.mockClear();
    events.emitAsync.mockClear();
    drawer.assertSessionForSales.mockClear();
    drawer.recordModuleCashMovement.mockClear();
    off.clear();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  // ── Cargar ───────────────────────────────────────────────────────────────

  it('un plan de $300.000 con $120.000 pagados queda con saldo $180.000, su producto reservado y la caja sin cambios; se sigue abonando y se termina', async () => {
    const { store, juan, tv } = await ready();
    const before = await money(store);
    const job = await load(store, [plans(of(juan, tv, { plan_number: 'SEP-77' }))]);

    const [plan, ...others] = await plansOf(store);
    expect(others).toEqual([]);
    expect([plan.state, Number(plan.total_amount), Number(plan.paid_amount), Number(plan.remaining_amount), plan.customer_id]).toEqual(['active', 300_000, 120_000, 180_000, juan.id]);
    expect([plan.plan_number, plan.notes, plan.internal_notes]).toEqual(['LAY-00001', 'Plan SEP-77 del sistema anterior', expect.stringContaining('Número original: SEP-77')]);
    expect(plan.layaway_items.map((i: any) => [i.product_id, i.quantity, Number(i.subtotal)])).toEqual([[tv.id, 1, 300_000]]);
    expect(plan.layaway_installments.map((i: any) => [i.installment_number, Number(i.amount), i.state])).toEqual([[1, 180_000, 'pending']]);
    expect([await unitsOf(tv), (await reservations(store, plan.id)).map((r) => [r.quantity, r.status, r.expires_at])]).toEqual([[5, 1, 4], [[1, 'active', null]]]);

    // Nothing was charged and nobody is told.
    expect([await money(store), plan.layaway_payments]).toEqual([before, []]);
    expect([drawer.assertSessionForSales.mock.calls.length, drawer.recordModuleCashMovement.mock.calls.length]).toEqual([0, 0]);
    expect(emitted(store).filter((name) => /layaway|payment|wallet|cash|notification/.test(name))).toEqual([]);

    const [entry, ...rest] = await entriesOf(store);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ entry_type: 'adjustment', status: 'posted', source_type: 'import_opening_layaway', source_id: plan.id, store_id: store.store_id });
    expect(entry.entry_date.toISOString().slice(0, 10)).toBe('2026-12-31');
    expect(entry.accounting_entry_lines.map((l: any) => [l.account.code, Number(l.debit_amount), Number(l.credit_amount), l.third_party_type, l.third_party_id])).toEqual([
      [await accountOf(store, 'opening_balance.equity'), 120_000, 0, 'customer', juan.id],
      [await accountOf(store), 0, 120_000, 'customer', juan.id],
    ]);
    expect(await db().import_run_items.findMany({ where: { run_id: job.run_id } })).toEqual([
      expect.objectContaining({ entity: 'layaway_opening', entity_id: plan.id, action: 'created', receipt: expect.objectContaining({ opening_entry_id: entry.id }) }),
    ]);

    // It goes on like any other plan: two payments, and the last one delivers it.
    await openToday(store);
    await pay(store, plan.id, 80_000);
    expect(await plansOf(store)).toEqual([expect.objectContaining({ state: 'active', remaining_amount: new Prisma.Decimal(100_000) })]);
    await book(store);
    expect(await owed(store)).toBe(200_000);
    await pay(store, plan.id, 100_000);
    await book(store);
    const [done] = await plansOf(store);
    expect([done.state, Number(done.remaining_amount), done.layaway_payments.length, done.layaway_installments.map((i: any) => i.state)]).toEqual(['completed', 0, 2, ['paid']]);
    expect([await unitsOf(tv), await owed(store)]).toEqual([[4, 0, 4], 0]);
  });

  it('pagado completo y sin entregar: carga sin cuotas, «Completar» lo entrega y el anticipo queda en 0', async () => {
    const { store, juan, tv } = await ready();
    await load(store, [plans(of(juan, tv, { paid: 300_000, installment_date: null }))]);
    const [plan] = await plansOf(store);
    expect([plan.state, plan.layaway_installments, await owed(store)]).toEqual(['active', [], 300_000]);
    await openToday(store);
    await inStore(store, () => layaways().complete(plan.id));
    await book(store);
    expect([(await plansOf(store))[0].state, await unitsOf(tv), await owed(store)]).toEqual(['completed', [4, 0, 4], 0]);
  });

  it('cancelado en Planes separe con devolución, el anticipo queda en 0 y el producto se libera', async () => {
    const { store, juan, tv } = await ready();
    await load(store, [plans(of(juan, tv))]);
    const [plan] = await plansOf(store);
    await openToday(store);
    await inStore(store, () => layaways().cancel(plan.id, { cancellation_reason: 'Ya no lo quiere', refund_method: 'cash' } as never));
    await book(store);
    expect([(await plansOf(store))[0].state, await unitsOf(tv), await owed(store)]).toEqual(['cancelled', [5, 0, 5], 0]);
    expect(drawer.recordModuleCashMovement).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ direction: 'out', amount: 120_000 }));
  });

  it('sin nada abonado: carga y reserva, sin asiento', async () => {
    const { store, juan, tv } = await ready();
    await load(store, [plans(of(juan, tv, { paid: 0 }))]);
    const [plan] = await plansOf(store);
    expect([Number(plan.remaining_amount), await unitsOf(tv), await entriesOf(store)]).toEqual([300_000, [5, 1, 4], []]);
  });

  it('varias filas de un plan y otro aparte: dos planes, cada uno con su asiento, y «Lo importado» dice el plan de cada fila', async () => {
    const { store, juan, tv } = await ready();
    const ana = await customerOf(store, 'Ana');
    const job = await load(store, [plans(
      of(juan, tv, { plan_number: 'A', installment_number: 1, installment_amount: 100_000, installment_date: inDays(30) }),
      of(juan, tv, { plan_number: 'A', installment_number: 2, installment_amount: 80_000, installment_date: inDays(60) }),
      of(ana, tv, { plan_number: 'B', paid: 50_000, quantity: 2 }),
    )]);
    const found = await plansOf(store);
    expect(found.map((p) => [p.plan_number, p.customer_id, p.layaway_items.length, p.layaway_installments.map((i: any) => Number(i.amount))])).toEqual([
      ['LAY-00001', juan.id, 1, [100_000, 80_000]], ['LAY-00002', ana.id, 1, [250_000]],
    ]);
    expect([await unitsOf(tv), await owed(store), (await entriesOf(store)).map((e) => e.source_id)]).toEqual([[5, 3, 2], 170_000, found.map((p) => p.id)]);
    const outcomes = await db().import_row_outcomes.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } });
    expect(outcomes.map((o: any) => o.outcome)).toEqual(['created', 'created', 'created']);
  });

  it('una fila cancelada o anulada no abre un plan aunque traiga saldo, y la vista previa lo dice', async () => {
    const { store, juan, tv } = await ready();
    const job = await createRun(store, [plans(of(juan, tv), of(juan, tv, { status: 'Cancelado' }), of(juan, tv, { status: 'ANULADO' }))]);
    const seen = await review(store, job, 'layaway_opening');
    expect(seen.rows).toEqual([['create', []], ['skip', ['plan_cancelled']], ['skip', ['plan_cancelled']]]);
    expect(seen.said[0]).toContain('aunque traiga saldo');
    await execute(store, job);
    expect([(await plansOf(store)).length, await unitsOf(tv)]).toEqual([1, [5, 1, 4]]);
  });

  it('dos tiendas: el plan, la reserva y el asiento quedan en la que importa; ni el cliente ni el producto de la otra se encuentran', async () => {
    const [one, two] = [await ready(), await ready()];
    await load(one.store, [plans(of(one.juan, one.tv))]);
    expect([(await plansOf(one.store)).length, await plansOf(two.store), await entriesOf(two.store), await unitsOf(two.tv)]).toEqual([1, [], [], [5, 0, 5]]);
    const foreign = await review(two.store, await createRun(two.store, [plans(of(two.juan, one.tv), of(one.juan, two.tv))]), 'layaway_opening');
    expect(foreign.rows[0]).toEqual(['error', ['product_missing']]);
    expect(foreign.asked.map((c) => c.kind)).toEqual(['relation']);
  });

  it('el mismo archivo otra vez pregunta y sin respuesta no carga; «No cargar los repetidos» deja uno', async () => {
    const { store, juan, tv } = await ready();
    await load(store, [plans(of(juan, tv))]);
    const again = await createRun(store, [plans(of(juan, tv))]);
    const { asked } = await review(store, again, 'layaway_opening');
    expect([asked.map((c) => c.kind), asked[0].message.includes('LAY-00001')]).toEqual([['opening_double_count'], true]);
    await execute(store, again);
    expect((await errorsOf(again))[0]).toMatchObject({ code: 'decision_required' });
    const out = await createRun(store, [plans(of(juan, tv))]);
    await review(store, out, 'layaway_opening', { opening_double_count: 'exclude' });
    await execute(store, out);
    expect([(await plansOf(store)).length, await owed(store), await unitsOf(tv)]).toEqual([1, 120_000, [5, 1, 4]]);
  });

  // ── u6-39 · ni de más ni de menos ────────────────────────────────────────

  it('u6-39 · «2 · 150.000» en la primera cuota y vacío en la segunda: aparta 2; el cancelado, el entregado y lo que no se entiende no pasan callados', async () => {
    const { store, juan, tv } = await ready();
    const radio = await productOf(store);
    const cuota = (n: number) => ({ installment_number: n, installment_amount: 90_000, installment_date: inDays(30 * n) });
    const job = await createRun(store, [plans(
      of(juan, tv, { plan_number: 'A', ...cuota(1), quantity: 2, unit_price: 150_000 }),
      of(juan, tv, { plan_number: 'A', ...cuota(2) }),
      of(juan, tv, { plan_number: 'B', status: 'Vigente' }),
      of(juan, radio, { plan_number: 'B', status: 'Cancelado' }),
      of(juan, radio, { plan_number: 'C', status: 'Pagado y entregado', paid: 300_000 }),
      of(juan, radio, { plan_number: 'D', status: 'Devuelto', paid: 0 }),
    )]);
    const seen = await review(store, job, 'layaway_opening');
    expect(seen.rows).toEqual([['create', []], ['create', []], ['create', []], ['skip', ['plan_line_cancelled']], ['skip', ['plan_ended']], ['create', ['status_unknown']]]);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    const found = await plansOf(store);
    expect(found.map((p) => p.layaway_items.map((i: any) => [i.product_id, i.quantity]))).toEqual([[[tv.id, 2]], [[tv.id, 1]], [[radio.id, 1]]]);
    expect((await reservations(store, found[0].id)).map((r) => [r.quantity, r.status])).toEqual([[2, 'active']]);
    expect([await unitsOf(tv), await unitsOf(radio), await owed(store)]).toEqual([[5, 3, 2], [5, 1, 4], 240_000]);
  });

  it('u6-39 · 1.000 planes en una hoja cargan en una transacción, lejos de su límite', async () => {
    const store = await createStore();
    const tv = await productOf(store, 1_000);
    const customers = await Promise.all(Array.from({ length: 20 }, () => customerOf(store)));
    const job = await createRun(store, [plans(...Array.from({ length: 1_000 }, (_, i) => of(customers[i % 20], tv)))]);
    const clock = async (fn: () => Promise<unknown>) => { const from = Date.now(); await fn(); return Date.now() - from; };
    const previewed = await clock(() => review(store, job, 'layaway_opening'));
    const loaded = await clock(() => execute(store, job));
    process.stdout.write(`\nu6-39 · 1.000 planes: vista previa ${previewed} ms, carga ${loaded} ms (límite de la transacción ${IMPORT_LIMITS.tx.accountingTable.timeout} ms)\n`);
    expect([await errorsOf(job), await statusOf(job)]).toEqual([[], 'completed']);
    expect([await db().layaway_plans.count({ where: { store_id: store.store_id } }), await unitsOf(tv), await owed(store)]).toEqual([1_000, [1_000, 1_000, 0], 120_000_000]);
    expect(loaded).toBeLessThan(IMPORT_LIMITS.tx.accountingTable.timeout / 2);
  }, 900_000);

  // ── Llaves, periodo y contabilidad ───────────────────────────────────────

  it.each([[LAYAWAY_ADVANCE_KEY, 120_000], ['opening_balance.equity', 120_000], [LAYAWAY_ADVANCE_KEY, 0]])('%s en una cuenta que no sirve (abonado %d) bloquea la vista previa y la carga', async (mapping_key, paid) => {
    const { store, juan, tv } = await ready();
    const group = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, accepts_entries: false, code: '11' } });
    await db().accounting_account_mappings.updateMany({ where: { organization_id: store.organization_id, mapping_key }, data: { is_active: false } });
    await db().accounting_account_mappings.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key, account_id: group.id, origin: 'user', is_active: true },
    });
    const job = await createRun(store, [plans(of(juan, tv, { paid }))]);
    expect((await review(store, job, 'layaway_opening')).rows).toEqual([['error', ['opening_table']]]);
    expect(await canLoad(job)).toBe(false);
    await db().import_staging_rows.updateMany({ where: { run_id: job.run_id }, data: { action: 'create', status: 'valid', errors: [] } });
    await execute(store, job);
    expect((await errorsOf(job)).length).toBeGreaterThan(0);
    expect([await plansOf(store), await entriesOf(store), await unitsOf(tv)]).toEqual([[], [], [5, 0, 5]]);
  });

  it('saldos a favor y planes en dos cuentas distintas: cada asiento en la suya y una pregunta por cuenta', async () => {
    const { store, juan, tv } = await ready();
    const { id: account_id } = await db().chart_of_accounts.findFirstOrThrow({ where: { accounting_entity_id: store.entity, code: '220505' } });
    await db().accounting_account_mappings.updateMany({ where: { organization_id: store.organization_id, mapping_key: LAYAWAY_ADVANCE_KEY }, data: { is_active: false } });
    await db().accounting_account_mappings.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key: LAYAWAY_ADVANCE_KEY, account_id, origin: 'user', is_active: true },
    });
    const wallet = await accountOf(store, WALLET_ADVANCE_KEY);
    await load(store, [await balance(store, 50_000, wallet)]);
    const job = await createRun(store, [owes([juan, 50_000]), plans(of(juan, tv))]);
    const cards = await advances(store, job);
    expect(cards.map((c) => [c.details.account_code, c.suggested, c.options.map((o) => o.value)]).sort()).toEqual([['220505', null, ['none']], [wallet, 'wallets', ['wallets', 'none']]].sort());
    for (const card of cards) await answer(job, null, ADVANCES_KIND, card.suggested ?? 'none', card);
    for (const target of ['wallets_opening', 'layaway_opening'] as const) await review(store, job, target);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect([await owed(store, wallet), await owed(store, '220505')]).toEqual([50_000, 120_000]);
  });

  it('periodo del corte cerrado: no carga; sin crear, se pregunta y se crea; con los abonos en 0 no hace falta', async () => {
    const { store, juan, tv } = await ready();
    await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity }, data: { status: 'closed' } });
    const closed = await review(store, await createRun(store, [plans(of(juan, tv))]), 'layaway_opening');
    expect([closed.rows, closed.said.join()]).toEqual([[['error', ['opening_table']]], expect.stringContaining('Diciembre 2026 está cerrado')]);
    await load(store, [plans(of(juan, tv, { paid: 0 }))]);
    expect((await plansOf(store)).length).toBe(1);

    const bare = await createStore({ december: false });
    const [ana, radio] = [await customerOf(bare, 'Ana'), await productOf(bare)];
    const fresh = await createRun(bare, [plans(of(ana, radio))]);
    const { asked } = await review(bare, fresh, 'layaway_opening', { period: (card) => card.options[0].value });
    expect(asked.map((c) => c.kind)).toEqual(['period']);
    await execute(bare, fresh);
    expect([await errorsOf(fresh), await owed(bare)]).toEqual([[], 120_000]);
  });

  it('con el flujo «Plan separe» apagado, la vista previa dice lo que no se asentará', async () => {
    const { store, juan, tv } = await ready();
    const job = await createRun(store, [plans(of(juan, tv))]);
    const said = async (...flows: string[]) => {
      off.clear();
      flows.forEach((flow) => off.add(flow));
      return (await review(store, job, 'layaway_opening')).notices.map((n) => [n.key, n.params.message]);
    };
    const key = 'imports.notice.layaway_flow_off';
    expect(await said()).toEqual([]);
    expect(await said('layaway')).toEqual([[key, expect.stringContaining('«Plan separe»')]]);
    expect(await said('accounting')).toEqual([[key, expect.stringContaining('no tiene contabilidad automática')]]);
  });

  // ── Inventario ───────────────────────────────────────────────────────────

  describe('sin inventario suficiente', () => {
    it('va a una tarjeta y sin respuesta no carga; dejándolo fuera entra el otro, y nunca queda en negativo', async () => {
      const { store, juan } = await ready();
      const [ana, last] = [await customerOf(store, 'Ana'), await productOf(store, 1)];
      const sheet = () => plans(of(juan, last), of(ana, last));
      const silent = await createRun(store, [sheet()]);
      const seen = await review(store, silent, 'layaway_opening');
      expect([seen.asked.map((c) => c.kind), seen.rows]).toEqual([['layaway_stock'], [['create', []], ['error', ['layaway_stock']]]]);
      await db().import_staging_rows.updateMany({ where: { run_id: silent.run_id }, data: { action: 'create', status: 'valid', errors: [] } });
      await execute(store, silent);
      expect([(await errorsOf(silent))[0].code, await plansOf(store), await unitsOf(last)]).toEqual(['decision_required', [], [1, 0, 1]]);

      const job = await createRun(store, [sheet()]);
      await review(store, job, 'layaway_opening', { layaway_stock: (card) => card.options[1].value });
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      expect([(await plansOf(store)).map((p) => p.customer_id), await unitsOf(last), await owed(store)]).toEqual([[juan.id], [1, 1, 0], 120_000]);
    });

    it('vendido después de revisar: no carga ninguno y pide revisar otra vez', async () => {
      const { store, juan } = await ready();
      const last = await productOf(store, 1);
      const job = await createRun(store, [plans(of(juan, last))]);
      expect((await review(store, job, 'layaway_opening')).rows).toEqual([['create', []]]);
      await db().stock_levels.updateMany({ where: { product_id: last.id }, data: { quantity_on_hand: 0, quantity_available: 0 } });
      await execute(store, job);
      expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required' });
      expect([await plansOf(store), await entriesOf(store), await unitsOf(last)]).toEqual([[], [], [0, 0, 0]]);
    });
  });

  // ── Doble conteo ─────────────────────────────────────────────────────────

  describe('el balance ya trae los anticipos', () => {
    const three = async () => {
      const found = await ready();
      return { ...found, sheets: () => [owes([found.juan, 50_000]), plans(of(found.juan, found.tv))] };
    };

    it.each([
      [170_000, 'both', 170_000],
      [50_000, 'wallets', 170_000],
      [100_000, null, null],
      [0, null, null],
    ])('balance de $%d frente a $50.000 en saldos y $120.000 en planes: recomendada %s', async (net, suggested, left) => {
      const { store, juan, tv, sheets } = await three();
      await load(store, [net > 0 ? await balance(store, net) : await balance(store, 30_000, '220505')]);
      const job = await createRun(store, sheets());
      const cards = await advances(store, job);
      expect(cards.map((c) => [c.suggested, c.details.wallets, c.details.layaway])).toEqual([[suggested, 50_000, 120_000]]);
      expect(cards[0].options.map((o) => o.value)).toEqual(net > 0 ? ['both', 'wallets', 'layaway', 'none'] : ['none']);
      if (!suggested) return;
      await answer(job, null, ADVANCES_KIND, suggested, cards[0]);
      for (const target of ['wallets_opening', 'layaway_opening'] as const) await review(store, job, target);
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      expect([await owed(store), await available(store, juan), (await plansOf(store)).length, await unitsOf(tv)]).toEqual([left, 50_000, 1, [5, 1, 4]]);
      const posted = await entriesOf(store, { source_type: { in: ['import_opening_layaway', 'import_opening_wallet'] } });
      expect(posted.map((e) => e.source_type)).toEqual(suggested === 'both' ? [] : ['import_opening_layaway']);
    });

    it.each([
      ['layaway', 120_000, [120_000]],
      ['none', 170_000, [120_000, 50_000]],
    ])('u6-39 · un plan que empezó después del corte, con la respuesta «%s»: la tarjeta anuncia $%d y eso entra', async (value, announced, paid) => {
      const { store, juan, tv } = await ready();
      await load(store, [await balance(store, 120_000)]);
      const job = await createRun(store, [plans(of(juan, tv), of(juan, tv, { paid: 50_000, start_date: '05/01/2027' }))]);
      const [card] = await advances(store, job);
      expect([card.suggested, card.details.layaway, card.details.difference, card.details.layaway_left_out]).toEqual(['layaway', 120_000, 0, 50_000]);
      expect(card.details.message).toContain('$50.000 son de planes que empezaron después del corte');
      expect(value === 'none' ? card.details.layaway + card.details.layaway_left_out : card.details.layaway).toBe(announced);
      await answer(job, null, ADVANCES_KIND, value, card);
      // Answered, it is the same card: it does not ask again.
      expect((await advances(store, job))[0].subject).toBe(card.subject);
      await review(store, job, 'layaway_opening');
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      expect((await plansOf(store)).map((p) => Number(p.paid_amount))).toEqual(paid);
      expect([paid.reduce((sum, n) => sum + n, 0), await owed(store), (await unitsOf(tv))[1]]).toEqual([announced, value === 'none' ? 290_000 : 120_000, paid.length]);
    });

    it.each([30_000, 120_000])('u6-39 · con una sola unidad, el plan posterior al corte se la quita a otro de $%d: la tarjeta dice lo que entra con «Sí» y lo que queda fuera', async (paid) => {
      const { store, juan, tv } = await ready();
      await db().stock_levels.updateMany({ where: { product_id: tv.id }, data: { quantity_on_hand: 1, quantity_available: 1 } });
      await load(store, [await balance(store, paid)]);
      const job = await createRun(store, [plans(of(juan, tv, { paid: 50_000, start_date: '05/01/2027' }), of(juan, tv, { paid }))]);
      const [card] = await advances(store, job);
      expect([card.suggested, card.details.layaway, card.details.layaway_left_out]).toEqual(['layaway', paid, 50_000]);
      await answer(job, null, ADVANCES_KIND, 'layaway', card);
      await review(store, job, 'layaway_opening');
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      expect([(await plansOf(store)).map((p) => Number(p.paid_amount)), await owed(store), await unitsOf(tv)]).toEqual([[paid], paid, [1, 1, 0]]);
    });

    it('sin respuesta no carga; el que ya está cargado sin asiento toma su parte de la cuenta', async () => {
      const { store, juan, tv } = await ready();
      await load(store, [await balance(store, 120_000)]);
      const silent = await createRun(store, [plans(of(juan, tv))]);
      await execute(store, silent);
      expect((await errorsOf(silent))[0]).toMatchObject({ code: 'decision_required' });
      await load(store, [plans(of(juan, tv))], { value: 'layaway' });
      expect([await owed(store), (await plansOf(store)).length]).toEqual([120_000, 1]);

      const [after] = await advances(store, await createRun(store, [owes([juan, 50_000])]));
      expect([after.suggested, after.details.layaway, after.details.missing]).toEqual(['layaway', 120_000, { both: 50_000 }]);
    });

    it('el balance o los históricos que llegan después preguntan y cuentan el anticipo una vez', async () => {
      const { store, juan, tv } = await ready();
      await load(store, [plans(of(juan, tv))]);
      const job = await createRun(store, [await balance(store, 120_000)]);
      const { asked } = await review(store, job, 'opening_balances', { opening_double_count: (card) => (card.column ? NOT_IN_FILE : 'discount'), opening_plug: (card) => card.options[0].value });
      const [card] = asked.filter((c) => c.kind === 'opening_double_count' && !c.column);
      expect(card.message).toContain('planes separe');
      await execute(store, job);
      expect([await errorsOf(job), await owed(store)]).toEqual([[], 120_000]);

      const late = await ready();
      await load(late.store, [plans(of(late.juan, late.tv))]);
      const books = await createRun(late.store, [await history(late.store, 120_000)]);
      const seen = await review(late.store, books, 'journal_entries', { portfolio_overlap: 'exclude' });
      expect([seen.asked.map((c) => c.kind), seen.asked[0].message.includes('planes separe')]).toEqual([['portfolio_overlap'], true]);
      await execute(late.store, books);
      expect(await owed(late.store)).toBe(120_000);
    });

    it('deshacer el balance nombra los planes que contaban con él; deshacer los planes, que el balance los sigue mostrando', async () => {
      const { store, juan, tv } = await ready();
      const opening = await load(store, [await balance(store, 120_000)]);
      const job = await load(store, [plans(of(juan, tv))], { value: 'layaway' });
      expect((await noticesOf(store, opening)).join(' ')).toContain('1 plan separe se cargó sin asiento');
      expect((await noticesOf(store, job)).join(' ')).toContain('contabilidad seguirá mostrando');
      await undo(store, job);
      expect([(await plansOf(store))[0].state, await owed(store), await unitsOf(tv)]).toEqual(['cancelled', 120_000, [5, 0, 5]]);
    });

    it('si el balance ya se deshizo, deshacer los planes no manda a deshacerlo otra vez', async () => {
      const { store, juan, tv } = await ready();
      const opening = await load(store, [await balance(store, 120_000)]);
      const job = await load(store, [plans(of(juan, tv))], { value: 'layaway' });
      await undo(store, opening);
      const said = (await noticesOf(store, job)).join(' ');
      expect(said).toContain('ya no está');
      expect(said).not.toMatch(/seguirá mostrando|deshaz también/);
    });
  });

  // ── Deshacer ─────────────────────────────────────────────────────────────

  describe('deshacer', () => {
    it('sin abonos en Vendix: cancela el plan, libera la reserva y revierte el asiento, sin caja, billetera ni avisos', async () => {
      const { store, juan, tv } = await ready();
      const before = await money(store);
      const job = await load(store, [plans(of(juan, tv))]);
      events.emit.mockClear();
      await undo(store, job);
      expect(await statusOf(job)).toBe('reverted');
      const [plan] = await plansOf(store);
      expect([plan.state, plan.layaway_installments.map((i: any) => i.state), (await reservations(store, plan.id)).map((r) => r.status)]).toEqual(['cancelled', ['cancelled'], ['cancelled']]);
      expect([await unitsOf(tv), await owed(store), await money(store)]).toEqual([[5, 0, 5], 0, before]);
      expect((await entriesOf(store)).map((e) => e.status)).toEqual(['voided', 'posted']);
      expect([emitted(store).filter((name) => /layaway|wallet|payment/.test(name)), drawer.recordModuleCashMovement.mock.calls]).toEqual([[], []]);
      // The same file can be loaded again: a cancelled plan is not a repeated one.
      await load(store, [plans(of(juan, tv))]);
      expect([(await plansOf(store)).map((p) => p.state), await unitsOf(tv)]).toEqual([['cancelled', 'active'], [5, 1, 4]]);
    });

    it.each([
      ['con un abono', (store: SpecStore, id: number) => pay(store, id, 10_000), 'payment_registered'],
      ['con lo abonado cambiado sin fila de pago', (_store: SpecStore, id: number) => db().layaway_plans.update({ where: { id }, data: { paid_amount: 130_000 } }), 'payment_registered'],
      ['terminado', (store: SpecStore, id: number) => pay(store, id, 180_000), 'used_downstream'],
      ['cancelado', (store: SpecStore, id: number) => inStore(store, () => layaways().cancel(id, { cancellation_reason: 'x', refund_method: 'cash' } as never)), 'used_downstream'],
    ])('%s: bloqueado con su motivo y nada cambia', async (_what, use, reason) => {
      const { store, juan, tv } = await ready();
      const job = await load(store, [plans(of(juan, tv))]);
      const [{ id }] = await plansOf(store);
      await use(store, id);
      const now = async () => JSON.stringify([await plansOf(store), await unitsOf(tv), (await entriesOf(store)).map((e) => e.status)]);
      const before = await now();
      const preview = await revertPreview(store, job);
      expect([preview.to_revert, preview.blocked_total, preview.blocked[0]?.revert_reason]).toEqual([0, 1, reason]);
      await undo(store, job).catch(() => undefined);
      expect(await now()).toBe(before);
    });

    it('un abono entra mientras se deshace: el deshacer lo espera, lo encuentra y no toca el plan', async () => {
      const { store, juan, tv } = await ready();
      const job = await load(store, [plans(of(juan, tv))]);
      const [{ id }] = await plansOf(store);
      const [holds, paying] = [gate(), gate()];
      jest.spyOn(layaways() as any, 'recordCashIn').mockImplementation(async () => { holds.open(); await paying.opened; });
      const paid = pay(store, id, 10_000);
      await holds.opened;
      expect((await revertPreview(store, job)).to_revert).toBe(1);
      const undoing = undo(store, job);
      await untilWaits();
      paying.open();
      await paid;
      await undoing;
      const [plan] = await plansOf(store);
      expect([plan.state, Number(plan.paid_amount), plan.layaway_payments.length, await unitsOf(tv), await owed(store)]).toEqual(['active', 130_000, 1, [5, 1, 4], 120_000]);
      const [item] = await db().import_run_items.findMany({ where: { run_id: job.run_id } });
      expect([item.revert_status, item.revert_reason]).toEqual(['blocked', 'payment_registered']);
    });

    it.each([
      ['un abono', (store: SpecStore, id: number) => pay(store, id, 10_000)],
      ['la cancelación', (store: SpecStore, id: number) => inStore(store, () => layaways().cancel(id, { cancellation_reason: 'x', refund_method: 'cash' } as never))],
      ['«Completar»', (store: SpecStore, id: number) => inStore(store, () => layaways().complete(id))],
      ['un cambio de cuotas', (store: SpecStore, id: number) => inStore(store, () => layaways().modifyInstallments(id, { installments: [{ amount: 180_000, due_date: inDays(90) }] }))],
    ])('%s llega mientras se deshace: espera, encuentra el plan cancelado y se rechaza', async (_what, use) => {
      const { store, juan, tv } = await ready();
      const job = await load(store, [plans(of(juan, tv))]);
      const [{ id }] = await plansOf(store);
      const [holds, undoingGate] = [gate(), gate()];
      const real = layaways().revertOpening.bind(layaways());
      jest.spyOn(layaways(), 'revertOpening').mockImplementation(async (...args) => { await real(...args); holds.open(); await undoingGate.opened; });
      const undoing = undo(store, job);
      await holds.opened;
      const late = expect(use(store, id)).rejects.toMatchObject({ errorCode: 'LAY_STATE_001' });
      await untilWaits();
      undoingGate.open();
      await undoing;
      await late;
      const [plan] = await plansOf(store);
      expect([plan.state, plan.layaway_payments, await unitsOf(tv), await owed(store)]).toEqual(['cancelled', [], [5, 0, 5], 0]);
    });

    it('mes del corte cerrado: bloqueado y el plan sigue con su reserva; reabierto, se deshace', async () => {
      const { store, juan, tv } = await ready();
      const job = await load(store, [plans(of(juan, tv))]);
      const month = (status: string) => db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity }, data: { status } });
      await month('closed');
      expect((await revertPreview(store, job)).blocked[0]?.revert_reason).toBe('period_closed');
      await undo(store, job).catch(() => undefined);
      expect([(await plansOf(store))[0].state, await unitsOf(tv)]).toEqual(['active', [5, 1, 4]]);
      await month('open');
      await undo(store, job);
      expect([(await plansOf(store))[0].state, await owed(store)]).toEqual(['cancelled', 0]);
    });
  });

  // ── Avisos ───────────────────────────────────────────────────────────────

  describe('trabajos de separados', () => {
    const jobs = () => ({ overdue: new LayawayOverdueJob(module.get(GlobalPrismaService), events as never), reminders: new LayawayRemindersJob(module.get(GlobalPrismaService), events as never) });
    const run = async (store: SpecStore) => {
      events.emit.mockClear();
      await jobs().overdue.handleOverdueDetection();
      await jobs().reminders.handlePaymentReminders();
      return emitted(store).filter((name) => name.startsWith('layaway.'));
    };

    it('vencidas y por vencer: entran en su estado final y el día de la carga no le escriben a nadie; al otro día, sí', async () => {
      const { store, juan, tv } = await ready();
      const job = await load(store, [plans(of(juan, tv, { installment_date: inDays(-20) }), of(juan, tv, { installment_date: inDays(2) }), of(juan, tv))]);
      expect((await plansOf(store)).map((p) => [p.state, p.layaway_installments[0].state])).toEqual([['overdue', 'overdue'], ['active', 'pending'], ['active', 'pending']]);
      expect(await run(store)).toEqual([]);
      // One that falls due that same day waits for tomorrow: marked and told once.
      const [, , third] = await plansOf(store);
      await db().layaway_installments.updateMany({ where: { layaway_plan_id: third.id }, data: { due_date: new Date(Date.now() - 1_000) } });
      expect([await run(store), (await plansOf(store))[2].state]).toEqual([[], 'active']);

      await db().import_run_items.updateMany({ where: { run_id: job.run_id }, data: { applied_at: new Date(Date.now() - 2 * 86_400_000) } });
      expect([await run(store), (await plansOf(store))[2].state]).toEqual([['layaway.overdue', 'layaway.payment_reminder'], 'overdue']);
      expect(await run(store)).toEqual([]);
    });

    it('se deshace mientras corre el trabajo de vencidas: no revive el plan ni avisa', async () => {
      const { store, juan, tv } = await ready();
      const job = await load(store, [plans(of(juan, tv))]);
      const [{ id }] = await plansOf(store);
      await db().import_run_items.updateMany({ where: { run_id: job.run_id }, data: { applied_at: new Date(Date.now() - 2 * 86_400_000) } });
      await db().layaway_installments.updateMany({ where: { layaway_plan_id: id }, data: { due_date: new Date(Date.now() - 1_000) } });
      events.emit.mockClear();
      const [holds, undoingGate] = [gate(), gate()];
      const real = layaways().revertOpening.bind(layaways());
      jest.spyOn(layaways(), 'revertOpening').mockImplementation(async (...args) => { await real(...args); holds.open(); await undoingGate.opened; });
      const undoing = undo(store, job);
      await holds.opened;
      // It read the installment as pending; its write waits for the undo.
      const marking = jobs().overdue.handleOverdueDetection();
      await untilWaits();
      undoingGate.open();
      await Promise.all([undoing, marking]);
      const [plan] = await plansOf(store);
      expect([plan.state, plan.layaway_installments.map((i: any) => i.state), emitted(store).filter((n) => n === 'layaway.overdue'), await unitsOf(tv)]).toEqual(['cancelled', ['cancelled'], [], [5, 0, 5]]);
    });
  });

  it('contabilidad de la organización: solo con permisos de tienda, 403 al cargar y al deshacer; con ellos, el asiento lleva la tienda', async () => {
    const store = await createStore({ organization: true });
    const [juan, tv] = [await customerOf(store), await productOf(store)];
    const refused = await createRun(store, [plans(of(juan, tv))]);
    await review(store, refused, 'layaway_opening');
    await execute(store, refused, PERMISSIONS);
    expect((await errorsOf(refused))[0]).toMatchObject({ http_status: 403 });
    expect([await plansOf(store), await entriesOf(store)]).toEqual([[], []]);

    const job = await createRun(store, [plans(of(juan, tv))]);
    await review(store, job, 'layaway_opening');
    await execute(store, job, SHARED);
    expect((await entriesOf(store)).map((e) => e.store_id)).toEqual([store.store_id]);
    const asked = async (permissions: string[]) => (await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { permissions })).preview.missing_permissions;
    expect([await asked(PERMISSIONS), await asked(SHARED)]).toEqual([[{ target: 'layaway_opening' }], []]);
    await expect(inStore(store, () => reverts.start(job.public_id, { scope: 'all' }))).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect((await plansOf(store))[0].state).toBe('active');
  });
});
