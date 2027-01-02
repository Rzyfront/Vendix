/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { Workbook } from 'exceljs';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { ErrorCodes } from '@common/errors';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { OperatingScopeService } from '@common/services/operating-scope.service';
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
import { MovementsService } from '../../../cash-registers/movements/movements.service';
import { SessionsService } from '../../../cash-registers/sessions/sessions.service';
import { pdfText } from '../../../documents/templates/pdf-text.testutil';
import { InventoryAdjustmentsService } from '../../../inventory/adjustments/inventory-adjustments.service';
import { CostingMethodResolverService } from '../../../inventory/shared/services/costing-method-resolver.service';
import { CostingService } from '../../../inventory/shared/services/costing.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../../inventory/transactions/inventory-transactions.service';
import { LayawayService } from '../../../layaway/layaway.service';
import { WalletBalanceService } from '../../../wallet/services/wallet-balance.service';
import { WalletService } from '../../../wallet/wallet.service';
import { ChartOfAccountsImportTargetsRegistrar } from '../../adapters/accounting/chart-of-accounts.import-target';
import { JournalEntriesImportTargetsRegistrar } from '../../adapters/accounting/journal-entries-import-targets.registrar';
import { OpeningBalancesImportTargetsRegistrar } from '../../adapters/accounting/opening-balances.import-target';
import { OpeningPortfolioImportTargetsRegistrar } from '../../adapters/accounting/payables-opening.import-target';
import { InventoryAdjustmentsImportTargetsRegistrar } from '../../adapters/inventory-adjustments-import-targets.registrar';
import { LayawayOpeningImportTargetsRegistrar } from '../../adapters/layaway/layaway-opening.import-target';
import { WalletsOpeningImportTargetsRegistrar } from '../../adapters/wallets/wallets-opening.import-target';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import { FULL_IMPORT_SCOPE, useImportScope } from '../../contracts/testing/import-scope.testing';
import { settleRowOutcomes } from '../../outcomes/import-row-outcomes.store';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ReconciliationService } from './reconciliation.service';
import { forgetDocument, forgetRows, taxIdOf } from './reconciliation.fingerprints';
import { saveReconciliation, sharedRecords, type RecordTable } from './reconciliation.store';
import type { ReconciliationLineView, ReconciliationView } from './reconciliation.types';

/**
 * u6-13 · informe de cuadre (odd/tasks/importador-universal.md §18.2, S26b).
 *
 * Como dueño que cambió de sistema, quiero ver los totales de mi sistema
 * anterior al lado de los de Vendix, para saber qué falta y por qué.
 *
 * Pasos en pantalla: Importar → subir la cartera → «Importar» → Listo →
 * «Comparar con mi sistema anterior» → escribir $12.400.000 en «Por cobrar» → −$50.000, con la
 * factura que no entró.
 *
 * Real writers, load and report over a disposable Postgres:
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e npx jest … <this spec>
 */

const JOB = 'import-apply-u613-l1';
const READS = ['store:accounts_receivable:read', 'store:accounts_payable:read', 'store:accounting:journal_entries:read', 'store:inventory:adjustments:read', 'store:products:read', 'store:customers:read', 'store:wallets:read', 'store:layaway:read'];
const PERMISSIONS = ['store:imports:use', ...READS];
const NBSP = /\u00a0/g;

const migration = (name: string): string => fs.readFileSync(path.resolve(__dirname, `../../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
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
  customer: string;
}
type Row = Record<string, unknown>;
interface Sheet {
  target: string;
  rows: Row[];
  /** Row numbers of the file; 1, 2, 3… when they are not said. */
  at?: number[];
  /** Rows the preview left with an error. */
  bad?: number[];
  /** Rows the person left out in Revisar. */
  out?: number[];
  key?: string;
  /** Product of each row, as the preview groups its variants. */
  groups?: string[];
  movement?: string;
  /** Figure of the «Total» row by column. */
  total?: Record<string, string>;
  fields?: string[];
}
interface RunValues {
  sha?: string;
  parent_run_id?: number;
  retry?: boolean;
  user_id?: number;
}

describeDestructiveE2E('u6-13 · informe de cuadre contra el sistema anterior (Postgres)', () => {
  jest.setTimeout(180_000);
  useImportScope({ ...FULL_IMPORT_SCOPE, reconciliation: true });

  const tag = `${process.pid}${Date.now().toString(36)}`;
  let sequence = 0;
  let module: TestingModule;
  let prisma: StorePrismaService;
  let runner: ImportApplyRunner;
  let report: ReconciliationService;

  const db = () => prisma.withoutScope() as any;
  const as = <T>(store: SpecStore, fn: () => Promise<T>, extra: Partial<RequestContext> = {}): Promise<T> =>
    RequestContextService.runIsolated(
      { organization_id: store.organization_id, store_id: store.store_id, user_id: store.user_id, app_type: 'STORE_ADMIN', is_super_admin: false, is_owner: false, roles: [], permissions: PERMISSIONS, ...extra } as unknown as RequestContext,
      fn,
    );
  const user = (organization_id: number, name: string, extra: Row = {}) =>
    db().users.create({ data: { organization_id, username: `${name}-${tag}-${++sequence}`, email: `${name}-${tag}-${sequence}@harness.test`, first_name: 'Ana', last_name: 'Ruiz', password: 'not-a-real-hash', ...extra } });

  async function createStore(): Promise<SpecStore> {
    const slug = `u613-${tag}-${++sequence}`;
    const { id: organization_id } = await db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test` } });
    const store = await db().stores.create({ data: { organization_id, name: 'Café del Puente', slug: `s-${slug}`, tax_id: `9${Date.now() % 100_000_000}${sequence}` } });
    const author = await user(organization_id, 'autor');
    const entity = await module.get(FiscalScopeService).resolveAccountingEntityForFiscal({ organization_id, store_id: store.id });
    const document = `52${String(++sequence).padStart(6, '0')}`;
    const out = { organization_id, store_id: store.id, user_id: author.id, entity: entity.id, customer: document };
    await as(out, () => module.get(DefaultChartOfAccountsSeederService).seed({ organization_id, store_id: store.id }));
    const months = [['Diciembre 2025', '2025-12-01', '2025-12-31'], ['Enero 2026', '2026-01-01', '2026-01-31'], ['Diciembre 2026', '2026-12-01', '2026-12-31']];
    for (const [name, from, to] of months) {
      await db().fiscal_periods.create({ data: { organization_id, accounting_entity_id: entity.id, name, start_date: new Date(from), end_date: new Date(to), status: 'open' } });
    }
    const role = (await db().roles.findFirst({ where: { name: 'customer', organization_id: null } })) ?? (await db().roles.create({ data: { name: 'customer', is_system_role: true } }));
    const customer = await user(organization_id, 'cliente', { document_number: document, user_roles: { create: { role_id: role.id } } });
    await db().store_users.create({ data: { store_id: store.id, user_id: customer.id } });
    return out;
  }

  /** A confirmed run with its tables, as «Importar» leaves it. */
  async function createRun(store: SpecStore, sheets: Sheet[], { sha, retry = false, ...values }: RunValues = {}): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0, confirmed_at: new Date(), ...values },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'cartera.xlsx', sha256: sha ?? String(sequence).padStart(64, '0'), size_bytes: 1, storage_status: 'stored' },
    });
    for (const [n, sheet] of sheets.entries()) {
      const key = sheet.key ?? `s${n + 1}`;
      const at = sheet.at ?? sheet.rows.map((_, i) => i + 1);
      const fields = [...new Set([...(sheet.fields ?? []), ...Object.keys(sheet.total ?? {})])];
      const table = await db().import_tables.create({
        data: {
          ...tenant, run_id: run.id, source_id: source.id, table_key: key, target_key: sheet.target, locator: 'Hoja 1', status: 'ready',
          movement: sheet.movement ?? 'opening_balance',
          row_ledger: { ...(retry ? { retry: true } : {}), received: at.length, first_row: Math.min(...at), last_row: Math.max(...at), discarded: [] },
          column_map: fields.map((field, i) => ({ column_index: i, header: field, field })),
          document_header: [{ key: 'date', value: '31/12/2026' }],
          ...(sheet.total ? { source_totals: { row_number: at.length + 1, values: Object.fromEntries(fields.map((field, i) => [String(i), sheet.total![field]])) } } : {}),
        },
      });
      await db().import_staging_rows.createMany({
        data: sheet.rows.map((data, i) => ({
          ...tenant, run_id: run.id, table_id: table.id, row_ref: `${source.id}:${key}:${at[i]}`, row_number: at[i], group_key: sheet.groups?.[i] ?? null, action: 'create', data: data as Prisma.InputJsonValue,
          ...(sheet.bad?.includes(at[i])
            ? { status: 'error', errors: [{ field: 'party_tax_id', code: 'party_required', message: 'No trae cliente', severity: 'error' }] }
            : sheet.out?.includes(at[i]) ? { status: 'excluded', excluded: true } : { status: 'valid' }),
        })),
      });
    }
    return {
      run_id: run.id, public_id: run.public_id, ...tenant, user_id: store.user_id, roles: [], permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }
  async function load(store: SpecStore, sheets: Sheet[], values: RunValues = {}): Promise<ImportApplyJobData> {
    const job = await createRun(store, sheets, values);
    await as(store, () => runner.execute(job, JOB));
    return job;
  }
  /** A load whose modules are not here: only its results, as the runner closes them. */
  async function settle(store: SpecStore, sheets: Sheet[], done: Record<string, string>, values: RunValues = {}): Promise<ImportApplyJobData> {
    const job = await createRun(store, sheets, values);
    for (const [key, status] of Object.entries(done)) {
      const [table, row] = key.split(':');
      await db().$executeRawUnsafe(`UPDATE import_staging_rows s SET status = $1 FROM import_tables t WHERE t.id = s.table_id AND s.run_id = $2 AND t.table_key = $3 AND s.row_number = $4`, status, job.run_id, table, Number(row));
      if (status !== 'applied') continue;
      const { source_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, table_key: table } });
      await db().import_row_outcomes.create({ data: { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, source_id, table_key: table, row_number: Number(row), outcome: 'created' } });
    }
    await db().$transaction((tx: any) => settleRowOutcomes(tx, { id: job.run_id, store_id: store.store_id }));
    await db().import_runs.updateMany({ where: { id: job.run_id }, data: { status: 'completed' } });
    return job;
  }

  const bill = (store: SpecStore, document_number: string, amount: number | string, extra: Row = {}): Row => ({ document_number, party_tax_id: store.customer, due_date: '2027-01-30', issue_date: '2026-11-15', balance: amount, ...extra });
  const line = (view: ReconciliationView, key: string): ReconciliationLineView => {
    const found = view.lines.find((l) => l.key === key);
    if (!found) throw new Error(`no line ${key} in ${view.lines.map((l) => l.key)}`);
    return found;
  };
  const figuresOfFile = (seen: ReconciliationView) => [line(seen, 'inventory_units').origin_text, line(seen, 'inventory_value').origin_text];
  const view = (store: SpecStore, job: { public_id: string }, extra?: Partial<RequestContext>) => as(store, () => report.view(job.public_id), extra);
  const says = (l: ReconciliationLineView) => [l.origin_text, l.vendix_text, l.difference_text, l.status_text];
  const purge = async (job: { run_id: number }) => {
    await db().import_staging_rows.deleteMany({ where: { run_id: job.run_id } });
    await db().import_tables.updateMany({ where: { run_id: job.run_id }, data: { column_map: [] } });
  };
  /** The portfolio of the acceptance: $12.400.000 in the file, $12.350.000 loaded. */
  const portfolio = (store: SpecStore, extra: Partial<Sheet> = {}): Sheet => ({
    target: 'receivables_opening', fields: ['document_number', 'balance'], bad: [3],
    rows: [bill(store, 'FV-1', '12000000'), bill(store, 'FV-2', '350000'), bill(store, 'FV-3', '50000', { party_tax_id: '' })], ...extra,
  });

  beforeAll(async () => {
    assertDisposableDatabase();
    module = await Test.createTestingModule({
      providers: [
        StorePrismaService, GlobalPrismaService, FiscalScopeService, DefaultChartOfAccountsSeederService, AccountMappingService,
        ChartOfAccountsService, JournalEntriesService, FiscalPeriodLifecycleService, FiscalPeriodsService, FiscalProcessReadinessService,
        ImportTargetRegistry, OpeningBalancesImportTargetsRegistrar, AccountsReceivableService, AccountsPayableService,
        OpeningPortfolioImportTargetsRegistrar, JournalEntriesImportTargetsRegistrar, OperatingScopeService, CostingMethodResolverService,
        CostingService, InventoryTransactionsService, StockLevelManager, InventoryAdjustmentsService, InventoryAdjustmentsImportTargetsRegistrar,
        ChartOfAccountsImportTargetsRegistrar, WalletBalanceService, WalletService, WalletsOpeningImportTargetsRegistrar, LayawayService, LayawayOpeningImportTargetsRegistrar,
        ImportRunAccessService, ReconciliationService,
        { provide: EventEmitter2, useValue: { emit: () => true, emitAsync: async () => [] } },
        { provide: SessionsService, useValue: { assertSessionForSales: async () => undefined } },
        { provide: MovementsService, useValue: { recordModuleCashMovement: async () => undefined } },
        { provide: FiscalGateService, useValue: { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } },
        { provide: CACHE_MANAGER, useValue: { get: async () => undefined, set: async () => undefined } },
      ],
    })
      .useMocker((token) => (typeof token === 'function' && token.name === 'PlanFeatureGateService' ? { isEnabled: async () => true } : {}))
      .compile();
    await module.init();
    prisma = module.get(StorePrismaService);
    report = module.get(ReconciliationService);
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    runner = new ImportApplyRunner(
      new ImportApplyRepository(), new ImportApplyLockService(new FakeRedis() as never), module.get(ImportTargetRegistry),
      new PrismaImportApplyTransactions(prisma), new FixedPermissions('all'), new ManualSignals(), new SystemImportApplyClock(),
    );
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  it('QUI-1471 · la cartera y los gastos del mismo libro que no se cargaron salen como lo que falta; las ventas pasadas no', async () => {
    const store = await createStore();
    const job = await settle(store, [{ target: 'products', rows: [{ name: 'Café' }] }], { 's1:1': 'applied' });
    const tenant = { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id };
    const { id: source_id } = await db().import_sources.findFirstOrThrow({ where: { run_id: job.run_id } });
    const kept = [['k1', { deferred_kind: 'receivables_opening' }], ['k2', { target_key: 'expenses' }], ['k3', { unsupported_kind: 'historical_sales' }]] as const;
    for (const [table_key, kind] of kept) {
      await db().import_tables.create({ data: { ...tenant, source_id, table_key, locator: 'Hoja', status: 'skipped', ...kind } });
      await db().import_row_outcomes.create({ data: { ...tenant, source_id, table_key, row_number: 1, outcome: 'out_of_scope' } });
    }
    const view = await as(store, () => report.view(job.public_id));
    expect(view.consult).toHaveLength(3);
    expect(view.not_loaded).toEqual(['Cartera de clientes inicial', 'Gastos']);
    expect(view.subtitle).toContain('Todavía falta en Vendix, y quedó solo para consultar: Cartera de clientes inicial y Gastos.');
  });

  it('QUI-1471 · una hoja que se dejó sin importar falta en Vendix, salvo que otra importación la traiga', async () => {
    const store = await createStore();
    const job = await settle(store, [{ target: 'products', rows: [{ name: 'Café' }] }], { 's1:1': 'applied' });
    const tenant = { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id };
    const { id: source_id } = await db().import_sources.findFirstOrThrow({ where: { run_id: job.run_id } });
    await db().import_tables.create({ data: { ...tenant, source_id, table_key: 'k1', locator: 'Clientes', status: 'skipped', target_key: 'customers' } });
    await db().import_row_outcomes.create({ data: { ...tenant, source_id, table_key: 'k1', row_number: 1, outcome: 'excluded', failure_code: 'table_skipped' } });
    expect((await view(store, job)).not_loaded).toEqual(['Clientes']);

    const other = await settle(store, [{ target: 'customers', rows: [{ first_name: 'Ana' }] }], { 's1:1': 'applied' });
    const { id: migration_id } = await db().import_migrations.create({ data: { store_id: store.store_id, organization_id: store.organization_id, created_by: store.user_id } });
    await db().import_runs.updateMany({ where: { id: { in: [job.run_id, other.run_id] } }, data: { migration_id } });
    expect((await view(store, job)).not_loaded).toEqual([]);
  });

  it('QUI-1471 · los nombres de una hoja de empleados pasada a Clientes piden el permiso de Nómina', async () => {
    const store = await createStore();
    const job = await settle(store, [{ target: 'customers', rows: [{ first_name: 'Ana', last_name: 'Ruiz' }], bad: [1] }], {});
    await db().import_tables.updateMany({ where: { run_id: job.run_id }, data: { is_payroll: true } });
    const names = async (extra: Partial<RequestContext> = {}) => (await as(store, () => report.rows(job.public_id, { line: 'customers' }), extra)).data.map((row) => row.document);
    expect(await names()).toEqual(['Ana Ruiz']);
    const { id: user_id } = await user(store.organization_id, 'sin-nomina');
    const reader = ['store:imports:read', 'store:customers:read'];
    expect(await names({ user_id, permissions: reader })).toEqual([null]);
    expect(await names({ user_id, permissions: [...reader, 'store:payroll:employees:read', 'store:payroll:runs:read'] })).toEqual(['Ana Ruiz']);
  });

  it('aceptación: $12.400.000 en el archivo y $12.350.000 cargados son −$50.000 y la factura que no entró; sin total de origen no dice que cuadra', async () => {
    const store = await createStore();
    const job = await load(store, [portfolio(store)]);

    // Without the total of the previous system it is not «Cuadra», and it says what is missing.
    const before = line(await view(store, job), 'receivables');
    expect(says(before)).toEqual(['$12.400.000', '$12.350.000', '−$50.000', 'Revisar']);
    expect(before).toMatchObject({ origin_from: 'file_rows', missing_rows: 1 });
    expect(before.headline).toMatch(/^Falta 1 factura de \$50\.000/);

    const after = await as(store, () => report.saveTotal(job.public_id, 'receivables', '12400000'));
    expect(says(line(after, 'receivables'))).toEqual(['$12.400.000', '$12.350.000', '−$50.000', 'Revisar']);
    expect(line(after, 'receivables').origin_from).toBe('person');
    expect(after).toMatchObject({ status: 'review', can_edit: true, subtitle: 'Comparé los totales con los de tu sistema anterior.' });

    const rows = await as(store, () => report.rows(job.public_id, { line: 'receivables' }));
    expect(rows).toMatchObject({ total: 1, page: 1 });
    expect(rows.data[0]).toMatchObject({ document: 'FV-3', row_number: 3, amount: '50000', amount_text: '$50.000', outcome: 'error', file_name: 'cartera.xlsx', import_public_id: job.public_id });

    // The files say what the screen says.
    const pdf = await as(store, () => report.pdf(job.public_id));
    const paper = pdfText(pdf.buffer).replace(NBSP, ' ');
    for (const text of ['Por cobrar', '$12.400.000', '$12.350.000', '-$50.000', 'Revisar', 'FV-3', 'fila 3']) expect(paper).toContain(text);
    expect(pdf.filename).toMatch(/^cuadre-importacion-\d+.*\.pdf$/);
    const book = new Workbook();
    const xlsx = await as(store, () => report.xlsx(job.public_id));
    await book.xlsx.load(xlsx.buffer as unknown as ArrayBuffer);
    const total = book.getWorksheet('Totales')!.getRow(2);
    expect([1, 2, 3, 4, 5].map((n) => total.getCell(n).value)).toEqual(['Por cobrar', 12_400_000, 12_350_000, -50_000, 'Revisar']);
    expect(book.getWorksheet('No quedó en Vendix')!.getRow(2).getCell(6).value).toBe('FV-3');

    // The preview is purged and somebody pays: the report says the same (D15).
    await purge(job);
    await db().accounts_receivable.updateMany({ where: { store_id: store.store_id }, data: { balance: 0, paid_amount: 1 } });
    expect((await view(store, job)).lines).toEqual(after.lines);
    expect((await as(store, () => report.rows(job.public_id, { line: 'receivables' }))).data[0]).toMatchObject({ document: null, row_number: 3, amount_text: '$50.000' });
  });

  it('todo cargado: sin total dice «Sin dato para comparar»; con el del archivo, «Cuadra»', async () => {
    const store = await createStore();
    const whole = { bad: [], rows: [bill(store, 'FV-1', '100.10'), bill(store, 'FV-2', '200.20')] };
    const silent = await view(store, await load(store, [portfolio(store, whole)]));
    expect(says(line(silent, 'receivables'))).toEqual(['Sin dato', '$300,30', null, 'Sin dato para comparar']);
    expect(silent.status).toBe('no_data');

    const other = await createStore();
    const printed = await view(other, await load(other, [portfolio(other, { bad: [], rows: [bill(other, 'FV-1', '100.10'), bill(other, 'FV-2', '200.20')], total: { balance: '300.30' } })]));
    expect(says(line(printed, 'receivables'))).toEqual(['$300,30', '$300,30', '$0', 'Cuadra']);
    expect(line(printed, 'receivables').origin_from).toBe('file_total');
  });

  it('un archivo que no se pudo leer se dice y el informe no «Cuadra»; leído con el mismo nombre en otra importación, sí (r15)', async () => {
    const store = await createStore();
    const whole = { bad: [], rows: [bill(store, 'FV-1', '100')], total: { balance: '100' } };
    const job = await load(store, [portfolio(store, whole)]);
    expect(await view(store, job)).toMatchObject({ status: 'match' });
    const locked = { store_id: store.store_id, organization_id: store.organization_id, run_id: job.run_id, file_name: 'productos.xlsx', sha256: `${sequence}e`.padStart(64, '0'), size_bytes: 1, storage_status: 'stored' };
    await db().import_sources.create({ data: locked });
    const before = await view(store, job);
    expect(before.status).toBe('review');
    expect(before.notices.join(' ')).toContain('El archivo «productos.xlsx» no se pudo leer');
    // The line is of another file, and it still is as it was.
    expect(line(before, 'receivables').status).toBe('match');

    await db().import_sources.updateMany({ where: { run_id: job.run_id, file_name: 'cartera.xlsx' }, data: { file_name: 'productos.xlsx' } });
    const after = await view(store, job);
    expect(after.status).toBe('match');
    expect(after.notices.join(' ')).not.toContain('no se pudo leer');
  });

  it('lo que se puede corregir sale en la primera página, aunque lo demás valga más (r15)', async () => {
    const store = await createStore();
    const job = await load(store, [portfolio(store, { rows: [bill(store, 'FV-1', '900'), bill(store, 'FV-2', '800'), bill(store, 'FV-3', '5', { party_tax_id: '' }), bill(store, 'FV-4', '700')], out: [1, 2] })]);
    const page = async (n: number) => (await as(store, () => report.rows(job.public_id, { line: 'receivables', page: n, limit: 1 }))).data.map((row) => [row.row_number, row.outcome]);
    expect([await page(1), await page(2), await page(3)]).toEqual([[[3, 'error']], [[1, 'excluded']], [[2, 'excluded']]]);
  });

  it('la fila que se reintenta cuenta una vez, con su último resultado', async () => {
    const store = await createStore();
    const sha = 'c'.repeat(64);
    const first = await load(store, [portfolio(store)], { sha });
    await as(store, () => report.saveTotal(first.public_id, 'receivables', '12400000.00'));
    const again = await load(store, [portfolio(store, { rows: [bill(store, 'FV-3', '50000')], at: [3], bad: [] })], { sha, retry: true, parent_run_id: first.run_id });
    for (const job of [first, again]) {
      const seen = await view(store, job);
      expect(says(line(seen, 'receivables'))).toEqual(['$12.400.000', '$12.400.000', '$0', 'Cuadra']);
      expect(line(seen, 'receivables')).toMatchObject({ missing_rows: 0, headline: null });
      expect(seen.imports).toHaveLength(2);
    }
    expect((await as(store, () => report.rows(first.public_id, { line: 'receivables' }))).total).toBe(0);
  });

  it('varias importaciones de la misma migración se suman; se quitan sin perder lo escrito y nunca entra la de otra tienda', async () => {
    const store = await createStore();
    const one = await load(store, [portfolio(store)]);
    const two = await load(store, [portfolio(store, { bad: [], rows: [bill(store, 'FV-9', '600000')] })]);
    await as(store, () => report.saveTotal(two.public_id, 'receivables', '700000'));
    const offered = await as(store, () => report.imports(one.public_id));
    expect(offered.map((c) => [c.public_id, c.included])).toEqual([[two.public_id, false]]);

    // The total of one of them is not the one of both.
    const half = line(await as(store, () => report.group(one.public_id, [two.public_id])), 'receivables');
    expect(half.origin_from).toBe('file_rows');
    expect(half.notes.join(' ')).toContain('solo de una parte de estas importaciones');
    await as(store, () => report.group(one.public_id, []));
    await as(store, () => report.saveTotal(one.public_id, 'receivables', '12400000'));
    const both = await as(store, () => report.group(one.public_id, [two.public_id]));
    expect(says(line(both, 'receivables'))).toEqual(['$13.100.000', '$12.950.000', '−$150.000', 'Revisar']);
    expect((await view(store, two)).lines).toEqual(both.lines);
    expect((await as(store, () => report.imports(one.public_id)))[0].included).toBe(true);

    // Undone, it does not count and it is said.
    await db().import_runs.updateMany({ where: { id: two.run_id }, data: { status: 'reverted' } });
    const undone = await view(store, one);
    expect(line(undone, 'receivables').vendix_text).toBe('$12.350.000');
    expect(undone.notices).toEqual([expect.stringMatching(/^La importación #\d+ se deshizo/)]);
    await db().import_runs.updateMany({ where: { id: two.run_id }, data: { status: 'completed' } });

    const alone = await as(store, () => report.group(one.public_id, []));
    expect(alone.imports).toHaveLength(1);
    // Each one goes back to its own total.
    expect(says(line(alone, 'receivables'))).toEqual(['$12.400.000', '$12.350.000', '−$50.000', 'Revisar']);
    expect(says(line(await view(store, two), 'receivables'))).toEqual(['$700.000', '$600.000', '−$100.000', 'Revisar']);

    // Written for both, it is of both; taken away, none of the two shows up again.
    await as(store, () => report.group(one.public_id, [two.public_id]));
    expect(says(line(await as(store, () => report.saveTotal(two.public_id, 'receivables', '13000000')), 'receivables'))).toEqual(['$13.000.000', '$12.950.000', '−$50.000', 'Revisar']);
    expect(line(await as(store, () => report.group(one.public_id, [])), 'receivables').origin_text).toBe('$12.400.000');
    await as(store, () => report.group(one.public_id, [two.public_id]));
    expect(line(await as(store, () => report.saveTotal(one.public_id, 'receivables', null)), 'receivables').origin_from).toBe('file_rows');
    await as(store, () => report.group(one.public_id, []));

    const foreign = await createStore();
    const theirs = await load(foreign, [portfolio(foreign)]);
    const code = (fn: () => Promise<unknown>) => as(store, fn).then(() => null, (error) => error.errorCode ?? error.getResponse?.().error_code);
    const missing = ErrorCodes.IMPORT_RUN_NOT_FOUND.code;
    expect(await code(() => report.group(one.public_id, [theirs.public_id]))).toBe(missing);
    expect(await code(() => report.view(theirs.public_id))).toBe(missing);
    expect(await db().import_runs.count({ where: { id: theirs.run_id, migration_id: null } })).toBe(1);
  });

  it('la factura que falló y se corrigió en otro archivo deja de faltar al juntar las importaciones, y el informe puede cuadrar', async () => {
    const store = await createStore();
    const first = await load(store, [portfolio(store)]);
    const fixed = await load(store, [portfolio(store, { bad: [], rows: [bill(store, 'fv-3', '50000')] })]);
    expect(line(await view(store, first), 'receivables').missing_rows).toBe(1);

    const both = await as(store, () => report.group(first.public_id, [fixed.public_id]));
    expect(line(both, 'receivables')).toMatchObject({ vendix_text: '$12.400.000', missing_rows: 0, headline: null, status: 'no_data' });
    expect(both.lines).toHaveLength(1);
    expect((await as(store, () => report.rows(first.public_id, { line: 'receivables' }))).total).toBe(0);
    const total = await as(store, () => report.saveTotal(first.public_id, 'receivables', '12400000'));
    expect(says(line(total, 'receivables'))).toEqual(['$12.400.000', '$12.400.000', '$0', 'Cuadra']);
    // What is kept to tell them apart is no value of the file.
    const kept = JSON.stringify((await db().import_row_outcomes.findMany({ where: { run_id: { in: [first.run_id, fixed.run_id] } }, select: { record: true } })));
    expect(kept).toContain('"own"');
    for (const value of ['FV-3', 'fv-3', store.customer, '2027-01-30']) expect(kept).not.toContain(value);
    // Trying every document with what the table has (its store) does not find it.
    for (const kind of ['', 'doc:']) {
      for (const text of [`${store.store_id}|${kind}${store.customer}`, `${kind}${store.customer}`]) {
        for (const hash of ['md5', 'sha256']) expect(kept).not.toContain(createHash(hash).update(text).digest('hex').slice(0, 8));
      }
    }
    // Purged, it says the same.
    for (const job of [first, fixed]) await purge(job);
    expect((await view(store, fixed)).lines).toEqual(total.lines);
  });

  it('las huellas son de cada tienda y de su secreto, y se borran con la persona', async () => {
    const people = (document: string): Sheet => ({ target: 'customers', movement: 'create', rows: [{ full_name: 'Laura Gómez', email: 'laura@correo.co', document_number: document }, { full_name: 'Pedro Ruiz', document_number: '79555666' }, { full_name: 'Laura Gómez' }] });
    const done = { 's1:1': 'applied', 's1:2': 'applied', 's1:3': 'applied' };
    const own = async (job: { run_id: number }) => (await db().import_row_outcomes.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } })).map((row: any) => row.record?.own);
    const [mine, theirs] = [await createStore(), await createStore()];
    const sha = 'b7'.padEnd(64, '0');
    const written = await settle(mine, [people('NIT 52.123.456')], done, { sha });
    const plain = await settle(mine, [people('52123456')], done);
    const foreign = await settle(theirs, [people('52123456')], done);
    const [laura, pedro, nameless] = await own(written);
    expect(laura.k).toHaveLength(3);
    // However it is written it is the same one, and another one in another store.
    expect((await own(plain))[0]).toEqual(laura);
    expect((await own(foreign))[0].p).not.toBe(laura.p);
    const secret = process.env.IMPORT_ARCHIVE_SECRET;
    try {
      process.env.IMPORT_ARCHIVE_SECRET = 'another-secret-of-the-server';
      expect((await own(await settle(mine, [people('52123456')], done)))[0].p).not.toBe(laura.p);
    } finally {
      if (secret === undefined) delete process.env.IMPORT_ARCHIVE_SECRET;
      else process.env.IMPORT_ARCHIVE_SECRET = secret;
    }

    const empty = { k: [] };
    await forgetDocument(db(), mine.store_id, ['52123456']);
    for (const job of [written, plain]) expect(await own(job)).toEqual([empty, pedro, nameless]);
    expect((await own(foreign))[0].k).toHaveLength(3);
    // The rows that say no document go by their number, in every import that read the file.
    const again = await settle(mine, [people('')], done, { sha });
    const { source_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: written.run_id } });
    await forgetRows(db(), mine.store_id, { source_id, table_key: 's1' }, [1, 3]);
    for (const job of [written, again]) expect(await own(job)).toEqual([empty, pedro, empty]);
    expect(await own(plain)).toEqual([empty, pedro, nameless]);
    // The totals stay.
    expect(line(await view(mine, written), 'customers').vendix_text).toBe('3');
  });

  it('dos personas con documento de letra y guion no son la misma: el saldo que no entró sigue faltando', async () => {
    const forms = ['V-12345678', 'v 12345678', 'V-87654321', 'PE-123456', 'J-12345678-9', '52-123-456', '52-999-111', '900.123.456-7', 'NIT 900123456', '0052123456', 'C.C. 52.123.456', '52123456.0'];
    const read = await db().$queryRaw(Prisma.sql`SELECT ${taxIdOf(Prisma.sql`x.form`)} AS id FROM unnest(${forms}::text[]) WITH ORDINALITY AS x(form, n) ORDER BY x.n`);
    expect(read.map(({ id }: { id: string }) => id)).toEqual(['v12345678', 'v12345678', 'v87654321', 'pe123456', 'j123456789', '52123456', '52999111', '900123456', '900123456', '52123456', '52123456', '52123456']);

    const store = await createStore();
    const owed = (party_tax_id: string, balance: string): Sheet => ({ target: 'wallets_opening', rows: [{ party_tax_id, balance }], total: { balance } });
    const first = await settle(store, [owed('V-12345678', '500000')], { 's1:1': 'error' });
    const other = await settle(store, [owed('V-87654321', '300000')], { 's1:1': 'applied' });
    expect(line(await as(store, () => report.group(first.public_id, [other.public_id])), 'wallets')).toMatchObject({ origin_text: '$800.000', missing_rows: 1, status: 'review' });
    // The same person, however each file writes it.
    const same = await settle(store, [owed('v 12345678', '500000')], { 's1:1': 'applied' });
    expect(line(await as(store, () => report.group(first.public_id, [same.public_id])), 'wallets')).toMatchObject({ origin_text: '$500.000', missing_rows: 0 });
    // Whoever asks to be erased with zeros in front, or with the hyphen, is found.
    await forgetDocument(db(), store.store_id, ['V-12345678']);
    const kept = (await db().import_row_outcomes.findMany({ where: { store_id: store.store_id }, orderBy: { id: 'asc' } })).map((row: any) => row.record.own.k.length);
    expect(kept).toEqual([0, 1, 0]);
  });

  it('el egreso «CE 1» y el recibo «RC 1» del mismo día son dos asientos: si uno no entró, falta', async () => {
    const store = await createStore();
    const entry = (voucher_type: string, voucher: string, amount: string, account = '310505'): Row[] => [
      { voucher_type, voucher, entry_date: '2026-01-15', account_code: '110505', debit: amount, credit: '' },
      { voucher_type, voucher, entry_date: '2026-01-15', account_code: account, debit: '', credit: amount },
    ];
    const book = (rows: Row[], amount: string, bad: number[] = []): Sheet => ({ target: 'journal_entries', movement: 'journal_entry', rows, bad, total: { debit: amount, credit: amount } });
    const paid = await load(store, [book(entry('CE', '1', '100'), '100', [1, 2])]);
    const received = await load(store, [book(entry('RC', '1', '250'), '250')]);
    const both = await as(store, () => report.group(paid.public_id, [received.public_id]));
    expect(says(line(both, 'journal_debit:2026'))).toEqual(['$350', '$250', '−$100', 'Revisar']);
    expect(line(both, 'journal_debit:2026').missing_rows).toBe(1);
    // Loaded in another file, with its type in the number, it is the same one.
    const fixed = await load(store, [book(entry('', 'CE-1', '100'), '100')]);
    const all = await as(store, () => report.group(paid.public_id, [received.public_id, fixed.public_id]));
    for (const side of ['journal_debit:2026', 'journal_credit:2026']) expect(says(line(all, side))).toEqual(['$350', '$350', '$0', 'Cuadra']);
  });

  it('los saldos a favor y los planes separe que carga Vendix de verdad cuadran con su total', async () => {
    const store = await createStore();
    const { id: location_id } = await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Tienda', code: `L-${tag}-${++sequence}`, type: 'store', is_active: true, is_default: true } });
    const sku = `TV-${tag}`;
    const { id: product_id } = await db().products.create({ data: { store_id: store.store_id, name: sku, slug: sku.toLowerCase(), sku, base_price: 300_000, cost_price: 100_000, state: 'active', track_inventory: true, stock_quantity: 5 } });
    await db().stock_levels.create({ data: { product_id, location_id, quantity_on_hand: 5, quantity_available: 5, quantity_reserved: 0, cost_per_unit: 100_000 } });
    await db().inventory_cost_layers.create({ data: { organization_id: store.organization_id, product_id, location_id, quantity_remaining: 5, unit_cost: 100_000, received_at: new Date() } });
    const installment_date = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const job = await load(store, [
      { target: 'wallets_opening', rows: [{ party_tax_id: store.customer, balance: 50_000.5 }, { party_tax_id: '', balance: 20_000 }], bad: [2], total: { balance: '70000.50' } },
      { target: 'layaway_opening', rows: [{ party_tax_id: store.customer, product_sku: sku, plan_number: 'S-1', total: 300_000, paid: 120_000, installment_date }], total: { paid: '120000' } },
    ]);
    expect(await db().wallets.findMany({ where: { store_id: store.store_id } })).toEqual([expect.objectContaining({ balance: new Prisma.Decimal('50000.5') })]);
    expect(await db().layaway_plans.count({ where: { store_id: store.store_id } })).toBe(1);
    const seen = await view(store, job);
    expect(says(line(seen, 'wallets'))).toEqual(['$70.000,50', '$50.000,50', '−$20.000', 'Revisar']);
    expect(says(line(seen, 'layaway'))).toEqual(['$120.000', '$120.000', '$0', 'Cuadra']);
  });

  it('sin el secreto no guarda ninguna huella, conserva los totales y lo dice', async () => {
    const store = await createStore();
    const { IMPORT_ARCHIVE_SECRET: secret, NODE_ENV: env } = process.env;
    let job: ImportApplyJobData;
    try {
      delete process.env.IMPORT_ARCHIVE_SECRET;
      process.env.NODE_ENV = 'production';
      job = await load(store, [portfolio(store)]);
    } finally {
      if (secret !== undefined) process.env.IMPORT_ARCHIVE_SECRET = secret;
      process.env.NODE_ENV = env;
    }
    const rows = await db().import_row_outcomes.findMany({ where: { run_id: job.run_id } });
    for (const { record } of rows) expect(record.own).toEqual({ k: [] });
    const seen = await view(store, job);
    expect(says(line(seen, 'receivables'))).toEqual(['$12.400.000', '$12.350.000', '−$50.000', 'Revisar']);
    expect(seen.notices).toEqual([expect.stringContaining('no guardó con qué reconocer un registro repetido')]);
  });

  it('un cliente que falta sale con su nombre y nunca con su cédula; lo que falló se puede corregir mientras exista la vista previa', async () => {
    const store = await createStore();
    const rows = [{ full_name: 'Laura Gómez', document_number: '52123456' }, { first_name: 'Pedro', last_name: 'Ruiz', document_number: '79555666' }, { document_number: '10203040' }];
    const job = await settle(store, [{ target: 'customers', movement: 'create', rows }], { 's1:1': 'error', 's1:2': 'error', 's1:3': 'error' });
    const { data } = await as(store, () => report.rows(job.public_id, { line: 'customers' }));
    expect(data.map((row) => row.document)).toEqual(['Laura Gómez', 'Pedro Ruiz', null]);
    const other = await user(store.organization_id, 'otra');
    expect((await view(store, job)).imports[0].can_fix).toBe(true);
    expect((await view(store, job, { user_id: other.id, permissions: ['store:imports:read', ...READS] })).imports[0].can_fix).toBe(false);
    await purge(job);
    expect((await view(store, job)).imports[0].can_fix).toBe(false);
  });

  it('el archivo completo vuelto a subir con la factura corregida no se suma dos veces', async () => {
    const store = await createStore();
    const total = { balance: '12400000' };
    const first = await load(store, [portfolio(store, { total })]);
    const rows = [bill(store, 'FV-1', '12000000'), bill(store, 'FV-2', '350000'), bill(store, 'FV-3', '50000')];
    // The two that are already in Cartera are left out in Revisar: loading them again would double the debt.
    const whole = await load(store, [portfolio(store, { bad: [], out: [1, 2], rows, total })]);
    const seen = await as(store, () => report.group(whole.public_id, [first.public_id]));
    expect(says(line(seen, 'receivables'))).toEqual(['$12.400.000', '$12.400.000', '$0', 'Cuadra']);
  });

  it('dos conteos del mismo producto, y una carga inicial contada después, dejan lo último que se contó', async () => {
    const store = await createStore();
    const { id: location_id } = await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Bodega', code: `C-${tag}-${++sequence}`, type: 'store', is_active: true, is_default: true } });
    const sku = `K-${tag}`;
    const product = await db().products.create({ data: { store_id: store.store_id, name: sku, slug: sku.toLowerCase(), sku, base_price: 10, cost_price: 10, state: 'active', track_inventory: true } });
    const stock = async () => Number((await db().stock_levels.findFirstOrThrow({ where: { product_id: product.id, location_id } })).quantity_on_hand);
    const count = (quantity: string): Sheet => ({ target: 'inventory_adjustments', movement: 'stock_count', rows: [{ sku, quantity, unit_cost: '10' }], total: { quantity } });
    const first = await load(store, [count('5')]);
    const second = await load(store, [count('9')]);
    const third = await load(store, [count('9')]);
    expect(await stock()).toBe(9);
    const seen = await as(store, () => report.group(first.public_id, [second.public_id, third.public_id]));
    expect(says(line(seen, 'inventory_units'))).toEqual(['9', '9', '0', 'Cuadra']);
    expect(line(seen, 'inventory_value').vendix_text).toBe('$90');
  });

  it('los mismos clientes en dos archivos cuentan una vez, y el repetido dentro del archivo no falta', async () => {
    const store = await createStore();
    const names = ['Ana', 'Luis', 'Eva'];
    const rows = names.map((name, i) => ({ full_name: name, document_number: `10${i}` }));
    const ids = await Promise.all(names.map(async () => (await user(store.organization_id, 'c')).id));
    const people = async (outcome: string) => {
      const job = await settle(store, [{ target: 'customers', movement: 'create', rows: [...rows, rows[0]] }], { 's1:1': 'applied', 's1:2': 'applied', 's1:3': 'applied' });
      const at = { run_id: job.run_id };
      for (const [i, entity_id] of ids.entries()) await db().import_row_outcomes.updateMany({ where: { ...at, row_number: i + 1 }, data: { outcome, entity: 'customers', entity_id } });
      await db().import_row_outcomes.updateMany({ where: { ...at, row_number: 4 }, data: { outcome: 'excluded', failure_code: 'duplicate_in_file' } });
      await db().$transaction((tx: any) => saveReconciliation(tx, { id: job.run_id, store_id: store.store_id }));
      return job;
    };
    const first = await people('created');
    expect(says(line(await as(store, () => report.saveTotal(first.public_id, 'customers', '3')), 'customers'))).toEqual(['3', '3', '0', 'Cuadra']);
    const again = await people('existing');
    await as(store, () => report.group(first.public_id, [again.public_id]));
    expect(says(line(await as(store, () => report.saveTotal(first.public_id, 'customers', '3')), 'customers'))).toEqual(['3', '3', '0', 'Cuadra']);
  });

  it('un cliente con dos direcciones es uno: está si entró alguna de sus filas, y el que falta se dice una vez', async () => {
    const store = await createStore();
    const at = (name: string, document_number: string, address_line_1: string, extra: Row = {}): Row => ({ full_name: name, document_type: 'CC', document_number, address_line_1, city: 'Cali', ...extra });
    // Ana twice and loaded; Luis loaded with his second address left out; Eva twice and not loaded; a foreigner with the number of Ana.
    const rows = [
      at('Ana', '52.100.001', 'Calle 1'), at('Ana', '52100001', 'Calle 2', { document_type: '' }),
      at('Luis', '52100002', 'Calle 3'), at('Luis', '52100002', 'Calle 4'),
      at('Eva', '52100003', 'Calle 5'), at('Eva', '52100003', 'Calle 6'),
      at('Anne', '52100001', 'Calle 7', { document_type: 'CE' }),
    ];
    const [ana, luis, eva, anne] = await Promise.all(['a', 'l', 'e', 'x'].map(async (name) => (await user(store.organization_id, name)).id));
    const sha = 'd3'.padEnd(64, '0');
    const close = async (job: { run_id: number }, records: Record<number, number>) => {
      for (const [row, entity_id] of Object.entries(records)) await db().import_row_outcomes.updateMany({ where: { run_id: job.run_id, row_number: Number(row) }, data: { entity: 'customers', entity_id } });
      await db().$transaction((tx: any) => saveReconciliation(tx, { id: job.run_id, store_id: store.store_id }));
    };
    const first = await settle(store, [{ target: 'customers', movement: 'create', rows }], { 's1:1': 'applied', 's1:2': 'applied', 's1:3': 'applied', 's1:4': 'error', 's1:5': 'error', 's1:6': 'error', 's1:7': 'applied' }, { sha });
    await close(first, { 1: ana, 2: ana, 3: luis, 7: anne });
    const seen = line(await as(store, () => report.saveTotal(first.public_id, 'customers', '4')), 'customers');
    expect(says(seen)).toEqual(['4', '3', '−1', 'Revisar']);
    expect(seen).toMatchObject({ missing_rows: 1, headline: expect.stringMatching(/^Falta 1 cliente/) });

    // Loaded again, her first row fails once more and the other one creates her.
    const again = await settle(store, [{ target: 'customers', movement: 'create', at: [5, 6], rows: rows.slice(4, 6) }], { 's1:5': 'error', 's1:6': 'applied' }, { sha, retry: true, parent_run_id: first.run_id });
    await close(again, { 6: eva });
    expect(says(line(await view(store, first), 'customers'))).toEqual(['4', '4', '0', 'Cuadra']);
  });

  it('para sumar: cada familia sale una vez, las propias siempre están y nadie desarma el informe de otra persona', async () => {
    const store = await createStore();
    const sha = 'a1'.padEnd(64, '0');
    const mine = await load(store, [portfolio(store)]);
    const other = await user(store.organization_id, 'otra');
    const theirs = await load(store, [portfolio(store, { rows: [bill(store, 'OT-1', '10'), bill(store, 'OT-2', '20', { party_tax_id: '' })], bad: [2] })], { sha, user_id: other.id });
    const retry = await load(store, [portfolio(store, { rows: [bill(store, 'OT-2', '20')], at: [2], bad: [] })], { sha, retry: true, parent_run_id: theirs.run_id, user_id: other.id });
    // Whoever does not read the ones of others is not offered them.
    expect(await as(store, () => report.imports(mine.public_id))).toEqual([]);
    const reader = { permissions: [...PERMISSIONS, 'store:imports:read'] };
    const offered = await as(store, () => report.imports(mine.public_id), reader);
    const { number } = await db().import_runs.findUniqueOrThrow({ where: { id: retry.run_id } });
    expect(offered).toEqual([expect.objectContaining({ public_id: theirs.public_id, with: [number], included: false })]);

    const seen = await as(store, () => report.group(mine.public_id, [theirs.public_id]), reader);
    expect(seen.imports).toHaveLength(3);
    expect(seen.notices).toContainEqual(expect.stringMatching(/las hizo otra persona: su informe muestra estos mismos totales/));
    // Without reading them, a missing row may be in one of them and it is said.
    expect((await view(store, mine)).notices).toContainEqual(expect.stringContaining('puede estar cargada en ellas'));
    await as(store, () => report.group(mine.public_id, []), reader);

    // One that has not ended, or that failed, is on the list of its report: saving does not take it out unseen.
    await as(store, () => report.group(mine.public_id, [theirs.public_id]), reader);
    for (const [status, state, said] of [['applying', 'Todavía no termina.', 'todavía no termina'], ['failed', 'Falló: no cargó nada.', 'falló y no cargó nada']]) {
      await db().import_runs.updateMany({ where: { id: theirs.run_id }, data: { status, reconciliation: Prisma.DbNull } });
      expect(await as(store, () => report.imports(mine.public_id), reader)).toEqual([expect.objectContaining({ public_id: theirs.public_id, included: true, state })]);
      expect((await view(store, mine, reader)).notices).toContainEqual(expect.stringContaining(said));
    }
    await as(store, () => report.group(mine.public_id, []), reader);
    // To take away a total nobody wrote leaves nothing behind.
    const migrations = () => db().import_migrations.count({ where: { store_id: store.store_id } });
    const before = await migrations();
    const lonely = await load(store, [portfolio(store, { bad: [], rows: [bill(store, 'LO-1', '10')] })]);
    await as(store, () => report.saveTotal(lonely.public_id, 'receivables', null));
    expect(await migrations()).toBe(before);
    await db().import_runs.updateMany({ where: { id: lonely.run_id }, data: { status: 'reverted' } });

    await as(store, () => report.saveTotal(theirs.public_id, 'receivables', '30'), { ...reader, user_id: other.id });
    expect(await as(store, () => report.imports(mine.public_id), reader)).toEqual([]);
    await expect(as(store, () => report.group(mine.public_id, [theirs.public_id]), reader)).rejects.toThrow();
  });

  it('quien no puede ver la cartera no ve su total ni sus filas, y solo el autor escribe', async () => {
    const store = await createStore();
    const job = await load(store, [portfolio(store)]);
    const other = await user(store.organization_id, 'otra');
    const reader = { user_id: other.id, permissions: ['store:imports:read', 'store:products:read'] };
    const seen = await view(store, job, reader);
    expect(seen).toMatchObject({ can_edit: false, lines: [], status: 'no_data' });
    expect(JSON.stringify(seen)).not.toMatch(/12\.350\.000|50\.000/);
    expect(seen.notices).toEqual([expect.stringContaining('Tu usuario no puede ver')]);
    await expect(as(store, () => report.rows(job.public_id, { line: 'receivables' }), reader)).rejects.toThrow();
    const full = { user_id: other.id, permissions: ['store:imports:read', ...READS] };
    expect((await view(store, job, full)).lines).toHaveLength(1);
    await expect(as(store, () => report.saveTotal(job.public_id, 'receivables', '1'), full)).rejects.toThrow();
    await expect(view(store, job, { user_id: other.id, permissions: ['store:imports:use', ...READS] })).rejects.toThrow();
  });

  it('por pagar, inventario, saldos iniciales y asientos por año salen de lo que quedó en Vendix', async () => {
    const store = await createStore();
    const { id: location_id } = await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Bodega', code: `B-${tag}`, type: 'store', is_active: true, is_default: true } });
    const product = (sku: string) => db().products.create({ data: { store_id: store.store_id, name: sku, slug: sku.toLowerCase(), sku, base_price: 10, cost_price: 10, state: 'active', track_inventory: true } });
    const sku = `S-${tag}`;
    const fresh = await product(sku);
    const counted = await product(`T-${tag}`);
    await db().stock_levels.create({ data: { product_id: counted.id, location_id, quantity_on_hand: 5, quantity_available: 5, cost_per_unit: 10 } });
    await db().suppliers.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Andina', code: `P-${tag}`, tax_id: '830000001' } });
    const job = await createRun(store, [
      { target: 'inventory_adjustments', movement: 'initial_stock', rows: [{ sku, quantity: '6', unit_cost: '10.5' }, { sku: 'NO-EXISTE', quantity: '2', unit_cost: '5' }], bad: [2] },
      { target: 'payables_opening', rows: [bill(store, 'FC-1', '400000', { party_tax_id: '830000001' })] },
    ]);
    // The product came in this same import: its initial stock loads.
    const { id: table_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id, target_key: 'inventory_adjustments' } });
    await db().import_run_items.create({ data: { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, table_id, entity: 'products', entity_id: fresh.id, action: 'created' } });
    await as(store, () => runner.execute(job, JOB));
    const stock = await view(store, job);
    expect(says(line(stock, 'inventory_units'))).toEqual(['8', '6', '−2', 'Revisar']);
    expect(says(line(stock, 'inventory_value'))).toEqual(['$73', '$63', '−$10', 'Revisar']);
    expect(line(stock, 'payables')).toMatchObject({ vendix: '400000', status: 'no_data' });

    // A count leaves what the file says, whatever there was.
    const count = await view(store, await load(store, [{ target: 'inventory_adjustments', movement: 'stock_count', rows: [{ sku: `T-${tag}`, quantity: '9' }] }]));
    expect(line(count, 'inventory_units')).toMatchObject({ vendix: '9', status: 'no_data', missing_rows: 0 });
    // The file brings no cost: Vendix used the one of the product, and nobody says the other system had $0.
    expect(line(count, 'inventory_value')).toMatchObject({ vendix: '90', origin: null, origin_text: 'Sin dato', status: 'no_data' });
    expect(line(count, 'inventory_value').notes).toEqual(['El archivo no trae el total de tu sistema anterior. Escríbelo para compararlo.', 'El archivo no trae el costo de 1 fila.']);

    const entry = (voucher: string, entry_date: string, amount: string): Row[] => [
      { voucher, entry_date, account_code: '110505', debit: amount, credit: '' },
      { voucher, entry_date, account_code: '310505', debit: '', credit: amount },
    ];
    const books = await view(store, await load(store, [
      { target: 'journal_entries', movement: 'journal_entry', fields: ['debit', 'credit'], rows: [...entry('CE-1', '2025-12-15', '1000.25'), ...entry('CE-2', '2026-01-15', '500')] },
    ]));
    expect(books.lines.map((l) => [l.key, l.label, l.vendix_text])).toEqual([
      ['journal_debit:2025', 'Débitos de 2025', '$1.000,25'],
      ['journal_credit:2025', 'Créditos de 2025', '$1.000,25'],
      ['journal_debit:2026', 'Débitos de 2026', '$500'],
      ['journal_credit:2026', 'Créditos de 2026', '$500'],
    ]);

    const other = await createStore();
    const opening = await load(other, [{ target: 'opening_balances', total: { debit: '1000.5', credit: '1000.5' }, rows: [{ account_code: '110505', debit: '1000.5', credit: null }, { account_code: '310505', debit: null, credit: '1000.5' }] }]);
    const balances = await view(other, opening);
    for (const side of ['opening_debit', 'opening_credit']) expect(says(line(balances, side))).toEqual(['$1.000,50', '$1.000,50', '$0', 'Cuadra']);
  });

  it('un inventario con costos de tres y cuatro decimales cuadra: cada fila se redondea al guardar y el total no', async () => {
    const store = await createStore();
    await db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Bodega', code: `R-${tag}`, type: 'store', is_active: true, is_default: true } });
    const rows = [['3', '10.125'], ['7', '33.3335'], ['1', '0.005']].map(([quantity, unit_cost], i) => ({ sku: `R${i}-${tag}`, quantity, unit_cost }));
    const job = await createRun(store, [{ target: 'inventory_adjustments', movement: 'initial_stock', rows }]);
    const { id: table_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
    for (const { sku } of rows) {
      const { id } = await db().products.create({ data: { store_id: store.store_id, name: sku, slug: sku.toLowerCase(), sku, base_price: 10, state: 'active', track_inventory: true } });
      await db().import_run_items.create({ data: { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, table_id, entity: 'products', entity_id: id, action: 'created' } });
    }
    await as(store, () => runner.execute(job, JOB));
    const before = line(await view(store, job), 'inventory_value');
    expect(before).toMatchObject({ status: 'no_data', missing_rows: 0 });
    // 30,375 + 233,3345 + 0,005 = 263,7145
    const after = line(await as(store, () => report.saveTotal(job.public_id, 'inventory_value', '263.71')), 'inventory_value');
    expect(after).toMatchObject({ status: 'match', origin_text: '$263,71' });

    // Con todo cuadrado, deshacer una parte vuelve a pedir revisión (r11).
    expect((await as(store, () => report.saveTotal(job.public_id, 'inventory_units', '11'))).status).toBe('match');
    await db().import_runs.updateMany({ where: { id: job.run_id }, data: { status: 'partially_reverted' } });
    expect((await view(store, job)).status).toBe('review');
  });

  it('la parte de un libro que Vendix dividió por periodos se compara con el total del libro entero', async () => {
    const store = await createStore();
    const rows = [{ voucher: 'CE-1', entry_date: '2025-12-15', account_code: '110505', debit: '1000', credit: '' }, { voucher: 'CE-1', entry_date: '2025-12-15', account_code: '310505', debit: '', credit: '1000' }];
    const job = await createRun(store, [{ target: 'journal_entries', movement: 'journal_entry', fields: ['debit', 'credit'], rows }]);
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    // The whole book stays with the first part, set aside, with its «Total» row.
    const original = await db().import_sources.create({ data: { ...tenant, run_id: job.run_id, file_name: 'libro.xlsx', sha256: 'f'.repeat(64), size_bytes: 1, storage_status: 'stored' } });
    const whole = await db().import_tables.create({
      data: {
        ...tenant, run_id: job.run_id, source_id: original.id, table_key: 's9', target_key: 'journal_entries', locator: 'Libro', status: 'skipped', decided_by: { replaced_by: 'periods' },
        column_map: [{ column_index: 3, field: 'debit' }, { column_index: 4, field: 'credit' }], source_totals: { row_number: 9, values: { 3: '1500', 4: '1500' } },
      },
    });
    await db().import_sources.updateMany({ where: { run_id: job.run_id, id: { not: original.id } }, data: { origin_ref: `period_of:${job.run_id}:${whole.id}` } });
    await as(store, () => runner.execute(job, JOB));
    const seen = await view(store, job);
    expect(line(seen, 'journal_debit:2025')).toMatchObject({ vendix_text: '$1.000', status: 'no_data' });
    expect(says(line(seen, 'journal_debit:all'))).toEqual(['$1.500', '$1.000', '−$500', 'Revisar']);
  });

  it('productos, clientes, saldos a favor y planes separe: los que ya estaban cuentan, los que fallaron se dicen', async () => {
    const store = await createStore();
    const job = await settle(
      store,
      [
        { target: 'products', movement: 'create', fields: ['name', 'stock_quantity', 'cost_price'], rows: [{ name: 'A', stock_quantity: '3', cost_price: '100' }, { name: 'B', stock_quantity: '', cost_price: '' }, { name: 'C', stock_quantity: '2', cost_price: 'abc' }] },
        { target: 'customers', movement: 'create', rows: [{ name: 'Ana' }, { name: 'Luis' }] },
        { target: 'wallets_opening', rows: [{ balance: '1500' }, { balance: '500' }] },
        { target: 'layaway_opening', rows: [{ plan_number: 'P-1', total: '1000', paid: '300' }, { plan_number: 'P-1', total: '1000', paid: '300' }, { plan_number: 'P-2', total: '900', pending: '400' }] },
      ],
      { 's1:1': 'applied', 's1:2': 'applied', 's1:3': 'error', 's2:1': 'applied', 's2:2': 'applied', 's3:1': 'error', 's3:2': 'error', 's4:1': 'error', 's4:2': 'error', 's4:3': 'error' },
    );
    const seen = await view(store, job);
    expect(says(line(seen, 'products'))).toEqual(['3', '2', '−1', 'Revisar']);
    expect(line(seen, 'customers')).toMatchObject({ status: 'no_data', origin_text: 'Sin dato', vendix_text: '2' });
    expect(line(seen, 'inventory_units')).toMatchObject({ origin_text: '5', missing_rows: 1 });
    expect(line(seen, 'inventory_value').notes).toContain('1 fila trae una cifra que no se pudo leer.');
    expect(line(seen, 'wallets')).toMatchObject({ origin_text: '$2.000', vendix_text: '$0', missing_rows: 2 });
    expect(line(seen, 'layaway')).toMatchObject({ origin_text: '$800', missing_rows: 2 });
    expect(line(seen, 'layaway').headline).toMatch(/^Faltan 2 planes separe por \$800/);
  });

  it('una camiseta con tres tallas es un producto: está si entró alguna de sus filas, y se dice una vez si no entró ninguna', async () => {
    const store = await createStore();
    const rows = ['S', 'M', 'L', 'S', 'M'].map((variant_size, i) => ({ name: i < 3 ? 'Camiseta' : 'Buzo', variant_size }));
    const sha = 'e'.repeat(64);
    const first = await settle(store, [{ target: 'products', movement: 'create', rows, groups: ['a', 'a', 'a', 'b', 'b'] }], { 's1:1': 'error', 's1:2': 'applied', 's1:3': 'applied', 's1:4': 'error', 's1:5': 'error' }, { sha });
    const products = line(await view(store, first), 'products');
    expect(says(products)).toEqual(['2', '1', '−1', 'Revisar']);
    expect(products).toMatchObject({ missing_rows: 1, headline: expect.stringMatching(/^Falta 1 producto/) });
    expect((await as(store, () => report.rows(first.public_id, { line: 'products' }))).data.map((row) => row.row_number)).toEqual([4]);

    // Loaded again, its first row fails once more and the other one creates it.
    await settle(store, [{ target: 'products', movement: 'create', at: [4, 5], rows: rows.slice(3), groups: ['b', 'b'] }], { 's1:4': 'error', 's1:5': 'applied' }, { sha, retry: true, parent_run_id: first.run_id });
    const again = await as(store, () => report.saveTotal(first.public_id, 'products', '2'));
    expect(says(line(again, 'products'))).toEqual(['2', '2', '0', 'Cuadra']);
  });

  it('QUI-1471 · la cantidad del producto que sus tallas ya reparten no se suma otra vez', async () => {
    const store = await createStore();
    const row = (variant_size: string, stock_quantity: string) => ({ name: 'Camiseta', variant_size, stock_quantity, cost_price: '50' });
    const load = async (rows: Row[]) => view(store, await settle(store, [{ target: 'products', movement: 'create', fields: ['name', 'stock_quantity'], rows, groups: rows.map(() => 'a') }], Object.fromEntries(rows.map((_, i) => [`s1:${i + 1}`, 'applied']))));
    const seen = await load([row('', '10'), row('S', '4'), row('M', '6')]);
    expect(line(seen, 'products').vendix_text).toBe('1');
    expect(figuresOfFile(seen)).toEqual(['10', '$500']);
    // Nobody shares it out: those units are missing, and the report says so.
    expect(figuresOfFile(await load([row('', '10'), row('S', ''), row('M', '')]))[0]).toBe('10');
  });

  it('QUI-1471 · lo que no llegó por otros caminos se nombra: la hoja oculta, lo que se deshizo y el proveedor que se dejó por fuera', async () => {
    const store = await createStore();
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const job = await settle(store, [{ target: 'products', rows: [{ name: 'Café' }] }, { target: 'suppliers', rows: [{ name: 'Uno' }, { name: 'Dos' }], out: [2] }], { 's1:1': 'applied', 's2:1': 'applied' });
    const { id: source_id } = await db().import_sources.findFirstOrThrow({ where: { run_id: job.run_id } });
    await db().import_tables.create({ data: { ...tenant, run_id: job.run_id, source_id, table_key: 'h1', locator: 'Clientes viejos', status: 'unsupported', unsupported_kind: 'hidden_sheet' } });
    await db().import_row_outcomes.create({ data: { ...tenant, run_id: job.run_id, source_id, table_key: 'h1', row_number: 1, outcome: 'out_of_scope' } });
    const people = await settle(store, [{ target: 'customers', rows: [{ first_name: 'Ana' }] }], { 's1:1': 'applied' });
    const { id: migration_id } = await db().import_migrations.create({ data: { ...tenant, created_by: store.user_id } });
    await db().import_runs.updateMany({ where: { id: { in: [job.run_id, people.run_id] } }, data: { migration_id } });
    const before = await view(store, job);
    expect(before.not_loaded).toEqual(['la hoja oculta «Clientes viejos»']);
    expect(before.notices).toContain('Dejaste por fuera en Revisar 1 fila de Proveedores: no está en Vendix.');

    await db().import_runs.updateMany({ where: { id: people.run_id }, data: { status: 'reverted' } });
    const after = await view(store, job);
    expect(after.not_loaded).toEqual(['la hoja oculta «Clientes viejos»', 'Clientes']);
    expect(after.subtitle).toContain('Ya no está en Vendix, porque se deshizo: Clientes.');
  });

  it('un catálogo sin costos no dice que el sistema anterior tenía $0', async () => {
    const store = await createStore();
    const rows = [{ name: 'A', stock_quantity: '3' }, { name: 'B', stock_quantity: '2' }, { name: 'C', stock_quantity: '' }];
    const seen = await view(store, await settle(store, [{ target: 'products', movement: 'create', fields: ['name', 'stock_quantity'], rows }], { 's1:1': 'applied', 's1:2': 'error', 's1:3': 'applied' }));
    expect(line(seen, 'inventory_units')).toMatchObject({ origin_text: '5', missing_rows: 1 });
    expect(line(seen, 'inventory_value')).toMatchObject({ origin: null, origin_text: 'Sin dato', difference: null, status: 'no_data', missing_rows: 0 });
    expect(line(seen, 'inventory_value').notes).toContain('El archivo no trae el costo de 2 filas.');
  });

  it('si el informe falla, la carga termina igual y el informe dice que no tiene totales', async () => {
    const store = await createStore();
    const job = await createRun(store, [portfolio(store, { bad: [], rows: [bill(store, 'FV-1', '100')] })]);
    // Something nobody expected in what the analysis kept: Postgres rejects the read of the report.
    await db().$executeRawUnsafe(`UPDATE import_tables SET row_ledger = row_ledger || '{"retry": "?"}'::jsonb WHERE run_id = $1`, job.run_id);
    const outcome = await db().$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'completed' WHERE id = $1`, job.run_id);
      await saveReconciliation(tx, { id: job.run_id, store_id: store.store_id });
      // Its own limit of time is only for the report.
      expect(await tx.$queryRawUnsafe(`SELECT current_setting('statement_timeout') AS t`)).toEqual([{ t: '0' }]);
      return 'closed';
    });
    expect(outcome).toBe('closed');
    expect(await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).toMatchObject({ status: 'completed', reconciliation: null });
    expect(await view(store, job)).toMatchObject({ lines: [], status: 'no_data', notices: [expect.stringContaining('no tiene guardados los totales de su carga')] });
  });

  it('si se acaba el tiempo del informe, la carga termina igual', async () => {
    const store = await createStore();
    const job = await createRun(store, [portfolio(store, { bad: [], rows: [bill(store, 'FV-1', '100')] })]);
    await db().$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe(`UPDATE import_runs SET status = 'completed' WHERE id = $1`, job.run_id);
      await saveReconciliation(tx, { id: job.run_id, store_id: store.store_id }, 0);
      expect(await tx.$queryRawUnsafe(`SELECT current_setting('statement_timeout') AS t`)).toEqual([{ t: '0' }]);
    });
    expect(await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).toMatchObject({ status: 'completed', reconciliation: null });
  });

  it('de varias importaciones de 60.000 clientes solo lee los que se repiten, y la página siguiente no los busca de nuevo', async () => {
    const store = await createStore();
    const rows = 60_000;
    const jobs: ImportApplyJobData[] = [];
    /** Three files with ten customers in common, and the last one of them brings the one that failed. */
    for (const n of [0, 1, 2]) {
      const job = await settle(store, [{ target: 'customers', movement: 'create', rows: [{ full_name: `Solo ${n}` }] }], { 's1:1': 'applied' }, { sha: `${n}c`.padEnd(64, '0') });
      const { source_id } = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
      await db().$executeRawUnsafe(
        `INSERT INTO import_row_outcomes (run_id, store_id, organization_id, source_id, table_key, row_number, outcome, record, figures)
         SELECT $1, $2, $3, $4, 's1', n, CASE WHEN n = 2 AND $5::int = 0 THEN 'error' ELSE 'created' END,
           jsonb_build_object('own', jsonb_build_object('k', jsonb_build_array(CASE WHEN n <= 11 THEN 'x' ELSE $5::int || 'k' END || n)), 'said', jsonb_build_object('customers', '1')),
           CASE WHEN n = 2 AND $5::int = 0 THEN jsonb_build_object('customers', '1') END
         FROM generate_series(2, $6::int) n`,
        job.run_id, store.store_id, store.organization_id, source_id, n, rows,
      );
      jobs.push(job);
    }
    const [first, ...others] = jobs;
    const tables: RecordTable[] = await Promise.all(jobs.map(async ({ run_id }) => {
      const { source_id, table_key, target_key } = await db().import_tables.findFirstOrThrow({ where: { run_id } });
      return { run_id, source_id, table_key, target_key, file: String(run_id), part: String(run_id) };
    }));
    const from = Date.now();
    const found = await sharedRecords(db(), store.store_id, tables, 1_000);
    console.info(`180.000 filas: buscar las repetidas ${Date.now() - from} ms`);
    expect(found.rows).toHaveLength(30);
    expect(found.alone).toHaveLength(3);
    expect(await sharedRecords(db(), store.store_id, tables, 29)).toMatchObject({ rows: [], over: [0, 1, 2] });
    // The parts Vendix shared a book out in are never one against the other.
    expect((await sharedRecords(db(), store.store_id, tables.map((table) => ({ ...table, file: 'whole' })), 1_000)).rows).toEqual([]);

    // What the other cases left expires by the clock: only what this one reads is counted.
    (report as any).repeats.entries.clear();
    const seen = await as(store, () => report.group(first.public_id, others.map((job) => job.public_id)));
    expect(line(seen, 'customers')).toMatchObject({ missing_rows: 0 });
    const read = jest.spyOn((report as any).repeats, 'get');
    const known = await (report as any).repeats.entries.size;
    expect((await as(store, () => report.rows(first.public_id, { line: 'customers', page: 2 }))).total).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect((report as any).repeats.entries.size).toBe(known);
    read.mockRestore();
    expect(Date.now() - from).toBeLessThan(40_000);
  });

  it('una cartera de 20.000 filas se guarda y se lee sin comparar cada fila con todas las demás', async () => {
    const store = await createStore();
    const sha = 'd'.repeat(64);
    const rows = 20_000;
    /** Half of the rows fail; nothing tells Postgres how many there are, as when a real load ends. */
    const large = async (values: RunValues = {}): Promise<{ job: ImportApplyJobData; ms: number }> => {
      const job = await createRun(store, [portfolio(store, { rows: [], bad: [] })], { sha, ...values });
      const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
      await db().import_tables.updateMany({ where: { id: table.id }, data: { row_ledger: { ...(values.retry ? { retry: true } : {}), received: rows, first_row: 1, last_row: rows, discarded: [] } } });
      await db().$executeRawUnsafe(
        `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status, data)
         SELECT $1, $2, $3, $4, n::text, n, 'create', CASE WHEN n % 2 = 0 THEN 'error' ELSE 'applied' END, jsonb_build_object('document_number', 'FV-' || n, 'balance', '10.01') FROM generate_series(1, $5::int) n`,
        job.run_id, store.store_id, store.organization_id, table.id, rows,
      );
      await db().$executeRawUnsafe(
        `INSERT INTO import_row_outcomes (run_id, store_id, organization_id, source_id, table_key, row_number, outcome)
         SELECT $1, $2, $3, $4, 's1', n, 'created' FROM generate_series(1, $5::int, 2) n`,
        job.run_id, store.store_id, store.organization_id, table.source_id, rows,
      );
      const from = Date.now();
      await db().$transaction((tx: any) => settleRowOutcomes(tx, { id: job.run_id, store_id: store.store_id }), { timeout: 60_000 });
      const ms = Date.now() - from;
      await db().import_runs.updateMany({ where: { id: job.run_id }, data: { status: 'completed' } });
      return { job, ms };
    };
    const first = await large();
    const again = await large({ parent_run_id: first.job.run_id, retry: true });
    const from = Date.now();
    const seen = await view(store, again.job);
    const page = await as(store, () => report.rows(again.job.public_id, { line: 'receivables' }));
    const read = Date.now() - from;
    console.info(`20.000 filas: guardar ${first.ms} y ${again.ms} ms, leer ${read} ms`);
    expect(line(seen, 'receivables')).toMatchObject({ missing_rows: 10_000, vendix: '0' });
    expect(page.total).toBe(10_000);
    expect(Math.max(first.ms, again.ms, read)).toBeLessThan(15_000);

    // The same rows as suppliers, which have no line: what failed is looked for apart.
    await db().import_tables.updateMany({ where: { run_id: { in: [first.job.run_id, again.job.run_id] } }, data: { target_key: 'suppliers' } });
    const since = Date.now();
    expect((await view(store, again.job)).notices.join(' ')).toContain('Proveedores que no se cargaron');
    expect(Date.now() - since).toBeLessThan(15_000);
  });

  it('un catálogo de 20.000 filas con variantes y existencias se guarda dentro del mismo tope', async () => {
    const store = await createStore();
    const rows = 20_000;
    const job = await createRun(store, [{ target: 'products', movement: 'create', fields: ['name', 'stock_quantity', 'cost_price'], at: [1, rows], rows: [] }]);
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
    // Four sizes each; of one product in four no size loads.
    await db().$executeRawUnsafe(
      `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, group_key, action, status, data)
       SELECT $1, $2, $3, $4, n::text, n, 'p' || ((n - 1) / 4), 'create', CASE WHEN ((n - 1) / 4) % 4 = 0 THEN 'error' ELSE 'applied' END,
         jsonb_build_object('name', 'P', 'stock_quantity', '2', 'cost_price', '10.5') FROM generate_series(1, $5::int) n`,
      job.run_id, store.store_id, store.organization_id, table.id, rows,
    );
    await db().$executeRawUnsafe(
      `INSERT INTO import_row_outcomes (run_id, store_id, organization_id, source_id, table_key, row_number, outcome)
       SELECT $1, $2, $3, $4, 's1', n, 'created' FROM generate_series(1, $5::int) n WHERE ((n - 1) / 4) % 4 <> 0`,
      job.run_id, store.store_id, store.organization_id, table.source_id, rows,
    );
    const from = Date.now();
    await db().$transaction((tx: any) => settleRowOutcomes(tx, { id: job.run_id, store_id: store.store_id }), { timeout: 60_000 });
    const ms = Date.now() - from;
    await db().import_runs.updateMany({ where: { id: job.run_id }, data: { status: 'completed' } });
    console.info(`20.000 filas: guardar productos ${ms} ms`);
    const seen = await view(store, job);
    expect(says(line(seen, 'products'))).toEqual(['5.000', '3.750', '−1.250', 'Revisar']);
    expect(line(seen, 'inventory_value')).toMatchObject({ origin_text: '$420.000', missing_rows: 5_000 });
    expect(ms).toBeLessThan(15_000);
  });

  it('M4: filas omitidas por possible_duplicate no cuentan en Vendix y quedan en faltantes (Revisar)', async () => {
    const store = await createStore();
    const job = await createRun(store, [
      { target: 'customers', movement: 'create', rows: [{ name: 'Ana' }, { name: 'Ana Duplicada' }] },
    ]);
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
    await db().import_row_outcomes.createMany({
      data: [
        { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, source_id: table.source_id, table_key: 's1', row_number: 1, outcome: 'created', entity: 'customers', entity_id: 101 },
        { run_id: job.run_id, store_id: store.store_id, organization_id: store.organization_id, source_id: table.source_id, table_key: 's1', row_number: 2, outcome: 'existing', failure_code: 'possible_duplicate' },
      ],
    });
    await db().$transaction((tx: any) => settleRowOutcomes(tx, { id: job.run_id, store_id: store.store_id }));
    await db().import_runs.updateMany({ where: { id: job.run_id }, data: { status: 'completed' } });

    const seen = await view(store, job);
    expect(line(seen, 'customers')).toMatchObject({ origin: '2', vendix: '1', missing_rows: 1, status: 'review' });
    expect(seen.status).toBe('review');
  });

  it('M5: status global no devuelve match si hay línea oculta en review, fallo en proveedores o corrida sin snapshot', async () => {
    const store = await createStore();
    const job = await settle(
      store,
      [
        { target: 'products', movement: 'create', rows: [{ name: 'A' }] },
        { target: 'customers', movement: 'create', rows: [{ name: 'Ana' }, { name: 'Luis' }] },
        { target: 'suppliers', movement: 'create', rows: [{ name: 'Prov' }] },
      ],
      { 's1:1': 'applied', 's2:1': 'applied', 's2:2': 'error', 's3:1': 'applied' },
    );
    await as(store, () => report.saveTotal(job.public_id, 'products', '1'));
    // Without customers:read permission, products matches visibly, but hidden customers is in review.
    const hiddenReview = await view(store, job, {
      permissions: PERMISSIONS.filter((p) => p !== 'store:customers:read'),
    });
    expect(line(hiddenReview, 'products').status).toBe('match');
    expect(hiddenReview.status).toBe('review');

    // Clean products + suppliers with an error row -> status must be review, not match.
    const store2 = await createStore();
    const job2 = await settle(
      store2,
      [
        { target: 'products', movement: 'create', rows: [{ name: 'A' }] },
        { target: 'suppliers', movement: 'create', rows: [{ name: 'Prov Malo' }] },
      ],
      { 's1:1': 'applied', 's2:1': 'error' },
    );
    await as(store2, () => report.saveTotal(job2.public_id, 'products', '1'));
    const supplierErr = await view(store2, job2);
    expect(line(supplierErr, 'products').status).toBe('match');
    expect(supplierErr.status).toBe('review');
    expect(supplierErr.notices.join(' ')).toContain('Proveedores que no se cargaron');

    // «Corregir ahora» of that supplier, loaded: nothing is left to review.
    const { sha256 } = await db().import_sources.findFirstOrThrow({ where: { run_id: job2.run_id } });
    await settle(store2, [{ key: 's2', target: 'suppliers', movement: 'create', rows: [{ name: 'Prov Bueno' }] }], { 's2:1': 'applied' }, { sha: sha256, retry: true, parent_run_id: job2.run_id });
    const fixed = await view(store2, job2);
    expect(fixed.status).toBe('match');
    expect(fixed.notices.join(' ')).not.toContain('que no se cargaron');
  });

  it.each([
    ['suppliers', 'Proveedores', { name: 'Lácteos del Valle', tax_id: '900123456-7' }, { name: 'LACTEOS VALLE SAS', tax_id: '900.123.456' }, { name: 'Lácteos del Valle', tax_id: '800555666' }],
    ['employees', 'Empleados', { full_name: 'Ana Pérez Gómez', document_number: '52987601' }, { first_name: 'Ana', last_name: 'Pérez', document_number: '52.987.601' }, { full_name: 'Ana Pérez Gómez', document_number: '1018222333' }],
  ])('QUI-1471 · %s: el que falló y se cargó corregido con otro archivo deja de pedir «Revisar»', async (target, label, failed, corrected, another) => {
    const store = await createStore();
    const people = (rows: Row[]): Sheet[] => [{ target: 'products', movement: 'create', rows: [{ name: 'A' }] }, { target, movement: 'create', rows }];
    const first = await settle(store, people([failed]), { 's1:1': 'applied', 's2:1': 'error' });
    const pending = `${label} que no se cargaron`;
    expect((await view(store, first)).notices.join(' ')).toContain(pending);

    // Another one with the same name and another document: the first one is still missing.
    const other = await settle(store, [{ target, movement: 'create', rows: [another] }], { 's1:1': 'applied' });
    expect((await as(store, () => report.group(first.public_id, [other.public_id]))).notices.join(' ')).toContain(pending);

    const fixed = await settle(store, [{ target, movement: 'create', rows: [corrected] }], { 's1:1': 'applied' });
    const both = await as(store, () => report.group(first.public_id, [fixed.public_id]));
    expect(both.notices.join(' ')).not.toContain('que no se cargaron');

    // What tells them apart is no value of the file, and it goes when the person asks to be erased.
    const document = String(Object.values(failed)[1]);
    const kept = async () => (await db().import_row_outcomes.findMany({ where: { run_id: first.run_id, table_key: 's2' } })).map((row: any) => row.record);
    expect(JSON.stringify(await kept())).not.toContain(document.slice(0, 8));
    await forgetDocument(db(), store.store_id, [document]);
    expect((await kept())[0].own).toEqual({ k: [] });
  });
});
