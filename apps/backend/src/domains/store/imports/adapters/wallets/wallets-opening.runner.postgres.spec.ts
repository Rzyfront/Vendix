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
import { WalletBalanceService } from '../../../wallet/services/wallet-balance.service';
import { WalletService } from '../../../wallet/wallet.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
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
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ADVANCES_KIND, importDecisionKey } from '../../staging/staging.types';
import { ChartOfAccountsImportTargetsRegistrar } from '../accounting/chart-of-accounts.import-target';
import { JournalEntriesImportTargetsRegistrar } from '../accounting/journal-entries-import-targets.registrar';
import { OpeningBalancesImportTargetsRegistrar } from '../accounting/opening-balances.import-target';
import { NOT_IN_FILE } from '../accounting/double-count.rule';
import { WALLET_ADVANCE_KEY, WalletsOpeningImportTargetsRegistrar, type WalletsOpeningImportTarget } from './wallets-opening.import-target';

/**
 * u6-09 · saldos a favor de clientes por el runner real
 * (odd/tasks/importador-universal.md §18.6.1, PERLA-O6).
 *
 * Como dueño que llega a Vendix con clientes que ya me dejaron plata, quiero
 * cargar su saldo a favor para que lo gasten aquí, sin que la caja del día
 * cambie, y poder deshacerlo si me equivoqué.
 *
 * Pasos en pantalla: Importador → subir el archivo de saldos a favor →
 * responder si el balance ya los incluye → «Cargar» → el perfil de Juan
 * muestra $50.000 en su billetera y Contabilidad, su anticipo.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/wallets/wallets-opening.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u609-l1';
const PERMISSIONS = [
  'store:imports:revert',
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:post',
  'store:accounting:journal_entries:void',
  'store:accounting:journal_entries:read',
  'store:accounting:fiscal_periods:create',
  'store:wallets:adjust',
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
interface Sheet {
  target: 'wallets_opening' | 'opening_balances' | 'journal_entries';
  rows: Row[];
  date?: string;
}

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

describeDestructiveE2E('u6-09 · saldos a favor de clientes por el runner real (Postgres)', () => {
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
  /** Switches of accounting that are off in the store. */
  const off = new Set<string>();

  const db = () => prisma.withoutScope() as any;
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
    const slug = `u609-${tag}-${++sequence}`;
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
    return { store, juan: await customerOf(store) };
  }

  const owes = (...list: [Customer, number][]): Sheet => ({
    target: 'wallets_opening', date: CUTOFF, rows: list.map(([c, balance]) => ({ party_tax_id: c.document_number, balance })),
  });
  const accountOf = async (store: SpecStore, key = WALLET_ADVANCE_KEY): Promise<string> =>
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
    const cards = await inStore(store, () => wallets().advancesCards(store, job.run_id), extra);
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
    for (const { target } of sheets) if (target !== 'wallets_opening') await review(store, job, target, choices);
    if (sheets.some((s) => s.target === 'wallets_opening')) {
      await advances(store, job, value);
      await review(store, job, 'wallets_opening', choices);
    }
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
      ...t, column_map: ['party_tax_id', 'balance'].map((field, index) => ({ column: String(index), index, field })),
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
  const spend = async (store: SpecStore, customer: Customer, amount: number) => {
    const wallet = await walletOf(store, customer);
    await inStore(store, () => module.get(WalletBalanceService).debit(wallet.id, amount, { reference_type: 'pos', expected_store_id: store.store_id, expected_customer_id: customer.id }));
  };
  const available = async (store: SpecStore, customer: Customer) => {
    const wallet = await walletOf(store, customer);
    return wallet ? Number(wallet.balance) - Number(wallet.held_balance) : null;
  };
  const ledgerOf = async (store: SpecStore, customer: Customer): Promise<any[]> =>
    db().wallet_transactions.findMany({ where: { wallet: { store_id: store.store_id, customer_id: customer.id } }, orderBy: { id: 'asc' } });
  const money = async (store: SpecStore) => ({
    payments: await db().payments.count({ where: { orders: { store_id: store.store_id } } }),
    movements: await db().cash_register_movements.count({ where: { store_id: store.store_id } }),
    notifications: await db().notifications.count({ where: { store_id: store.store_id } }),
  });
  const walletEvents = () => (events.emit.mock.calls as unknown as [string][]).map(([name]) => name).filter((name) => /wallet|payment|cash|notification/.test(name));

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
    off.clear();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  // ── Cargar ───────────────────────────────────────────────────────────────

  it('Juan con $50.000 a favor los tiene disponibles; un asiento con sus llaves y su tercero, y la caja no se mueve', async () => {
    const { store, juan } = await ready();
    const before = await money(store);
    const job = await load(store, [owes([juan, 50_000])]);

    expect(await available(store, juan)).toBe(50_000);
    const [credit, ...rest] = await ledgerOf(store, juan);
    expect([rest, credit.type, credit.reference_type, credit.reference_id, Number(credit.amount)]).toEqual([[], 'credit', 'import_opening', job.run_id, 50_000]);
    const [entry, ...others] = await entriesOf(store);
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ entry_type: 'adjustment', status: 'posted', source_type: 'import_opening_wallet', source_id: credit.id, store_id: store.store_id });
    expect(entry.entry_number).toMatch(/^AE-\d{4}-\d{6}$/);
    expect(entry.entry_date.toISOString().slice(0, 10)).toBe('2026-12-31');
    expect(entry.accounting_entry_lines.map((l: any) => [l.account.code, Number(l.debit_amount), Number(l.credit_amount), l.third_party_type, l.third_party_id])).toEqual([
      [await accountOf(store, 'opening_balance.equity'), 50_000, 0, 'customer', juan.id],
      [await accountOf(store), 0, 50_000, 'customer', juan.id],
    ]);
    expect(await money(store)).toEqual(before);
    expect(walletEvents()).toEqual([]);
    expect(await db().import_run_items.findMany({ where: { run_id: job.run_id } })).toEqual([
      expect.objectContaining({ entity: 'wallets_opening', entity_id: credit.id, action: 'created', receipt: expect.objectContaining({ opening_entry_id: entry.id }) }),
    ]);
  });

  it('usado en una venta, el anticipo baja a 0 en la misma cuenta', async () => {
    const { store, juan } = await ready();
    await load(store, [owes([juan, 50_000])]);
    expect(await owed(store)).toBe(50_000);
    await db().fiscal_periods.create({
      data: { organization_id: store.organization_id, accounting_entity_id: store.entity, name: 'Hoy', start_date: new Date('2020-01-01'), end_date: new Date('2026-11-30'), status: 'open' },
    });
    await spend(store, juan, 50_000);
    const engine = new AutoEntryService(
      prisma, module.get(AccountMappingService), module.get(FiscalScopeService),
      { isSubflowEnabled: async () => true, isAreaEnabled: async () => true } as never,
      { recordSkip: jest.fn(), recordFailure: jest.fn(), resolveFor: jest.fn() } as never,
    );
    await inStore(store, () => engine.onPaymentReceived({
      payment_id: ++sequence, organization_id: store.organization_id, store_id: store.store_id, order_id: ++sequence, payment_method: 'wallet', amount: 50_000, subtotal_amount: 50_000,
      customer: { id: juan.id, name: 'Juan Pérez' },
    } as never));
    expect((await entriesOf(store)).length).toBe(2);
    expect([await owed(store), await available(store, juan)]).toEqual([0, 0]);
  });

  it('un cliente con saldo en Vendix ve el antes y el después; dos cargas suyas son dos asientos y piden confirmación', async () => {
    const { store, juan } = await ready();
    await db().wallets.create({ data: { store_id: store.store_id, organization_id: store.organization_id, customer_id: juan.id, balance: 20_000 } });
    const first = await createRun(store, [owes([juan, 50_000])]);
    const seen = await review(store, first, 'wallets_opening');
    expect([seen.asked, seen.said]).toEqual([[], ['Saldo antes: $20.000. Después: $70.000.']]);
    await execute(store, first);
    expect(await available(store, juan)).toBe(70_000);

    const silent = await createRun(store, [owes([juan, 10_000])]);
    expect((await review(store, silent, 'wallets_opening')).asked.map((c) => c.kind)).toEqual(['opening_double_count']);
    await execute(store, silent);
    expect((await errorsOf(silent))[0]).toMatchObject({ code: 'decision_required' });
    expect(await available(store, juan)).toBe(70_000);

    await load(store, [owes([juan, 10_000])], { choices: { opening_double_count: 'load_anyway' } });
    const entries = await entriesOf(store, { source_type: 'import_opening_wallet' });
    expect([entries.length, new Set(entries.map((e) => e.source_id)).size, await owed(store), await available(store, juan)]).toEqual([2, 2, 60_000, 80_000]);
  });

  it('un saldo negativo se rechaza y queda archivado con su motivo; los demás cargan', async () => {
    const { store, juan } = await ready();
    const ana = await customerOf(store, 'Ana');
    const job = await createRun(store, [owes([juan, 50_000], [ana, -30_000])]);
    expect((await review(store, job, 'wallets_opening')).rows).toEqual([['create', []], ['error', ['balance_negative']]]);
    // Its error does not stop the others.
    expect(await canLoad(job)).toBe(true);
    await execute(store, job);
    expect([await available(store, juan), await available(store, ana)]).toEqual([50_000, null]);
    const outcomes = await db().import_row_outcomes.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } });
    expect(outcomes.map((o: any) => [o.row_number, o.outcome, o.failure_code])).toEqual([[1, 'created', null], [2, 'error', 'balance_negative']]);
  });

  it.each([WALLET_ADVANCE_KEY, 'opening_balance.equity'])('%s en una cuenta que no sirve bloquea la vista previa y la carga', async (mapping_key) => {
    const { store, juan } = await ready();
    const group = await db().chart_of_accounts.findFirst({ where: { accounting_entity_id: store.entity, accepts_entries: false, code: '11' } });
    await db().accounting_account_mappings.updateMany({ where: { organization_id: store.organization_id, mapping_key }, data: { is_active: false } });
    await db().accounting_account_mappings.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, mapping_key, account_id: group.id, origin: 'user', is_active: true },
    });
    const ana = await customerOf(store, 'Ana');
    const job = await createRun(store, [owes([juan, 50_000], [ana, 20_000])]);
    expect((await review(store, job, 'wallets_opening')).rows).toEqual([['error', ['opening_table']], ['error', ['opening_table']]]);
    expect(await canLoad(job)).toBe(false);
    await db().import_staging_rows.updateMany({ where: { run_id: job.run_id }, data: { action: 'create', status: 'valid', errors: [] } });
    await execute(store, job);
    expect((await errorsOf(job)).length).toBeGreaterThan(0);
    expect([await walletOf(store, juan), await walletOf(store, ana), await entriesOf(store)]).toEqual([null, null, []]);
  });

  it('billetera desactivada: error en su fila; cada flujo contable apagado dice lo que no se asentará', async () => {
    const { store, juan } = await ready();
    await db().wallets.create({ data: { store_id: store.store_id, organization_id: store.organization_id, customer_id: juan.id, is_active: false } });
    const ana = await customerOf(store, 'Ana');
    const job = await createRun(store, [owes([juan, 10], [ana, 20])]);
    const found = await review(store, job, 'wallets_opening');
    expect([found.rows, found.notices]).toEqual([[['error', ['wallet_inactive']], ['create', []]], []]);
    const said = async (...flows: string[]) => {
      off.clear();
      flows.forEach((flow) => off.add(flow));
      return (await review(store, job, 'wallets_opening')).notices.map((n) => [n.key, n.params.message]);
    };
    // A sale paid with the wallet is booked by `payments`, not by `wallet`.
    const key = 'imports.notice.wallet_flow_off';
    expect(await said('payments')).toEqual([[key, expect.stringMatching(/«Pagos».*cuando un cliente pague con el suyo no se hará el asiento/)]]);
    expect(await said('wallet')).toEqual([[key, expect.stringMatching(/«Wallet».*las ventas que se paguen con ellos sí se contabilizan/)]]);
    expect(await said('accounting')).toEqual([[key, expect.stringContaining('no tiene contabilidad automática')]]);
  });

  it('periodo de la fecha de corte: cerrado, no carga ni en la vista previa ni si se cerró después; sin crear, se pregunta y se crea', async () => {
    const { store, juan } = await ready();
    const job = await createRun(store, [owes([juan, 50_000])]);
    expect((await review(store, job, 'wallets_opening')).rows).toEqual([['create', []]]);
    await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity }, data: { status: 'closed' } });
    await execute(store, job);
    expect((await errorsOf(job))[0].message).toContain('Diciembre 2026');
    expect([await walletOf(store, juan), await entriesOf(store)]).toEqual([null, []]);
    const closed = await review(store, await createRun(store, [owes([juan, 50_000])]), 'wallets_opening');
    expect([closed.rows, closed.said.join()]).toEqual([[['error', ['opening_table']]], expect.stringContaining('Diciembre 2026 está cerrado')]);

    const bare = await createStore({ december: false });
    const ana = await customerOf(bare, 'Ana');
    const fresh = await createRun(bare, [owes([ana, 50_000])]);
    const { asked } = await review(bare, fresh, 'wallets_opening', { period: (card) => card.options[0].value });
    expect(asked.map((c) => c.kind)).toEqual(['period']);
    await execute(bare, fresh);
    expect(await errorsOf(fresh)).toEqual([]);
    expect([await available(bare, ana), await owed(bare)]).toEqual([50_000, 50_000]);
  });

  it('mes cerrado al revisar y reabierto antes de cargar: ninguno entra a medias; revisado otra vez, entran todos con el primero', async () => {
    const { store, juan } = await ready();
    const ana = await customerOf(store, 'Ana');
    const month = (status: string) => db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity }, data: { status } });
    const held = async () => [await available(store, juan), await available(store, ana), await owed(store)];
    await month('closed');
    const [stale, seen] = [await createRun(store, [owes([juan, 50_000], [ana, 20_000])]), await createRun(store, [owes([juan, 50_000], [ana, 20_000])])];
    for (const job of [stale, seen]) {
      expect((await review(store, job, 'wallets_opening')).rows).toEqual([['error', ['opening_table']], ['error', ['opening_table']]]);
      expect(await canLoad(job)).toBe(false);
    }
    await month('open');
    await execute(store, stale);
    expect(await held()).toEqual([null, null, 0]);

    expect((await review(store, seen, 'wallets_opening')).rows).toEqual([['create', []], ['create', []]]);
    expect(await canLoad(seen)).toBe(true);
    await execute(store, seen);
    expect(await errorsOf(seen)).toEqual([]);
    expect(await held()).toEqual([50_000, 20_000, 70_000]);
  });

  it('dos tiendas: el saldo y su asiento quedan en la tienda que importa', async () => {
    const [one, two] = [await ready(), await ready()];
    await load(one.store, [owes([one.juan, 50_000])]);
    expect([await available(one.store, one.juan), await walletOf(two.store, two.juan), await entriesOf(two.store)]).toEqual([50_000, null, []]);
    // The customer of another store is not found by their document.
    const foreign = await review(two.store, await createRun(two.store, [owes([one.juan, 1_000])]), 'wallets_opening');
    expect(foreign.asked.map((c) => c.kind)).toEqual(['relation']);
  });

  it('dos hojas del mismo cliente en una importación: una sola tarjeta, con la suma, y el antes y el después siguen de una a otra', async () => {
    const { store, juan } = await ready();
    await load(store, [await balance(store, 80_000)]);
    const job = await createRun(store, [owes([juan, 50_000]), owes([juan, 30_000])]);
    const cards = await advances(store, job);
    expect(cards.map((c) => [c.suggested, c.details.wallets])).toEqual([['wallets', 80_000]]);
    const tables = await db().import_tables.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
    const said = async (table: any): Promise<string[]> => {
      const rows = (await db().import_staging_rows.findMany({ where: { table_id: table.id } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
      const checked = await inStore(store, () => wallets().validateRows(rows, { table_id: String(table.id), decisions: {}, pass: new Map() } as never));
      return checked.flatMap((r) => r.issues.map((i) => i.message));
    };
    expect([await said(tables[0]), await said(tables[1])]).toEqual([
      [],
      ['«Juan Pérez» también viene en otra hoja de esta importación: sus saldos se suman. Saldo antes: $50.000. Después: $80.000.'],
    ]);
    // Its first sheet, loaded without entry, is not «another import» for the second one.
    for (const card of cards) await answer(job, null, ADVANCES_KIND, 'wallets', card);
    await execute(store, job);
    expect(await errorsOf(job)).toEqual([]);
    expect([await available(store, juan), await owed(store)]).toEqual([80_000, 80_000]);
  });

  // ── Doble conteo ─────────────────────────────────────────────────────────

  describe('el balance ya trae los anticipos', () => {
    it('en otra importación: pregunta; con «Sí» el saldo carga sin asiento y el pasivo queda una vez', async () => {
      const { store, juan } = await ready();
      await load(store, [await balance(store, 50_000)]);
      const silent = await createRun(store, [owes([juan, 50_000])]);
      await execute(store, silent);
      expect((await errorsOf(silent))[0]).toMatchObject({ code: 'decision_required' });

      const job = await createRun(store, [owes([juan, 50_000])]);
      const [card] = await advances(store, job, 'wallets');
      expect(card).toMatchObject({ column: `account:${await accountOf(store)}`, suggested: 'wallets', details: { balance: 50_000, wallets: 50_000, difference: 0, missing: {} } });
      await review(store, job, 'wallets_opening');
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      expect([await owed(store), await available(store, juan), await entriesOf(store, { source_type: 'import_opening_wallet' })]).toEqual([50_000, 50_000, []]);
    });

    it('en la misma importación, y «No» deja el suyo', async () => {
      const { store, juan } = await ready();
      await load(store, [await balance(store, 50_000), owes([juan, 50_000])], { value: 'wallets' });
      expect([await owed(store), await available(store, juan)]).toEqual([50_000, 50_000]);
      const other = await ready();
      await load(other.store, [await balance(other.store, 50_000), owes([other.juan, 50_000])], { value: 'none' });
      expect([await owed(other.store), await available(other.store, other.juan)]).toEqual([100_000, 50_000]);
    });

    it('con menos de lo declarado dice cuánto falta; sin saldo en esa cuenta no se ofrece «incluido»', async () => {
      const { store, juan } = await ready();
      await load(store, [await balance(store, 30_000)]);
      const [short] = await advances(store, await createRun(store, [owes([juan, 50_000])]));
      expect([short.suggested, short.details.missing]).toEqual([null, { wallets: 20_000 }]);
      const other = await ready();
      await load(other.store, [await balance(other.store, 30_000, '220505')]);
      const [none] = await advances(other.store, await createRun(other.store, [owes([other.juan, 50_000])]));
      expect([none.options.map((o) => o.value), none.suggested]).toEqual([['none'], null]);
    });

    it('el balance de la misma importación tiene un error: no pregunta ni nombra históricos; corregido, pregunta por el balance', async () => {
      const { store, juan } = await ready();
      const sheet = await balance(store, 50_000);
      const job = await createRun(store, [{ ...sheet, rows: sheet.rows.map((r) => ({ ...r, account_code: '99999999' })) }, owes([juan, 50_000])]);
      expect(await advances(store, job)).toEqual([]);
      const rows = await db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
      for (const [i, data] of sheet.rows.entries()) await db().import_staging_rows.update({ where: { id: rows[i].id }, data: { data: data as Prisma.InputJsonValue } });
      const [card] = await advances(store, job);
      expect([card.suggested, card.details.message.startsWith('Tu balance trae $50.000')]).toEqual(['wallets', true]);
    });

    it('con «Sí» el mes cerrado no estorba: entra sin asiento', async () => {
      const { store, juan } = await ready();
      await load(store, [await balance(store, 50_000)]);
      await db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity }, data: { status: 'closed' } });
      await load(store, [owes([juan, 50_000])], { value: 'wallets' });
      expect([await available(store, juan), await owed(store), await entriesOf(store, { source_type: 'import_opening_wallet' })]).toEqual([50_000, 50_000, []]);
    });

    it('dos tiendas con la contabilidad de la organización no cuentan con el mismo saldo', async () => {
      const one = await createStore({ organization: true });
      const slug = `u609-b-${tag}-${++sequence}`;
      const { id: store_id } = await db().stores.create({ data: { organization_id: one.organization_id, name: slug, slug } });
      const two: SpecStore = { ...one, store_id };
      const [juan, ana] = [await customerOf(one), await customerOf(two, 'Ana')];
      await load(one, [await balance(one, 50_000)]);
      const [first, second] = [await createRun(one, [owes([juan, 50_000])]), await createRun(two, [owes([ana, 50_000])])];
      for (const [store, job] of [[one, first], [two, second]] as const) {
        expect((await advances(store, job, 'wallets')).map((c) => [c.suggested, c.details.loaded_elsewhere])).toEqual([['wallets', 0]]);
        await review(store, job, 'wallets_opening');
      }
      await execute(one, first);
      expect(await errorsOf(first)).toEqual([]);
      await execute(two, second);
      expect((await errorsOf(second))[0]).toMatchObject({ code: 'decision_required', message: expect.stringContaining('otras importaciones') });
      expect([await available(one, juan), await available(two, ana), await owed(one)]).toEqual([50_000, null, 50_000]);
      const [again] = await advances(two, await createRun(two, [owes([ana, 50_000])]));
      expect([again.suggested, again.details.missing, again.details.loaded_elsewhere]).toEqual([null, { wallets: 50_000 }, 50_000]);
    });

    it('sin balance ni históricos no pregunta', async () => {
      const { store, juan } = await ready();
      expect(await advances(store, await createRun(store, [owes([juan, 50_000])]))).toEqual([]);
    });

    it('respondió que ya los incluye y el balance no quedó: no carga y dice por qué', async () => {
      const { store, juan } = await ready();
      const before = await load(store, [await balance(store, 50_000)]);
      const job = await createRun(store, [owes([juan, 50_000])]);
      await advances(store, job, 'wallets');
      await review(store, job, 'wallets_opening');
      await undo(store, before);
      await execute(store, job);
      expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required', message: expect.stringContaining('ningún balance ni asiento publicado') });
      expect(await available(store, juan)).toBeNull();
    });

    it('dos importaciones revisadas a la vez no cuentan con el mismo saldo: la segunda vuelve a preguntar y dice cuánto falta', async () => {
      const { store, juan } = await ready();
      const ana = await customerOf(store, 'Ana');
      await load(store, [await balance(store, 50_000)]);
      const [first, second] = [await createRun(store, [owes([juan, 50_000])]), await createRun(store, [owes([ana, 50_000])])];
      for (const job of [first, second]) {
        expect((await advances(store, job, 'wallets')).map((c) => c.suggested)).toEqual(['wallets']);
        await review(store, job, 'wallets_opening');
      }
      await execute(store, first);
      expect(await errorsOf(first)).toEqual([]);
      await execute(store, second);
      expect((await errorsOf(second))[0]).toMatchObject({ code: 'decision_required', message: expect.stringContaining('otras importaciones') });
      expect([await available(store, juan), await available(store, ana), await owed(store)]).toEqual([50_000, null, 50_000]);

      const [again] = await advances(store, await createRun(store, [owes([ana, 50_000])]));
      expect([again.suggested, again.details.missing, again.details.loaded_elsewhere]).toEqual([null, { wallets: 50_000 }, 50_000]);
      // Seen and accepted: it loads.
      await load(store, [owes([ana, 50_000])], { value: 'wallets' });
      expect(await available(store, ana)).toBe(50_000);
    });

    it('la cuenta cambió después de responder: ni «Sí» con otra cifra ni «No» con un balance que creció', async () => {
      for (const [value, brought] of [['wallets', 20_000], ['none', 20_000]] as const) {
        const { store, juan } = await ready();
        await load(store, [await balance(store, 50_000)]);
        const job = await createRun(store, [owes([juan, 50_000])]);
        await advances(store, job, value);
        await review(store, job, 'wallets_opening');
        await load(store, [await history(store, brought)], { choices: { opening_overlap: 'load_anyway' } });
        await execute(store, job);
        expect((await errorsOf(job))[0]).toMatchObject({ code: 'decision_required', message: expect.stringContaining('cambió en tu contabilidad') });
        expect([await available(store, juan), await owed(store)]).toEqual([null, 70_000]);
      }
    });

    it('reemplazar el balance avisa los saldos que contaban con él', async () => {
      const { store, juan } = await ready();
      await load(store, [await balance(store, 50_000)]);
      await load(store, [owes([juan, 50_000])], { value: 'wallets' });
      const { asked } = await review(store, await createRun(store, [await balance(store, 60_000)]), 'opening_balances');
      const card = asked.find((c) => c.kind === 'opening_exists');
      const replace = card.options.find((o: any) => o.value.startsWith('replace:'));
      expect(replace.description).toContain('1 saldo a favor de un cliente se cargó sin asiento, por $50.000, porque tu contabilidad ya lo traía. Si era ese balance, verifica que el nuevo también traiga esos anticipos');
    });

    it('un balance que no trae esa cuenta no avisa por saldos que contaban con los históricos, ni al deshacerlo ni al reemplazarlo', async () => {
      const { store, juan } = await ready();
      const opening = await load(store, [await balance(store, 30_000, '220505')]);
      await load(store, [await history(store, 50_000)], { choices: { opening_overlap: 'load_anyway' } });
      await load(store, [owes([juan, 50_000])], { value: 'wallets' });
      expect((await noticesOf(store, opening)).join(' ')).not.toContain('sin asiento');
      const { asked } = await review(store, await createRun(store, [await balance(store, 40_000, '220505')]), 'opening_balances');
      const replace = asked.find((c) => c.kind === 'opening_exists').options.find((o: any) => o.value.startsWith('replace:'));
      expect(replace.description).not.toContain('sin asiento');
    });

    it('deshacer los históricos avisa los saldos que contaban con ellos; juntos, ninguno de los dos avisa', async () => {
      const { store, juan } = await ready();
      const books = await load(store, [await history(store, 50_000)]);
      await load(store, [owes([juan, 50_000])], { value: 'wallets' });
      expect((await noticesOf(store, books)).join(' ')).toContain('Si eran estos asientos, al deshacerlos contabilidad no tendrá esos anticipos');

      const same = await ready();
      const together = await load(same.store, [await history(same.store, 50_000), owes([same.juan, 50_000])], { value: 'wallets' });
      const alone = async (target: string) => (await noticesOf(same.store, together, { scope: 'modules', modules: [target] } as ImportRevertRequest)).filter((n) => n.includes('sin asiento'));
      expect([await alone('journal_entries'), await alone('wallets_opening')]).toEqual([
        [expect.stringContaining('al deshacerlos contabilidad no tendrá')], [expect.stringContaining('contabilidad seguirá mostrando')],
      ]);
      expect((await noticesOf(same.store, together)).filter((n) => n.includes('sin asiento'))).toEqual([]);
      await undo(same.store, together);
      expect([await available(same.store, same.juan), await owed(same.store)]).toEqual([0, 0]);
    });

    it('el balance que llega después cuenta estos saldos: «Descontar» deja el pasivo una vez, y deshechos no cuentan', async () => {
      const { store, juan } = await ready();
      const loaded = await load(store, [owes([juan, 50_000])]);
      const sheet = await balance(store, 50_000);
      const job = await createRun(store, [sheet]);
      const { asked } = await review(store, job, 'opening_balances', { opening_double_count: (card) => (card.column ? NOT_IN_FILE : 'discount'), opening_plug: (card) => card.options[0].value });
      const [card] = asked.filter((c) => c.kind === 'opening_double_count' && !c.column);
      expect(asked.map((c) => c.kind)).not.toContain('opening_overlap');
      expect(card.details.sources).toEqual(['advances']);
      expect(card.message).toContain('saldos a favor de clientes');
      await execute(store, job);
      expect(await errorsOf(job)).toEqual([]);
      expect(await owed(store)).toBe(50_000);

      const other = await ready();
      await undo(other.store, await load(other.store, [owes([other.juan, 50_000])]));
      const again = await review(other.store, await createRun(other.store, [await balance(other.store, 50_000)]), 'opening_balances');
      expect(again.asked.map((c) => c.kind)).not.toContain('opening_double_count');
      expect(loaded.run_id).toBeGreaterThan(0);
    });

    it('los históricos preguntan lo mismo, antes, después y en la misma importación', async () => {
      const { store, juan } = await ready();
      await load(store, [await history(store, 50_000)]);
      const [before] = await advances(store, await createRun(store, [owes([juan, 50_000])]));
      expect([before.suggested, before.details.message.includes('Tus asientos históricos traen')]).toEqual(['wallets', true]);
      await load(store, [owes([juan, 50_000])], { value: 'wallets' });
      expect(await owed(store)).toBe(50_000);

      const same = await ready();
      await load(same.store, [await history(same.store, 50_000), owes([same.juan, 50_000])], { value: 'wallets' });
      expect(await owed(same.store)).toBe(50_000);

      const after = await ready();
      await load(after.store, [owes([after.juan, 50_000])]);
      const late = await createRun(after.store, [await history(after.store, 50_000)]);
      const { asked } = await review(after.store, late, 'journal_entries', { portfolio_overlap: 'exclude' });
      expect(asked.map((c) => c.kind)).toEqual(['portfolio_overlap']);
      expect(asked[0].message).toContain('saldos a favor de clientes');
      await execute(after.store, late);
      expect(await owed(after.store)).toBe(50_000);
    });

    it('deshacer el balance avisa cuántos saldos quedan sin asiento; deshacer los saldos, que el balance los sigue mostrando', async () => {
      const { store, juan } = await ready();
      const opening = await load(store, [await balance(store, 50_000)]);
      const loaded = await load(store, [owes([juan, 50_000])], { value: 'wallets' });
      expect((await noticesOf(store, opening)).join(' ')).toContain('1 saldo a favor de un cliente se cargó sin asiento');
      expect((await noticesOf(store, loaded)).join(' ')).toContain('contabilidad seguirá mostrando ese anticipo');
      await undo(store, loaded);
      expect([await available(store, juan), await owed(store)]).toEqual([0, 50_000]);
      expect((await noticesOf(store, opening)).join(' ')).not.toContain('sin asiento');

      const same = await ready();
      const together = await load(same.store, [await balance(same.store, 50_000), owes([same.juan, 50_000])], { value: 'wallets' });
      const alone = await noticesOf(same.store, together, { scope: 'modules', modules: ['opening_balances'] });
      expect(alone.filter((n) => n.includes('sin asiento'))).toEqual([
        '1 saldo a favor de un cliente se cargó sin asiento porque el balance lo incluía; si deshaces solo el balance, contabilidad no lo tendrá.',
      ]);
      await undo(same.store, together);
      expect([await available(same.store, same.juan), await owed(same.store)]).toEqual([0, 0]);
    });
  });

  // ── Quién los traía ──────────────────────────────────────────────────────

  describe('balance e históricos en la misma importación: el aviso nombra a quien los traía', () => {
    const only = (target: string) => ({ scope: 'modules', modules: [target] }) as ImportRevertRequest;

    it('la tarjeta suma las dos fuentes', async () => {
      const { store, juan } = await ready();
      const job = await createRun(store, [await balance(store, 30_000), await history(store, 20_000), owes([juan, 50_000])]);
      await review(store, job, 'opening_balances');
      await review(store, job, 'journal_entries', { opening_overlap: 'load_anyway' });
      const [card] = await advances(store, job);
      expect([card.suggested, card.details.balance, card.details.message.startsWith('Tu balance y tus asientos históricos traen $50.000')]).toEqual(['wallets', 50_000, true]);
    });

    it('el balance no trae esa cuenta: deshacer solo los saldos nombra los asientos; deshacer solo el balance no dice que los incluía', async () => {
      const { store, juan } = await ready();
      const job = await load(store, [await balance(store, 30_000, '220505'), await history(store, 50_000), owes([juan, 50_000])], { value: 'wallets', choices: { opening_overlap: 'load_anyway' } });
      const alone = (await noticesOf(store, job, only('wallets_opening'))).filter((n) => /anticipo|balance/i.test(n));
      expect(alone).toEqual([expect.stringMatching(/contabilidad seguirá mostrando ese anticipo.*deshaz también los asientos históricos que lo traen/)]);
      expect(alone[0]).not.toContain('balance');
      expect((await noticesOf(store, job, only('opening_balances'))).filter((n) => /sin asiento|incluía/.test(n))).toEqual([]);
      const { preview } = await inStore(store, () => reverts.preview(job.public_id, only('opening_balances')), { is_super_admin: true });
      expect(preview.soft_dependencies).toEqual([]);
    });

    it('un histórico de $1.000 que se deshace con ellos no calla el aviso: los $50.000 los traía el balance de otra importación', async () => {
      const { store, juan } = await ready();
      await load(store, [await balance(store, 50_000)]);
      const job = await load(store, [await history(store, 1_000), owes([juan, 50_000])], { value: 'wallets', choices: { opening_overlap: 'load_anyway' } });
      expect((await noticesOf(store, job)).filter((n) => n.includes('seguirá mostrando'))).toEqual([
        expect.stringContaining('1 saldo a favor de un cliente se cargó sin asiento, por $50.000,'),
      ]);
    });
  });

  // ── Deshacer ─────────────────────────────────────────────────────────────

  describe('deshacer', () => {
    it('disponible completo: saca el mismo valor, revierte su asiento y no emite wallet.debited', async () => {
      const { store, juan } = await ready();
      const job = await load(store, [owes([juan, 50_000])]);
      await undo(store, job);
      expect(await statusOf(job)).toBe('reverted');
      expect([await available(store, juan), await owed(store)]).toEqual([0, 0]);
      const [credit, debit] = await ledgerOf(store, juan);
      expect([debit.type, Number(debit.amount), debit.reference_type, debit.reference_id]).toEqual(['debit', 50_000, 'import_opening', credit.id]);
      expect(walletEvents()).toEqual([]);
    });

    it.each([
      ['gastado con la billetera', (store: SpecStore, juan: Customer) => spend(store, juan, 20_000), 2],
      ['apartado', async (store: SpecStore, juan: Customer) => { await db().wallets.update({ where: { id: (await walletOf(store, juan)).id }, data: { held_balance: 1 } }); }, 1],
    ])('%s en parte: bloqueado completo y nada cambia', async (_what, use, movements) => {
      const { store, juan } = await ready();
      const job = await load(store, [owes([juan, 50_000])]);
      await use(store, juan);
      const before = await available(store, juan);
      const { preview } = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
      expect([preview.to_revert, preview.blocked_total]).toEqual([0, 1]);
      await undo(store, job).catch(() => undefined);
      expect([await available(store, juan), await owed(store), (await ledgerOf(store, juan)).length]).toEqual([before, 50_000, movements]);
      const [item] = await db().import_run_items.findMany({ where: { run_id: job.run_id } });
      expect(item.revert_status).not.toBe('reverted');
    });

    // Two of the same customer: the one that still fits goes whole, the other stays whole.
    it.each([
      ['un saldo: no sale', [50_000], ['blocked'], 30_000],
      ['dos saldos del mismo cliente: sale entero el que alcanza y el otro queda entero', [50_000, 10_000], ['blocked', 'reverted'], 30_000],
    ])('una venta entra mientras se deshace, y el deshacer la espera; %s, y los libros cuadran', async (_what, amounts, statuses, left) => {
      const { store, juan } = await ready();
      const job = await load(store, [owes(...amounts.map((amount): [Customer, number] => [juan, amount]))]);
      const wallet = await walletOf(store, juan);
      let paid!: () => void;
      const paying = new Promise<void>((resolve) => { paid = resolve; });
      let taken!: () => void;
      const holds = new Promise<void>((resolve) => { taken = resolve; });
      const sale = db().$transaction(async (tx: any) => {
        await module.get(WalletBalanceService).debitInTransaction(tx, wallet.id, 20_000, { reference_type: 'pos', expected_store_id: store.store_id, expected_customer_id: juan.id });
        taken();
        await paying;
      }, { timeout: 60_000 });
      await holds;
      // The preview still sees the whole balance: the sale has not committed.
      const { preview } = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
      expect([preview.to_revert, preview.blocked_total]).toEqual([amounts.length, 0]);
      const undoing = undo(store, job);
      const waits = async (): Promise<boolean> => (await db().$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%wallet%'`))[0].n > 0;
      for (let i = 0; i < 100 && !(await waits()); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await waits()).toBe(true);
      paid();
      await sale;
      await undoing;
      const items = await db().import_run_items.findMany({ where: { run_id: job.run_id }, orderBy: { entity_id: 'asc' } });
      expect([items.map((i: any) => i.revert_status), items[0].revert_reason]).toEqual([statuses, 'used_downstream']);
      // The sale books its own 20.000 apart (`payments`).
      expect([await available(store, juan), await owed(store)]).toEqual([left, left + 20_000]);
    });

    it('mes de la fecha de corte cerrado: bloqueado con su motivo y el saldo sigue; reabierto, se deshace', async () => {
      const { store, juan } = await ready();
      const job = await load(store, [owes([juan, 50_000])]);
      const month = (status: string) => db().fiscal_periods.updateMany({ where: { accounting_entity_id: store.entity }, data: { status } });
      await month('closed');
      await undo(store, job).catch(() => undefined);
      expect([await available(store, juan), await owed(store)]).toEqual([50_000, 50_000]);
      const { preview } = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
      expect([preview.to_revert, preview.blocked_total, preview.blocked[0]?.revert_reason]).toEqual([0, 1, 'period_closed']);
      await month('open');
      await undo(store, job);
      expect([await available(store, juan), await owed(store)]).toEqual([0, 0]);
    });

    it('dos saldos del mismo cliente y solo alcanza para uno: no se deshace ninguno', async () => {
      const { store, juan } = await ready();
      const job = await load(store, [owes([juan, 50_000], [juan, 10_000])]);
      await spend(store, juan, 10_000);
      const { preview } = await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { is_super_admin: true });
      expect([preview.to_revert, preview.blocked_total]).toEqual([0, 2]);
    });
  });

  it('contabilidad de la organización: solo con permisos de tienda, 403 al cargar y al deshacer', async () => {
    const store = await createStore({ organization: true });
    const juan = await customerOf(store);
    const refused = await createRun(store, [owes([juan, 50_000])]);
    await review(store, refused, 'wallets_opening');
    await execute(store, refused, PERMISSIONS);
    expect((await errorsOf(refused))[0]).toMatchObject({ http_status: 403 });
    expect([await walletOf(store, juan), await entriesOf(store)]).toEqual([null, []]);

    const job = await createRun(store, [owes([juan, 50_000])]);
    await review(store, job, 'wallets_opening');
    await execute(store, job, SHARED);
    expect(await available(store, juan)).toBe(50_000);
    const asked = async (permissions: string[]) => (await inStore(store, () => reverts.preview(job.public_id, { scope: 'all' }), { permissions })).preview.missing_permissions;
    expect([await asked(PERMISSIONS), await asked(SHARED)]).toEqual([[{ target: 'wallets_opening' }], []]);
    await expect(inStore(store, () => reverts.start(job.public_id, { scope: 'all' }))).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(await available(store, juan)).toBe(50_000);
  });
});
