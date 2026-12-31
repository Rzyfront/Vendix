/* eslint-disable @typescript-eslint/no-explicit-any */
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
import { JournalEntriesImportTargetsRegistrar } from '../../adapters/accounting/journal-entries-import-targets.registrar';
import { OpeningBalancesImportTargetsRegistrar } from '../../adapters/accounting/opening-balances.import-target';
import { OpeningPortfolioImportTargetsRegistrar } from '../../adapters/accounting/payables-opening.import-target';
import { InventoryAdjustmentsImportTargetsRegistrar } from '../../adapters/inventory-adjustments-import-targets.registrar';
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
import type { ReconciliationLineView, ReconciliationView } from './reconciliation.types';

/**
 * u6-13 · informe de cuadre (odd/tasks/importador-universal.md §18.2, S26b).
 *
 * Como dueño que cambió de sistema, quiero ver los totales de mi sistema
 * anterior al lado de los de Vendix, para saber qué falta y por qué.
 *
 * Pasos en pantalla: Importar → subir la cartera → «Importar» → Listo →
 * «Ver el cuadre» → escribir $12.400.000 en «Por cobrar» → −$50.000, con la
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
  key?: string;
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
          ...tenant, run_id: run.id, table_id: table.id, row_ref: `${source.id}:${key}:${at[i]}`, row_number: at[i], action: 'create', data: data as Prisma.InputJsonValue,
          ...(sheet.bad?.includes(at[i])
            ? { status: 'error', errors: [{ field: 'party_tax_id', code: 'party_required', message: 'No trae cliente', severity: 'error' }] }
            : { status: 'valid' }),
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
  async function settle(store: SpecStore, sheets: Sheet[], done: Record<string, string>): Promise<ImportApplyJobData> {
    const job = await createRun(store, sheets);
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
        ImportRunAccessService, ReconciliationService,
        { provide: EventEmitter2, useValue: { emit: () => true, emitAsync: async () => [] } },
        { provide: SessionsService, useValue: { assertSessionForSales: async () => undefined } },
        { provide: MovementsService, useValue: { recordModuleCashMovement: async () => undefined } },
        { provide: CACHE_MANAGER, useValue: { get: async () => undefined, set: async () => undefined } },
      ],
    })
      .useMocker(() => ({}))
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
    await as(store, () => report.saveTotal(two.public_id, 'receivables', '13000000'));
    const offered = await as(store, () => report.imports(one.public_id));
    expect(offered.map((c) => [c.public_id, c.included])).toEqual([[two.public_id, false]]);

    const both = await as(store, () => report.group(one.public_id, [two.public_id]));
    expect(says(line(both, 'receivables'))).toEqual(['$13.000.000', '$12.950.000', '−$50.000', 'Revisar']);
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
    expect(line(alone, 'receivables').vendix_text).toBe('$12.350.000');

    const foreign = await createStore();
    const theirs = await load(foreign, [portfolio(foreign)]);
    const code = (fn: () => Promise<unknown>) => as(store, fn).then(() => null, (error) => error.errorCode ?? error.getResponse?.().error_code);
    const missing = ErrorCodes.IMPORT_RUN_NOT_FOUND.code;
    expect(await code(() => report.group(one.public_id, [theirs.public_id]))).toBe(missing);
    expect(await code(() => report.view(theirs.public_id))).toBe(missing);
    expect(await db().import_runs.count({ where: { id: theirs.run_id, migration_id: null } })).toBe(1);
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
    expect(line(count, 'inventory_value')).toMatchObject({ vendix: '90' });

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
    expect(line(seen, 'customers')).toMatchObject({ status: 'match', origin_text: '2', vendix_text: '2' });
    expect(line(seen, 'inventory_units')).toMatchObject({ origin_text: '5', missing_rows: 1 });
    expect(line(seen, 'inventory_value').notes).toContain('1 fila trae una cifra que no se pudo leer.');
    expect(line(seen, 'wallets')).toMatchObject({ origin_text: '$2.000', vendix_text: '$0', missing_rows: 2 });
    expect(line(seen, 'layaway')).toMatchObject({ origin_text: '$800', missing_rows: 2 });
    expect(line(seen, 'layaway').headline).toMatch(/^Faltan 2 planes separe por \$800/);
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
  });
});
