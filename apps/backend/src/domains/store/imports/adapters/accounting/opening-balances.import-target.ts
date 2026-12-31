import { Prisma } from '@prisma/client';
import { ConflictException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { localDateString, resolveStoreTimezoneOrDefault } from '../../../../../common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ErrorCodes } from '../../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../../common/errors/vendix-http.exception';
import { FiscalProcessReadinessService } from '../../../../../common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { decideMappingAccount } from '../../../accounting/account-mappings/account-mapping-resolver';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import {
  JournalEntriesService,
  OPENING_SOURCE_TYPE,
  blocksNewOpening,
  findExistingOpenings,
  isEntryNumberConflict,
  openingLockKey,
} from '../../../accounting/journal-entries/journal-entries.service';
import { readEntryChains } from '../../accounting/entry-reversal-chain';
import { holdEntryPeriods } from '../../accounting/entry-periods';
import { ImportEntryReversalAdapter, withEntryReversalRetry } from '../../accounting/import-entry-reversal.adapter';
import { VOID_ENTRIES, mayInBooks, mayReadBooks, sharedBooksNotice, sharedLoadPermissions, sharedRevertNotices, sharedRevertPermissions, storesSharingBooks } from '../../accounting/shared-books';
import { ImportTableError, stockColumnMovement, type ImportApplyHandlerHooks, type ImportApplyPageCtx, type ImportApplyRowResult, type ImportPrepareControl } from '../../apply/import-apply.types';
import { importScopedExecuteRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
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
  importTargetEnabled,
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
import { parseBooleanCell, parseDateCell } from '../../normalize/value-parsers';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportRevertService, importRevertCanSeeRun } from '../../revert/import-revert.service';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import { ImportRunTransitionHooks, type ImportRunMove } from '../../runs/import-run-hooks';
import { includedInBalance } from '../../accounting/included-in-balance';
import { newProductTracks } from '../import-run-stock.preview';
import { SUBLEDGER_COLUMNS, countsOnBoth, countsOnRun, subledgersSubject, type SubledgerColumn, type SubledgersBook, type SubledgersNow } from '../import-subledgers-answer';
import { subledgersCardOf, type SubledgersCard, type SubledgersFigures } from './subledgers-card';
import { STAGING_IGNORED_TABLE_STATUSES, type ImportValidationPass } from '../../staging/staging.types';
import {
  AccountingTableReader,
  isoDay,
  mayCreatePeriod,
  numberConflict,
  periodClosedMeanwhile,
  provisionalPrefix,
  query,
  record,
  recordItemRows,
  refusal,
  type ComingChartReader,
  type Db,
  type Granted,
  type Person,
  type TableInfo,
  type Tenant,
} from './accounting-table-reader';
import { advancesWithoutEntry, advancesWithoutEntryText } from '../wallets/advances';
import {
  CHART_DECISION_VALUES,
  ChartOfAccountsImportTarget,
} from './chart-of-accounts.import-target';
import { ACCOUNT_GROUP_DIGITS, sameGroup, type RecordedAmount } from './double-count.rule';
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
  replacesOpening,
  type OpeningAccount,
  type OpeningCard,
  type OpeningCutoff,
  type OpeningFound,
  type OpeningLine,
  type OpeningPlan,
  type OpeningPlanInput,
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
 *   transaction, in {@link finishTable}: the reversal takes the numbering lock
 *   of the entity and Postgres keeps it until the commit, so the 50,000 lines
 *   of the new entry are written before it (u5-37). Blocked = nothing stays.
 * - The undo reverses the entry with `ImportEntryReversalAdapter`.
 * - Accounts: the balancing one only through `AccountMappingService`; never a
 *   fixed code nor the suspense account.
 */

type Decisions = Partial<Record<string, string>>;

export const OPENING_EQUITY_KEY = 'opening_balance.equity';
export const RECEIVABLES_KEY = 'payment.received.accounts_receivable';
export const PAYABLES_KEY = 'ap.payment.accounts_payable';
/** What a balance may already include (D17), by its account. */
const SUBLEDGER_KEYS: Readonly<Record<SubledgerColumn, string>> = { stock: 'inventory.adjusted.inventory', receivables: RECEIVABLES_KEY, payables: PAYABLES_KEY };
const SUBLEDGER_NAMES: Readonly<Record<SubledgerColumn, string>> = { stock: 'el inventario', receivables: 'la cartera de clientes', payables: 'la cartera de proveedores' };
export { provisionalPrefix };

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

type MappingReader = Pick<AccountMappingService, 'configuredMapping' | 'decideManyInPlan'>;

/**
 * The account a mapping key reaches in the plan of the store, or `null` when
 * it does not reach a postable leaf. The preview also sees the accounts the
 * chart of this import creates.
 */
export async function mappedAccount(
  mappings: MappingReader,
  tenant: Tenant,
  entity_id: number | null,
  mapping_key: string,
  accounts: ReadonlyMap<string, OpeningAccount>,
): Promise<{ account: { code: string; name: string } | null; configured_code: string | null }> {
  const configured = await mappings.configuredMapping(tenant.organization_id, mapping_key, tenant.store_id);
  if (!configured) return { account: null, configured_code: null };
  const item = { mapping_key, code: configured.account_code, origin: configured.origin };
  const { decisions } = await mappings.decideManyInPlan(tenant.organization_id, entity_id, [item]);
  let found: { code: string; name: string } | null = decisions[0]?.account ?? null;
  if (!found) {
    const coming = accounts.get(item.code);
    if (coming && coming.id === null) found = decideMappingAccount({ ...item, account: coming }).account ?? null;
  }
  // The chart of this import may give it subaccounts.
  if (found && accounts.get(found.code)?.accepts_entries === false) found = null;
  return { account: found ? { code: found.code, name: found.name } : null, configured_code: item.code };
}

/** The cut-off date of a table: its document, else the answer of the person, else a suggested one. */
export async function openingCutoff(
  db: Db,
  reader: AccountingTableReader,
  tenant: Tenant,
  entity_id: number | null,
  dates: { assigned: string | null; detected: string | null },
  chosen: string | null,
  may_create: boolean,
): Promise<OpeningCutoff> {
  // Today is the day of the store: at night the server is already in tomorrow.
  const today = localDateString(new Date(), await resolveStoreTimezoneOrDefault(db as unknown as StorePrismaService, tenant.store_id));
  const calendar = entity_id === null
    ? { periods: [], locked_years: new Set<number>(), declarations: [] }
    : await reader.calendar(db, tenant.organization_id, entity_id);
  return decideOpeningCutoff({ ...dates, chosen, today, may_create, ...calendar });
}

/** Two openings of one entity, or its portfolio, wait for each other from here (§6.1). */
export async function lockOpenings(tx: Db, organization_id: number, entity_id: number): Promise<void> {
  await importScopedExecuteRaw(
    tx,
    importScopedSql`SELECT pg_advisory_xact_lock(hashtext(${openingLockKey(entity_id)}::text)) FROM "accounting_entities"
      WHERE "id" = ${entity_id} AND ${tenantSql({ organization_id })}`,
  );
}

/**
 * The balance this run loads: the first of its included sheets, unless the
 * person chose to keep what the books already have.
 */
export async function balanceOfRun(
  db: Db,
  reader: AccountingTableReader,
  store_id: number,
  run_id: number,
): Promise<{ table_id: string; status: string; document_header: unknown; answers: Decisions } | null> {
  const [table] = await query<{ id: string; status: string; document_header: unknown }>(
    db,
    importScopedSql`SELECT t."id"::text AS id, t."status", t."document_header" FROM "import_tables" t
      WHERE t."run_id" = ${run_id} AND ${tenantSql({ store_id }, 't')} AND t."target_key" = 'opening_balances'
        AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'failed']}::text[])
        AND (t."decided_by" -> 'replaced_by') IS NULL
      ORDER BY t."id" LIMIT 1`,
  );
  if (!table) return null;
  const answers: Decisions = await reader.answersOf(db, store_id, run_id, table.id);
  if ([answers.opening_exists, answers.opening_overlap].includes(OPENING_VALUES.skip)) return null;
  return { table_id: table.id, status: table.status, document_header: table.document_header, answers };
}

/** What accounting lacks to post on that date; the preview leaves out what this import brings (§6.1). */
export async function missingToPost(
  readiness: Pick<FiscalProcessReadinessService, 'isProcessReady'>,
  tenant: Tenant,
  cutoff: OpeningCutoff,
  info: Pick<TableInfo, 'chart_tables' | 'puc_seed'>,
  loading: boolean,
) {
  const { missing } = await readiness.isProcessReady('manual_journal_entry', {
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

/** Some card but the ones the period itself settles is still unanswered: the table does not load. */
export const asksSomethingElse = ({ unanswered }: { unanswered: readonly string[] }): boolean =>
  unanswered.some((kind) => kind !== 'period' && kind !== 'fiscal_not_ready');
export const lacksOnlyPeriod = (not_ready: readonly { code: string }[]): boolean => not_ready.length > 0 && not_ready.every((m) => m.code === 'FISCAL_PERIOD');

/** Books with a balance that may already include what the import loads. */
interface BooksWithBalance {
  entity_id: number | null;
  stores: (number | null)[];
  /** As {@link SubledgersBook}. */
  subject: string;
  /** Balances already in the books that stay there. */
  entry_ids: number[];
  /** The balance of this import goes there too. */
  with_run: boolean;
  /** Day of the latest of them: nothing issued after it can be in any. */
  until: string;
}

/** What a run brings that a balance may already include, and the stores it is of. */
type SubledgersAsked = Partial<Record<SubledgerColumn, (number | null)[]>>;

/** What the run brings, as its sheets say. */
interface SubledgersInRun {
  asked: SubledgersAsked;
  excluded: boolean;
  /** Tables whose stock is an initial one. */
  stock_tables: string[];
}

/** What the import loads of each one, worked out only when there is a balance to compare it with. */
export interface SubledgersComing {
  stock: { store_id: number | null; amount: Prisma.Decimal }[];
  receivables: Prisma.Decimal;
  payables: Prisma.Decimal;
}

/** Cards of the balance that change what it brings: until they are answered, D17 has nothing to compare. */
const FIGURES_PENDING: readonly OpeningCard['kind'][] = ['balance_columns', 'balance_sign', 'opening_exists', 'opening_double_count'];

interface Evaluation {
  plan: OpeningPlan;
  cutoff: OpeningCutoff;
  openings: OpeningFound[];
  /** Stores that share the books, or `null`. */
  shared: number | null;
}

export class OpeningBalancesImportTarget implements ImportTargetHandler, ImportApplyHandlerHooks {
  private readonly logger = new Logger(OpeningBalancesImportTarget.name);
  /** Moves of the runs a load replaced, told once it commits. */
  private readonly replaced = new Map<string, { move: ImportRunMove; revert_public_id: string }>();
  /**
   * Replacements whose new entry is written: {@link finishTable} does them. By
   * transaction: one that rolled back never leaves its own to the next try.
   */
  private readonly replacing = new WeakMap<object, Replacement>();
  /** The entry each transaction wrote and the rows it took: the runner creates its item after the page. */
  private readonly written = new WeakMap<object, { run_id: number; entry_id: number; row_ids: number[] }>();

  private readonly reader: AccountingTableReader;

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
    private readonly fiscalScope: Pick<FiscalScopeService, 'findFiscalAccountingEntityId' | 'resolveAccountingEntityForFiscal' | 'getFiscalScope'>,
    private readonly mappings: Pick<AccountMappingService, 'configuredMapping' | 'decideManyInPlan'>,
    private readonly readiness: Pick<FiscalProcessReadinessService, 'isProcessReady'>,
    private readonly reverts: Pick<ImportRevertService, 'revertItemsInTx'>,
    private readonly hooks?: Pick<ImportRunTransitionHooks, 'afterMove'>,
    /** The chart target, once every module registered the one it has. */
    chart: () => ComingChartReader | null = () => null,
    private readonly reversal: ImportEntryReversalAdapter = new ImportEntryReversalAdapter(),
  ) {
    this.reader = new AccountingTableReader(prisma, this.key, chart);
  }

  /** D13: accounting is always high impact. */
  impact(): 'high' {
    return 'high';
  }

  /** «Datos del documento» gives the cut-off date: changing it decides the table again. */
  headerCoveredFields(): readonly string[] {
    return ['cutoff_date'];
  }

  private base(): Db {
    return this.prisma.withoutScope() as unknown as Db;
  }

  // ── Reads (every one with its tenant) ──────────────────────────────────────

  /** Undoing the other import needs its own permissions (§6.3). */
  private mayReplace(granted: Granted, shared: number | null): boolean {
    return mayInBooks(granted, VOID_ENTRIES, shared) && (granted === 'all' || granted.includes('store:imports:revert'));
  }

  /**
   * Live openings of the entity; whether this person may replace the one of
   * another import. The load asks for the permission when it replaces, to
   * answer 403 instead of asking again.
   */
  private async openingsOf(db: Db, tenant: Tenant, entity_id: number | null, person: Person, loading: boolean, shared: number | null): Promise<OpeningFound[]> {
    if (entity_id === null) return [];
    const found = await findExistingOpenings(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id });
    const allowed = IMPORT_ENABLED_SCOPE.undo && (loading || this.mayReplace(person.granted, shared));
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
   * Other posted entries up to the cut-off date. The openings and the entries
   * of the initial stock (`known`) have their own card and the receivables/payables ones and the customer advances never double this entry by
   * themselves (§6.4). The load only counts what was there when it was
   * confirmed: what the same import posts meanwhile is not a surprise.
   */
  private async overlapOf(db: Db, tenant: Tenant, entity_id: number | null, until: string, known: readonly number[], run_id: number, loading: boolean): Promise<number> {
    if (entity_id === null) return 0;
    const [found] = await query<{ n: number }>(
      db,
      importScopedSql`SELECT COUNT(*)::int AS n FROM "accounting_entries" e
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'e')} AND e."accounting_entity_id" = ${entity_id}
          AND e."status" = 'posted' AND e."entry_date" < (${until}::date + 1)
          AND COALESCE(e."source_type", '') NOT IN ('reversal', 'import_opening_receivable', 'import_opening_payable', 'import_opening_wallet', 'import_opening_layaway')
          AND e."id" <> ALL(${known}::int[])
          AND (NOT ${loading}::boolean OR e."created_at" <= COALESCE(
            (SELECT r."confirmed_at" AT TIME ZONE 'UTC' FROM "import_runs" r WHERE r."id" = ${run_id} AND r."store_id" = ${tenant.store_id}),
            e."created_at"))`,
    );
    return Number(found?.n ?? 0);
  }

  /**
   * What the entries of the initial stock, of the opening portfolio and of the
   * customer advances left in the books before this run (§6.4, §18.6.1). Whether one still counts is told by its
   * chain of reversals: a load taken out and brought back counts once. The
   * ones of this same run are D17, never this.
   */
  private async recordedOf(db: Db, tenant: Tenant, entity_id: number | null, run_id: number): Promise<{ entry_ids: number[]; amounts: RecordedAmount[] }> {
    if (entity_id === null) return { entry_ids: [], amounts: [] };
    const scope = { organization_id: tenant.organization_id, accounting_entity_id: entity_id };
    const org = tenantSql({ organization_id: tenant.organization_id }, 'e');
    const found = await query<{ id: number }>(
      db,
      importScopedSql`SELECT e."id" FROM "accounting_entries" e
        WHERE ${org} AND e."accounting_entity_id" = ${entity_id} AND e."status"::text IN ('posted', 'voided')
          AND (e."source_type" IN ('import_opening_receivable', 'import_opening_payable', 'import_opening_wallet', 'import_opening_layaway')
            OR (e."source_type" = 'inventory.adjusted' AND EXISTS (SELECT 1 FROM "inventory_adjustments" a
              WHERE a."id" = e."source_id" AND a."organization_id" = e."organization_id" AND a."adjustment_type"::text = 'initial_load')))
          AND NOT EXISTS (SELECT 1 FROM "import_run_effects" f
            WHERE f."run_id" = ${run_id} AND ${tenantSql({ store_id: tenant.store_id }, 'f')}
              AND ((f."kind" = 'accounting_entry' AND f."ref_table" = 'accounting_entries' AND f."ref_id" = e."id")
                OR (f."kind" = 'inventory_adjustment' AND f."ref_id" = e."source_id" AND e."source_type" = 'inventory.adjusted')))`,
    );
    if (found.length === 0) return { entry_ids: [], amounts: [] };
    const chains = await readEntryChains(db, scope, found.map((e) => Number(e.id)));
    const entry_ids = [...chains.values()].filter((c) => c.kind === 'live').map((c) => c.original_id);
    if (entry_ids.length === 0) return { entry_ids, amounts: [] };
    const lines = await query<{ account_code: string; account_name: string; source: RecordedAmount['source']; tax_id: string | null; name: string | null; net: unknown; until: string }>(
      db,
      importScopedSql`SELECT c."code" AS account_code, c."name" AS account_name,
          CASE WHEN e."source_type" = 'inventory.adjusted' THEN 'stock' WHEN e."source_type" = 'import_opening_wallet' THEN 'advances' WHEN e."source_type" = 'import_opening_layaway' THEN 'layaway' ELSE 'portfolio' END AS source,
          l."third_party_tax_id" AS tax_id, MAX(l."third_party_name") AS name, SUM(l."debit_amount" - l."credit_amount")::text AS net,
          to_char(MAX(e."entry_date"), 'YYYY-MM-DD') AS until
        FROM "accounting_entries" e
        JOIN "accounting_entry_lines" l ON l."entry_id" = e."id"
        JOIN "chart_of_accounts" c ON c."id" = l."account_id"
        WHERE ${org} AND e."id" = ANY(${entry_ids}::int[])
        GROUP BY c."code", c."name", 3, l."third_party_tax_id"
        ORDER BY c."code", l."third_party_tax_id"`,
    );
    return {
      entry_ids,
      amounts: lines.map((l) => ({
        account_code: l.account_code,
        account_name: l.account_name,
        source: l.source,
        third_party_tax_id: l.tax_id,
        third_party_name: l.name,
        net: new Prisma.Decimal(l.net as string),
        until: l.until,
      })),
    };
  }

  /**
   * D17 (§6.4, PERLA-CARTERA N1): stock, receivables or payables in the run and
   * a balance that may already include them, in the run or live in the books.
   * One card each, with what the balance brings in the account of 4 digits of
   * its mapping, what loads and the difference. None = nothing to ask, they
   * post their entries. Until its phase turns the opening balances on (§16.1)
   * nobody is asked: the initial stock keeps its entries (§18.4.2).
   *
   * `places`: where the stock of an organization goes. Each store has
   * its own answer to give only when ITS books have a balance; the card names
   * those, and the other ones post their entries. Empty: its sheets put no
   * initial stock anywhere, so only the rest of the import can ask.
   * `coming`: what loads, with the documents issued up to the day of the
   * balance (`until`) even when their sheet has an earlier cut-off.
   */
  async subledgersCards(tenant: Tenant, run_id: number, places: readonly (number | null)[] | undefined, coming: (until?: string) => Promise<SubledgersComing>): Promise<SubledgersCard[]> {
    if (!importTargetEnabled(this.key)) return [];
    const db = this.base();
    const { asked, excluded, stock_tables } = await this.askedOf(db, tenant, run_id, places);
    const portfolio = asked.receivables ?? asked.payables;
    const [own] = portfolio ? await this.booksWithBalance(db, tenant, run_id, portfolio, excluded) : [];
    const out: SubledgersCard[] = [];
    let loads: SubledgersComing | undefined;
    /** By accounting: the three cards read the same balance. `null` = it still waits for an answer of its own. */
    const nets = new Map<string, ReadonlyMap<string, Prisma.Decimal> | null>();
    for (const column of SUBLEDGER_COLUMNS) {
      const stores = asked[column];
      const books = stores ? await this.booksWithBalance(db, tenant, run_id, stores, excluded) : [];
      if (!stores || books.length === 0) continue;
      loads ??= await coming(own?.until);
      const several = column === 'stock' && places?.length ? await this.namesOf(db, tenant, books.flatMap((b) => b.stores)) : null;
      const figures: SubledgersFigures[] = [];
      for (const book of books) {
        if (!nets.has(book.subject)) nets.set(book.subject, await this.netsOf(db, tenant, run_id, book));
        const net = nets.get(book.subject);
        if (!net) break;
        const amount = column === 'stock'
          ? loads.stock.filter((s) => book.stores.includes(s.store_id)).reduce((sum, s) => sum.plus(s.amount), new Prisma.Decimal(0))
          : loads[column];
        figures.push({
          ...(await this.figuresOf(db, tenant, run_id, book, column, net, amount)),
          names: (several ?? []).filter((s) => book.stores.includes(s.id)).map((s) => s.name),
          ...(countsOnBoth(book.subject) ? { live: await this.leftIn(db, tenant, run_id, column, book) } : {}),
        });
      }
      // The balance has a question of its own first: it keeps the run from loading.
      if (figures.length < books.length) continue;
      // Nothing of it loads with a value: there is nothing the balance could already have.
      if (figures.every((f) => f.coming.isZero()) && (column !== 'stock' || (await this.countStockToLoad(db, tenant, run_id, stock_tables)) <= loads.stock.length)) continue;
      out.push(subledgersCardOf(column, figures, several, stores.length > books.flatMap((b) => b.stores).length));
    }
    return out;
  }

  /**
   * Rows that may load an initial stock. When the review works out the value
   * of fewer, a zero is not to be trusted: the load would ask what no card did.
   * What is known to bring none does not count: a product the store already had,
   * one that keeps no inventory, a row that loads as a count or a sheet the
   * person left out.
   */
  private async countStockToLoad(db: Db, tenant: Tenant, run_id: number, tables: readonly string[]): Promise<number> {
    const store = { store_id: tenant.store_id };
    const found = await query<{ target_key: string; type: string | null; tracks: string | null; rows: number }>(
      db,
      importScopedSql`SELECT t."target_key", r."data" ->> 'product_type' AS type, r."data" ->> 'track_inventory' AS tracks, COUNT(*)::int AS rows
        FROM "import_staging_rows" r JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
        WHERE r."run_id" = ${run_id} AND ${tenantSql(store, 'r')} AND r."excluded" = false AND r."status" IN ('valid', 'warning')
          AND t."id" = ANY(${tables.map(BigInt)}::bigint[])
          AND ((t."target_key" <> 'products' AND r."action" = 'create' AND NOT (COALESCE(r."errors", '[]'::jsonb) @> '[{"code": "count_fallback"}]'::jsonb)
              AND NOT EXISTS (SELECT 1 FROM "import_decisions" d WHERE d."run_id" = r."run_id" AND d."table_id" = t."id" AND ${tenantSql(store, 'd')}
                AND d."kind" = 'approval' AND d."status" = 'resolved' AND d."chosen" ->> 'value' = 'exclude'))
            OR (t."target_key" = 'products' AND COALESCE(r."data" ->> 'stock_quantity', '') !~ '^\\s*0*([.,]0*)?\\s*$'
              AND (r."action" = 'create' OR (r."action" = 'update' AND (COALESCE(r."errors", '[]'::jsonb) @> '[{"code": "will_reactivate"}]'::jsonb
                OR COALESCE(r."raw" #> '{shown,creates}', '[]'::jsonb) <> '[]'::jsonb)))))
        GROUP BY 1, 2, 3`,
    );
    return found
      .filter((r) => r.target_key !== 'products' || newProductTracks(r.type, r.tracks === null ? null : parseBooleanCell(r.tracks)))
      .reduce((sum, r) => sum + Number(r.rows), 0);
  }

  /**
   * At the load: whether a balance exists that D17 has to be answered about.
   * `coming`: what is about to load of it that a balance of that day may bring;
   * without any there is no card either ({@link subledgersCards}). `null` =
   * nothing to ask.
   */
  async subledgersQuestion(tenant: Tenant, run_id: number, column: SubledgerColumn, coming: (until: string) => Prisma.Decimal): Promise<{ message: string; books: SubledgersBook[] } | null> {
    if (!importTargetEnabled(this.key)) return null;
    const db = this.base();
    const { asked, excluded } = await this.askedOf(db, tenant, run_id);
    const stores = asked[column];
    const books = stores ? await this.booksWithBalance(db, tenant, run_id, stores, excluded) : [];
    if (books.every(({ until }) => coming(until).isZero())) return null;
    return {
      message: `Hay saldos iniciales y falta decir si ya incluyen ${SUBLEDGER_NAMES[column]}: vuelve a Revisar y responde la pregunta`,
      books: books.map(({ stores: of, subject }) => ({ stores: of, subject })),
    };
  }

  /**
   * What the entries of a balance already in the books leave in a group of
   * accounts, on its side, without what other imports already used of it. The
   * load compares it with the amount the person saw.
   */
  async balanceLeft(db: Db, tenant: Tenant, entity_id: number, run_id: number, column: SubledgerColumn, entry_ids: readonly number[]): Promise<Prisma.Decimal> {
    const book: BooksWithBalance = { entity_id, stores: [tenant.store_id], subject: subledgersSubject(entry_ids, false), entry_ids: [...entry_ids], with_run: false, until: '' };
    const { balance, used } = await this.figuresOf(db, tenant, run_id, book, column, await this.liveNets(db, tenant, entry_ids), new Prisma.Decimal(0));
    return balance.minus(used);
  }

  /**
   * At the load: the balance in force in the books of `stores` (one
   * accounting) and what it leaves of a group. `null` = there is none. Whoever
   * else counts on the same balance waits for the end of `tx`, so two loads at
   * once do not use it twice.
   */
  async balanceNow(tx: Db, tenant: Tenant, run_id: number, column: SubledgerColumn, stores: readonly (number | null)[]): Promise<SubledgersNow | null> {
    if (!importTargetEnabled(this.key)) return null;
    const { excluded } = await this.askedOf(tx, tenant, run_id, stores);
    const find = async () => (await this.booksWithBalance(tx, tenant, run_id, stores, excluded))[0] ?? null;
    let book = await find();
    if (book && book.entity_id !== null && book.entry_ids.length > 0) {
      await lockOpenings(tx, tenant.organization_id, book.entity_id);
      book = await find();
    }
    if (!book) return null;
    const { subject } = book;
    // Alone and without an entry: it is in no books.
    if (subject === subledgersSubject([], true) && (await this.loadedWithoutEntry(tx, tenant, run_id))) return null;
    if (countsOnRun(subject)) return { subject, left: null, ...(countsOnBoth(subject) ? { live: await this.leftIn(tx, tenant, run_id, column, book) } : {}) };
    return { subject, left: await this.leftIn(tx, tenant, run_id, column, book) };
  }

  /** The balance of the run already loaded and left no entry: all it brought was recorded. */
  async loadedWithoutEntry(db: Db, tenant: Tenant, run_id: number): Promise<boolean> {
    if ((await balanceOfRun(db, this.reader, tenant.store_id, run_id))?.status !== 'applied') return false;
    const entity_id = await this.fiscalScope.findFiscalAccountingEntityId(tenant);
    if (entity_id === null) return true;
    const live = await findExistingOpenings(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id });
    return !live.some((o) => o.status === 'posted' && o.kind === 'import' && o.source_id === run_id);
  }

  /** Whether whoever loads may see the figures of the books of `stores` (PERLA-ASIENTOS 8). */
  async readsBooks({ organization_id, store_id }: Tenant, granted: Granted, stores: readonly (number | null)[] = []): Promise<boolean> {
    return mayReadBooks(granted, (await this.fiscalScope.getFiscalScope(organization_id)) === 'ORGANIZATION', store_id, stores);
  }

  /** What the entries of a balance already in the books leave there, whoever loads another one beside it. */
  private leftIn(db: Db, tenant: Tenant, run_id: number, column: SubledgerColumn, { entity_id, stores, entry_ids }: BooksWithBalance): Promise<Prisma.Decimal> {
    const place = { organization_id: tenant.organization_id, store_id: stores.find((id) => id !== null) ?? tenant.store_id };
    // Entries in the books are of an accounting that exists.
    return this.balanceLeft(db, place, entity_id as number, run_id, column, entry_ids);
  }

  /** What the run brings that a balance may include. The portfolio is of the store of the import. */
  private async askedOf(db: Db, tenant: Tenant, run_id: number, places?: readonly (number | null)[]): Promise<SubledgersInRun> {
    const tables = await query<{ id: string; target_key: string | null; movement: string | null; column_map: unknown }>(
      db,
      importScopedSql`SELECT t."id"::text AS id, t."target_key", t."movement", t."column_map" FROM "import_tables" t
        WHERE t."run_id" = ${run_id} AND ${tenantSql({ store_id: tenant.store_id }, 't')} AND t."target_key" IS NOT NULL
          AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[]) AND (t."decided_by" -> 'replaced_by') IS NULL
        ORDER BY t."id"`,
    );
    const stock = tables.filter((t) =>
      t.target_key === 'products'
        ? stockColumnMovement(t.column_map) === 'initial_stock'
        : (t.target_key === 'inventory_adjustments' || t.target_key === 'org_inventory_adjustments' || t.target_key === 'inventory_batches') && t.movement === 'initial_stock');
    const portfolio = tables.filter((t) => t.target_key === 'receivables_opening' || t.target_key === 'payables_opening');
    const head = portfolio[0] ?? stock[0];
    if (!head) return { asked: {}, excluded: false, stock_tables: [] };
    const { chart_tables, puc_seed } = await this.reader.tableInfo(db, tenant, head.id);
    const excluded = chart_tables.length > 0 && puc_seed === CHART_DECISION_VALUES.puc_seed.exclude;
    const ownStock = stock.some((t) => t.target_key !== 'org_inventory_adjustments');
    const own = [tenant.store_id];
    const asked: SubledgersAsked = {};
    if (stock.length > 0 && !(places?.length === 0 && !ownStock)) {
      asked.stock = [...new Set([...(ownStock || !places?.length ? own : []), ...(places ?? [])])];
    }
    // Without the accounting tables the portfolio does not load either: only the stock is left to ask about.
    if (!excluded) {
      if (portfolio.some((t) => t.target_key === 'receivables_opening')) asked.receivables = own;
      if (portfolio.some((t) => t.target_key === 'payables_opening')) asked.payables = own;
    }
    return { asked, excluded, stock_tables: stock.map((t) => t.id) };
  }

  /** The accounting each of `stores` posts in. */
  private async entitiesOf(tenant: Tenant, stores: readonly (number | null)[]): Promise<{ own: number | null; byEntity: Map<number | null, (number | null)[]> }> {
    const { organization_id } = tenant;
    const shared = stores.includes(null) && (await this.fiscalScope.getFiscalScope(organization_id)) === 'ORGANIZATION';
    const byEntity = new Map<number | null, (number | null)[]>();
    const own = await this.fiscalScope.findFiscalAccountingEntityId(tenant);
    for (const store_id of stores) {
      if (store_id === null && !shared) continue;
      const entity_id = store_id === tenant.store_id ? own : await this.fiscalScope.findFiscalAccountingEntityId({ organization_id, store_id });
      // Books nobody opened yet have no balance; the ones of the run may be opened by its own.
      if (entity_id === null && store_id !== tenant.store_id) continue;
      byEntity.set(entity_id, [...(byEntity.get(entity_id) ?? []), store_id]);
    }
    return { own, byEntity };
  }

  /**
   * The turn of every accounting a page puts stock in ({@link balanceNow}),
   * always in the same order: two loads that go through their stores the other
   * way round would wait for each other.
   */
  async takeTurns(tx: Db, tenant: Tenant, stores: readonly (number | null)[]): Promise<void> {
    if (!importTargetEnabled(this.key)) return;
    const { byEntity } = await this.entitiesOf(tenant, stores);
    const entities = [...byEntity.keys()].filter((id): id is number => id !== null).sort((a, b) => a - b);
    for (const entity_id of entities) await lockOpenings(tx, tenant.organization_id, entity_id);
  }

  /**
   * Books of `stores`, once each. The balance of the run is of the books of
   * its store, beside the ones the person leaves there («Cargar igual»); the
   * others only have the one they had recorded. The central warehouse keeps
   * none when each store has its own.
   */
  private async booksWithBalance(db: Db, tenant: Tenant, run_id: number, stores: readonly (number | null)[], excluded: boolean): Promise<BooksWithBalance[]> {
    const { organization_id } = tenant;
    const { own, byEntity } = await this.entitiesOf(tenant, stores);
    const out: BooksWithBalance[] = [];
    for (const [entity_id, of] of byEntity) {
      const balance = !excluded && entity_id === own ? await balanceOfRun(db, this.reader, tenant.store_id, run_id) : null;
      const live = entity_id === null ? [] : (await findExistingOpenings(db, { organization_id, accounting_entity_id: entity_id })).filter((o) => o.status === 'posted');
      const staying = live.filter((o) => !balance || ((o.kind !== 'import' || o.source_id !== run_id) && !replacesOpening(balance.answers.opening_exists, o.entry_id)));
      const entry_ids = staying.map((o) => o.entry_id).sort((a, b) => a - b);
      if (!balance && entry_ids.length === 0) continue;
      const days = staying.map((o) => o.entry_date);
      // Only its day: whether its period may be created is of its own card.
      if (balance) days.push((await openingCutoff(db, this.reader, tenant, entity_id, openingHeaderDate(balance.document_header), balance.answers.period ?? null, true)).date);
      out.push({ entity_id, stores: of, subject: subledgersSubject(entry_ids, !!balance), entry_ids, with_run: !!balance, until: days.sort().at(-1)! });
    }
    return out;
  }

  /** Debit − credit of each account of a balance, as it loads or as it is in the books. */
  private async netsOf(db: Db, tenant: Tenant, run_id: number, book: BooksWithBalance): Promise<ReadonlyMap<string, Prisma.Decimal> | null> {
    const out = new Map(book.entry_ids.length > 0 ? await this.liveNets(db, tenant, book.entry_ids) : []);
    if (!book.with_run) return out;
    const table = await balanceOfRun(db, this.reader, tenant.store_id, run_id);
    if (!table) return out;
    const rows = await this.reader.tableRows(db, tenant.store_id, table.table_id);
    const { plan } = await this.evaluate(db, tenant, book.entity_id, table.table_id, rows, table.answers, await this.reader.personOf(tenant.store_id), false);
    if (plan.unanswered.some((kind) => FIGURES_PENDING.includes(kind))) return null;
    for (const line of plan.lines) out.set(line.account_code, (out.get(line.account_code) ?? new Prisma.Decimal(0)).plus(line.debit).minus(line.credit));
    return out;
  }

  private async liveNets(db: Db, { organization_id }: Tenant, entry_ids: readonly number[]): Promise<ReadonlyMap<string, Prisma.Decimal>> {
    const found = await query<{ code: string; net: string }>(
      db,
      importScopedSql`SELECT c."code", SUM(l."debit_amount" - l."credit_amount")::text AS net FROM "accounting_entries" e
        JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
        WHERE ${tenantSql({ organization_id }, 'e')} AND e."id" = ANY(${[...entry_ids]}::int[])
        GROUP BY c."code"`,
    );
    return new Map(found.map((c) => [c.code, new Prisma.Decimal(c.net)]));
  }

  /** One of the three against a balance, by the account of 4 digits of its mapping: 130510 and 130505 are the same portfolio. */
  private async figuresOf(
    db: Db,
    tenant: Tenant,
    run_id: number,
    { entity_id, stores, subject }: BooksWithBalance,
    column: SubledgerColumn,
    nets: ReadonlyMap<string, Prisma.Decimal>,
    coming: Prisma.Decimal,
  ): Promise<Omit<SubledgersFigures, 'names'>> {
    const { organization_id } = tenant;
    const place = { organization_id, store_id: stores.find((id) => id !== null) ?? tenant.store_id };
    const plan = await this.reader.planAccounts(db, organization_id, entity_id);
    const { account, configured_code } = await mappedAccount(this.mappings, place, entity_id, SUBLEDGER_KEYS[column], plan);
    const mapped = account?.code ?? configured_code ?? '';
    const own = mapped ? [...nets].filter(([code, net]) => !net.isZero() && sameGroup(code, mapped)) : [];
    const net = own.reduce((sum, [, n]) => sum.plus(n), new Prisma.Decimal(0));
    const used = entity_id === null
      ? new Prisma.Decimal(0)
      : (await includedInBalance(db, { organization_id }, column, { books: entity_id, except_run: run_id })).amount;
    return {
      stores, subject, mapped, coming, used,
      group: mapped.slice(0, ACCOUNT_GROUP_DIGITS),
      accounts: own.map(([code]) => code).sort(),
      balance: column === 'payables' ? net.negated() : net,
    };
  }

  private async namesOf(db: Db, tenant: Tenant, stores: readonly (number | null)[]): Promise<{ id: number | null; name: string }[]> {
    const rows = await query<{ id: number; name: string }>(
      db,
      importScopedSql`SELECT st."id", st."name" FROM "stores" st
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'st')} AND st."id" = ANY(${stores.filter((id) => id !== null)}::int[])`,
    );
    const names = new Map(rows.map((r) => [Number(r.id), r.name]));
    return stores.map((id) => ({ id, name: id === null ? 'la bodega central' : (names.get(id) ?? `Tienda ${id}`) }));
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
      stock: !!found?.stock || targets.has('inventory_adjustments') || targets.has('org_inventory_adjustments') || targets.has('inventory_batches'),
      receivables: !!found?.receivables || targets.has('receivables_opening'),
      payables: !!found?.payables || targets.has('payables_opening'),
    };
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
    const info = await this.reader.tableInfo(db, tenant, table_id);
    const accounts = await this.reader.planAccounts(db, tenant.organization_id, entity_id);
    if (!loading) await this.reader.addComingAccounts(db, tenant, entity_id, info, accounts);
    const shared = await storesSharingBooks(db, this.fiscalScope, tenant.organization_id);
    const cutoff = await openingCutoff(db, this.reader, tenant, entity_id, openingHeaderDate(info.document_header), decisions.period ?? null, mayCreatePeriod(person.granted, shared));
    const openings = await this.openingsOf(db, tenant, entity_id, person, loading, shared);
    const recorded = await this.recordedOf(db, tenant, entity_id, info.run_id);
    const input: OpeningPlanInput = {
      rows,
      excluded_rows: await this.reader.tableRows(db, tenant.store_id, table_id, { excluded: true }),
      recorded: recorded.amounts,
      without_entry: await this.advancesText(db, tenant, shared, openings.filter((o) => o.replaceable).map((o) => o.entry_id), 'Si era ese balance, verifica que el nuevo también traiga esos anticipos'),
      accounts,
      decisions,
      cutoff,
      equity: await mappedAccount(this.mappings, tenant, entity_id, OPENING_EQUITY_KEY, accounts),
      openings,
      overlap_count: await this.overlapOf(db, tenant, entity_id, cutoff.date, [...openings.map((o) => o.entry_id), ...recorded.entry_ids], info.run_id, loading),
      repeated_table: info.repeated,
      accounting_excluded: info.chart_tables.length > 0 && info.puc_seed === CHART_DECISION_VALUES.puc_seed.exclude,
      not_ready: await missingToPost(this.readiness, tenant, cutoff, info, loading),
      has: await this.modulesOf(db, tenant, info.targets),
      kept_out: loading ? await this.reader.leftOutRows(db, tenant.store_id, table_id) : undefined,
    };
    let plan = planOpeningBalance(input);
    // The period it lacks is one nobody created because another card asks again: that card is the reason.
    if (loading && asksSomethingElse(plan) && lacksOnlyPeriod(input.not_ready)) plan = planOpeningBalance({ ...input, not_ready: [] });
    if (plan.lines.length > 0) plan.notices.unshift(...sharedBooksNotice(shared));
    return { plan, cutoff, openings, shared };
  }

  /**
   * The opening this run brings and has not loaded yet, for the preview of its
   * historical entries (§6.5): cut-off date and lines, or `null` when it does
   * not load. Only the first table loads.
   */
  async comingOpening(db: Db, tenant: Tenant, entity_id: number | null, run_id: number): Promise<{ date: string; lines: readonly OpeningLine[] } | null> {
    const store = { store_id: tenant.store_id };
    const [table] = await query<{ id: string }>(
      db,
      importScopedSql`SELECT t."id"::text AS id FROM "import_tables" t
        WHERE t."run_id" = ${run_id} AND ${tenantSql(store, 't')} AND t."target_key" = ${this.key}
          AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'failed']}::text[])
          AND (t."decided_by" -> 'replaced_by') IS NULL
        ORDER BY t."id" LIMIT 1`,
    );
    if (!table) return null;
    const decisions: Decisions = await this.reader.answersOf(db, tenant.store_id, run_id, table.id);
    const rows = await this.reader.tableRows(db, tenant.store_id, table.id);
    const { plan, cutoff } = await this.evaluate(db, tenant, entity_id, table.id, rows, decisions, await this.reader.personOf(tenant.store_id), false);
    return plan.lines.length > 0 && plan.table_errors.length === 0 ? { date: cutoff.date, lines: plan.lines } : null;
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
    const db = this.base();
    const entity_id = await this.fiscalScope.findFiscalAccountingEntityId(tenant);
    // The page carries what was just edited; the rest comes from the staging.
    const own = new Map(rows.map((r) => [r.id, r]));
    const stored = await this.reader.tableRows(db, tenant.store_id, scope.table_id);
    const known_ids = new Set(stored.map((r) => r.id));
    const all = [...stored.map((r) => own.get(r.id) ?? r), ...rows.filter((r) => !known_ids.has(r.id))];
    const { plan } = await this.evaluate(db, tenant, entity_id, scope.table_id, all, (scope.decisions ?? {}) as Decisions, await this.reader.personOf(tenant.store_id), false);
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

  loadPermissions({ organization_id }: Pick<Tenant, 'organization_id'>): Promise<string[]> {
    return sharedLoadPermissions(this.base(), this.fiscalScope, this.key, organization_id);
  }

  /**
   * The period the person accepted, committed before the table (§6.1). It is
   * idempotent; a refusal never stops the import here: {@link applyPage} finds
   * no open period and says it on the rows.
   */
  async prepareTable(
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id' | 'run_id' | 'public_id'>,
    decisions: Decisions,
    granted: Granted = [],
    control?: ImportPrepareControl,
  ): Promise<void> {
    const date = decisions.period;
    if (!isIsoDay(date)) return;
    const left_out = [decisions.opening_exists, decisions.opening_overlap].includes(OPENING_VALUES.skip);
    if (left_out || (await this.periods.findOpenPeriodForDate(new Date(`${date}T00:00:00Z`)))) return;
    // The permission may have been taken away since the person accepted.
    if (!mayCreatePeriod(granted, await storesSharingBooks(this.base(), this.fiscalScope, snapshot.organization_id))) return;
    // With another card unanswered the table does not load: its period would stay open and empty.
    if (control && (await this.asksMore(snapshot, control.table_id.toString(), decisions, granted))) return;
    try {
      await this.periods.create(monthPeriodOf(date));
      this.logger.log(`opening import ${snapshot.public_id}: period ${monthPeriodOf(date).name} created`);
    } catch (error) {
      if (!(error instanceof ConflictException) && !refusal(error)) throw error;
      this.logger.warn(`opening import ${snapshot.public_id}: period not created: ${(error as Error).message}`);
    }
  }

  private async asksMore(
    { store_id, organization_id, user_id }: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id'>,
    table_id: string,
    decisions: Decisions,
    granted: Granted,
  ): Promise<boolean> {
    const db = this.base();
    const tenant = { store_id, organization_id };
    const entity_id = await this.fiscalScope.findFiscalAccountingEntityId(tenant);
    const rows = await this.reader.tableRows(db, store_id, table_id);
    return asksSomethingElse((await this.evaluate(db, tenant, entity_id, table_id, rows, decisions, { user_id, granted }, true)).plan);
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
      this.forget(ctx.run_public_id);
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw refusal(error) ?? error;
    }
  }

  private async write(rows: ImportStagingRow[], ctx: ImportApplyPageCtx): Promise<ImportApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    // An earlier attempt that rolled back replaced nothing.
    this.forget(ctx.run_public_id);
    const person: Person = { user_id: snapshot.user_id, granted: ctx.options.granted ?? [] };
    const tenant = { organization_id: snapshot.organization_id, store_id: snapshot.store_id };
    const decisions = ctx.options.decisions;
    const table_id = String(rows[0].table_id);
    const { id: entity_id } = await this.fiscalScope.resolveAccountingEntityForFiscal({ ...tenant, tx });
    // Two openings of one entity wait for each other from here (§6.1).
    await lockOpenings(tx, tenant.organization_id, entity_id);
    const all = await this.reader.tableRows(tx, tenant.store_id, table_id);
    const { plan, cutoff, openings, shared } = await this.evaluate(tx, tenant, entity_id, table_id, all, decisions, person, true);

    const waiting = plan.pending;
    if (waiting?.kind === 'fiscal_not_ready') throw new ImportTableError('IMPORT_FISCAL_NOT_READY', waiting.message);
    if (plan.table_errors.length > 0) throw new ImportTableError('IMPORT_ROW_INVALID', plan.table_errors.join('. '));
    // What only skips rows («no cargar las tablas contables») needs no period.
    if (cutoff.period_id === null && !asksSomethingElse(plan) && [...plan.rows.values()].some((o) => o.action !== 'skip')) {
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
    if (own && !this.mayReplace(person.granted, shared)) throw replaceForbidden();
    const accepted = decisions.opening_exists ? await this.acceptedOpenings(tx, tenant.store_id, run.id, table_id) : [];
    const parties = await this.reader.partiesOf(tx, tenant, plan.lines);
    // Before writing: a month closed from here on is one closed meanwhile.
    const previous = own
      ? await tx.accounting_entries.findFirst({
          where: { id: own.entry_id, organization_id: tenant.organization_id },
          select: { fiscal_period: { select: { status: true } } },
        })
      : null;
    const day = formatDay(cutoff.date);
    const [entry] = await this.entries.importEntries(
      [
        {
          reference: `Saldos iniciales al ${day}`,
          entry_date: cutoff.date,
          fiscal_period_id: cutoff.period_id as number,
          description: `Saldos iniciales al ${day}`,
          lines: plan.lines.map((line) => ({
            account_id: line.account_id as number,
            description: line.description?.slice(0, 500) ?? null,
            debit_amount: line.debit.toNumber(),
            credit_amount: line.credit.toNumber(),
            ...this.reader.partyOf(line, parties),
          })),
        },
      ],
      {
        tx,
        post: true,
        entry_type: 'adjustment',
        source_type: OPENING_SOURCE_TYPE,
        source_id: run.id,
        // The one being replaced is still there: `finishTable` takes it out and
        // applies the same rule before the commit.
        ...(own ? {} : { enforce_opening_uniqueness: true, accepted_opening_entry_ids: accepted }),
        provisional_number_prefix: provisionalPrefix(ctx.run_public_id),
      },
    );
    if (own) {
      this.replacing.set(tx, {
        opening: own,
        month_open: previous?.fiscal_period?.status === 'open',
        entry_id: entry.entry_id,
        accepted,
        person,
        shared,
        by: { public_id: run.public_id, number: run.number },
      });
    }
    this.written.set(tx, { run_id: run.id, entry_id: entry.entry_id, row_ids: written.map((r) => r.id) });
    // One item, the entry; the other rows say they are in it.
    return [
      ...written.map((r, index): ImportApplyRowResult => index > 0
        ? { row_id: BigInt(r.id), status: 'created', entity_id: entry.entry_id, items: [] }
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
  private async replace({ opening, person, shared, by }: Replacement, ctx: ApplyCtx): Promise<void> {
    if (!this.mayReplace(person.granted, shared)) throw replaceForbidden();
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

  /** The rule of `enforce_opening_uniqueness`, once the replaced opening is out: only the new one stays. */
  private async assertOnlyOpening(tx: Db, organization_id: number, accounting_entity_id: number, { entry_id, accepted }: Replacement): Promise<void> {
    const other = (await findExistingOpenings(tx, { organization_id, accounting_entity_id })).find(
      (o) => o.entry_id !== entry_id && blocksNewOpening(o) && !(o.kind === 'legacy' && accepted.includes(o.entry_id)),
    );
    if (!other) return;
    throw new ImportTableError(
      ErrorCodes.IMPORT_TABLE_OPENING_EXISTS.code,
      `Ya tienes saldos iniciales al ${formatDay(other.entry_date)} (${other.entry_number}).`,
    );
  }

  private forget(run_public_id: string): void {
    this.replaced.delete(run_public_id);
  }

  /**
   * Last step before the commit (§6.1): the months held, of the new entry and
   * of the replaced one in one call; the replaced opening goes out; then the
   * new entry gets its final number, the one after the reversal. From the
   * reversal on, the numbering of the entity is taken until the commit.
   */
  async finishTable(ctx: ApplyCtx): Promise<void> {
    const { organization_id, store_id } = ctx.snapshot;
    const { id } = await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id, tx: ctx.tx });
    const replacement = this.replacing.get(ctx.tx);
    this.replacing.delete(ctx.tx);
    const written = this.written.get(ctx.tx);
    this.written.delete(ctx.tx);
    try {
      if (written) {
        const previous = replacement ? [replacement.opening.entry_id] : [];
        // A month that was already closed goes on as ever: its reversal finds its place.
        const open = replacement?.month_open ? previous : [];
        await holdEntryPeriods(ctx.tx, { organization_id, accounting_entity_id: id }, [written.entry_id, ...open], previous);
        await this.recordRows(ctx.tx, store_id, written);
      }
      if (replacement) {
        await this.replace(replacement, ctx);
        await this.assertOnlyOpening(ctx.tx, organization_id, id, replacement);
      }
      await this.entries.renumberProvisionalEntries(ctx.tx, id, provisionalPrefix(ctx.run_public_id));
    } catch (error) {
      this.forget(ctx.run_public_id);
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw (replacement && refusal(error)) || periodClosedMeanwhile(error, replacement ? 'los saldos nuevos no entraron y los que tenías siguen como estaban' : 'no entró ningún saldo');
    }
  }

  /** «Lo importado» shows the whole balance, not only its first row. */
  private async recordRows(tx: Db, store_id: number, { run_id, entry_id, row_ids }: { run_id: number; entry_id: number; row_ids: number[] }): Promise<void> {
    const [item] = await query<{ id: bigint }>(
      tx,
      importScopedSql`SELECT i."id" FROM "import_run_items" i
        WHERE i."run_id" = ${run_id} AND ${tenantSql({ store_id }, 'i')} AND i."entity" = ${this.key} AND i."action" = 'posted' AND i."entity_id" = ${entry_id}`,
    );
    if (item) await recordItemRows(tx, store_id, row_ids.map((row_id) => ({ item_id: BigInt(item.id), row_id })));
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
    const kept = await this.base().import_reverts.findFirst({
      where: { public_id: done.revert_public_id, store_id: snapshot.store_id },
      select: { id: true },
    });
    if (kept) await this.hooks?.afterMove(done.move);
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

  revertPermissions(run: { id: number; store_id: number }, undoing: readonly number[], db: Db): Promise<string[]> {
    return sharedRevertPermissions(db, this.key, run, undoing);
  }

  async revertNotices(run: { id: number; store_id: number }, undoing: readonly number[], db: Db, may_read = true): Promise<string[]> {
    const { organization_id } = await db.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: run.store_id }, select: { organization_id: true } });
    const shared = await storesSharingBooks(db, this.fiscalScope, organization_id);
    // The ones of this same import have their own warning, and may go with it (§9.5).
    const going = await query<{ entry_id: number }>(
      db,
      importScopedSql`SELECT i."entity_id" AS entry_id FROM "import_run_items" i
        WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')} AND i."entity" = ${this.key} AND i."entity_id" IS NOT NULL
          AND i."id" = ANY(${undoing.map(BigInt)}::bigint[])`,
    );
    const advances = await this.advancesText(db, { store_id: run.store_id, organization_id }, shared, going.map((g) => Number(g.entry_id)), 'Si era este balance, al deshacerlo contabilidad no tendrá esos anticipos', may_read, run.id);
    return [...(await sharedRevertNotices(db, run, undoing)), ...(advances ? [advances] : [])];
  }

  /** The customer balances that count on the balance of `entry_ids`, by the accounts it brings (PERLA-O6 e.10); `null` = none. */
  private async advancesText(db: Db, tenant: Tenant, shared: number | null, entry_ids: readonly number[], then: string, may_read = true, not_run_id?: number): Promise<string | null> {
    if (entry_ids.length === 0) return null;
    const brought = await query<{ code: string }>(
      db,
      importScopedSql`SELECT DISTINCT c."code" FROM "accounting_entries" e
        JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'e')} AND e."id" = ANY(${[...entry_ids]}::int[])`,
    );
    const found = await advancesWithoutEntry(db, shared === null ? { store_id: tenant.store_id } : { organization_id: tenant.organization_id }, { account_codes: brought.map((c) => c.code), not_run_id });
    return found.count === 0 ? null : `${advancesWithoutEntryText(found, may_read)} porque tu contabilidad ya ${found.count === 1 ? 'lo' : 'los'} traía. ${then}.`;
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

/** «Reemplazar» of a table whose new entry is already written, until {@link OpeningBalancesImportTarget.finishTable}. */
interface Replacement {
  opening: OpeningFound;
  /** Its month was open before the new entry was written. */
  month_open: boolean;
  /** The new entry. */
  entry_id: number;
  /** Openings by hand the person accepted to keep. */
  accepted: readonly number[];
  person: Person;
  shared: number | null;
  by: ImportReplacedBy;
}

const replaceForbidden = (): VendixHttpException =>
  new VendixHttpException(ErrorCodes.AUTH_PERM_001, 'No tienes permiso para reemplazar los saldos iniciales de otra importación.');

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
