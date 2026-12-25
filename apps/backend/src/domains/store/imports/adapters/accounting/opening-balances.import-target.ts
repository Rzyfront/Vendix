import { ConflictException, HttpException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { DEFAULT_STORE_TIMEZONE, localDateString } from '../../../../../common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ErrorCodes } from '../../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../../common/errors/vendix-http.exception';
import { FiscalProcessReadinessService } from '../../../../../common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { decideMappingAccount } from '../../../accounting/account-mappings/account-mapping-resolver';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import {
  presentedDeclarationLabel,
  PRESENTED_DECLARATION_STATUSES,
} from '../../../accounting/journal-entries/journal-entry-flow.service';
import {
  JournalEntriesService,
  OPENING_SOURCE_TYPE,
  findExistingOpenings,
  isEntryNumberConflict,
  openingLockKey,
} from '../../../accounting/journal-entries/journal-entries.service';
import { splitStoredTaxId } from '../../../accounting/third-parties/third-party-search';
import { ImportEntryReversalAdapter, withEntryReversalRetry } from '../../accounting/import-entry-reversal.adapter';
import { PrismaImportApplyPermissions } from '../../apply/import-apply.providers';
import { ImportTableError, type ImportApplyHandlerHooks, type ImportApplyPageCtx, type ImportApplyRowResult } from '../../apply/import-apply.types';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql, type ImportScopedSql } from '../../common/import-tenant-sql';
import type {
  ApplyCtx,
  ImportJobSnapshot,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
  RowGroup,
} from '../../contracts/import-target-handler.types';
import { IMPORT_ENABLED_SCOPE, importUndoWindowOpen } from '../../contracts/import-decisions';
import {
  IMPORT_TARGET_PERMISSIONS,
  IMPORT_UNDOABLE_STATUSES,
  type ImportReplacedBy,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type ImportTableNotice,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { parseDateCell } from '../../normalize/value-parsers';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportRevertService, importRevertCanSeeRun } from '../../revert/import-revert.service';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import { ImportRunTransitionHooks, type ImportRunMove } from '../../runs/import-run-hooks';
import { STAGING_IGNORED_TABLE_STATUSES, type ImportValidationPass } from '../../staging/staging.types';
import {
  CHART_DECISION_VALUES,
  ChartOfAccountsImportTarget,
  chosenValue,
  type ComingAccount,
} from './chart-of-accounts.import-target';
import {
  OPENING_BALANCES_IMPORT_FIELDS,
  OPENING_DECISION_KINDS,
  OPENING_SIDE_ISSUE,
  OPENING_VALUES,
  decideOpeningCutoff,
  formatDay,
  isIsoDay,
  monthPeriodOf,
  planOpeningBalance,
  type OpeningAccount,
  type OpeningCard,
  type OpeningCutoff,
  type OpeningFound,
  type OpeningLine,
  type OpeningPlan,
} from './opening-balances.plan';

/**
 * Opening balances of the universal importer
 * (odd/tasks/importador-universal.md §6.1, §6.3, §6.6; unit u3-10).
 *
 * Como contador que arranca en Vendix, quiero subir el balance de mi sistema
 * anterior para que mis estados financieros empiecen con los saldos reales; y
 * si me equivoco, reemplazarlo o deshacerlo.
 *
 * - One entry per table, through the single writer
 *   (`JournalEntriesService.importEntries`): posted, `adjustment`,
 *   `source_type = 'import_opening'`, `source_id` = the run. Its number is
 *   provisional until {@link finishTable}, the last step of the transaction.
 * - The rules (formats, totals, balance, cards) are pure and live in
 *   `opening-balances.plan.ts`: the preview and the load decide with them, and
 *   the load decides again from the database under `je-opening:<entity>`.
 * - {@link prepareTable}: the fiscal period the person accepted, committed
 *   before the table through `FiscalPeriodsService.create`; it stays even if
 *   the load fails or is undone (the card says so).
 * - «Reemplazar»: `ImportRevertService.revertItemsInTx` inside the same
 *   transaction, before writing. Blocked = nothing is written.
 * - The undo reverses the entry with `ImportEntryReversalAdapter`.
 * - Accounts: the balancing one only through `AccountMappingService`; never a
 *   fixed code nor the suspense account.
 */

type Db = Prisma.TransactionClient;
type Decisions = Partial<Record<string, string>>;

const OPENING_EQUITY_KEY = 'opening_balance.equity';
const NUMBER_RETRIES = 3;
const numberConflict = () =>
  new ImportTableError('IMPORT_TABLE_NUMBER_CONFLICT', 'Otra operación numeró asientos a la vez; vuelve a intentar', { retries: NUMBER_RETRIES });

/** `IMP-<run>-`: the number an entry of a run has until its table ends (§6.1). */
export const provisionalPrefix = (run_public_id: string): string => `IMP-${run_public_id}-`;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const isoDay = (date: Date): string => date.toISOString().slice(0, 10);
const query = <T>(db: Pick<Db, '$queryRaw'>, sql: ImportScopedSql): Promise<T[]> => importScopedQueryRaw<T[]>(db, sql);

/** Message of a refusal of a writer, as the person reads it. */
function refusal(error: unknown): ImportTableError | null {
  if (!(error instanceof HttpException) || error.getStatus() >= 500) return null;
  const said = record(error.getResponse()).message;
  const code = error instanceof VendixHttpException ? error.errorCode : 'IMPORT_ROW_INVALID';
  return new ImportTableError(code, typeof said === 'string' ? said : error.message, { http_status: error.getStatus() });
}

/** The date of the document: written by the person, else read from it. */
export function openingHeaderDate(stored: unknown): { assigned: string | null; detected: string | null } {
  const header = record(stored);
  const pairs = (Array.isArray(stored) ? stored : Array.isArray(header.detected) ? header.detected : Array.isArray(header.fields) ? header.fields : []).map(record);
  const read = (value: unknown): string | null => {
    const day = typeof value === 'string' ? parseDateCell(value.trim(), 'dmy', false) : null;
    return isIsoDay(day) ? day : null;
  };
  const choice = record(record(header.assigned).date);
  const linked = typeof choice.header_key === 'string' ? pairs.find((p) => p.key === choice.header_key)?.value : undefined;
  return {
    assigned: read(choice.value ?? linked),
    detected: read(pairs.find((p) => p.key === 'date')?.value),
  };
}

interface TableInfo {
  run_id: number;
  document_header: unknown;
  /** Another table of the run, before this one, brings an opening balance. */
  repeated: boolean;
  /** Included chart tables of the run. */
  chart_tables: string[];
  puc_seed: string | null;
  targets: Set<string>;
}

interface Tenant {
  organization_id: number;
  store_id: number;
}

interface Evaluation {
  plan: OpeningPlan;
  cutoff: OpeningCutoff;
  openings: OpeningFound[];
}

type Granted = readonly string[] | 'all';
/** Who previews (the request) or loads (what the runner read again). */
interface Person {
  user_id: number;
  granted: Granted;
}
type ComingChartReader = Pick<ChartOfAccountsImportTarget, 'comingChart'>;

/** The permission `POST /store/accounting/fiscal-periods` asks for. */
const CREATE_PERIOD = 'store:accounting:fiscal_periods:create';
const mayCreatePeriod = (granted: Granted): boolean => granted === 'all' || granted.includes(CREATE_PERIOD);

const pickAccount = ({ code, name, account_type, nature, parent_code, is_active, accepts_entries }: ComingAccount) =>
  ({ code, name, account_type, nature, parent_code, is_active, accepts_entries });

export class OpeningBalancesImportTarget implements ImportTargetHandler, ImportApplyHandlerHooks {
  private readonly logger = new Logger(OpeningBalancesImportTarget.name);
  /** Moves of the runs a load replaced, told once it commits. */
  private readonly replaced = new Map<string, { move: ImportRunMove; revert_public_id: string }>();

  readonly key = 'opening_balances' as const;
  readonly movements: readonly MovementKind[] = ['opening_balance'];
  readonly fields = OPENING_BALANCES_IMPORT_FIELDS;
  readonly relations: readonly RelationSpec[] = [];
  readonly dependsOn = ['chart_of_accounts'] as const;
  /** An account may repeat, once per third party. */
  readonly matchKeys = [] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.opening_balances.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.opening_balances.revert as readonly string[];
  readonly atomicity = 'table' as const;
  readonly undo = 'exact' as const;
  readonly decisionKinds = OPENING_DECISION_KINDS;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly entries: Pick<JournalEntriesService, 'importEntries' | 'renumberProvisionalEntries'>,
    private readonly periods: Pick<FiscalPeriodsService, 'create' | 'findOpenPeriodForDate'>,
    private readonly fiscalScope: Pick<FiscalScopeService, 'findFiscalAccountingEntityId' | 'resolveAccountingEntityForFiscal'>,
    private readonly mappings: Pick<AccountMappingService, 'configuredMapping' | 'decideManyInPlan'>,
    private readonly readiness: Pick<FiscalProcessReadinessService, 'isProcessReady'>,
    private readonly reverts: Pick<ImportRevertService, 'revertItemsInTx'>,
    private readonly hooks?: Pick<ImportRunTransitionHooks, 'afterMove'>,
    /** The chart target, once every module registered the one it has. */
    private readonly chart: () => ComingChartReader | null = () => null,
    private readonly reversal: ImportEntryReversalAdapter = new ImportEntryReversalAdapter(),
  ) {}

  /** D13: accounting is always high impact. */
  impact(): 'high' {
    return 'high';
  }

  /** «Datos del documento» gives the cut-off date: changing it decides the table again. */
  headerCoveredFields(): readonly string[] {
    return ['cutoff_date'];
  }

  // ── Reads (every one with its tenant) ──────────────────────────────────────

  private async tableInfo(db: Db, tenant: Tenant, table_id: string): Promise<TableInfo> {
    const store = { store_id: tenant.store_id };
    const [me] = await query<{ run_id: number; document_header: unknown }>(
      db,
      importScopedSql`SELECT t."run_id", t."document_header" FROM "import_tables" t
        WHERE t."id" = ${BigInt(table_id)} AND ${tenantSql(store, 't')}`,
    );
    if (!me) throw new Error(`import table ${table_id} is not of store ${tenant.store_id}`);
    const run_id = Number(me.run_id);
    const others = await query<{ id: string; target_key: string }>(
      db,
      importScopedSql`SELECT t."id"::text AS id, t."target_key" FROM "import_tables" t
        WHERE t."run_id" = ${run_id} AND ${tenantSql(store, 't')} AND t."id" <> ${BigInt(table_id)}
          AND t."target_key" IS NOT NULL AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[])
          AND (t."decided_by" -> 'replaced_by') IS NULL
        ORDER BY t."id"`,
    );
    const chart_tables = others.filter((t) => t.target_key === 'chart_of_accounts').map((t) => t.id);
    const [seed] = await query<{ chosen: unknown }>(
      db,
      importScopedSql`SELECT d."chosen" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND ${tenantSql(store, 'd')} AND d."kind" = 'puc_seed' AND d."status" = 'resolved'
        ORDER BY d."id" DESC LIMIT 1`,
    );
    return {
      run_id,
      document_header: me.document_header,
      repeated: others.some((t) => t.target_key === this.key && BigInt(t.id) < BigInt(table_id)),
      chart_tables,
      puc_seed: seed ? chosenValue(seed.chosen) : null,
      targets: new Set(others.map((t) => t.target_key)),
    };
  }

  private async tableRows(db: Db, store_id: number, table_id: string): Promise<ImportStagingRow[]> {
    const found = await query<{ id: bigint; row_number: number; data: Record<string, unknown> | null; status: string; row_ref: string }>(
      db,
      importScopedSql`SELECT s."id", s."row_number", s."data", s."status", s."row_ref" FROM "import_staging_rows" s
        WHERE s."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 's')}
          AND s."excluded" = false AND s."status" <> 'excluded'
        ORDER BY s."row_number", s."id"`,
    );
    return found.map((r) => ({
      id: Number(r.id),
      table_id,
      row_ref: r.row_ref,
      row_number: r.row_number,
      data: r.data ?? {},
      action: 'create',
      status: r.status as ImportStagingRow['status'],
      issues: [],
    }));
  }

  private async planAccounts(db: Db, organization_id: number, entity_id: number | null): Promise<Map<string, OpeningAccount>> {
    const out = new Map<string, OpeningAccount>();
    if (entity_id === null) return out;
    const accounts = await db.chart_of_accounts.findMany({
      where: { organization_id, accounting_entity_id: entity_id },
      select: {
        id: true, code: true, name: true, account_type: true, nature: true, accepts_entries: true, is_active: true,
        parent: { select: { code: true } },
      },
    });
    const banks = new Set(
      (await db.bank_accounts.findMany({
        where: { organization_id, chart_account_id: { not: null } },
        select: { chart_account_id: true },
      })).map((b) => b.chart_account_id),
    );
    for (const a of accounts) {
      out.set(a.code, {
        id: a.id,
        code: a.code,
        name: a.name,
        account_type: a.account_type,
        nature: a.nature,
        accepts_entries: a.accepts_entries,
        is_active: a.is_active,
        parent_code: a.parent?.code ?? null,
        bank_linked: banks.has(a.id),
      });
    }
    return out;
  }

  /**
   * Preview only: the plan as the chart sheets of this import will leave it.
   * The chart target decides it with the rules of its own load: what it
   * creates, what it brings back (§6.7 «PUC → deshacer → reimportar») and the
   * accounts that become groups. A row its cards leave out changes nothing.
   */
  private async addComingAccounts(db: Db, tenant: Tenant, entity_id: number | null, info: TableInfo, accounts: Map<string, OpeningAccount>): Promise<void> {
    const chart = info.chart_tables.length > 0 ? this.chart() : null;
    if (!chart) return;
    const sheets = await chart.comingChart(db, { ...tenant, accounting_entity_id: entity_id }, info.run_id, info.chart_tables, info.puc_seed);
    // The seed goes first, before the sheets of the file.
    const seed = sheets.length - info.chart_tables.length;
    const added = new Map<string, number>();
    for (const [sheet, { creates, changes }] of sheets.entries()) {
      for (const account of creates) {
        if (accounts.has(account.code)) continue;
        added.set(account.code, sheet);
        accounts.set(account.code, { id: null, ...pickAccount(account) });
      }
      for (const { code, set } of changes) {
        const account = accounts.get(code);
        if (account) accounts.set(code, { ...account, ...set });
      }
    }
    // Another sheet may bring the subaccounts of an account this import creates.
    for (const { code, is_active } of [...accounts.values()]) {
      const own = added.get(code);
      if (!is_active || own === undefined) continue;
      for (let n = 1; n < code.length; n += 1) {
        const above = accounts.get(code.slice(0, n));
        const from = above && added.get(above.code);
        if (above && from !== undefined && from >= seed && from !== own) above.accepts_entries = false;
      }
    }
  }

  private async cutoffOf(
    db: Db,
    organization_id: number,
    entity_id: number | null,
    header: unknown,
    chosen: string | null,
    may_create: boolean,
  ): Promise<OpeningCutoff> {
    const { assigned, detected } = openingHeaderDate(header);
    const today = localDateString(new Date(), DEFAULT_STORE_TIMEZONE);
    if (entity_id === null) {
      return decideOpeningCutoff({ assigned, detected, chosen, today, may_create, periods: [], locked_years: new Set(), declarations: [] });
    }
    const where = { organization_id, accounting_entity_id: entity_id };
    const [periods, closes, declarations] = [
      await db.fiscal_periods.findMany({ where, select: { id: true, name: true, status: true, start_date: true, end_date: true }, orderBy: { start_date: 'asc' } }),
      await db.fiscal_close_sessions.findMany({ where: { accounting_entity_id: entity_id, close_type: 'annual', status: 'closed' }, select: { period_year: true } }),
      await db.tax_declaration_drafts.findMany({
        where: { ...where, status: { in: [...PRESENTED_DECLARATION_STATUSES] } },
        select: { declaration_type: true, period_start: true, period_end: true },
      }),
    ];
    return decideOpeningCutoff({
      assigned,
      detected,
      chosen,
      today,
      may_create,
      periods: periods.map((p) => ({ id: p.id, name: p.name, status: p.status, start: isoDay(p.start_date), end: isoDay(p.end_date) })),
      locked_years: new Set(closes.map((c) => c.period_year)),
      declarations: declarations.map((d) => ({ start: isoDay(d.period_start), end: isoDay(d.period_end), label: presentedDeclarationLabel(d) })),
    });
  }

  /** The balancing account of the store's plan, or `null` when the key does not reach a postable leaf. */
  private async equityOf(tenant: Tenant, entity_id: number | null, accounts: ReadonlyMap<string, OpeningAccount>) {
    const configured = await this.mappings.configuredMapping(tenant.organization_id, OPENING_EQUITY_KEY, tenant.store_id);
    if (!configured) return { account: null, configured_code: null };
    const item = { mapping_key: OPENING_EQUITY_KEY, code: configured.account_code, origin: configured.origin };
    const { decisions } = await this.mappings.decideManyInPlan(tenant.organization_id, entity_id, [item]);
    let found: { code: string; name: string } | null = decisions[0]?.account ?? null;
    if (!found) {
      const coming = accounts.get(item.code);
      if (coming && coming.id === null) found = decideMappingAccount({ ...item, account: coming }).account ?? null;
    }
    // The chart of this import may give it subaccounts.
    if (found && accounts.get(found.code)?.accepts_entries === false) found = null;
    return { account: found ? { code: found.code, name: found.name } : null, configured_code: item.code };
  }

  /**
   * Who previews. An analysis the system resumes by itself (the AI came back)
   * carries the author without permissions: they are read as the load does.
   */
  private async personOf(store_id: number): Promise<Person> {
    const context = RequestContextService.getContext();
    const user_id = Number(context?.user_id);
    if (context?.is_super_admin) return { user_id, granted: 'all' };
    if (context?.permissions?.length || !Number.isInteger(user_id)) return { user_id, granted: context?.permissions ?? [] };
    return { user_id, granted: await new PrismaImportApplyPermissions(this.prisma).current({ user_id, store_id } as ImportJobSnapshot) };
  }

  /** Undoing the other import needs its own permissions (§6.3). */
  private mayReplace(granted: Granted): boolean {
    return granted === 'all' || [...this.revertPermission, 'store:imports:revert'].every((permission) => granted.includes(permission));
  }

  /**
   * Live openings of the entity; whether this person may replace the one of
   * another import. The load asks for the permission when it replaces, to
   * answer 403 instead of asking again.
   */
  private async openingsOf(db: Db, tenant: Tenant, entity_id: number | null, person: Person, loading: boolean): Promise<OpeningFound[]> {
    if (entity_id === null) return [];
    const found = await findExistingOpenings(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id });
    const allowed = IMPORT_ENABLED_SCOPE.undo && (loading || this.mayReplace(person.granted));
    const out: OpeningFound[] = [];
    for (const opening of found) {
      if (opening.kind !== 'import' || opening.source_id === null) {
        out.push(opening);
        continue;
      }
      const run = await db.import_runs.findFirst({
        where: { id: opening.source_id, store_id: tenant.store_id },
        select: { number: true, status: true, undo_until: true, user_id: true },
      });
      out.push({
        ...opening,
        run_number: run?.number ?? null,
        // Whoever cannot see that import cannot undo it either (§11.1).
        replaceable: allowed && !!run && (loading || importRevertCanSeeRun(run, person.user_id, person.granted)) && (IMPORT_UNDOABLE_STATUSES as readonly string[]).includes(run.status) && importUndoWindowOpen(run.undo_until, new Date()),
      });
    }
    return out;
  }

  /**
   * Other posted entries up to the cut-off date. The openings have their own
   * card and the receivables/payables ones never double this entry by
   * themselves (§6.4). The load only counts what was there when it was
   * confirmed: what the same import posts meanwhile is not a surprise.
   */
  private async overlapOf(db: Db, tenant: Tenant, entity_id: number | null, until: string, openings: readonly OpeningFound[], run_id: number, loading: boolean): Promise<number> {
    if (entity_id === null) return 0;
    const [found] = await query<{ n: number }>(
      db,
      importScopedSql`SELECT COUNT(*)::int AS n FROM "accounting_entries" e
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'e')} AND e."accounting_entity_id" = ${entity_id}
          AND e."status" = 'posted' AND e."entry_date" < (${until}::date + 1)
          AND COALESCE(e."source_type", '') NOT IN ('reversal', 'import_opening_receivable', 'import_opening_payable')
          AND e."id" <> ALL(${openings.map((o) => o.entry_id)}::int[])
          AND (NOT ${loading}::boolean OR e."created_at" <= COALESCE(
            (SELECT r."confirmed_at" AT TIME ZONE 'UTC' FROM "import_runs" r WHERE r."id" = ${run_id} AND r."store_id" = ${tenant.store_id}),
            e."created_at"))`,
    );
    return Number(found?.n ?? 0);
  }

  /** Whether the run or the store has what the notices about other modules look for. */
  private async modulesOf(db: Db, tenant: Tenant, targets: ReadonlySet<string>) {
    const store = { store_id: tenant.store_id };
    const [found] = await query<{ stock: boolean; receivables: boolean; payables: boolean }>(
      db,
      importScopedSql`SELECT
        EXISTS (SELECT 1 FROM "stock_levels" l JOIN "inventory_locations" w ON w."id" = l."location_id"
          WHERE ${tenantSql(store, 'w')} AND l."quantity_on_hand" > 0) AS stock,
        EXISTS (SELECT 1 FROM "accounts_receivable" r WHERE ${tenantSql(store, 'r')} AND r."balance" > 0) AS receivables,
        EXISTS (SELECT 1 FROM "accounts_payable" p WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'p')}
          AND (p."store_id" = ${tenant.store_id} OR p."store_id" IS NULL) AND p."balance" > 0) AS payables`,
    );
    return {
      stock: !!found?.stock || targets.has('inventory_adjustments') || targets.has('org_inventory_adjustments'),
      receivables: !!found?.receivables || targets.has('receivables_opening'),
      payables: !!found?.payables || targets.has('payables_opening'),
    };
  }

  /** What accounting lacks; the preview leaves out what this import brings (§6.1). */
  private async missingOf(tenant: Tenant, cutoff: OpeningCutoff, info: TableInfo, loading: boolean) {
    const { missing } = await this.readiness.isProcessReady('manual_journal_entry', {
      ...tenant,
      date: new Date(`${cutoff.date}T00:00:00Z`),
    });
    const brings_chart = !loading && (info.chart_tables.length > 0 || info.puc_seed === CHART_DECISION_VALUES.puc_seed.seed);
    return missing.filter((m) => {
      if (m.code === 'CHART_OF_ACCOUNTS') return !brings_chart;
      // The date says why by itself: its card, or the error of its period.
      if (m.code === 'FISCAL_PERIOD') return !cutoff.error && (loading || !cutoff.create);
      return true;
    });
  }

  /** The table against the books of the entity. The preview and the load share it. */
  private async evaluate(
    db: Db,
    tenant: Tenant,
    entity_id: number | null,
    table_id: string,
    rows: ImportStagingRow[],
    decisions: Decisions,
    person: Person,
    loading: boolean,
  ): Promise<Evaluation> {
    const info = await this.tableInfo(db, tenant, table_id);
    const accounts = await this.planAccounts(db, tenant.organization_id, entity_id);
    if (!loading) await this.addComingAccounts(db, tenant, entity_id, info, accounts);
    const cutoff = await this.cutoffOf(db, tenant.organization_id, entity_id, info.document_header, decisions.period ?? null, mayCreatePeriod(person.granted));
    const openings = await this.openingsOf(db, tenant, entity_id, person, loading);
    const plan = planOpeningBalance({
      rows,
      accounts,
      decisions,
      cutoff,
      equity: await this.equityOf(tenant, entity_id, accounts),
      openings,
      overlap_count: await this.overlapOf(db, tenant, entity_id, cutoff.date, openings, info.run_id, loading),
      repeated_table: info.repeated,
      accounting_excluded: info.chart_tables.length > 0 && info.puc_seed === CHART_DECISION_VALUES.puc_seed.exclude,
      not_ready: await this.missingOf(tenant, cutoff, info, loading),
      has: await this.modulesOf(db, tenant, info.targets),
    });
    return { plan, cutoff, openings };
  }

  // ── Preview ────────────────────────────────────────────────────────────────

  private async preview(rows: ImportStagingRow[], scope: ImportValidateScope & ImportValidationPass): Promise<OpeningPlan> {
    // The staging validates the table in pages: one evaluation serves them all.
    const known = scope.pass?.get(this.key) as OpeningPlan | undefined;
    if (known && rows.every((r) => known.rows.has(r.id))) return known;
    const tenant = {
      store_id: Number(RequestContextService.getStoreId()),
      organization_id: Number(RequestContextService.getOrganizationId()),
    };
    const db = this.prisma.withoutScope() as unknown as Db;
    const entity_id = await this.fiscalScope.findFiscalAccountingEntityId(tenant);
    // The page carries what was just edited; the rest comes from the staging.
    const own = new Map(rows.map((r) => [r.id, r]));
    const stored = await this.tableRows(db, tenant.store_id, scope.table_id);
    const known_ids = new Set(stored.map((r) => r.id));
    const all = [...stored.map((r) => own.get(r.id) ?? r), ...rows.filter((r) => !known_ids.has(r.id))];
    const { plan } = await this.evaluate(db, tenant, entity_id, scope.table_id, all, (scope.decisions ?? {}) as Decisions, await this.personOf(tenant.store_id), false);
    scope.pass?.set(this.key, plan);
    return plan;
  }

  async validateRows(rows: ImportStagingRow[], scope: ImportValidateScope & ImportValidationPass): Promise<ImportRowValidation[]> {
    const live = rows.filter((r) => r.status !== 'excluded');
    const plan = await this.preview(live, scope);
    return live.map((row) => {
      const outcome = plan.rows.get(row.id) ?? {
        action: 'error' as const,
        issues: [{ code: 'not_evaluated', message: 'No se pudo evaluar la fila.', severity: 'error' }] as ImportRowIssue[],
        account_code: null,
      };
      return {
        row_id: row.id,
        status: outcome.action === 'error' ? 'error' : outcome.issues.some((i) => i.code !== OPENING_SIDE_ISSUE) ? 'warning' : 'valid',
        action: outcome.action,
        existing_id: null,
        // The load decides again from the stored row: the figures stay as the file wrote them.
        data: { ...row.data, ...(outcome.account_code ? { account_code: outcome.account_code } : {}) },
        issues: outcome.issues,
      };
    });
  }

  /** Cards of the whole table (read-only; the staging persists them). */
  async decisionCards(scope: ImportValidateScope & ImportValidationPass): Promise<OpeningCard[]> {
    return (await this.preview([], scope)).cards;
  }

  /** The totals of the entry and the balancing line, before anything is posted (§6.3, D16). */
  async tableNotices(scope: ImportValidateScope & ImportValidationPass): Promise<ImportTableNotice[]> {
    return (await this.preview([], scope)).notices;
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * The period the person accepted, committed before the table (§6.1). It is
   * idempotent; a refusal never stops the import here: {@link applyPage} finds
   * no open period and says it on the rows.
   */
  async prepareTable(
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id' | 'run_id' | 'public_id'>,
    decisions: Decisions,
    granted: Granted = [],
  ): Promise<void> {
    const date = decisions.period;
    if (!isIsoDay(date)) return;
    const left_out = [decisions.opening_exists, decisions.opening_overlap].includes(OPENING_VALUES.skip);
    if (left_out || (await this.periods.findOpenPeriodForDate(new Date(`${date}T00:00:00Z`)))) return;
    // The permission may have been taken away since the person accepted.
    if (!mayCreatePeriod(granted)) return;
    try {
      await this.periods.create(monthPeriodOf(date));
      this.logger.log(`opening import ${snapshot.public_id}: period ${monthPeriodOf(date).name} created`);
    } catch (error) {
      if (!(error instanceof ConflictException) && !refusal(error)) throw error;
      this.logger.warn(`opening import ${snapshot.public_id}: period not created: ${(error as Error).message}`);
    }
  }

  /** One entry: every row of the table goes in the same call. */
  async previewTree(rows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    const live = rows.filter((r) => r.status !== 'excluded' && r.status !== 'error');
    if (live.length === 0) return [];
    return [{ head_row_id: live[0].id, group_key: live[0].row_ref, row_ids: live.map((r) => r.id) }];
  }

  async applyPage(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    try {
      return await this.write(rows, ctx as ImportApplyPageCtx);
    } catch (error) {
      this.replaced.delete(ctx.run_public_id);
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw refusal(error) ?? error;
    }
  }

  private async write(rows: ImportStagingRow[], ctx: ImportApplyPageCtx): Promise<ImportApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    // An earlier attempt that rolled back replaced nothing.
    this.replaced.delete(ctx.run_public_id);
    const person: Person = { user_id: snapshot.user_id, granted: ctx.options.granted ?? [] };
    const tenant = { organization_id: snapshot.organization_id, store_id: snapshot.store_id };
    const decisions = ctx.options.decisions;
    const table_id = String(rows[0].table_id);
    const { id: entity_id } = await this.fiscalScope.resolveAccountingEntityForFiscal({ ...tenant, tx });
    // Two openings of one entity wait for each other from here (§6.1).
    await importScopedExecuteRaw(
      tx,
      importScopedSql`SELECT pg_advisory_xact_lock(hashtext(${openingLockKey(entity_id)}::text)) FROM "accounting_entities"
        WHERE "id" = ${entity_id} AND ${tenantSql({ organization_id: tenant.organization_id })}`,
    );
    const all = await this.tableRows(tx, tenant.store_id, table_id);
    const { plan, cutoff, openings } = await this.evaluate(tx, tenant, entity_id, table_id, all, decisions, person, true);

    const waiting = plan.pending;
    if (waiting?.kind === 'fiscal_not_ready') throw new ImportTableError('IMPORT_FISCAL_NOT_READY', waiting.message);
    if (plan.table_errors.length > 0) throw new ImportTableError('IMPORT_ROW_INVALID', plan.table_errors.join('. '));
    if (cutoff.period_id === null) {
      throw new ImportTableError('IMPORT_ROW_INVALID', `Ningún periodo abierto cubre el ${formatDay(cutoff.date)}: créalo en Contabilidad → Periodos y vuelve a cargar`);
    }
    if (waiting) {
      throw new ImportTableError(waiting.kind === 'opening_exists' ? ErrorCodes.IMPORT_TABLE_OPENING_EXISTS.code : 'decision_required', waiting.message);
    }
    const failed = [...plan.rows].filter(([, o]) => o.action === 'error');
    if (failed.length > 0) {
      const asked = new Set(rows.map((r) => r.id));
      const of = (id: number): ImportRowIssue => plan.rows.get(id)!.issues.find((i) => i.severity === 'error')!;
      const own = failed.filter(([id]) => asked.has(id));
      if (own.length === 0) throw new ImportTableError('IMPORT_ROW_INVALID', of(failed[0][0]).message);
      return own.map(([id]) => ({ row_id: BigInt(id), status: 'error', error: { code: 'IMPORT_ROW_INVALID', field: of(id).field, message: of(id).message } }));
    }
    const written = rows.filter((r) => plan.rows.get(r.id)?.action === 'create');
    const skipped = rows.filter((r) => plan.rows.get(r.id)?.action === 'skip').map((r): ImportApplyRowResult => ({ row_id: BigInt(r.id), status: 'skipped' }));
    if (written.length === 0) return skipped;

    const run = await tx.import_runs.findFirstOrThrow({
      where: { public_id: ctx.run_public_id, store_id: tenant.store_id },
      select: { id: true, public_id: true, number: true },
    });
    const own = openings.find((o) => o.kind === 'import');
    if (own) await this.replace(own, ctx, person, { public_id: run.public_id, number: run.number });

    const parties = await this.partiesOf(tx, tenant, plan.lines);
    const day = formatDay(cutoff.date);
    const [entry] = await this.entries.importEntries(
      [
        {
          reference: `Saldos iniciales al ${day}`,
          entry_date: cutoff.date,
          fiscal_period_id: cutoff.period_id,
          description: `Saldos iniciales al ${day}`,
          lines: plan.lines.map((line) => ({
            account_id: line.account_id as number,
            description: line.description?.slice(0, 500) ?? null,
            debit_amount: line.debit.toNumber(),
            credit_amount: line.credit.toNumber(),
            ...this.partyOf(line, parties),
          })),
        },
      ],
      {
        tx,
        post: true,
        entry_type: 'adjustment',
        source_type: OPENING_SOURCE_TYPE,
        source_id: run.id,
        enforce_opening_uniqueness: true,
        accepted_opening_entry_ids: decisions.opening_exists ? await this.acceptedOpenings(tx, tenant.store_id, run.id, table_id) : [],
        provisional_number_prefix: provisionalPrefix(ctx.run_public_id),
      },
    );
    // One item, the entry; the other rows say they are in it.
    return [
      ...written.map((r, index): ImportApplyRowResult => index > 0
        ? { row_id: BigInt(r.id), status: 'created', items: [] }
        : {
            row_id: BigInt(r.id),
            status: 'created',
            entity_id: entry.entry_id,
            item_action: 'posted',
            effects: [{ kind: 'accounting_entry', ref_table: 'accounting_entries', ref_id: entry.entry_id, amount: plan.debits.toFixed(2) }],
          }),
      ...skipped,
    ];
  }

  /** Entries the card listed when the person answered it: no other one is accepted. */
  private async acceptedOpenings(tx: Db, store_id: number, run_id: number, table_id: string): Promise<number[]> {
    const [card] = await query<{ suggested: unknown }>(
      tx,
      importScopedSql`SELECT d."suggested" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND d."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 'd')}
          AND d."kind" = 'opening_exists' AND d."status" = 'resolved'
        ORDER BY d."id" DESC LIMIT 1`,
    );
    const ids = record(record(card?.suggested).details).entry_ids;
    return Array.isArray(ids) ? ids.map(Number).filter(Number.isInteger) : [];
  }

  /** «Reemplazar»: undoes the opening of the other import in this transaction, or throws. */
  private async replace(opening: OpeningFound, ctx: ImportApplyPageCtx, person: Person, by: ImportReplacedBy): Promise<void> {
    if (!this.mayReplace(person.granted)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, 'No tienes permiso para reemplazar los saldos iniciales de otra importación.');
    }
    const [item] = await query<ImportRunItem & { id: unknown; table_id: unknown; applied_at: unknown }>(
      ctx.tx,
      importScopedSql`SELECT i.* FROM "import_run_items" i
        WHERE i."run_id" = ${opening.source_id} AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'i')}
          AND i."entity" = ${this.key} AND i."action" = 'posted' AND i."entity_id" = ${opening.entry_id}`,
    );
    const blocked = (why: string) =>
      new ImportTableError(ErrorCodes.IMPORT_TABLE_OPENING_EXISTS.code, `No se pueden reemplazar los saldos iniciales de ${opening.entry_number}: ${why}`);
    if (!item) throw blocked('no se encontró la importación que los cargó');
    const result = await this.reverts.revertItemsInTx(
      ctx.tx,
      [{ ...item, id: Number(item.id), table_id: String(item.table_id), applied_at: new Date(item.applied_at as string).toISOString() }],
      'replaced',
      { now: new Date(), user_id: person.user_id, granted: person.granted, replaced_by: by },
    );
    const mark = result.marks.find((m) => m.item_id === Number(item.id));
    if (mark?.status !== 'reverted') throw blocked(REPLACE_BLOCKS[mark?.reason ?? ''] ?? 'ya no se pueden deshacer');
    if (result.move) this.replaced.set(ctx.run_public_id, { move: result.move, revert_public_id: result.revert_public_id });
  }

  /** The final number, last step before the commit (§6.1). */
  async finishTable(ctx: ApplyCtx): Promise<void> {
    const { organization_id, store_id } = ctx.snapshot;
    const { id } = await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id, tx: ctx.tx });
    try {
      await this.entries.renumberProvisionalEntries(ctx.tx, id, provisionalPrefix(ctx.run_public_id));
    } catch (error) {
      this.replaced.delete(ctx.run_public_id);
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw error;
    }
  }

  /**
   * The replaced run moved: its author and the screen find out after the
   * commit. The runner also calls this when a cut load resumes, so what the
   * books do not have (a transaction that rolled back) is never announced.
   */
  async afterCommit(run_public_id: string, snapshot: Pick<ImportJobSnapshot, 'store_id'>): Promise<void> {
    const done = this.replaced.get(run_public_id);
    this.replaced.delete(run_public_id);
    if (!done) return;
    const kept = await (this.prisma.withoutScope() as unknown as Db).import_reverts.findFirst({
      where: { public_id: done.revert_public_id, store_id: snapshot.store_id },
      select: { id: true },
    });
    if (kept) await this.hooks?.afterMove(done.move);
  }

  // ── Third parties: linked, never created ───────────────────────────────────

  /** Number without punctuation nor check digit → the only customer or supplier that has it. */
  private async partiesOf(tx: Db, tenant: Tenant, lines: readonly OpeningLine[]) {
    const wanted = new Set<string>();
    for (const line of lines) {
      const { digits } = splitStoredTaxId(line.third_party_tax_id);
      if (digits) wanted.add(digits);
    }
    const out = new Map<string, { id: number; type: 'customer' | 'supplier' } | null>();
    if (wanted.size === 0) return out;
    const found = await query<{ id: number; type: 'customer' | 'supplier'; tax_id: string }>(
      tx,
      // Stored with or without its check digit: narrowed here, compared below.
      importScopedSql`WITH wanted AS (SELECT unnest(${[...wanted]}::text[]) AS digits)
        SELECT u."id", 'customer' AS type, u."document_number" AS tax_id FROM "users" u
          WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'u')} AND u."document_number" IS NOT NULL
            AND EXISTS (SELECT 1 FROM "store_users" su WHERE su."user_id" = u."id" AND su."store_id" = ${tenant.store_id})
            AND EXISTS (SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r."id" = ur."role_id" WHERE ur."user_id" = u."id" AND r."name" = 'customer')
            AND EXISTS (SELECT 1 FROM wanted w WHERE starts_with(regexp_replace(u."document_number", '\\D', '', 'g'), w.digits))
        UNION ALL
        SELECT s."id", 'supplier', s."tax_id" FROM "suppliers" s
          WHERE ${tenantSql({ organization_id: tenant.organization_id }, 's')} AND s."tax_id" IS NOT NULL
            AND (s."store_id" = ${tenant.store_id} OR s."store_id" IS NULL)
            AND EXISTS (SELECT 1 FROM wanted w WHERE starts_with(regexp_replace(s."tax_id", '\\D', '', 'g'), w.digits))`,
    );
    for (const { id, type, tax_id } of found) {
      const { digits } = splitStoredTaxId(tax_id);
      if (wanted.has(digits)) out.set(digits, out.has(digits) ? null : { id: Number(id), type });
    }
    return out;
  }

  private partyOf(line: OpeningLine, parties: ReadonlyMap<string, { id: number; type: 'customer' | 'supplier' } | null>) {
    const { digits, dv } = splitStoredTaxId(line.third_party_tax_id);
    const party = digits ? parties.get(digits) : null;
    return {
      third_party_tax_id: digits || line.third_party_tax_id,
      third_party_dv: dv,
      third_party_document_type: dv ? 'NIT' : null,
      third_party_name: line.third_party_name,
      ...(party ? { third_party_id: party.id, third_party_type: party.type } : {}),
    };
  }

  // ── Capture ────────────────────────────────────────────────────────────────

  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  async captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const found = await ctx.tx.accounting_entries.findMany({
      where: { id: { in: ids }, organization_id: ctx.snapshot.organization_id },
      select: { id: true, entry_date: true, total_debit: true, total_credit: true },
    });
    return Object.fromEntries(
      found.map((e) => [e.id, { entry_date: isoDay(e.entry_date), total_debit: e.total_debit.toFixed(2), total_credit: e.total_credit.toFixed(2) }]),
    );
  }

  // ── Undo (§6.6) ────────────────────────────────────────────────────────────

  /** Probe of later activity: never writes, never throws (§9.3). */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    try {
      const probe = await PosteriorActivityProbe.open(items, ctx);
      if (!probe) return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
      return mergeLaterActivity(
        probe.outOfRun(items),
        probe.windowExpired(items),
        // Already voided: the undo has nothing to write, and says so.
        (await probe.postedEntries(items)).filter((found) => found.reason !== 'already_reverted'),
      );
    } catch (error) {
      this.logger.warn(`opening import undo ${ctx.revert_public_id}: probe failed: ${(error as Error).message}`);
      return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    }
  }

  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const out: RevertOutcome[] = [];
    for (const item of items) out.push(await this.revertItem(item, ctx));
    return out;
  }

  private async revertItem(item: ImportRunItem, ctx: RevertCtx): Promise<RevertOutcome> {
    if (item.revert_status === 'reverted') return { item_id: item.id, status: 'reverted', reason: 'already_reverted' };
    const store = { store_id: item.store_id };
    const [entry] = await query<{ organization_id: number; accounting_entity_id: number | null; number: number }>(
      ctx.tx,
      importScopedSql`SELECT r."organization_id", e."accounting_entity_id", r."number" FROM "import_runs" r
        JOIN "accounting_entries" e ON e."id" = ${item.entity_id} AND e."organization_id" = r."organization_id"
        WHERE r."id" = ${item.run_id} AND ${tenantSql(store, 'r')}`,
    );
    if (!entry || entry.accounting_entity_id === null) return { item_id: item.id, status: 'not_applicable', reason: 'not_found' };
    // No retry here: a conflict aborts the transaction, and its owner runs it again.
    const done = await withEntryReversalRetry(
      (attempt) =>
        this.reversal.revert(
          {
            entry_id: Number(item.entity_id),
            organization_id: Number(entry.organization_id),
            accounting_entity_id: Number(entry.accounting_entity_id),
            user_id: RequestContextService.getUserId() ?? null,
            run_number: Number(entry.number),
          },
          { ...ctx, attempt },
        ),
      { delays_ms: [] },
    );
    if (done.status === 'not_applicable') return { item_id: item.id, status: 'not_applicable', reason: 'not_found' };
    if (done.status === 'blocked') return this.blocked(item, done.reason, done.ref);
    await importScopedExecuteRaw(
      ctx.tx,
      importScopedSql`UPDATE "import_run_effects" SET "compensated_by_ref_id" = ${done.compensation.ref_id}
        WHERE "run_id" = ${item.run_id} AND "item_id" = ${BigInt(item.id)} AND ${tenantSql(store)}
          AND "kind" = 'accounting_entry' AND "compensated_by_ref_id" IS NULL`,
    );
    return { item_id: item.id, status: 'reverted', ...(done.reason ? { reason: done.reason } : {}), compensation: done.compensation };
  }

  private blocked(item: ImportRunItem, reason: RevertBlockReason, ref?: RevertOutcome['ref']): RevertOutcome {
    return { item_id: item.id, status: 'blocked', reason, message_key: `imports.revert.blocked.${reason}`, ...(ref ? { ref } : {}) };
  }
}

/** Why the previous opening stays, in the words of the accountant. */
const REPLACE_BLOCKS: Readonly<Record<string, string>> = {
  entry_reconciled: 'su asiento ya está en una conciliación bancaria',
  declaration_presented: 'ya presentaste una declaración de ese periodo',
  period_closed: 'su periodo está cerrado',
  window_expired: 'el plazo para deshacerlos ya terminó',
};

// ─── Registrar ──────────────────────────────────────────────────────────────

/**
 * Registers the opening balances target (u3-10). Provider of `ImportsModule`
 * (§16.3: the parent adds the line when it integrates the unit, imports the
 * modules of the services below and runs `prisma-singleton:audit`).
 */
@Injectable()
export class OpeningBalancesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly entries: JournalEntriesService,
    private readonly periods: FiscalPeriodsService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly mappings: AccountMappingService,
    private readonly readiness: FiscalProcessReadinessService,
    private readonly reverts: ImportRevertService,
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new OpeningBalancesImportTarget(
        this.prisma,
        this.entries,
        this.periods,
        this.fiscalScope,
        this.mappings,
        this.readiness,
        this.reverts,
        this.hooks,
        () => {
          const chart = this.registry.get('chart_of_accounts');
          return chart instanceof ChartOfAccountsImportTarget ? chart : null;
        },
      ),
    );
  }
}
