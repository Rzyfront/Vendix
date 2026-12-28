import { ConflictException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { DEFAULT_STORE_TIMEZONE, localDateString } from '../../../../../common/utils/store-timezone.util';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../../common/services/data/default-account-mappings.data';
import { ErrorCodes } from '../../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../../common/errors/vendix-http.exception';
import type { FiscalProcessReadinessService } from '../../../../../common/services/fiscal-process-readiness.service';
import type { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import type { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import {
  findExistingOpenings,
  isEntryNumberConflict,
  type JournalEntriesService,
} from '../../../accounting/journal-entries/journal-entries.service';
import {
  CENTRAL_NAME,
  INITIAL_STOCK_IN_TABLE_MAX,
  INITIAL_STOCK_PAGE,
  InitialStockBlockedError,
  InitialStockEntries,
  factsProblem,
  type EntityScope,
  type InitialStockLoad,
  type InitialStockRegister,
  type InitialStockRun,
} from '../../accounting/initial-stock-entries';
import { readAutoEntriesChoice } from '../../accounting/auto-entries-choice';
import { ImportEntryReversalAdapter, withEntryReversalRetry, type EntryReversalAttempt } from '../../accounting/import-entry-reversal.adapter';
import { readEntryChains } from '../../accounting/entry-reversal-chain';
import { VOID_ENTRIES, mayInBooks, sharedLoadPermissions, sharedRevertNotices, sharedRevertPermissions, storesSharingBooks } from '../../accounting/shared-books';
import {
  ImportTableError,
  type ImportApplyHandlerHooks,
  type ImportApplyPageCtx,
  type ImportApplyRowResult,
  type ImportPrepareControl,
} from '../../apply/import-apply.types';
import { importScopedExecuteRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import type {
  ApplyCtx,
  ImportJobSnapshot,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
  RowGroup,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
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
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import { IMPORT_TARGET_NOTICES, STAGING_IGNORED_TABLE_STATUSES, type ImportValidationPass } from '../../staging/staging.types';
import {
  AccountingTableReader,
  isoDay,
  mayCreatePeriod,
  numberConflict,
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
import { subledgersStoresOf } from '../import-subledgers-answer';
import { CHART_DECISION_VALUES, normalizeChartCode } from './chart-of-accounts.import-target';
import {
  JOURNAL_DECISION_KINDS,
  JOURNAL_ENTRIES_IMPORT_FIELDS,
  journalGroupKey,
  planJournalEntries,
  type DatedAmount,
  type InitialStockGroup,
  type InitialStockInput,
  type JournalCard,
  type JournalEntryPlan,
  type JournalPlan,
  type JournalPlanInput,
} from './journal-entries.plan';
import { formatDay } from './opening-balances.plan';
import type { OpeningBalancesImportTarget } from './opening-balances.import-target';
import { groupedEvents } from './receivables-opening.import-target';

/**
 * Historical entries of the universal importer
 * (odd/tasks/importador-universal.md §6.5, §6.5.1, §6.6; unit u3-11).
 *
 * Como contador que se pasa a Vendix, quiero subir los asientos de mi sistema
 * anterior para tener el año completo en un solo sitio; y si me equivoco,
 * deshacerlos sin dejar la contabilidad a medias.
 *
 * - One posted entry per voucher, through the single writer
 *   (`JournalEntriesService.importEntries`): `manual`, `source_type =
 *   'import_journal'`, `source_id` = the id of its `import_run_items` row,
 *   which is written first and gets its `entity_id` after.
 * - The rules are pure and live in `journal-entries.plan.ts`; the load decides
 *   again from the database, once per transaction.
 * - {@link prepareTable}: the periods the person accepted and, above
 *   `INITIAL_STOCK_IN_TABLE_MAX`, the initial loads to take out, by committed
 *   pages. Up to that number they go in {@link finishTable}, right before the
 *   final numbers.
 * - The undo reverses each entry with `ImportEntryReversalAdapter`; with the
 *   last one that moves inventory, the initial stock counts again.
 */

type Decisions = Partial<Record<string, string>>;
/** `false` = the preview; `before_periods` = the load, before it creates the periods the person accepted. */
type Moment = boolean | 'before_periods';

export const JOURNAL_SOURCE_TYPE = 'import_journal';
const INVENTORY_KEY = 'inventory.adjusted.inventory';
/** Leaves of the inventory subtree share the 4 digits of their account (same rule as the inventory reconciliation). */
const SUBTREE_DIGITS = 4;
const ORG_STOCK = 'org_inventory_adjustments';
/** `store_id` of the loads of the central warehouse, which has none. */
const CENTRAL = 0;
/** `import_run_items.id` is a BigInt and `accounting_entries.source_id` an Int (§6.1). */
const SOURCE_ID_MAX = 2_147_483_647n;

/** The opening of the same run, for the preview: it is not in the books yet. */
export type ComingOpeningReader = Pick<OpeningBalancesImportTarget, 'comingOpening'>;
/** The stock of several stores says which ones its rows write (u3-19). */
export type OrgStockReader = Required<Pick<ImportTargetHandler, 'affectedStoreIds'>>;

interface Evaluation {
  plan: JournalPlan;
  entity_id: number | null;
  prefix: string;
  /** Live loads of the groups the person chose to revert. */
  to_take_out: InitialStockLoad[];
  /** The person may void entries in these books (§5.5). */
  may_void: boolean;
}

/** What the pages of one transaction share: the table is decided once, before its first entry. */
interface Loading extends Evaluation {
  tenant: Tenant;
  scope: EntityScope;
  run: InitialStockRun;
  table_id: bigint;
  by_row: Map<number, JournalEntryPlan>;
  parties: Awaited<ReturnType<AccountingTableReader['partiesOf']>>;
  /** Pages written: the provisional numbers of each one start again. */
  pages: number;
}

const RUN_SELECT = { id: true, public_id: true, number: true, store_id: true, organization_id: true, user_id: true } as const;

/** The load that puts the initial stock back had to leave: the reconciler goes on. */
export class InitialStockLeftError extends Error {
  constructor() {
    super('the initial stock is not all back yet: the reconciler goes on');
  }
}

export class JournalEntriesImportTarget implements ImportTargetHandler, ImportApplyHandlerHooks {
  private readonly logger = new Logger(JournalEntriesImportTarget.name);
  private readonly reader: AccountingTableReader;
  private readonly loading = new WeakMap<object, Loading>();

  readonly key = 'journal_entries' as const;
  readonly movements: readonly MovementKind[] = ['journal_entry'];
  readonly fields = JOURNAL_ENTRIES_IMPORT_FIELDS;
  readonly relations: readonly RelationSpec[] = [];
  readonly dependsOn = ['chart_of_accounts', 'opening_balances'] as const;
  /** The number of a voucher repeats in every line of it. */
  readonly matchKeys = [] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.journal_entries.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.journal_entries.revert as readonly string[];
  readonly atomicity = 'table' as const;
  readonly undo = 'exact' as const;
  readonly decisionKinds = JOURNAL_DECISION_KINDS;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly entries: Pick<JournalEntriesService, 'importEntries' | 'renumberProvisionalEntries'>,
    private readonly periods: Pick<FiscalPeriodsService, 'create' | 'findOpenPeriodForDate'>,
    private readonly fiscalScope: Pick<FiscalScopeService, 'findFiscalAccountingEntityId' | 'resolveAccountingEntityForFiscal' | 'getFiscalScope'>,
    private readonly mappings: Pick<AccountMappingService, 'resolve'>,
    private readonly readiness: Pick<FiscalProcessReadinessService, 'isProcessReady'>,
    chart: () => ComingChartReader | null = () => null,
    private readonly opening: () => ComingOpeningReader | null = () => null,
    private readonly reversal: ImportEntryReversalAdapter = new ImportEntryReversalAdapter(),
    private readonly stock: InitialStockEntries = new InitialStockEntries(reversal),
    private readonly orgStock: () => OrgStockReader | null = () => null,
  ) {
    this.reader = new AccountingTableReader(prisma, this.key, chart);
  }

  /** D13: accounting is always high impact. */
  impact(): 'high' {
    return 'high';
  }

  private base(): Db {
    return this.prisma.withoutScope() as unknown as Db;
  }

  // ── Reads (every one with its tenant) ──────────────────────────────────────

  /** Latest cut-off of the live openings, the one of this run included. */
  private async openingOf(db: Db, tenant: Tenant, entity_id: number | null, info: TableInfo, loading: boolean) {
    const found = entity_id === null
      ? []
      : (await findExistingOpenings(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id })).filter((o) => o.status === 'posted');
    const loaded = found.some((o) => o.kind === 'import' && o.source_id === info.run_id);
    const coming = loading || loaded || !info.targets.has('opening_balances') ? null : ((await this.opening()?.comingOpening(db, tenant, entity_id, info.run_id)) ?? null);
    const dates = [...found.map((o) => o.entry_date), ...(coming ? [coming.date] : [])].sort();
    return { cutoff: dates.at(-1) ?? null, entry_ids: found.map((o) => o.entry_id), coming };
  }

  /** Posted automatic entries by period: not the initial stock (its own question) nor the reversals. */
  private async autosOf(db: Db, tenant: Tenant, entity_id: number | null): Promise<JournalPlanInput['autos']> {
    if (entity_id === null) return [];
    const found = await query<{ period_id: number; name: string; n: number }>(
      db,
      importScopedSql`SELECT p."id" AS period_id, p."name", COUNT(*)::int AS n
        FROM "accounting_entries" e JOIN "fiscal_periods" p ON p."id" = e."fiscal_period_id"
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'e')} AND e."accounting_entity_id" = ${entity_id}
          AND e."status"::text = 'posted' AND starts_with(e."entry_type"::text, 'auto_') AND COALESCE(e."source_type", '') <> 'reversal'
          AND NOT (e."source_type" = 'inventory.adjusted' AND EXISTS (SELECT 1 FROM "inventory_adjustments" a
            WHERE a."id" = e."source_id" AND a."organization_id" = e."organization_id" AND a."adjustment_type"::text = 'initial_load'))
        GROUP BY p."id", p."name" ORDER BY MIN(p."start_date")`,
    );
    return found.map((r) => ({ period_id: Number(r.period_id), name: r.name, count: Number(r.n) }));
  }

  /** Code that starts the inventory accounts, by the mapping of the store (never one written here). */
  private async inventoryPrefix(tenant: Tenant, entity_id: number | null): Promise<string> {
    // Without accounting yet there is nothing in the books to compare with.
    const resolved = entity_id === null ? null : await this.mappings.resolve({ ...tenant, mapping_key: INVENTORY_KEY, accounting_entity_id: entity_id });
    return (resolved?.account_code ?? DEFAULT_ACCOUNT_MAPPINGS[INVENTORY_KEY].code).slice(0, SUBTREE_DIGITS);
  }

  /** Net of live entries by day. One brought back by hand is voided and still counts. */
  private netOf(db: Db, tenant: Tenant, prefix: string, entry_ids: readonly number[]): Promise<DatedAmount[]> {
    return this.booksOf(db, tenant, null, prefix, entry_ids);
  }

  private async booksOf(db: Db, tenant: Tenant, entity_id: number | null, prefix: string, entry_ids: readonly number[] | null): Promise<DatedAmount[]> {
    const found = await query<{ day: Date; net: Prisma.Decimal }>(
      db,
      importScopedSql`SELECT date_trunc('day', e."entry_date") AS day, SUM(l."debit_amount" - l."credit_amount") AS net
        FROM "accounting_entry_lines" l
        JOIN "accounting_entries" e ON e."id" = l."entry_id"
        JOIN "chart_of_accounts" c ON c."id" = l."account_id"
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'e')}
          ${entity_id === null ? Prisma.empty : Prisma.sql`AND e."accounting_entity_id" = ${entity_id}`}
          AND e."status"::text IN ('posted', 'voided') AND starts_with(c."code", ${prefix})
          ${entry_ids === null ? Prisma.empty : Prisma.sql`AND e."id" = ANY(${[...entry_ids]}::int[])`}
        GROUP BY 1 ORDER BY 1`,
    );
    return found.map((r) => ({ date: isoDay(new Date(r.day)), net: new Prisma.Decimal(r.net) }));
  }

  /**
   * Stores whose initial stock this run also brings with its entry: it is not
   * in the books until it loads. `0` = the central warehouse.
   */
  private async comingStock(db: Db, tenant: Tenant, run_id: number, shared: number | null): Promise<number[]> {
    const store = { store_id: tenant.store_id };
    const sheets = await query<{ id: string; target_key: string }>(
      db,
      importScopedSql`SELECT t."id"::text AS id, t."target_key" FROM "import_tables" t
          WHERE t."run_id" = ${run_id} AND ${tenantSql(store, 't')} AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'applied', 'failed']}::text[])
            AND (t."decided_by" -> 'replaced_by') IS NULL
            AND ((t."target_key" IN ('inventory_adjustments', ${ORG_STOCK}) AND t."movement" = 'initial_stock')
              OR t."column_map" @> '[{"movement": "initial_stock"}]'::jsonb)
        ORDER BY t."id"`,
    );
    if (sheets.length === 0) return [];
    const [silenced] = await query<{ suggested: unknown }>(
      db,
      importScopedSql`SELECT d."suggested" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND ${tenantSql(store, 'd')} AND d."kind" = 'opening_includes_subledgers' AND d."status" = 'resolved'
          AND COALESCE(d."chosen" ->> 'value', d."chosen" #>> '{}') = 'yes' LIMIT 1`,
    );
    // «Sí» leaves without an entry only the stock of the stores the card named.
    const without = silenced ? subledgersStoresOf(silenced.suggested) : null;
    if (silenced && !without) return [];
    const out = new Set<number>();
    for (const { id, target_key } of sheets) {
      if (target_key !== ORG_STOCK) out.add(tenant.store_id);
      else for (const store_id of await this.orgStockStores(db, tenant, id)) out.add(store_id);
    }
    // With books per store, the entries of the other stores go to their own.
    return [...out]
      .filter((id) => (shared !== null || id === tenant.store_id) && !without?.has(id === CENTRAL ? null : id))
      .sort((a, b) => a - b);
  }

  private async orgStockStores(db: Db, tenant: Tenant, table_id: string): Promise<number[]> {
    const rows = await this.reader.tableRows(db, tenant.store_id, table_id);
    const stores = (await this.orgStock()?.affectedStoreIds(rows)) ?? [tenant.store_id];
    const [central] = await query<{ named: boolean }>(
      db,
      importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_staging_rows" s JOIN "inventory_locations" w
          ON lower(btrim(s."data" ->> 'location')) IN (lower(btrim(w."code")), lower(btrim(w."name")))
          WHERE s."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id: tenant.store_id }, 's')} AND s."excluded" = false
            AND ${tenantSql({ organization_id: tenant.organization_id }, 'w')} AND w."store_id" IS NULL AND w."is_active" = true) AS named`,
    );
    return central?.named ? [...stores, CENTRAL] : stores;
  }

  private groupsOf(loads: readonly InitialStockLoad[]): Map<string, InitialStockLoad[]> {
    const out = new Map<string, InitialStockLoad[]>();
    for (const load of loads) {
      const key = this.groupKey(load);
      const group = out.get(key);
      if (group) group.push(load);
      else out.set(key, [load]);
    }
    return out;
  }

  /** One import, or one day, of a store (§6.5.1 point 1.1). */
  private groupKey = (load: Pick<InitialStockLoad, 'run_id' | 'date' | 'store_id'>): string =>
    `${load.run_id !== null ? `r${load.run_id}` : `d${load.date.replace(/-/g, '')}`}s${load.store_id}`;

  private describeGroups(groups: ReadonlyMap<string, readonly InitialStockLoad[]>, store_id: number, run_id: number): InitialStockGroup[] {
    return [...groups].map(([key, loads]) => {
      const dates = loads.map((l) => l.date).sort();
      const by_day = new Map<string, Prisma.Decimal>();
      for (const l of loads) by_day.set(l.date, (by_day.get(l.date) ?? new Prisma.Decimal(0)).plus(l.amount));
      const [first] = loads;
      const from = first.run_number !== null ? `Importación #${first.run_number}` : `Carga del ${formatDay(first.date)}`;
      return {
        key,
        label: `${from} · ${first.store_name}`,
        store_name: first.store_name,
        from: dates[0],
        to: dates[dates.length - 1],
        count: loads.length,
        amounts: [...by_day].map(([date, net]) => ({ date, net })),
        own: first.run_id === run_id,
        foreign: first.store_id !== store_id,
        blocks: loads.flatMap((l) => {
          const problem = l.out ? null : factsProblem(l.facts);
          return problem ? [{ entry_number: l.facts.entry_number, message: problem.message }] : [];
        }),
      };
    });
  }

  /** What the cards said when the person answered them: nothing else was accepted. */
  private async answeredOf(db: Db, store_id: number, run_id: number, table_id: string): Promise<NonNullable<JournalPlanInput['answered']>> {
    const cards = await query<{ kind: string; suggested: unknown }>(
      db,
      importScopedSql`SELECT d."kind", d."suggested" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND d."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 'd')}
          AND d."kind" IN ('opening_overlap', 'auto_entries_overlap', 'period') AND d."status" = 'resolved'
        ORDER BY d."id"`,
    );
    const details = (kind: string) => record(record(cards.filter((c) => c.kind === kind).at(-1)?.suggested).details);
    const items = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(record) : []);
    const cutoff = details('opening_overlap').cutoff_date;
    const overlap = details('auto_entries_overlap');
    const { periods } = details('period');
    return {
      cutoff_date: typeof cutoff === 'string' ? cutoff : null,
      new_periods: Array.isArray(periods) ? periods.map(String) : [],
      periods: items(overlap.periods).map((p) => Number(p.id)),
      groups: items(overlap.groups).map((g) => String(g.key)),
    };
  }

  /** Groups the person picked to see their figures: the card keeps them until it is answered. */
  private async pickedOf(db: Db, store_id: number, run_id: number, table_id: string): Promise<string[]> {
    const [card] = await query<{ suggested: unknown }>(
      db,
      importScopedSql`SELECT d."suggested" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND d."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 'd')}
          AND d."kind" = 'auto_entries_overlap' AND d."status" <> 'obsolete'
        ORDER BY d."id" DESC LIMIT 1`,
    );
    const { picked } = record(record(card?.suggested).details);
    return Array.isArray(picked) ? picked.map(String) : [];
  }

  /**
   * What the other sheets of entries of this import leave in inventory
   * (§6.5.1 point 1.1 compares the file, not one sheet): the ones already
   * loaded, from the books; the rest, as they would load now.
   */
  private async siblingsOf(db: Db, tenant: Tenant, info: TableInfo, table_id: string, prefix: string, base: JournalPlanInput, loading: boolean) {
    const out = { loaded: [] as DatedAmount[], coming: [] as DatedAmount[], last: null as string | null };
    if (info.siblings.length === 0) return out;
    const live = await this.stock.historical(db, { id: info.run_id, organization_id: tenant.organization_id }, prefix);
    const posted = live.filter((e) => e.table_id !== table_id).map((e) => e.entry_id);
    if (posted.length > 0) out.loaded = await this.netOf(db, tenant, prefix, posted);
    const dates = out.loaded.map((a) => a.date);
    for (const { id, status } of info.siblings) {
      // The ones after this one may be tried again by the same load.
      if (status === 'applied' || (status === 'failed' && !(loading && BigInt(id) > BigInt(table_id)))) continue;
      const plan = planJournalEntries({
        ...base,
        rows: await this.reader.tableRows(db, tenant.store_id, id),
        decisions: await this.reader.answersOf(db, tenant.store_id, info.run_id, id),
        stock: { prefix, groups: [], books: [], opening: [] },
        kept_out: loading ? await this.reader.leftOutRows(db, tenant.store_id, id) : undefined,
        answered: undefined,
        picked: undefined,
      });
      dates.push(...plan.entries.map((e) => e.date));
      out.coming.push(...plan.entries.filter((e) => e.moves_inventory).map((e) => ({ date: e.date, net: e.inventory })));
    }
    out.last = dates.sort().at(-1) ?? null;
    return out;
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
    moment: Moment,
  ): Promise<Evaluation> {
    const loading = moment !== false;
    const info = await this.reader.tableInfo(db, tenant, table_id);
    const accounts = await this.reader.planAccounts(db, tenant.organization_id, entity_id);
    if (!loading) await this.reader.addComingAccounts(db, tenant, entity_id, info, accounts);
    const opening = await this.openingOf(db, tenant, entity_id, info, loading);
    const prefix = await this.inventoryPrefix(tenant, entity_id);
    const moves_inventory = rows.some((r) => normalizeChartCode(r.data?.account_code)?.startsWith(prefix));
    const shared = await storesSharingBooks(db, this.fiscalScope, tenant.organization_id);
    const may_void = mayInBooks(person.granted, VOID_ENTRIES, shared);
    const base: JournalPlanInput = {
      rows,
      accounts,
      decisions,
      calendar: entity_id === null ? { periods: [], locked_years: new Set(), declarations: [] } : await this.reader.calendar(db, tenant.organization_id, entity_id),
      may_create: mayCreatePeriod(person.granted, shared),
      may_void,
      shared_stores: shared,
      accounting_excluded: info.puc_seed === CHART_DECISION_VALUES.puc_seed.exclude && info.chart_tables.length > 0,
      not_ready: [],
      opening_cutoff: opening.cutoff,
      autos: await this.autosOf(db, tenant, entity_id),
      stock: null,
    };
    let loads: InitialStockLoad[] = [];
    let stock: InitialStockInput = { prefix, groups: [], books: [], opening: [] };
    if (moves_inventory && entity_id !== null) {
      // What any sheet of this import took out was there when the person compared.
      const registers = await this.stock.registers(db, { id: info.run_id, store_id: tenant.store_id }, { outstanding: true });
      const taken = new Set(registers.flatMap((r) => r.loads).filter((l) => l.restored_by === null).map((l) => l.entry_id));
      loads = await this.stock.live(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id }, prefix, taken);
      const groups = this.describeGroups(this.groupsOf(loads), tenant.store_id, info.run_id);
      if (!loading) groups.push(...(await this.comingGroups(db, tenant, info.run_id, shared)));
      if (groups.length > 0) {
        const opened = opening.entry_ids.length > 0 ? await this.booksOf(db, tenant, entity_id, prefix, opening.entry_ids) : [];
        const coming = opening.coming;
        const brought = coming
          ? coming.lines.filter((l) => l.account_code.startsWith(prefix)).map((l) => ({ date: coming.date, net: l.debit.minus(l.credit) }))
          : [];
        const siblings = await this.siblingsOf(db, tenant, info, table_id, prefix, base, loading);
        stock = {
          prefix,
          groups,
          // As they were before this import: with what it took out and without what its other sheets loaded.
          books: [
            ...(await this.booksOf(db, tenant, entity_id, prefix, null)),
            ...brought,
            ...loads.filter((l) => l.out).map((l) => ({ date: l.date, net: l.amount })),
            ...siblings.loaded.map((l) => ({ date: l.date, net: l.net.negated() })),
          ],
          opening: [...opened, ...brought],
          siblings: [...siblings.loaded, ...siblings.coming],
          siblings_last: siblings.last,
        };
      }
    }
    const input: JournalPlanInput = {
      ...base,
      stock,
      ...(loading
        ? { answered: await this.answeredOf(db, tenant.store_id, info.run_id, table_id), kept_out: await this.reader.leftOutRows(db, tenant.store_id, table_id) }
        : {
            picked: await this.pickedOf(db, tenant.store_id, info.run_id, table_id),
            excluded_rows: await this.reader.tableRows(db, tenant.store_id, table_id, { excluded: true }),
          }),
    };
    let plan = planJournalEntries(input);
    if (!input.accounting_excluded) {
      const not_ready = await this.missingOf(tenant, info, plan, moment);
      if (not_ready.length > 0) plan = planJournalEntries({ ...input, not_ready });
    }
    const chosen = new Set(plan.revert_groups);
    return {
      plan,
      entity_id,
      prefix,
      to_take_out: loads.filter((l) => !l.out && chosen.has(this.groupKey(l))),
      may_void,
    };
  }

  private async comingGroups(db: Db, tenant: Tenant, run_id: number, shared: number | null): Promise<InitialStockGroup[]> {
    const coming = await this.comingStock(db, tenant, run_id, shared);
    if (coming.length === 0) return [];
    const stores = await db.stores.findMany({ where: { id: { in: coming }, organization_id: tenant.organization_id }, select: { id: true, name: true } });
    const today = localDateString(new Date(), DEFAULT_STORE_TIMEZONE);
    return coming.map((store_id) => {
      const name = store_id === CENTRAL ? CENTRAL_NAME : (stores.find((s) => s.id === store_id)?.name ?? '');
      return {
        key: `r${run_id}s${store_id}`,
        label: ['Esta importación', name].filter(Boolean).join(' · '),
        store_name: name,
        from: today,
        to: today,
        count: 1,
        amounts: [],
        coming: true,
        foreign: store_id !== tenant.store_id,
        blocks: [],
      };
    });
  }

  /** What accounting lacks; the preview leaves out what this import brings (§6.1). */
  private async missingOf(tenant: Tenant, info: TableInfo, plan: JournalPlan, moment: Moment) {
    const loading = moment !== false;
    const date = plan.entries.map((e) => e.date).sort().at(-1) ?? localDateString(new Date(), DEFAULT_STORE_TIMEZONE);
    const { missing } = await this.readiness.isProcessReady('manual_journal_entry', { ...tenant, date: new Date(`${date}T00:00:00Z`) });
    const brings_chart = !loading && (info.chart_tables.length > 0 || info.puc_seed === CHART_DECISION_VALUES.puc_seed.seed);
    return missing.filter((m) => {
      if (m.code === 'CHART_OF_ACCOUNTS') return !brings_chart;
      // Each entry already says why by itself: its card, or the reason it stays out.
      // Loading, the period it lacks may be one nobody created because another card asks again.
      if (m.code === 'FISCAL_PERIOD') return moment === true && plan.entries.length > 0 && !plan.pending;
      return true;
    });
  }

  // ── Preview ────────────────────────────────────────────────────────────────

  private async preview(rows: ImportStagingRow[], scope: ImportValidateScope & ImportValidationPass): Promise<JournalPlan> {
    // The staging validates the table in pages: one evaluation serves them all.
    const known = scope.pass?.get(this.key) as JournalPlan | undefined;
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
    return live.map((row): ImportRowValidation => {
      const outcome = plan.rows.get(row.id);
      if (!outcome) {
        const issues: ImportRowIssue[] = [{ code: 'not_evaluated', message: 'No se pudo evaluar la fila.', severity: 'error' }];
        return { row_id: row.id, status: 'error', action: 'error', existing_id: null, data: row.data, issues };
      }
      return {
        row_id: row.id,
        status: outcome.issues.length > 0 ? 'warning' : 'valid',
        action: outcome.action,
        existing_id: null,
        // The load decides again from the stored row: the figures stay as the file wrote them.
        data: { ...row.data, ...(outcome.account_code ? { account_code: outcome.account_code } : {}) },
        issues: outcome.issues,
      };
    });
  }

  /** Cards of the whole table (read-only; the staging persists them). */
  async decisionCards(scope: ImportValidateScope & ImportValidationPass): Promise<JournalCard[]> {
    return (await this.preview([], scope)).cards;
  }

  async tableNotices(scope: ImportValidateScope & ImportValidationPass): Promise<ImportTableNotice[]> {
    return (await this.preview([], scope)).notices;
  }

  /** Every line of a voucher goes in the same page. */
  async previewTree(rows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    const groups = new Map<string, ImportStagingRow[]>();
    for (const row of rows) {
      if (row.status === 'excluded' || row.status === 'error') continue;
      const key = journalGroupKey(row);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    return [...groups].map(([group_key, group]) => ({ head_row_id: group[0].id, group_key, row_ids: group.map((r) => r.id) }));
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  loadPermissions({ organization_id }: Pick<Tenant, 'organization_id'>): Promise<string[]> {
    return sharedLoadPermissions(this.base(), this.fiscalScope, this.key, organization_id);
  }

  /**
   * Committed steps before the table (§6.1, §6.5.1 point 1.3): the periods the
   * person accepted and, when they are too many for one transaction, the
   * initial loads to take out. Nothing is taken out while the table could not
   * load. Idempotent; a refusal is told by {@link applyPage} on the rows.
   */
  async prepareTable(
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id' | 'run_id' | 'public_id'>,
    decisions: Decisions,
    granted: Granted = [],
    control?: ImportPrepareControl,
  ): Promise<void | 'stopped'> {
    if (!control) return;
    const db = this.base();
    const tenant = { organization_id: snapshot.organization_id, store_id: snapshot.store_id };
    const person: Person = { user_id: snapshot.user_id, granted };
    const table_id = control.table_id.toString();
    const entity_id = await this.fiscalScope.findFiscalAccountingEntityId(tenant);
    const rows = await this.reader.tableRows(db, tenant.store_id, table_id);
    let found = await this.evaluate(db, tenant, entity_id, table_id, rows, decisions, person, 'before_periods');
    // Without the permission (taken away since the person accepted) the plan creates none.
    // With another card unanswered the table does not load: its periods would stay open and empty.
    if (found.plan.create_periods.length > 0 && decisions.period && !found.plan.pending) {
      for (const period of found.plan.create_periods) {
        if (await this.periods.findOpenPeriodForDate(new Date(`${period.start_date}T00:00:00Z`))) continue;
        try {
          await this.periods.create(period);
          this.logger.log(`journal import ${snapshot.public_id}: period ${period.name} created`);
        } catch (error) {
          if (!(error instanceof ConflictException) && !refusal(error)) throw error;
          this.logger.warn(`journal import ${snapshot.public_id}: period ${period.name} not created: ${(error as Error).message}`);
        }
      }
      found = await this.evaluate(db, tenant, entity_id, table_id, rows, decisions, person, true);
    }
    const { plan, to_take_out, prefix } = found;
    const run = await this.runOf(db, { id: snapshot.run_id, store_id: snapshot.store_id });
    if (plan.pending || entity_id === null || plan.revert_groups.length === 0 || !found.may_void) return;
    const unposted = await this.stock.unposted(db, run);
    if (unposted.pending + unposted.failed > 0) return;
    const taken = (await this.stock.register(db, run, control.table_id))?.loads.length ?? 0;
    // A load cut halfway goes on by pages, whatever is left.
    if (to_take_out.length === 0 || (to_take_out.length <= INITIAL_STOCK_IN_TABLE_MAX && taken === 0)) return;
    const scope = { organization_id: tenant.organization_id, accounting_entity_id: entity_id };
    const amounts = new Map(to_take_out.map((l) => [l.entry_id, l.amount]));
    const ids = to_take_out.map((l) => l.entry_id);
    await control.report('Inventario inicial revertido, falta publicar los asientos');
    for (let at = 0; at < ids.length; at += INITIAL_STOCK_PAGE) {
      const page = ids.slice(at, at + INITIAL_STOCK_PAGE);
      try {
        await this.serializable(async (tx, attempt) => {
          await control.assertOwner(tx);
          await this.stock.takeOut(tx, run, scope, control.table_id, prefix, page, amounts, attempt);
        });
      } catch (error) {
        if (!(error instanceof InitialStockBlockedError)) throw error;
        // The table finds it still counting and does not load; what went out comes back when the run ends.
        this.logger.warn(`journal import ${snapshot.public_id}: initial stock not taken out: ${error.message}`);
        return;
      }
      if (at + INITIAL_STOCK_PAGE < ids.length && (await control.shouldStop())) return 'stopped';
    }
  }

  /** One page of reversals: its own transaction, run again on a conflict. */
  private serializable<T>(fn: (tx: Db, attempt: EntryReversalAttempt) => Promise<T>): Promise<T> {
    const client = this.prisma.withoutScope() as unknown as {
      $transaction<R>(fn: (tx: Db) => Promise<R>, options: { isolationLevel: Prisma.TransactionIsolationLevel; timeout: number; maxWait: number }): Promise<R>;
    };
    return withEntryReversalRetry(
      (attempt) =>
        client.$transaction((tx) => fn(tx, attempt), {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          ...IMPORT_LIMITS.tx.accountingTable,
        }),
      { delays_ms: IMPORT_LIMITS.p2034Backoff, logger: this.logger },
    );
  }

  private async runOf(db: Db, where: { id: number; store_id: number } | { public_id: string; store_id: number }): Promise<InitialStockRun> {
    return db.import_runs.findFirstOrThrow({ where, select: RUN_SELECT });
  }

  async applyPage(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    try {
      return await this.write(rows, ctx as ImportApplyPageCtx);
    } catch (error) {
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw refusal(error) ?? error;
    }
  }

  /** Decides the whole table with the first page of the transaction: later pages would see its own entries. */
  private async open(rows: ImportStagingRow[], ctx: ImportApplyPageCtx): Promise<Loading> {
    const { tx, snapshot } = ctx;
    const known = this.loading.get(tx);
    if (known) return known;
    const { decisions } = ctx.options;
    const person: Person = { user_id: snapshot.user_id, granted: ctx.options.granted ?? [] };
    const tenant = { organization_id: snapshot.organization_id, store_id: snapshot.store_id };
    const table_id = String(rows[0].table_id);
    const { id: entity_id } = await this.fiscalScope.resolveAccountingEntityForFiscal({ ...tenant, tx });
    const run = await this.runOf(tx, { public_id: ctx.run_public_id, store_id: tenant.store_id });
    const all = await this.reader.tableRows(tx, tenant.store_id, table_id);
    const found = await this.evaluate(tx, tenant, entity_id, table_id, all, decisions, person, true);
    const { plan, to_take_out } = found;
    if (!found.may_void && readAutoEntriesChoice(decisions.auto_entries_overlap)?.stock?.kind === 'revert') {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, 'No tienes permiso para anular asientos: no se puede revertir la carga inicial.');
    }
    if (plan.pending?.kind === 'fiscal_not_ready') throw new ImportTableError('IMPORT_FISCAL_NOT_READY', plan.pending.message);
    if (plan.pending) throw new ImportTableError('decision_required', await this.whyAsksAgain(tx, tenant.store_id, run.id, table_id, plan.pending));
    const [missing] = plan.create_periods;
    if (missing) throw new ImportTableError('IMPORT_ROW_INVALID', `Ningún periodo abierto cubre ${missing.name}: créalo en Contabilidad → Periodos y vuelve a cargar`);
    const scope = { organization_id: tenant.organization_id, accounting_entity_id: entity_id };
    if (plan.revert_groups.length > 0) {
      const { pending, failed } = await this.stock.unposted(tx, run);
      if (failed > 0) {
        throw new ImportTableError('IMPORT_TABLE_INITIAL_STOCK_PENDING', `No se pudo contabilizar el inventario inicial de esta importación (${failed} sin asiento): resuélvelo en Contabilidad y vuelve a cargar los asientos`);
      }
      if (pending > 0) {
        throw new ImportTableError('IMPORT_TABLE_INITIAL_STOCK_PENDING', 'El inventario inicial de esta importación todavía se está contabilizando; vuelve a cargar los asientos en un momento');
      }
    }
    if (to_take_out.length > INITIAL_STOCK_IN_TABLE_MAX) {
      throw new ImportTableError('IMPORT_TABLE_INITIAL_STOCK_BLOCKED', 'No se pudo revertir todo el inventario inicial elegido; revisa la importación y vuelve a cargar');
    }
    const loading: Loading = {
      ...found,
      tenant,
      scope,
      run,
      table_id: BigInt(table_id),
      by_row: new Map(plan.entries.flatMap((e) => e.row_ids.map((id) => [id, e] as const))),
      parties: await this.reader.partiesOf(tx, tenant, plan.entries.flatMap((e) => e.lines)),
      pages: 0,
    };
    this.loading.set(tx, loading);
    return loading;
  }

  /** What changed since the person answered: they already said yes to a card, and nobody asked for another one. */
  private async whyAsksAgain(db: Db, store_id: number, run_id: number, table_id: string, card: JournalCard): Promise<string> {
    const again = 'Revisa la importación y vuelve a cargar';
    if (card.kind === 'auto_entries_overlap') {
      const { periods } = await this.answeredOf(db, store_id, run_id, table_id);
      const listed = record(card.details).periods;
      const arrived = (Array.isArray(listed) ? listed.map(record) : []).filter((p) => !periods.includes(Number(p.id)));
      if (arrived.length > 0) {
        const n = arrived.reduce((total, p) => total + Number(p.count), 0);
        const where = arrived.map((p) => String(p.name)).join(', ');
        return `Después de que revisaste, Vendix contabilizó ${n === 1 ? '1 asiento automático' : `${n} asientos automáticos`} en ${where} (por ejemplo, con otra hoja de esta misma importación). Tus asientos de ${arrived.length === 1 ? 'ese periodo' : 'esos periodos'} quedarían dos veces, así que esta hoja no se cargó. ${again}: te preguntará si los excluyes o los importas igual`;
      }
    }
    return `${card.message}. ${again}`;
  }

  private async write(rows: ImportStagingRow[], ctx: ImportApplyPageCtx): Promise<ImportApplyRowResult[]> {
    const { tx } = ctx;
    const table = await this.open(rows, ctx);
    const by_id = new Map(rows.map((r) => [r.id, r]));
    // The preview left it out: it stays out although the reason is gone.
    const kept_out = (r: ImportStagingRow): boolean => r.action === 'skip';
    const page = new Set<JournalEntryPlan>();
    for (const row of rows) {
      const entry = table.by_row.get(row.id);
      if (entry) page.add(entry);
    }
    const entries = [...page];
    // All or nothing: an entry the person saw as loading never disappears in silence.
    const lost = rows.filter((r) => !kept_out(r) && !table.by_row.has(r.id));
    if (lost.length > 0) {
      return lost.map((r) => ({
        row_id: BigInt(r.id),
        status: 'error',
        error: { code: 'IMPORT_ROW_INVALID', message: table.plan.rows.get(r.id)?.issues[0]?.message ?? 'El asiento cambió desde la vista previa: revisa la importación.' },
      }));
    }
    const items = await this.insertItems(tx, table, entries, by_id);
    if (entries.length > 0) {
      table.pages += 1;
      const written = await this.entries.importEntries(
        entries.map((entry) => ({
          reference: entry.reference,
          entry_date: entry.date,
          fiscal_period_id: entry.period_id as number,
          description: entry.description,
          lines: entry.lines.map((line) => ({
            account_id: line.account_id as number,
            description: line.description?.slice(0, 500) ?? null,
            debit_amount: line.debit.toNumber(),
            credit_amount: line.credit.toNumber(),
            ...this.reader.partyOf(line, table.parties),
          })),
        })),
        {
          tx,
          post: true,
          entry_type: 'manual',
          source_type: JOURNAL_SOURCE_TYPE,
          source_id: items.map(Number),
          // Entries of a run are numbered by page: the count starts again in each call.
          provisional_number_prefix: `${provisionalPrefix(ctx.run_public_id)}${table.pages}-`,
        },
      );
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_run_items" i SET "entity_id" = v.entry_id
          FROM unnest(${items}::bigint[], ${written.map((w) => w.entry_id)}::int[]) AS v(item_id, entry_id)
          WHERE i."id" = v.item_id AND i."run_id" = ${table.run.id} AND ${tenantSql({ store_id: table.tenant.store_id }, 'i')}`,
      );
      await recordItemRows(tx, table.tenant.store_id, entries.flatMap((entry, i) => entry.lines.map((line) => ({ item_id: items[i], row_id: line.row_id }))));
      const heads = new Map(entries.map((entry, i) => [entry.lines[0].row_id, { entry, id: written[i].entry_id }]));
      const entry_of = new Map(entries.flatMap((entry, i) => entry.lines.map((line) => [line.row_id, written[i].entry_id] as const)));
      return rows.map((r): ImportApplyRowResult => {
        const head = heads.get(r.id);
        if (kept_out(r)) return { row_id: BigInt(r.id), status: 'skipped' };
        // In the item of its entry, and its result says which one it is.
        if (!head) return { row_id: BigInt(r.id), status: 'created', entity_id: entry_of.get(r.id), items: [] };
        return {
          row_id: BigInt(r.id),
          status: 'created',
          entity_id: head.id,
          item_action: 'posted',
          effects: [{ kind: 'accounting_entry', ref_table: 'accounting_entries', ref_id: head.id, amount: head.entry.debits.toFixed(2), ref_status: 'posted' }],
        };
      });
    }
    return rows.map((r) => ({ row_id: BigInt(r.id), status: 'skipped' }));
  }

  /**
   * The item goes before its entry, so the entry can point to it (§6.1): one
   * `source_id` per entry is what lets a run publish several of the same
   * entity. The runner completes the item when the row answers.
   */
  private async insertItems(tx: Db, table: Loading, entries: readonly JournalEntryPlan[], rows: ReadonlyMap<number, ImportStagingRow>): Promise<bigint[]> {
    if (entries.length === 0) return [];
    const input = entries.map((entry, n) => ({ n, row_ref: rows.get(entry.lines[0].row_id)?.row_ref ?? null, group_key: entry.key.slice(0, 120) }));
    const found = await query<{ id: bigint }>(
      tx,
      importScopedSql`INSERT INTO "import_run_items" ("run_id", "store_id", "organization_id", "table_id", "row_ref", "entity", "entity_id", "action", "movement", "group_key", "undo_mode")
        SELECT r."id", r."store_id", r."organization_id", ${table.table_id}, v.row_ref, ${this.key}, NULL, 'posted', 'journal_entry', v.group_key, 'exact'
        FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb) AS v(n int, row_ref text, group_key text)
        JOIN "import_runs" r ON r."id" = ${table.run.id} AND ${tenantSql({ store_id: table.tenant.store_id }, 'r')}
        ORDER BY v.n RETURNING "id"`,
    );
    const ids = found.map((r) => BigInt(r.id)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (ids.length !== entries.length) throw new Error(`import run ${table.run.id}: ${ids.length} items for ${entries.length} entries`);
    if (ids.some((id) => id > SOURCE_ID_MAX)) {
      throw new ImportTableError(ErrorCodes.IMPORT_TABLE_SOURCE_ID_RANGE.code, ErrorCodes.IMPORT_TABLE_SOURCE_ID_RANGE.devMessage);
    }
    return ids;
  }

  /**
   * Last steps before the commit (§6.1, §6.5.1 point 1.3): the initial stock
   * goes out, then the final numbers. Both take the numbering lock, so they
   * wait until every entry is written.
   */
  async finishTable(ctx: ApplyCtx): Promise<void> {
    const { tx } = ctx;
    const { organization_id, store_id } = ctx.snapshot;
    const table = this.loading.get(tx);
    this.loading.delete(tx);
    try {
      if (table && table.plan.revert_groups.length > 0) await this.takeOutInTable(tx, table);
      const { id } = await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id, tx });
      if (table && table.plan.entries.length > 0) {
        const events = groupedEvents(tx);
        await this.entries.renumberProvisionalEntries(events.tx, id, provisionalPrefix(ctx.run_public_id));
        await events.save();
      }
    } catch (error) {
      if (isEntryNumberConflict(error)) throw numberConflict();
      if (error instanceof InitialStockBlockedError) {
        throw new ImportTableError('IMPORT_TABLE_INITIAL_STOCK_BLOCKED', `No se revirtió el inventario inicial: ${error.message}`);
      }
      throw refusal(error) ?? error;
    }
  }

  private async takeOutInTable(tx: Db, table: Loading): Promise<void> {
    const { run, scope, table_id, prefix, to_take_out } = table;
    const amounts = new Map(to_take_out.map((l) => [l.entry_id, l.amount]));
    await this.stock.takeOut(tx, run, scope, table_id, prefix, to_take_out.map((l) => l.entry_id), amounts);
    // The ones that went out by pages, or with another sheet: still out, and in open periods.
    const ids = (await this.stock.registers(tx, run, { outstanding: true })).flatMap((r) => r.loads).filter((l) => l.restored_by === null && !l.stock_undone).map((l) => l.entry_id);
    await this.stock.holdPeriods(tx, scope, ids);
    const chains = await readEntryChains(tx, scope, ids);
    const facts = await this.stock.facts(tx, scope, ids);
    for (const id of ids) {
      const own = facts.get(id);
      if (chains.get(id)?.kind !== 'reverted' || !own) throw new InitialStockBlockedError('changed_after_import', id, `el asiento ${own?.entry_number ?? id} volvió a contar`);
      if (!own.period_open) throw new InitialStockBlockedError('period_closed', id, `el periodo ${own.period_name} se cerró`);
    }
  }

  /**
   * End of a load or of an undo (§6.5.1 points 1.3 and 1.4): the initial stock
   * this run took out counts again when its entries were not published or are
   * all undone. Idempotent. Thousands of loads take many pages: `goOn` is
   * asked before each one but the first, and a `false` leaves the rest as it is.
   */
  async settle(run: { id: number; store_id: number }, goOn?: () => Promise<boolean>): Promise<{ restored: number; waiting: number }> {
    const db = this.base();
    const found = await this.runOf(db, { id: run.id, store_id: run.store_id });
    let pages = 0;
    const sheets = await this.stock.settle(db, found, async (fn) => {
      if (goOn && pages > 0 && !(await goOn())) throw new InitialStockLeftError();
      pages += 1;
      return this.serializable(fn);
    });
    for (const { table_id, waiting } of sheets) await this.tellWaiting(db, found, table_id, waiting);
    return { restored: sheets.reduce((n, s) => n + s.restored, 0), waiting: sheets.reduce((n, s) => n + s.waiting, 0) };
  }

  /** The person reads in the sheet that part of the initial stock is still out, until it is back. */
  private async tellWaiting(db: Db, run: InitialStockRun, table_id: bigint, waiting: number): Promise<void> {
    const key = IMPORT_TARGET_NOTICES.initialStockWaiting;
    const loads = `${waiting === 1 ? 'Falta 1 carga' : `Faltan ${waiting} cargas`} de inventario inicial por volver a contar`;
    const notice: ImportTableNotice[] = waiting === 0
      ? []
      : [{ key, params: { loads: String(waiting), message: `${loads}: su periodo está cerrado o declarado, o están en una conciliación. Pide el ajuste a tu contador` } }];
    const said = Prisma.sql`CASE WHEN jsonb_typeof(t."decided_by" -> 'notices') = 'array' THEN t."decided_by" -> 'notices' ELSE '[]'::jsonb END`;
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_tables" t SET "decided_by" = jsonb_set(
          CASE WHEN jsonb_typeof(t."decided_by") = 'object' THEN t."decided_by" ELSE '{}'::jsonb END, '{notices}',
          (SELECT COALESCE(jsonb_agg(n), '[]'::jsonb) FROM jsonb_array_elements(${said}) n WHERE n ->> 'key' <> ${key}) || ${JSON.stringify(notice)}::jsonb)
        WHERE t."id" = ${table_id} AND ${tenantSql({ store_id: run.store_id }, 't')}
          AND (${waiting > 0} OR EXISTS (SELECT 1 FROM jsonb_array_elements(${said}) n WHERE n ->> 'key' = ${key}))`,
    );
  }

  // ── Capture ────────────────────────────────────────────────────────────────

  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  async captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const found = await ctx.tx.accounting_entries.findMany({
      where: { id: { in: ids }, organization_id: ctx.snapshot.organization_id },
      select: { id: true, entry_date: true, total_debit: true, total_credit: true, description: true },
    });
    return Object.fromEntries(
      found.map((e) => [e.id, { entry_date: isoDay(e.entry_date), total_debit: e.total_debit.toFixed(2), total_credit: e.total_credit.toFixed(2), description: e.description }]),
    );
  }

  // ── Undo (§6.6, §6.5.1 point 1.4) ──────────────────────────────────────────

  /** Probe of later activity: never writes, never throws (§9.3). */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    try {
      const probe = await PosteriorActivityProbe.open(items, ctx);
      if (!probe) return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
      return mergeLaterActivity(
        probe.outOfRun(items),
        probe.windowExpired(items),
        // Already voided: the adapter follows its chain and says so.
        (await probe.postedEntries(items)).filter((found) => found.reason !== 'already_reverted'),
      );
    } catch (error) {
      this.logger.warn(`journal import undo ${ctx.revert_public_id}: probe failed: ${(error as Error).message}`);
      return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    }
  }

  /**
   * Undoing the last entries that move inventory makes the initial loads count
   * again, each in its own date (point 1.4): if one does not fit, those entries
   * stay. Asked once, with everything the undo takes: no page of the probe
   * sees them all.
   */
  async scopeActivity(items: readonly Pick<ImportRunItem, 'id' | 'run_id' | 'store_id'>[], { tx }: Pick<RevertCtx, 'tx'>): Promise<LaterActivity[]> {
    if (items.length === 0) return [];
    const where = { id: items[0].run_id, store_id: items[0].store_id };
    const registers = await this.stock.registers(tx, where, { outstanding: true });
    if (registers.length === 0) return [];
    const run = await this.runOf(tx, where);
    const going = new Set(items.map((i) => i.id));
    const out = new Map<number, LaterActivity>();
    for (const register of registers) {
      const live = await this.stock.historical(tx, run, register.prefix);
      if (live.length === 0 || !live.every((e) => going.has(e.item_id))) continue;
      const scope = await this.stock.scopeOf(tx, run, register);
      const [held] = scope ? (await this.stock.toRestore(tx, scope, register)).held : [];
      if (!held) continue;
      for (const { item_id } of live) out.set(item_id, { item_id, reason: held.reason, ref: { ref_table: 'accounting_entries', ref_id: held.entry_id } });
    }
    return [...out.values()];
  }

  /** Undoing entries of the organization, and the initial stock that comes back with them (§5.5, §6.6). */
  revertPermissions(run: { id: number; store_id: number }, undoing: readonly number[], db: Db): Promise<string[]> {
    return sharedRevertPermissions(db, this.key, run, undoing);
  }

  /** «El inventario inicial sigue revertido porque quedan N asientos que lo incluyen» (point 1.4). */
  async revertNotices(where: { id: number; store_id: number }, undoing: readonly number[], db: Db): Promise<string[]> {
    const out = new Set(await sharedRevertNotices(db, where, undoing));
    const registers = (await this.stock.registers(db, where, { outstanding: true })).filter((r) => r.loads.some((l) => l.restored_by === null && !l.stock_undone));
    if (registers.length === 0) return [...out];
    const run = await this.runOf(db, { id: where.id, store_id: where.store_id });
    const gone = new Set(undoing);
    for (const { prefix } of registers) {
      const live = await this.stock.historical(db, run, prefix);
      if (live.length === 0) continue;
      const left = live.filter((e) => !gone.has(e.item_id)).length;
      out.add(
        left === 0
          ? 'El inventario inicial que revirtió esta importación vuelve a contar.'
          : `El inventario inicial sigue revertido porque ${left === 1 ? 'queda 1 asiento que lo incluye' : `quedan ${left} asientos que lo incluyen`}.`,
      );
    }
    return [...out];
  }

  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx & { attempt?: EntryReversalAttempt }): Promise<RevertOutcome[]> {
    const back = await this.stockToBringBack(items, ctx.tx);
    // Before the numbering lock of the first reversal (order of the locks in `holdPeriods`).
    for (const { scope, entry_ids } of back) await this.stock.holdPeriods(ctx.tx, scope, entry_ids);
    const out: RevertOutcome[] = [];
    for (const item of items) out.push(await this.revertItem(item, ctx));
    for (const { run, scope, register, entry_ids } of back) {
      if (out.some((o) => o.status !== 'reverted') && (await this.stock.historical(ctx.tx, run, register.prefix, { any: true })).length > 0) continue;
      if (entry_ids.length > 0) await this.stock.bringBack(ctx.tx, run, scope, register, entry_ids, ctx.attempt);
    }
    return out;
  }

  /**
   * What counts again with the last entries that move inventory, in their same
   * transaction; above the cap, by pages when the undo ends. A load that does
   * not fit throws its typed reason: the entry stays and nothing is written.
   */
  private async stockToBringBack(items: readonly ImportRunItem[], tx: Db) {
    if (items.length === 0) return [];
    const where = { id: items[0].run_id, store_id: items[0].store_id };
    const heads = await this.stock.heads(tx, where, { outstanding: true });
    if (heads.length === 0) return [];
    const found = await this.runOf(tx, where);
    const run = { ...found, user_id: RequestContextService.getUserId() ?? found.user_id };
    const out: { run: InitialStockRun; scope: EntityScope; register: InitialStockRegister; entry_ids: number[] }[] = [];
    for (const head of heads) {
      const but = items.map((i) => i.id);
      if ((await this.stock.historical(tx, run, head.prefix, { but, any: true })).length > 0) continue;
      // Gone before this one: the last step of the undo has what is left.
      if ((await this.stock.historical(tx, run, head.prefix, { any: true })).length === 0) continue;
      const register = await this.stock.register(tx, run, head.table_id);
      const scope = register && (await this.stock.scopeOf(tx, run, register));
      if (!register || !scope) continue;
      const { entry_ids, held: [held] } = await this.stock.toRestore(tx, scope, register);
      if (held) throw new InitialStockBlockedError(held.reason, held.entry_id, `la carga inicial no puede volver a contar: ${held.message}`);
      out.push({ run, scope, register, entry_ids });
    }
    return out.reduce((n, r) => n + r.entry_ids.length, 0) > INITIAL_STOCK_IN_TABLE_MAX ? [] : out;
  }

  private async revertItem(item: ImportRunItem, ctx: RevertCtx & { attempt?: EntryReversalAttempt }): Promise<RevertOutcome> {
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
    if (done.status === 'blocked') return blocked(item, done.reason, done.ref);
    await importScopedExecuteRaw(
      ctx.tx,
      importScopedSql`UPDATE "import_run_effects" SET "compensated_by_ref_id" = ${done.compensation.ref_id}
        WHERE "run_id" = ${item.run_id} AND "item_id" = ${BigInt(item.id)} AND ${tenantSql(store)}
          AND "kind" = 'accounting_entry' AND "compensated_by_ref_id" IS NULL`,
    );
    return { item_id: item.id, status: 'reverted', ...(done.reason ? { reason: done.reason } : {}), compensation: done.compensation };
  }
}

const blocked = (item: ImportRunItem, reason: RevertBlockReason, ref?: RevertOutcome['ref']): RevertOutcome => ({
  item_id: item.id,
  status: 'blocked',
  reason,
  message_key: `imports.revert.blocked.${reason}`,
  ...(ref ? { ref } : {}),
});
