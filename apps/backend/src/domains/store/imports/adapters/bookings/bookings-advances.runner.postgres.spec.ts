/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'crypto';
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
import { addDaysToDateString } from '@common/utils/schedule-window.util';
import { localDateString } from '@common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { ChartOfAccountsService } from '../../../accounting/chart-of-accounts/chart-of-accounts.service';
import { FiscalPeriodLifecycleService } from '../../../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService } from '../../../accounting/journal-entries/journal-entries.service';
import { AccountsPayableService } from '../../../accounts-payable/accounts-payable.service';
import { AccountsReceivableService } from '../../../accounts-receivable/accounts-receivable.service';
import { AvailabilityService } from '../../../reservations/availability.service';
import { BusinessHoursService } from '../../../reservations/business-hours/business-hours.service';
import { ProvidersService } from '../../../reservations/providers/providers.service';
import { ReservationsService } from '../../../reservations/reservations.service';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { CustomersBulkImportHandler } from '../../../bulk-import/handlers/customers-bulk-import.handler';
import { CustomersBulkService } from '../../../customers/customers-bulk.service';
import { CustomersService } from '../../../customers/customers.service';
import { WalletBalanceService } from '../../../wallet/services/wallet-balance.service';
import { WalletService } from '../../../wallet/wallet.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository, type ImportApplyDb } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import { IMPORT_ENABLED_SCOPE, type ImportTransactionOptions } from '../../contracts/import-decisions';
import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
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
} from '../../revert/import-revert.service';
import { ImportRunControlService } from '../../runs/import-run-control.service';
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { ImportSplitService } from '../../split/import-split.service';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../../staging/import-staging.repository';
import { ImportStagingService } from '../../staging/import-staging.service';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { ADVANCES_KIND } from '../../staging/staging.types';
import { ChartOfAccountsImportTargetsRegistrar } from '../accounting/chart-of-accounts.import-target';
import { JournalEntriesImportTargetsRegistrar } from '../accounting/journal-entries-import-targets.registrar';
import { OpeningBalancesImportTargetsRegistrar } from '../accounting/opening-balances.import-target';
import { WALLET_ADVANCE_KEY, WalletsOpeningImportTargetsRegistrar } from '../wallets/wallets-opening.import-target';
import { CustomersImportTargetAdapter } from '../party/customers-import-target.adapter';
import { CustomersImportTarget } from '../party/party-import-target.handler';
import { BookingsImportTargetsRegistrar } from './bookings-import-targets.registrar';

/**
 * u6-38 · los anticipos de las reservas entran como saldo a favor, por la
 * revisión y el runner reales (odd/tasks/importador-universal.md §18.3, §18.6.1).
 *
 * Como dueño de un salón que llega a Vendix con la agenda llena, quiero que los
 * anticipos de mis citas queden como saldo a favor de cada cliente, sin volver
 * a escribirlos, para que los usen al pagar.
 *
 * Pasos en pantalla: Importador → subir el archivo de citas → en Revisar
 * aparece también la tabla «Saldos a favor» con los anticipos → «Cargar» → la
 * agenda muestra las citas y el perfil de cada cliente, su saldo.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/bookings/bookings-advances.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u638-l1';
const BOOKINGS = 'bookings_opening';
const WALLETS = 'wallets_opening';
const BOGOTA = 'America/Bogota';
const AGENDA = ['store:imports:revert', 'store:reservations:create', 'store:reservations:update', 'store:reservations:read'];
const PERMISSIONS = [
  ...AGENDA,
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:post',
  'store:accounting:journal_entries:void',
  'store:accounting:journal_entries:read',
  'store:accounting:fiscal_periods:create',
  'store:wallets:adjust',
  'store:wallets:read',
];

const migration = (name: string): string => fs.readFileSync(path.resolve(__dirname, `../../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
/** Partial indexes live only in the migrations (`db push` does not create them). */
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20260511170000_chart_of_accounts_per_entity_uniqueness').match(/CREATE UNIQUE INDEX IF NOT EXISTS[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
  ...(migration('20260517170000_add_invoice_accounting_entity_scope').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"[^;]*;/g) ?? []),
];

type Row = Record<string, string | number | null>;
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
  target: 'bookings_opening' | 'wallets_opening' | 'opening_balances' | 'customers';
  rows: Row[];
  date?: string;
}

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

/** The worker dies with the page written; `commits`: before or after its transaction closes. */
class DyingTransactions extends PrismaImportApplyTransactions {
  written = false;
  private dead = false;

  constructor(prisma: StorePrismaService, private readonly commits: boolean) {
    super(prisma);
  }

  override base(): ImportApplyDb {
    if (this.dead) throw new Error('worker killed');
    return super.base();
  }

  override async run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    if (this.dead) throw new Error('worker killed');
    const out = await super.run(async (tx) => {
      const result = await fn(tx);
      if (this.written && !this.commits) this.die();
      return result;
    }, options);
    if (this.written) this.die();
    return out;
  }

  private die(): never {
    this.dead = true;
    throw new Error('worker killed');
  }
}

describeDestructiveE2E('u6-38 · los anticipos de las reservas entran como saldo a favor (Postgres)', () => {
  jest.setTimeout(180_000);
  useImportScope();

  const tag = `${process.pid}${Date.now().toString(36)}`;
  let sequence = 0;
  let module: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let reverts: ImportRevertService;
  let revertRunner: ImportRevertRunner;
  const queue = new MemoryQueue();
  const events = { emit: jest.fn(() => true), emitAsync: jest.fn(async () => []) };

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>, extra: Partial<RequestContext> = {}): Promise<T> =>
    RequestContextService.runIsolated(
      {
        organization_id: store.organization_id, store_id: store.store_id, user_id: store.user_id,
        app_type: 'STORE_ADMIN', is_super_admin: false, is_owner: false, roles: [], permissions: PERMISSIONS, ...extra,
      } as unknown as RequestContext,
      fn,
    );
  const day = (n: number) => addDaysToDateString(localDateString(new Date(), BOGOTA), n);
  const CUTOFF = () => day(-1).split('-').reverse().join('/');

  // ── Tienda ───────────────────────────────────────────────────────────────

  async function createStore(): Promise<SpecStore> {
    const slug = `u638-${tag}-${++sequence}`;
    const { id: organization_id } = await db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test` } });
    const store = await db().stores.create({ data: { organization_id, name: slug, slug: `s-${slug}`, timezone: BOGOTA, tax_id: `9${Date.now() % 100_000_000}${sequence}` } });
    const user = await db().users.create({
      data: { organization_id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Dueña', last_name: 'A', password: 'not-a-real-hash' },
    });
    const entity = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id, store_id: store.id });
    const out = { organization_id, store_id: store.id, user_id: user.id, entity: entity.id };
    await inStore(out, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id, store_id: store.id }));
    await db().fiscal_periods.create({
      data: { organization_id, accounting_entity_id: entity.id, name: 'Corte', start_date: new Date(day(-20)), end_date: new Date(day(20)), status: 'open' },
    });
    return out;
  }
  async function customerOf(store: SpecStore, first_name = 'Juan'): Promise<Customer> {
    const n = ++sequence;
    const role = (await db().roles.findFirst({ where: { name: 'customer', organization_id: null } })) ?? (await db().roles.create({ data: { name: 'customer', is_system_role: true } }));
    const customer = await db().users.create({
      data: {
        organization_id: store.organization_id, username: `c-${tag}-${n}`, email: `c-${tag}-${n}@harness.test`, first_name, last_name: `Pérez ${n}`, password: 'not-a-real-hash',
        document_number: `52${String(n).padStart(6, '0')}`, user_roles: { create: { role_id: role.id } },
      },
    });
    await db().store_users.create({ data: { store_id: store.store_id, user_id: customer.id } });
    return customer;
  }
  /** A customer without document; `last_name` as the importer («-») or the form ('') leave it. */
  async function unnamed(store: SpecStore, first_name: string, last_name: string, phone: string): Promise<{ id: number }> {
    const { id } = await customerOf(store, first_name);
    return db().users.update({ where: { id }, data: { last_name, phone, document_number: null }, select: { id: true } });
  }
  /** A store with «Corte», Ana Ruiz who does it, and `n` customers. */
  async function ready(n = 1) {
    const store = await createStore();
    const corte = await db().products.create({
      data: { store_id: store.store_id, name: 'Corte', slug: `corte-${++sequence}`, base_price: 30_000, product_type: 'service', state: 'active', requires_booking: true, service_duration_minutes: 60 },
    });
    const ana = await db().service_providers.create({ data: { store_id: store.store_id, display_name: 'Ana Ruiz', services: { create: [{ product_id: corte.id }] } } });
    const customers: Customer[] = [];
    for (let i = 0; i < n; i += 1) customers.push(await customerOf(store));
    return { store, customers, ana, corte };
  }
  const cita = (customer: Customer | null, n: number, extra: Row = {}): Row => ({
    date: day(5 + n), time: '10:00', service: 'Corte', provider: 'Ana Ruiz', customer_document: customer?.document_number ?? null, customer_name: null, customer_phone: null, advance: null, ...extra,
  });
  const agenda = (...rows: Row[]): Sheet => ({ target: BOOKINGS, rows });
  const balances = (...list: [Customer, number][]): Sheet => ({
    target: WALLETS, date: CUTOFF(), rows: list.map(([c, balance]) => ({ party_tax_id: c.document_number, balance })),
  });

  // ── Importación ──────────────────────────────────────────────────────────

  /** The import as the analysis leaves it: cells, and the field of each column. */
  async function createRun(store: SpecStore, sheets: Sheet[], patch: object = {}): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'ready', expires_at: new Date(Date.now() + 86_400_000), ...patch },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'citas.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    for (const [n, sheet] of sheets.entries()) await addSheet(tenant, run.id, source.id, n + 1, sheet);
    return {
      run_id: run.id, public_id: run.public_id, ...tenant, user_id: store.user_id, roles: [], permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }
  async function addSheet(tenant: { store_id: number; organization_id: number }, run_id: number, source_id: number, n: number, sheet: Sheet): Promise<{ id: bigint }> {
    const key = `s${n}`;
    const fields = Object.keys(sheet.rows[0]);
    const table = await db().import_tables.create({
      data: {
        ...tenant, run_id, source_id, table_key: key, target_key: sheet.target, movement: sheet.target === BOOKINGS || sheet.target === 'customers' ? 'create' : 'opening_balance',
        status: 'ready', row_ledger: { first_row: 1, last_row: sheet.rows.length, discarded: [] },
        column_map: fields.map((field, column_index) => ({ column_index, header: field, field, decided_by: 'user' })),
        ...(sheet.date ? { document_header: [{ key: 'date', value: sheet.date }] } : {}),
      },
    });
    await db().import_staging_rows.createMany({
      data: sheet.rows.map((row, i) => ({
        ...tenant, run_id, table_id: table.id, row_ref: `${source_id}:${key}:${i + 1}`, row_number: i + 1, action: 'create', status: 'valid', data: {},
        raw: { cells: fields.map((f) => (row[f] === null ? '' : String(row[f]))) } as Prisma.InputJsonValue,
      })),
    });
    return table;
  }
  const runOf = (job: { run_id: number }) => db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
  const tablesOf = (job: { run_id: number }, target_key?: string): Promise<any[]> =>
    db().import_tables.findMany({ where: { run_id: job.run_id, ...(target_key ? { target_key } : {}) }, orderBy: { id: 'asc' } });
  const rowsOf = (table: { id: bigint }): Promise<any[]> => db().import_staging_rows.findMany({ where: { table_id: table.id }, orderBy: { row_number: 'asc' } });
  const saysOf = async (table: { id: bigint }): Promise<string[]> => (await rowsOf(table)).flatMap((r) => (r.errors ?? []).map((e: any) => e.message as string));
  /** The table of the advances, or `undefined`. */
  const derived = async (job: { run_id: number }): Promise<any> => (await tablesOf(job)).find((t) => t.is_manual && t.table_key.startsWith('adv-'));
  const cardsOf = (job: { run_id: number }): Promise<any[]> => db().import_decisions.findMany({ where: { run_id: job.run_id, status: { not: 'obsolete' } }, orderBy: { id: 'asc' } });

  /** The services of the routes of Revisar, with what the person may do. */
  function screen(store: SpecStore, job: ImportApplyJobData, permissions = PERMISSIONS) {
    const repo = new ImportStagingRepository(prisma);
    const access = new ImportRunAccessService(prisma);
    const decisions = new ImportStagingDecisionsService(prisma);
    const validation = new ImportStagingValidationService(prisma, repo, registry, decisions);
    const view = new ImportRunViewService(prisma, repo, registry, decisions, access, { forStore: async () => ({}) } as any, undefined, undefined, undefined, undefined, undefined, validation);
    const staging = new ImportStagingService(prisma, repo, registry, access, view, validation, decisions);
    const act = <T>(fn: (revision: number) => Promise<T>): Promise<T> => inStore(store, async () => fn((await runOf(job)).revision), { permissions });
    return {
      validation, access, decisions, view,
      /** What the end of the analysis does with each sheet. */
      analyze: () => act(async () => {
        for (const { id } of (await tablesOf(job)).filter((t) => !t.is_manual)) await validation.revalidateTable(await access.reload({ id: job.run_id } as any), id);
        await decisions.settle(await access.reload({ id: job.run_id } as any));
      }),
      date: (table: { id: bigint }, value = CUTOFF()) => act((revision) => staging.setHeader(job.public_id, table.id, { revision, fields: { date: { value } } } as any)),
      leaveOut: (table: { id: bigint }) => act((revision) => staging.moveTable(job.public_id, table.id, { revision, target_key: null })),
      bringBack: (table: { id: bigint }) => act((revision) => staging.moveTable(job.public_id, table.id, { revision, target_key: WALLETS, movement: 'opening_balance' })),
      exclude: (row: { table_id: bigint; row_ref: string }, excluded = true) => act((revision) => staging.setRowExcluded(job.public_id, row.table_id, row.row_ref, revision, excluded)),
      edit: (row: { table_id: bigint; row_ref: string }, cells: Record<string, string>) => act((revision) => staging.editRow(job.public_id, row.table_id, row.row_ref, { revision, cells })),
      /** «Reintentar filas con error»: the new import, with its rows read again. */
      retry: async (): Promise<ImportApplyJobData> => {
        const none = {} as any;
        const control = new ImportRunControlService(none, new PrismaImportApplyTransactions(prisma), new ImportApplyRepository(), none, none, none, { log: async () => undefined } as any, none, none, none);
        const { public_id } = await inStore(store, () => control.retryErrors(job.public_id), { permissions });
        await inStore(store, () => staging.reviewRetried(public_id), { permissions });
        const { id } = await db().import_runs.findUniqueOrThrow({ where: { public_id } });
        return { ...job, run_id: id, public_id, request_id: `import-run-${public_id}` };
      },
      addRows: (table: { id: bigint }) => act((revision) => staging.addRows(job.public_id, table.id, { revision })),
      move: (table: { id: bigint }, target_key: string) => act((revision) => staging.moveTable(job.public_id, table.id, { revision, target_key })),
      answer: async (kind: string, prefix: string) => {
        const card = (await cardsOf(job)).find((c) => c.kind === kind && c.status === 'open');
        expect(card).toBeDefined();
        const { value } = (card.options as { value: string }[]).find((o) => o.value.startsWith(prefix))!;
        return act((revision) => staging.decide(job.public_id, card.id, { revision, value, typed_confirmation: 'CARGAR' }));
      },
    };
  }
  /** Analyzed, with the cut-off date of its advances written. */
  async function review(store: SpecStore, sheets: Sheet[], permissions = PERMISSIONS) {
    const job = await createRun(store, sheets);
    const ui = screen(store, job, permissions);
    await ui.analyze();
    const table = await derived(job);
    if (table) await ui.date(table);
    return { job, ui, table };
  }

  async function execute(store: SpecStore, job: ImportApplyJobData, { granted = 'all', tx = new PrismaImportApplyTransactions(prisma) }: { granted?: readonly string[] | 'all'; tx?: PrismaImportApplyTransactions } = {}) {
    const { revision } = await runOf(job);
    await db().import_runs.update({
      where: { id: job.run_id }, data: { status: 'queued', needs_input_reason: null, apply_job_id: JOB, confirmed_revision: revision, confirmed_at: new Date() },
    });
    return inStore(store, () =>
      new ImportApplyRunner(
        new ImportApplyRepository(), new ImportApplyLockService(new FakeRedis() as never), registry, tx, new FixedPermissions(granted), new ManualSignals(), new SystemImportApplyClock(),
      ).execute(job, JOB),
    );
  }
  /** The worker dies in the page of `key`. */
  async function dieIn(store: SpecStore, job: ImportApplyJobData, key: string, commits: boolean) {
    const tx = new DyingTransactions(prisma, commits);
    const handler = registry.require(key as never) as any;
    const write = handler.applyPage.bind(handler);
    const spy = jest.spyOn(handler, 'applyPage').mockImplementation(async (...args: unknown[]) => {
      const out = await write(...args);
      tx.written = true;
      return out;
    });
    await expect(execute(store, job, { tx })).rejects.toThrow('worker killed');
    spy.mockRestore();
  }
  const undo = async (store: SpecStore, job: ImportApplyJobData) => {
    await inStore(store, () => reverts.start(job.public_id, { scope: 'all' }), { is_super_admin: true });
    const { data, id } = queue.jobs[queue.jobs.length - 1];
    return inStore(store, () => revertRunner.execute(data, id), { is_super_admin: true });
  };

  // ── Lo que queda en la tienda ────────────────────────────────────────────

  const bookingsOf = (store: SpecStore, where: object = {}): Promise<any[]> => db().bookings.findMany({ where: { store_id: store.store_id, ...where }, orderBy: { id: 'asc' } });
  const statusOf = async (job: { run_id: number }) => (await runOf(job)).status;
  const available = async (store: SpecStore, customer: { id: number }) => {
    const wallet = await db().wallets.findUnique({ where: { store_id_customer_id: { store_id: store.store_id, customer_id: customer.id } } });
    return wallet ? Number(wallet.balance) - Number(wallet.held_balance) : null;
  };
  const accountOf = async (store: SpecStore, key = WALLET_ADVANCE_KEY): Promise<string> =>
    (await inStore(store, () => module.get(AccountMappingService).resolveForPosting(store.organization_id, key, store.store_id)))!.account_code as string;
  const entriesOf = (store: SpecStore, where: object = {}): Promise<any[]> =>
    db().accounting_entries.findMany({
      where: { accounting_entity_id: store.entity, ...where }, include: { accounting_entry_lines: { include: { account: true }, orderBy: { id: 'asc' } } }, orderBy: { id: 'asc' },
    });
  async function owed(store: SpecStore): Promise<number> {
    const code = await accountOf(store);
    return (await entriesOf(store, { status: { in: ['posted', 'voided'] } }))
      .flatMap((e) => e.accounting_entry_lines).filter((l: any) => l.account.code === code)
      .reduce((sum: number, l: any) => sum + Number(l.credit_amount) - Number(l.debit_amount), 0);
  }
  const spend = async (store: SpecStore, customer: Customer, amount: number) => {
    const wallet = await db().wallets.findUnique({ where: { store_id_customer_id: { store_id: store.store_id, customer_id: customer.id } } });
    await inStore(store, () => module.get(WalletBalanceService).debit(wallet.id, amount, { reference_type: 'pos', expected_store_id: store.store_id, expected_customer_id: customer.id }));
  };
  const credits = (store: SpecStore) => db().wallet_transactions.count({ where: { wallet: { store_id: store.store_id }, type: 'credit' } });
  const noticesOf = async (store: SpecStore, table: { id: bigint }, permissions = PERMISSIONS): Promise<string> =>
    ((await inStore(store, () => (registry.require(BOOKINGS) as any).tableNotices({ table_id: String(table.id), pass: new Map(), decisions: {} }), { permissions })) as any[])
      .map((n: any) => n.params.message).join(' | ');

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
        AccountsReceivableService, AccountsPayableService, OperatingScopeService, WalletBalanceService, WalletService, WalletsOpeningImportTargetsRegistrar,
        BusinessHoursService, ProvidersService, AvailabilityService, ReservationsService, BookingsImportTargetsRegistrar,
        CustomersService, CustomersBulkService, BulkColumnMapperService, CustomersBulkImportHandler,
        { provide: FiscalGateService, useValue: { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } },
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
              engine, revertStore, revertTx, queue, clock, { notify: async () => [] } as any, new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), targets),
            );
          },
        },
      ],
    })
      .useMocker((token) => {
        const name = typeof token === 'function' ? token.name : '';
        if (name === 'PlanFeatureGateService') return { isEnabled: async () => true };
        // No station here: the deposits only hear that there is none to announce.
        return name === 'ReservationDepositsService' ? { announceDeposit: () => undefined } : {};
      })
      .compile();
    await module.init();
    prisma = module.get(StorePrismaService);
    registry = module.get(ImportTargetRegistry);
    registry.register(new CustomersImportTarget(new CustomersImportTargetAdapter(module.get(CustomersBulkImportHandler), prisma), module.get(CustomersService)));
    reverts = module.get(ImportRevertService);
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    revertRunner = new ImportRevertRunner(
      engine, revertStore, revertTx, new ImportApplyLockService(new FakeRedis() as never), new FixedPermissions('all'), new ManualSignals(), clock,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    events.emit.mockClear();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  // ── Aceptación ───────────────────────────────────────────────────────────

  it('10 citas futuras, 3 con anticipo: 10 en la agenda y 3 saldos a favor con su asiento; deshacer quita las dos cosas', async () => {
    const { store, customers } = await ready(10);
    const paid = new Map([[1, 20_000], [4, 35_000], [8, 50_000]]);
    const { job, table } = await review(store, [agenda(...customers.map((c, n) => cita(c, n, { advance: paid.get(n) ?? null })))]);

    // Revisar shows them, with the data of the file.
    const shown = await rowsOf(table);
    expect(shown.map((r) => r.data)).toEqual([1, 4, 8].map((n) => expect.objectContaining({ party_tax_id: customers[n].document_number, balance: String(paid.get(n)) })));
    expect(shown[0].raw.cells[3]).toBe(`Corte · ${day(6).split('-').reverse().join('/')} 10:00`);
    expect(await statusOf(job)).toBe('ready');

    await execute(store, job);
    expect(await statusOf(job)).toBe('completed');
    expect(await bookingsOf(store)).toHaveLength(10);
    expect(await Promise.all(customers.map((c) => available(store, c)))).toEqual(customers.map((_, n) => paid.get(n) ?? null));
    const entries = await entriesOf(store);
    expect(entries.map((e) => [e.source_type, e.status, e.entry_date.toISOString().slice(0, 10)])).toEqual([1, 2, 3].map(() => ['import_opening_wallet', 'posted', day(-1)]));
    const [equity, advance] = [await accountOf(store, 'opening_balance.equity'), await accountOf(store)];
    expect(entries.map((e) => e.accounting_entry_lines.map((l: any) => [l.account.code, Number(l.debit_amount), Number(l.credit_amount), l.third_party_id]))).toEqual(
      [...paid].map(([n, amount]) => [[equity, amount, 0, customers[n].id], [advance, 0, amount, customers[n].id]]),
    );

    await undo(store, job);
    expect(await statusOf(job)).toBe('reverted');
    expect((await bookingsOf(store)).map((b) => b.status)).toEqual(Array(10).fill('cancelled'));
    expect(await Promise.all([1, 4, 8].map((n) => available(store, customers[n])))).toEqual([0, 0, 0]);
    expect(await owed(store)).toBe(0);
  });

  // ── Permisos y destino apagado ───────────────────────────────────────────

  it('sin permiso de saldos a favor entran solo las citas, y se dice por qué', async () => {
    const { store, customers: [juan] } = await ready();
    const { job, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))], AGENDA);
    expect(table).toBeUndefined();
    const [sheet] = await tablesOf(job);
    expect((await saysOf(sheet)).join()).toContain('no tienes permiso para cargar saldos a favor');
    expect(await noticesOf(store, sheet, AGENDA)).toContain('no tienes permiso para cargar saldos a favor');
    await execute(store, job, { granted: AGENDA });
    expect([await statusOf(job), (await bookingsOf(store)).length, await available(store, juan), await credits(store)]).toEqual(['completed', 1, null, 0]);
  });

  it('el permiso se quita después de revisar: las citas entran y la tabla de saldos no, con su motivo', async () => {
    const { store, customers: [juan] } = await ready();
    const { job } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
    await execute(store, job, { granted: AGENDA });
    expect([(await bookingsOf(store)).length, await credits(store)]).toEqual([1, 0]);
    expect((await derived(job)).status).toBe('failed');
    expect(await statusOf(job)).toBe('completed');
    expect((await saysOf(await derived(job))).join()).toMatch(/permiso/i);
  });

  describe('con los saldos a favor apagados', () => {
    const kinds = IMPORT_DEFERRED_KINDS as Record<string, unknown>;
    // The scope of the whole file already turned it on.
    beforeEach(() => { kinds[WALLETS] = { label_key: 'imports.deferred.wallets_opening', phase: 'O6' }; });
    afterEach(() => { delete kinds[WALLETS]; });

    it('todo queda como en las reservas: la cita entra y el aviso pide cargarlo aparte', async () => {
      const { store, customers: [juan] } = await ready();
      const { job, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
      expect(table).toBeUndefined();
      const [sheet, ...others] = await tablesOf(job);
      expect(others).toEqual([]);
      expect(await saysOf(sheet)).toEqual(['El anticipo de $20.000 no entra con la cita: cárgalo como «Saldos a favor» para que el cliente lo pueda usar.']);
      expect(await noticesOf(store, sheet)).toContain('Una cita trae un anticipo por $20.000. No entran con la agenda: cárgalos como «Saldos a favor» para que tus clientes los usen al pagar.');
      await execute(store, job);
      expect([await statusOf(job), (await bookingsOf(store)).length, await credits(store)]).toEqual(['completed', 1, 0]);
    });
  });

  // ── Solo las citas que entran ────────────────────────────────────────────

  it('una cita pasada, con cruce o que ya está en la agenda no crea saldo', async () => {
    const { store, customers: [juan, rosa, luis, eva] } = await ready(4);
    const first = await review(store, [agenda(cita(juan, 0))]);
    await execute(store, first.job);
    const { job, table } = await review(store, [agenda(
      cita(juan, 0, { advance: 10_000 }), // already there
      cita(rosa, 0, { advance: 11_000 }), // same hour, same person
      cita(luis, -30, { advance: 12_000 }), // past
      cita(eva, 1, { advance: 13_000 }),
    )]);
    expect((await rowsOf(table)).map((r) => [r.data.party_tax_id, Number(r.data.balance)])).toEqual([[eva.document_number, 13_000]]);
    await execute(store, job);
    expect(await Promise.all([juan, rosa, luis, eva].map((c) => available(store, c)))).toEqual([null, null, null, 13_000]);
  });

  it('alguien toma la hora después de revisar: ni la cita ni su saldo entran, y los demás sí', async () => {
    const { store, customers: [juan, rosa, luis] } = await ready(3);
    const { job, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }), cita(rosa, 1, { advance: 30_000 }))]);
    await execute(store, (await review(store, [agenda(cita(luis, 0))])).job);
    await execute(store, job);
    expect(await Promise.all([juan, rosa].map((c) => available(store, c)))).toEqual([null, 30_000]);
    expect(await saysOf(table)).toContain('No se carga: su cita no entró en la agenda.');
    expect((await entriesOf(store)).length).toBe(1);
  });

  // ── En Revisar ───────────────────────────────────────────────────────────

  it('dejar la tabla por fuera: entran las citas, vuelve el aviso de cargarlos aparte, y se puede traer de nuevo', async () => {
    const { store, customers: [juan] } = await ready();
    const { job, ui, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
    const [sheet] = await tablesOf(job, BOOKINGS);
    expect(await saysOf(sheet)).toEqual(['El anticipo de $20.000 va en «Saldos a favor», en esta misma importación: revísalo en esa tabla.']);
    await ui.leaveOut(table);
    expect(await saysOf(sheet)).toEqual(['El anticipo de $20.000 no entra con la cita: cárgalo como «Saldos a favor» para que el cliente lo pueda usar.']);
    await ui.bringBack(await derived(job));
    expect(await saysOf(sheet)).toEqual([expect.stringContaining('va en «Saldos a favor»')]);
    await ui.leaveOut(await derived(job));
    await execute(store, job);
    expect([await statusOf(job), (await bookingsOf(store)).length, await credits(store)]).toEqual(['completed', 1, 0]);
  });

  it('la tabla sigue a sus citas: excluirla quita su saldo, corregir el anticipo lo cambia, y no admite filas ni otro módulo', async () => {
    const { store, customers: [juan, rosa] } = await ready(2);
    const { job, ui } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }), cita(rosa, 1, { advance: 30_000 }))]);
    const [sheet] = await tablesOf(job, BOOKINGS);
    const amounts = async () => (await rowsOf((await derived(job)) ?? { id: 0n })).map((r) => Number(r.data.balance));
    const [one, two] = await rowsOf(sheet);
    await ui.exclude(one);
    expect(await amounts()).toEqual([30_000]);
    const advance = String(Object.keys(cita(null, 0)).indexOf('advance'));
    await ui.edit(two, { [advance]: '45000' });
    expect(await amounts()).toEqual([45_000]);
    await ui.exclude(one, false);
    expect(await amounts()).toEqual([20_000, 45_000]);
    const table = await derived(job);
    await expect(ui.addRows(table)).rejects.toThrow('Esta tabla sale de los anticipos de tus reservas');
    await expect(ui.move(table, 'customers')).rejects.toThrow();
    await ui.exclude((await rowsOf(table))[0]);
    expect((await saysOf(sheet))[0]).toContain('no entra con la cita');
    await execute(store, job);
    expect([(await bookingsOf(store)).length, await available(store, juan), await available(store, rosa)]).toEqual([2, null, 45_000]);
  });

  it('sin fecha de corte pregunta con una sugerida, como cualquier hoja de saldos a favor; sin responder entran las citas y ningún saldo', async () => {
    const { store, customers: [juan] } = await ready();
    const asked = async () => {
      const job = await createRun(store, [agenda(cita(juan, sequence % 100, { advance: 20_000 }))]);
      const ui = screen(store, job);
      await ui.analyze();
      expect((await cardsOf(job)).filter((c) => c.status === 'open').map((c) => [c.kind, c.table_id])).toEqual([['period', (await derived(job)).id]]);
      expect(await statusOf(job)).toBe('needs_input');
      return { job, ui };
    };
    const silent = await asked();
    await execute(store, silent.job);
    expect([(await bookingsOf(store)).length, await credits(store)]).toEqual([1, 0]);
    const { job, ui } = await asked();
    await ui.answer('period', '');
    expect(await statusOf(job)).toBe('ready');
    await execute(store, job);
    expect([(await bookingsOf(store)).length, await available(store, juan)]).toEqual([2, 20_000]);
  });

  it('quien reserva y no es cliente no recibe el saldo de otro: se pregunta como en cualquier hoja de saldos', async () => {
    const { store } = await ready();
    const { job, table } = await review(store, [agenda(cita(null, 0, { customer_name: 'Rosa Gil', customer_phone: '3001112233', advance: 20_000 }))]);
    expect((await rowsOf(table))[0].raw.cells.slice(0, 3)).toEqual(['', 'Rosa Gil (3001112233)', '20000']);
    expect((await cardsOf(job)).some((c) => c.table_id === table.id && c.status === 'open')).toBe(true);
    await execute(store, job);
    expect([(await bookingsOf(store)).length, await credits(store)]).toEqual([1, 0]);
  });

  // ── El cliente es el que encontró la cita ────────────────────────────────

  describe('el saldo es del cliente que encontró la cita', () => {
    it('dos «María» sin documento: el saldo es de la del teléfono de la cita, no de la otra', async () => {
      const { store } = await ready(0);
      const maria = await unnamed(store, 'María', '-', '3001112233');
      const other = await unnamed(store, 'María', '', '3094445566');
      const { job, table } = await review(store, [agenda(cita(null, 0, { customer_name: 'María', customer_phone: '3001112233', advance: 20_000 }))]);
      expect((await rowsOf(table)).map((r) => [r.raw.cells[1], r.status])).toEqual([['María', 'valid']]);
      await execute(store, job);
      expect((await bookingsOf(store)).map((b) => b.customer_id)).toEqual([maria.id]);
      expect([await available(store, maria), await available(store, other), await statusOf(job)]).toEqual([20_000, null, 'completed']);
      // The «-» of the importer is not part of the name.
      const [entry] = await entriesOf(store);
      expect([entry.description, ...entry.accounting_entry_lines.map((l: any) => l.third_party_name)]).toEqual([expect.stringMatching(/· María$/), 'María', 'María']);
    });

    it('dos «Ana Gil» con el mismo nombre: entra sin pedir un documento que no tienen', async () => {
      const { store } = await ready(0);
      const first = await unnamed(store, 'Ana', 'Gil', '3001112233');
      const second = await unnamed(store, 'Ana', 'Gil', '3094445566');
      const { job } = await review(store, [agenda(cita(null, 0, { customer_name: 'Ana Gil', customer_phone: '3094445566', advance: 20_000 }))]);
      expect(await statusOf(job)).toBe('ready');
      await execute(store, job);
      expect([await available(store, first), await available(store, second)]).toEqual([null, 20_000]);
    });

    it('la hoja de Clientes viene en el mismo archivo: entran el cliente nuevo, su cita y su saldo, y los demás', async () => {
      const { store, customers: [juan] } = await ready();
      const { job } = await review(store, [
        { target: 'customers', rows: [{ full_name: 'María', phone: '3001112233' }] },
        agenda(cita(null, 0, { customer_name: 'María', customer_phone: '3001112233', advance: 20_000 }), cita(juan, 1, { advance: 30_000 })),
      ]);
      expect(await statusOf(job)).toBe('ready');
      expect((await rowsOf(await derived(job))).map((r) => r.status)).toEqual(['valid', 'valid']);
      await execute(store, job);
      const maria = await db().users.findFirstOrThrow({ where: { organization_id: store.organization_id, first_name: 'María' } });
      expect((await bookingsOf(store)).map((b) => b.customer_id)).toEqual([maria.id, juan.id]);
      expect([await available(store, maria), await available(store, juan), await owed(store), await statusOf(job)]).toEqual([20_000, 30_000, 50_000, 'completed']);
    });

    it('si ese cliente ya no está al cargar, el saldo no se le da a otro con su nombre', async () => {
      const { store } = await ready(0);
      const maria = await unnamed(store, 'María', '', '3001112233');
      const { job, table } = await review(store, [agenda(cita(null, 0, { customer_name: 'María', customer_phone: '3001112233', advance: 20_000 }))]);
      await db().users.update({ where: { id: maria.id }, data: { state: 'archived' } });
      const other = await unnamed(store, 'María', '', '3094445566');
      await execute(store, job);
      expect([await available(store, other), await credits(store)]).toEqual([null, 0]);
      expect((await saysOf(table)).join()).toContain('no existe en Vendix');
    });

    it('al corregir el documento en la tabla manda lo escrito, y el asiento lleva el nombre del cliente sin el teléfono', async () => {
      const { store, customers: [juan] } = await ready();
      const { job, ui, table } = await review(store, [agenda(cita(null, 0, { customer_name: 'Juan P', customer_phone: '3001112233', advance: 20_000 }))]);
      await ui.edit((await rowsOf(table))[0], { 0: juan.document_number });
      expect(await statusOf(job)).toBe('ready');
      await execute(store, job);
      const { first_name, last_name } = await db().users.findUniqueOrThrow({ where: { id: juan.id } });
      const [entry] = await entriesOf(store);
      expect([await available(store, juan), entry.accounting_entry_lines[0].third_party_name]).toEqual([20_000, `${first_name} ${last_name}`]);
      expect(entry.description).not.toContain('3001112233');
    });
  });

  // ── Lo que la persona decidió ────────────────────────────────────────────

  const column = (field: string) => String(Object.keys(cita(null, 0)).indexOf(field));

  it('un saldo dejado por fuera, o corregido, sigue así cuando su cita sale y vuelve; también su fecha de corte', async () => {
    const { store, customers: [juan, rosa] } = await ready(2);
    const { job, ui, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }), cita(rosa, 1, { advance: 30_000 }))]);
    const [one, two] = await rowsOf(table);
    await ui.exclude(one);
    await ui.edit(two, { 2: '25000' });
    const [sheet] = await tablesOf(job, BOOKINGS);
    const bookings = await rowsOf(sheet);
    for (const row of bookings) await ui.exclude(row);
    expect(await derived(job)).toBeUndefined();
    for (const row of bookings) await ui.exclude(row, false);
    const again = await derived(job);
    expect((await rowsOf(again)).map((r) => [r.excluded, r.status, r.edited, r.data.balance])).toEqual([[true, 'excluded', false, '20000'], [false, 'valid', true, '25000']]);
    expect(await statusOf(job)).toBe('ready');
    await execute(store, job);
    expect([await available(store, juan), await available(store, rosa)]).toEqual([null, 25_000]);
  });

  it('la tabla dejada por fuera sigue por fuera si su hoja de citas sale y vuelve', async () => {
    const { store, customers: [juan] } = await ready();
    const { job, ui, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
    await ui.leaveOut(table);
    const [sheet] = await tablesOf(job, BOOKINGS);
    await ui.leaveOut(sheet);
    await ui.move(sheet, BOOKINGS);
    await execute(store, job);
    expect([(await bookingsOf(store)).length, await credits(store)]).toEqual([1, 0]);
  });

  it('si la cita cambia de cliente o de valor, no queda lo que se había escrito para el anterior', async () => {
    const { store, customers: [juan, rosa] } = await ready(2);
    const { job, ui, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
    const [row] = await rowsOf(table);
    await ui.edit(row, { 0: juan.document_number, 2: '15000' });
    const [booking] = await rowsOf((await tablesOf(job, BOOKINGS))[0]);
    await ui.edit(booking, { [column('customer_document')]: rosa.document_number });
    // The amount of the booking is the same: what was written stays.
    expect((await rowsOf(table)).map((r) => [r.data.party_tax_id, r.data.balance])).toEqual([[rosa.document_number, '15000']]);
    await ui.edit(booking, { [column('advance')]: '45000' });
    expect((await rowsOf(table)).map((r) => [r.data.balance, r.edited])).toEqual([['45000', false]]);
    await execute(store, job);
    expect([await available(store, juan), await available(store, rosa)]).toEqual([null, 45_000]);
  });

  it('la cita dice lo que pasa con su anticipo cuando el saldo no puede cargar, y lo cambia al resolverlo', async () => {
    const { store, customers: [juan] } = await ready();
    const { job, ui, table } = await review(store, [agenda(cita(null, 0, { customer_name: 'Rosa Gil', customer_phone: '3001112233', advance: 20_000 }))]);
    const [sheet] = await tablesOf(job, BOOKINGS);
    expect((await saysOf(sheet)).join()).toContain('El anticipo de $20.000 todavía no puede cargar: corrígelo en la tabla «Saldos a favor».');
    expect(await noticesOf(store, sheet)).toContain('Todavía no pueden cargar');
    await ui.edit((await rowsOf(table))[0], { 0: juan.document_number });
    expect((await saysOf(sheet)).join()).toContain('va en «Saldos a favor»');
    await ui.edit((await rowsOf(table))[0], { 0: null as unknown as string });
    await ui.answer('relation', 'leave');
    expect((await saysOf(sheet)).join()).toContain('El anticipo de $20.000 no se carga: así lo elegiste en la tabla «Saldos a favor».');
  });

  it('la hoja propia de saldos que entra después de la tabla de anticipos también pregunta', async () => {
    const { store, customers: [juan] } = await ready();
    const { job, ui, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
    const late = await addSheet({ store_id: store.store_id, organization_id: store.organization_id }, job.run_id, table.source_id, 2, balances([juan, 20_000]));
    await ui.analyze();
    expect((await cardsOf(job)).filter((c) => c.kind === 'opening_double_count').map((c) => [c.table_id, c.status])).toEqual([[table.id, 'open']]);
    await execute(store, job);
    expect(late.id > table.id).toBe(true);
    expect([await credits(store), await available(store, juan)]).toEqual([1, 20_000]);
  });

  it('los anticipos no cuentan en el máximo de filas por cargar', async () => {
    const { store, customers: [juan, rosa] } = await ready(2);
    const { job, table } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }), cita(rosa, 1))]);
    const [sheet] = await tablesOf(job, BOOKINGS);
    const { view } = screen(store, job);
    const count = (total: number) => ({ total, excluded: 0 }) as any;
    const limit = (rows: number) => view.loadRowLimit([sheet, table], new Map([[String(sheet.id), count(rows)], [String(table.id), count(200)]]));
    const max = IMPORT_ENABLED_SCOPE.max_rows;
    expect([limit(max - 100), limit(max + 1)?.rows]).toEqual([undefined, max + 1]);
  });

  it('el periodo que la persona acepta se crea al cargar, y el saldo entra en él', async () => {
    const { store, customers: [juan] } = await ready();
    await db().fiscal_periods.deleteMany({ where: { accounting_entity_id: store.entity } });
    const { job, ui } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
    await ui.answer('period', '');
    await execute(store, job);
    expect([await available(store, juan), await db().fiscal_periods.count({ where: { accounting_entity_id: store.entity } }), await owed(store)]).toEqual([20_000, 1, 20_000]);
  });

  it('«Reintentar filas con error» trae la cita que chocó al cargar y su anticipo, una sola vez', async () => {
    const { store, customers: [juan, rosa, luis] } = await ready(3);
    const { job, ui } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }), cita(rosa, 1, { advance: 30_000 }))]);
    await execute(store, (await review(store, [agenda(cita(luis, 0))])).job);
    await execute(store, job);
    const child = await ui.retry();
    const again = screen(store, child);
    const [sheet] = await tablesOf(child, BOOKINGS);
    await again.edit((await rowsOf(sheet))[0], { [column('date')]: day(9) });
    await again.date(await derived(child));
    await execute(store, child);
    expect([(await bookingsOf(store)).length, await available(store, juan), await available(store, rosa), await owed(store)]).toEqual([3, 20_000, 30_000, 50_000]);
  });

  // ── La hoja propia de saldos ─────────────────────────────────────────────

  describe('el archivo trae también su hoja de Saldos a favor con el mismo cliente', () => {
    const KIND = 'opening_double_count';
    async function both() {
      const { store, customers: [juan, rosa] } = await ready(2);
      const seen = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }), cita(rosa, 1, { advance: 30_000 })), balances([juan, 20_000])]);
      return { store, juan, rosa, ...seen };
    }

    it('pregunta; sin respuesta no se suma', async () => {
      const { store, juan, job, table } = await both();
      const asked = (await cardsOf(job)).filter((c) => c.kind === KIND);
      expect(asked.map((c) => [c.table_id, c.status])).toEqual([[table.id, 'open']]);
      expect(JSON.stringify(asked[0].suggested)).toContain('$20.000 de su cita y $20.000 en la hoja');
      expect(await statusOf(job)).toBe('needs_input');
      await execute(store, job);
      expect(await available(store, juan)).toBe(20_000);
    });

    it('«No cargar ese saldo» deja el de la hoja, y los demás anticipos entran', async () => {
      const { store, juan, rosa, job, ui } = await both();
      await ui.answer(KIND, 'exclude');
      expect(await statusOf(job)).toBe('ready');
      await execute(store, job);
      expect([await available(store, juan), await available(store, rosa), await owed(store)]).toEqual([20_000, 30_000, 50_000]);
      expect(await statusOf(job)).toBe('completed');
    });

    it('«Sumarlo al de la hoja» deja los dos', async () => {
      const { store, juan, job, ui } = await both();
      await ui.answer(KIND, 'load_anyway');
      await execute(store, job);
      expect([await available(store, juan), await owed(store)]).toEqual([40_000, 70_000]);
    });
  });

  // ── «¿Tu balance ya incluye los anticipos?» ──────────────────────────────

  describe('el balance ya cargado trae los anticipos', () => {
    async function withBalance() {
      const { store, customers: [juan] } = await ready();
      const code = await accountOf(store);
      const opening = await createRun(store, [{
        target: 'opening_balances', date: CUTOFF(), rows: [{ account_code: '110505', debit: 20_000, credit: null }, { account_code: code, debit: null, credit: 20_000 }],
      }]);
      await screen(store, opening).analyze();
      await execute(store, opening);
      expect([await statusOf(opening), await owed(store)]).toEqual(['completed', 20_000]);
      const seen = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
      expect((await cardsOf(seen.job)).filter((c) => c.kind === ADVANCES_KIND).map((c) => c.status)).toEqual(['open']);
      return { store, juan, ...seen };
    }

    it('«Sí»: el cliente tiene su saldo y el pasivo queda una vez', async () => {
      const { store, juan, job, ui } = await withBalance();
      await ui.answer(ADVANCES_KIND, 'wallets');
      await execute(store, job);
      expect([await statusOf(job), await available(store, juan), await owed(store), (await entriesOf(store, { source_type: 'import_opening_wallet' })).length]).toEqual(['completed', 20_000, 20_000, 0]);
    });

    it('«No»: el saldo entra con su asiento', async () => {
      const { store, juan, job, ui } = await withBalance();
      await ui.answer(ADVANCES_KIND, 'none');
      await execute(store, job);
      expect([await statusOf(job), await available(store, juan), await owed(store), (await entriesOf(store, { source_type: 'import_opening_wallet' })).length]).toEqual(['completed', 20_000, 40_000, 1]);
    });
  });

  // ── «Dividir en 2» ───────────────────────────────────────────────────────

  it('«Dividir en 2»: cada anticipo va a la parte de su cita, con lo que la persona dejó por fuera, y entre las dos cargan una vez', async () => {
    const { store, customers } = await ready(6);
    const { job, ui, table } = await review(store, [agenda(...customers.map((c, n) => cita(c, n, { advance: [0, 4, 5].includes(n) ? 10_000 * (n + 1) : null })))]);
    await ui.exclude((await rowsOf(table))[2]); // the one of the last booking
    const split = new ImportSplitService(prisma, ui.access, {} as any, ui.decisions, ui.validation, registry, new ImportApplyRepository());
    const split_group_id = randomUUID();
    await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'analyzing', split_group_id, split_part: 1 } });
    // As if the file had 50.001 rows.
    for (const count of ['stagedRows', 'loadRows']) jest.spyOn(split as any, count).mockResolvedValue(50_001);
    ++sequence; // the number part 2 takes
    expect(await inStore(store, () => split.closeStructure({ id: job.run_id }))).toMatchObject({ kind: 'split' });
    // A worker killed after the cut asks again: nothing moves twice.
    expect(await inStore(store, () => split.closeStructure({ id: job.run_id }))).toMatchObject({ kind: 'split', row_limit: { rows: 6 } });
    await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'ready' } });
    const other = await db().import_runs.findFirstOrThrow({ where: { split_group_id, split_part: 2 } });
    const second = { ...job, run_id: other.id, public_id: other.public_id, request_id: `import-run-${other.public_id}` } as ImportApplyJobData;

    const seen = async (of: ImportApplyJobData) => [
      (await rowsOf((await tablesOf(of, BOOKINGS))[0])).length,
      (await rowsOf(await derived(of))).map((r) => [r.data.party_tax_id, r.status]),
    ];
    expect(await seen(job)).toEqual([3, [[customers[0].document_number, 'valid']]]);
    expect(await seen(second)).toEqual([3, [[customers[4].document_number, 'valid'], [customers[5].document_number, 'excluded']]]);

    await execute(store, job);
    await execute(store, second);
    expect([(await bookingsOf(store)).length, await credits(store), await owed(store)]).toEqual([6, 2, 60_000]);
    expect(await Promise.all([0, 4, 5].map((n) => available(store, customers[n])))).toEqual([10_000, 50_000, null]);
  });

  // ── Carga cortada, deshacer y otra tienda ────────────────────────────────

  it.each([
    ['con las citas escritas y sin guardar la página', BOOKINGS, false],
    ['con las citas guardadas y los saldos por cargar', BOOKINGS, true],
    ['con los saldos escritos y sin guardar', WALLETS, false],
    ['con los saldos guardados', WALLETS, true],
  ] as const)('la carga se corta %s: «Continuar» no repite nada', async (_name, key, commits) => {
    const { store, customers: [juan, rosa] } = await ready(2);
    const { job } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }), cita(rosa, 1))]);
    await dieIn(store, job, key, commits);
    await execute(store, job);
    expect([await statusOf(job), (await bookingsOf(store)).length, await available(store, juan), await credits(store), await owed(store)]).toEqual(['completed', 2, 20_000, 1, 20_000]);
  });

  it('«Reintentar filas con error» trae el saldo que falló, aunque su cita ya esté en la agenda y su hoja no venga', async () => {
    const { store, customers: [juan, rosa] } = await ready(2);
    await db().wallets.create({ data: { store_id: store.store_id, organization_id: store.organization_id, customer_id: juan.id, is_active: false } });
    const { job, ui } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }), cita(rosa, 1, { advance: 30_000 }))]);
    await execute(store, job);
    expect([(await bookingsOf(store)).length, await available(store, juan), await available(store, rosa)]).toEqual([2, 0, 30_000]);

    await db().wallets.updateMany({ where: { store_id: store.store_id, customer_id: juan.id }, data: { is_active: true } });
    const child = await ui.retry();
    const tables = await tablesOf(child);
    expect(tables.map((t) => t.target_key)).toEqual([WALLETS]);
    // A retry asks for the cut-off date again, like with any sheet of balances.
    await screen(store, child).date(tables[0]);
    expect((await rowsOf(tables[0])).map((r) => [r.data.balance, r.status])).toEqual([['20000', 'valid']]);
    await execute(store, child);
    expect([await statusOf(child), (await bookingsOf(store)).length, await available(store, juan), await available(store, rosa), await credits(store), await owed(store)]).toEqual(['completed', 2, 20_000, 30_000, 2, 50_000]);
  });

  it('cargar el mismo archivo otra vez no repite ni la cita ni el saldo', async () => {
    const { store, customers: [juan] } = await ready();
    const sheet = agenda(cita(juan, 0, { advance: 20_000 }));
    await execute(store, (await review(store, [sheet])).job);
    const again = await review(store, [sheet]);
    expect(again.table).toBeUndefined();
    await execute(store, again.job);
    expect([(await bookingsOf(store)).length, await available(store, juan)]).toEqual([1, 20_000]);
  });

  it('deshacer con el saldo ya usado: la cita se cancela, ese saldo no se quita y se dice', async () => {
    const { store, customers: [juan] } = await ready();
    const { job } = await review(store, [agenda(cita(juan, 0, { advance: 20_000 }))]);
    await execute(store, job);
    await spend(store, juan, 5_000);
    await undo(store, job);
    expect([await available(store, juan), await owed(store), (await bookingsOf(store))[0].status]).toEqual([15_000, 20_000, 'cancelled']);
    const items = await db().import_run_items.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
    const wallet = items.find((i: any) => i.entity === WALLETS);
    expect(wallet.revert_status).not.toBe('reverted');
    expect(wallet.revert_reason).toBeTruthy();
    expect(await statusOf(job)).toBe('partially_reverted');
  });

  it('otra tienda no ve la tabla ni recibe saldos, aunque el cliente tenga el mismo documento', async () => {
    const [mine, other] = [await ready(), await ready()];
    await db().users.update({ where: { id: other.customers[0].id }, data: { document_number: mine.customers[0].document_number } });
    const { job, table } = await review(mine.store, [agenda(cita(mine.customers[0], 0, { advance: 20_000 }))]);
    const stranger = screen(other.store, job);
    await expect(stranger.exclude((await rowsOf(table))[0])).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
    await execute(mine.store, job);
    expect([await available(mine.store, mine.customers[0]), await available(other.store, other.customers[0]), await credits(other.store), (await entriesOf(other.store)).length]).toEqual([20_000, null, 0, 0]);
  });
});
