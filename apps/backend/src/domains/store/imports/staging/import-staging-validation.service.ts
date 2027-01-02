import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'util';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_LIMITS, type ImportExistingChoice } from '../contracts/import-decisions';
import {
  importTargetEnabled,
  isImportTargetKey,
  type ImportTargetKey,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportRowIssue,
  type ImportTableNotice,
  type ImportRowValidation,
  type ImportStagingRow,
  type MovementKind,
  IMPORT_MOVEMENT_CATALOG,
} from '../contracts/imports-contract';
import { NEW_LOCATION_ANSWER, NEW_LOCATION_COLUMN, NEW_LOCATION_DECISION } from '../adapters/locations/run-locations';
import { decideHomonyms, derivedIssues, type HomonymRow } from '../match/import-existing.core';
import {
  IMPORT_EXISTING_CODES,
  hasExistingHooks,
  importKeepsExisting,
  type ImportExistingHooks,
  type ImportExistingVerdict,
  type ImportMatchRow,
} from '../match/import-existing.types';
import {
  IMPORT_CHOICE_CODES,
  IMPORT_CHOSEN_MOVEMENT,
  IMPORT_CHOSEN_STOCK_MOVEMENT,
  applyExistingChoice,
  choiceRecordOf,
  hasChoiceHooks,
  importReadCtx,
  isChangingChoice,
  isChosenRow,
  isImportExistingChoice,
  mappedFields,
  shownChanges,
  shownCountRow,
  type ImportChosenRow,
  type ImportShownChanges,
} from '../match/import-existing-choice';
import { IMPORT_MATCHED_OTHER_STORE } from '../match/import-existing.types';
import { hasFileRepeats, type ImportFileRepeatHooks } from '../match/import-file-repeats';
import type { CrmSegmentMembersImportTarget } from '../adapters/crm-segments/crm-segment-members.import-target';
import type { OpeningBalancesImportTarget } from '../adapters/accounting/opening-balances.import-target';
import type { ExpensesImportTarget } from '../adapters/expenses/expenses.import-target';
import type { WalletsOpeningImportTarget } from '../adapters/wallets/wallets-opening.import-target';
import type { InventoryAdjustmentsImportTarget } from '../adapters/inventory-adjustments.import-target';
import type { ProductsImportTargetAdapter } from '../adapters/products-import-target.adapter';
import { asksMeasure, countsWithoutUnit, MEASURE_DECISION, needsColumn, readMeasureAnswer, saysAnswered, withStatedUnits, type ColumnDecimal, type MeasureAnswer } from '../adapters/products-measure';
import { inheritedDecimals, quantityDecimals } from './quantity-decimals';
import { damagedCodeIssues, withWholeCodes } from './damaged-codes';
import { mergeStoreSettingsWithDefaults } from '../../settings/defaults/default-store-settings';
import { withDocumentRead, withPersonRead } from './staged-person';
import { unloadedColumns, unloadedNotices, withOtherPhone, type UnloadedColumn } from './unloaded-columns';
import { comingSubledgers, subledgersPlaces } from '../accounting/subledgers-coming';
import { saysDataKept } from '../adapters/products-tax-change';
import { stockColumnMovement } from '../apply/import-apply.types';
import { formatOptionLabels } from '../classify/cascade/format-ops';
import { IMPORT_CASCADE_NOTICES, IMPORT_STOCK_FIELDS } from '../classify/cascade/target-labels';
import { IMPORT_OUTCOME_CODES } from '../outcomes/import-row-outcomes.types';
import {
  documentTablePage,
  documentTotalDigest,
  isDocumentTable,
  validateDocumentExtraction,
  type DocumentCheckResult,
  type DocumentCheckRow,
  type DocumentCheckTable,
  type DocumentDoubt,
} from '../extract/document/document-extraction.validator';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import {
  IMPORT_SUBLEDGERS_KIND,
  ImportStagingDecisionsService,
  OPENING_EXPENSES_KIND,
  decisionColumn,
  type StagingDecisionRecord,
} from './import-staging-decisions.service';
import {
  IMPORT_LOOKUPS,
  IMPORT_REACTIVATE_DATA_KEY,
  ImportStagingRepository,
  type ImportLookupHit,
  type ImportLookupSpec,
  type StagingDuplicateGroup,
  type StagingTenant,
} from './import-staging.repository';
import { BOOKINGS_TARGET, BOOKING_ADVANCES_TARGET, advancesTables, saveBookingAdvances, sheetsSayingOtherwise, type BringsAdvances } from './import-booking-advances';
import {
  addDecimals,
  applyStructural,
  cellsOfColumn,
  columnRef,
  compileLayout,
  entryRef,
  fieldReadings,
  figureRefs,
  layoutRow,
  matchKeyOf,
  mergedColumn,
  openDecimals,
  readColumnMap,
  readLayoutOps,
  readRaw,
  rowData,
  tableColumns,
  virtualColumns,
  foreignMoneyIssues,
  isFileNumber,
  sheetErrorIssues,
  shownNumberNotices,
  withoutSheetErrors,
  writtenTexts,
  type ColumnDecimals,
  type CompiledLayout,
  type FieldReading,
} from './staging-layout';
import { BATCHES_KEY } from '../adapters/inventory-batches/run-batches';
import {
  ADVANCES_KIND,
  importDecisionKey,
  MEASURE_CARD,
  isTargetNotice,
  STAGING_IGNORED_TABLE_STATUSES,
  advancesTableKey,
  isAdvancesTable,
  isStagingTableReplaced,
  type StagingRaw,
  type StagingRowRecord,
  type StagingRowUpdate,
  type StagingRunRecord,
  type StagingTableRecord,
  type ImportTargetCard,
  type ImportValidationPass,
} from './staging.types';

/** Minimal handler surface the validation needs (registry entries, F0 or v2). */
interface ValidatingHandler {
  matchKeys: readonly (readonly string[])[];
  fields?: readonly FieldSpec[];
  movements?: readonly MovementKind[];
  impact?(movement: MovementKind): 'low' | 'high';
  validateRows(
    rows: ImportStagingRow[],
    scope: {
      table_id: string;
      run_id?: number;
      movement?: MovementKind;
      decisions?: Partial<Record<ImportDecisionKind, string>>;
      pass?: Map<string, unknown>;
      whole_table?: boolean;
    },
  ): Promise<ImportRowValidation[]>;
  /** Key of a row in the file, when its `matchKeys` need normalizing to be compared; `null` = as written, `IMPORT_NEVER_REPEATS` = it has none. */
  matchKeyOf?(data: Record<string, unknown>, movement: MovementKind | null): string | null;
  /**
   * What a row that repeats the key of another one still adds to that same
   * `record` (another address of a customer); `null` = nothing. A row that
   * adds something new is not left out by the `duplicate` card.
   */
  repeatedAdds?(data: Record<string, unknown>): { record: string; adds: string } | null;
  /**
   * Cards the target decides about its own table, and their kinds. Opened,
   * refreshed or withdrawn with every validation. In such a table a row
   * depends on the others (a PUC account on its parent), so it is always
   * validated whole. A target that lists `reactivate_inactive` also decides
   * its inactive records by itself.
   */
  decisionKinds?: readonly ImportDecisionKind[];
  decisionCards?(scope: {
    table_id: string;
    run_id?: number;
    movement?: MovementKind;
    decisions?: Partial<Record<ImportDecisionKind, string>>;
  } & ImportValidationPass): Promise<readonly ImportTargetCard[]>;
  /** What the target says of its table as a whole, with the same answers ({@link IMPORT_TARGET_NOTICES}). */
  tableNotices?(scope: { table_id: string } & ImportValidationPass): Promise<readonly ImportTableNotice[]>;
  /**
   * Other tables of the run that make ONE record with this one (the pages of
   * an invoice, u4-07) or repeat it: they are validated again when this one
   * changes. `regroup`: every table whose record could be another one if this
   * table joined, left or changed its printed header.
   */
  documentTables?(scope: { table_id: string; run_id: number; regroup?: boolean }): Promise<readonly string[]>;
  /**
   * Tables of the run, or of one file, the target keeps apart from the lines of their document
   * (u5-26): its box of totals (`box`) or the copy of a page (`copy`). The
   * check of the document adds up the same lines the target loads. What the
   * check finds reaches the target in `document_header.check`.
   */
  asideTables?(scope: { run_id: number; source_id?: number }): Promise<ReadonlyMap<string, 'box' | 'copy'>>;
}

/** Pages of a mass action: the answer of the `duplicate` card, set once a page needs it (see `closeBatch`). */
export interface StagingEditBatch {
  duplicate?: string;
  /** A quantity with decimals came or went: the table is asked again how it is sold. */
  measure?: boolean;
}

interface TableValidationContext {
  run: StagingRunRecord;
  tenant: StagingTenant;
  table: StagingTableRecord;
  layout: CompiledLayout;
  columns: { ref: string; field: string; header?: string }[];
  /** The ones without a field that nobody left out: what they say is told in the row. */
  unloaded: readonly UnloadedColumn[];
  /** What each field of the target expects of its cell (`rowData`). */
  fields: ReadonlyMap<string, FieldReading>;
  /** Columns that go to a field of figures (`figureRefs`). */
  figures: ReadonlySet<string>;
  handler: ValidatingHandler | null;
  lookup: ImportLookupSpec | null;
  /** Rule of the repeated rows (§18.4.1); `null` when the target or the movement has none. */
  existing: ImportExistingHooks | null;
  /** What that rule says of rows that stay in the load, by row id. */
  notices: Map<number, ImportRowIssue[]>;
  decisions: Partial<Record<ImportDecisionKind, string>>;
  /** Resolver hits of this pass, by row id (`null` = looked up, no record). */
  hits: Map<number, ImportLookupHit | null>;
  /** What the target read of the other tables of the run in this pass. */
  pass: Map<string, unknown>;
  /** The whole table is being checked and its rows are already projected (`ImportValidateScope.whole_table`). */
  whole_table?: boolean;
  batch?: StagingEditBatch;
  /** Rows of this pass whose quantity has decimals, or may have them (u5-55). */
  fractional: bigint[];
  /** The ones that say a unit the person already answered they are sold by (u5-55). */
  weighed: bigint[];
  /** Some row has a whole quantity without a unit. */
  unitless: boolean;
  /** What the column of the quantities of the products says of its decimals; `undefined` until a cell needs it. */
  decimal?: ColumnDecimal;
  /** Its reading, for the pages that need it at once. */
  decimal_read?: Promise<ColumnDecimal>;
  /** See `knowCurrency`; `undefined` while no cell names another one. */
  currency?: string;
  /** Stops a long pass between pages (`revalidateTable`). */
  checkpoint?: () => Promise<void>;
}

const PAGE = IMPORT_LIMITS.validatePageSize;

/** Rows compared at once with the records of the store: each comparison reads all of them, whatever the rows are. */
const MATCH_PAGE = PAGE * 5;
/** Pages projected at once: each one only reads and writes its own rows. */
const PROJECTED_AT_ONCE = 3;

/** Answer of the `document_total` card. It names the difference: another one is asked again. */
const ACCEPT_DOCUMENT_TOTAL = 'accept:';

const STOCK_TARGET = 'inventory_adjustments';
const INITIAL_STOCK = 'initial_stock';

/** The stock target says which warehouses a table has to choose from. */
type AsksLocation = Pick<InventoryAdjustmentsImportTarget, 'locationCard' | 'newLocationsCard'>;

/** The stock target says what counting a product the store already has does to its stock. */
type CountsExisting = Pick<InventoryAdjustmentsImportTarget, 'existingCounts' | 'approvalCard'>;

/** The products target asks how the quantities with decimals are sold (u5-55). */
type AsksMeasure = Pick<ProductsImportTargetAdapter, 'measureCard'>;

const OPENING_TARGET = 'opening_balances';
const ENTRIES_TARGET = 'journal_entries';
const SEGMENT_TARGET = 'crm_segment_members';
const ORG_STOCK_TARGET = 'org_inventory_adjustments';
/** What the historical entries look at in the other tables of the run (§6.5). */
const ENTRIES_DEPEND_ON: readonly (string | null)[] = ['chart_of_accounts', OPENING_TARGET, STOCK_TARGET, ORG_STOCK_TARGET, BATCHES_KEY, 'products'];

/** Opening receivables, payables (u3-12), customer balances (u6-09) and layaway plans (u6-10), and what each one looks at in the other tables of the run. */
const PORTFOLIO_DEPENDS_ON: Readonly<Record<string, readonly string[]>> = {
  // Another sheet of the same portfolio: the two share what the historical entries leave.
  receivables_opening: ['chart_of_accounts', OPENING_TARGET, ENTRIES_TARGET, 'customers', 'receivables_opening'],
  payables_opening: ['chart_of_accounts', OPENING_TARGET, ENTRIES_TARGET, 'suppliers', 'payables_opening'],
  wallets_opening: ['chart_of_accounts', OPENING_TARGET, ENTRIES_TARGET, 'customers'],
  // And what it sets aside: the products and the stock of the same import.
  layaway_opening: ['chart_of_accounts', OPENING_TARGET, ENTRIES_TARGET, 'customers', 'products', STOCK_TARGET, BATCHES_KEY],
};
const PORTFOLIO_TARGETS = Object.keys(PORTFOLIO_DEPENDS_ON);

/** The opening balance target says whether the run has to ask D17 (§6.4). */
type AsksSubledgers = Pick<OpeningBalancesImportTarget, 'subledgersCards'>;

/** Customer balances and layaway plans: the advances of customers. Their sheets also add up to the ones before them. */
const ADVANCES_TARGETS: readonly ImportTargetKey[] = ['wallets_opening', 'layaway_opening'];
/** Either of them says what to ask about the advances (§18.6.1), with what the others bring. */
type AsksAdvances = Pick<WalletsOpeningImportTarget, 'advancesCards' | 'advancesPart'>;

const EXPENSES_TARGET = 'expenses';
/** The expenses target says what to ask about the ones the opening balances may include (§5.3.3, u5-41). */
type AsksOpeningExpenses = Pick<ExpensesImportTarget, 'openingCard'>;

/** The segments target says which ones a table has to choose from. */
type AsksSegment = Pick<CrmSegmentMembersImportTarget, 'segmentOptions'>;

/** Targets of a store whose rows are stock of a warehouse. */
const isStockTarget = (key: string | null): key is ImportTargetKey => key === STOCK_TARGET || key === BATCHES_KEY;
const isInitialStockSheet = (table: Pick<StagingTableRecord, 'target_key' | 'movement'>): boolean =>
  table.target_key === STOCK_TARGET && table.movement === INITIAL_STOCK;
const isOrgStockSheet = (table: Pick<StagingTableRecord, 'target_key' | 'movement'>): boolean =>
  table.target_key === ORG_STOCK_TARGET && table.movement === INITIAL_STOCK;

/** What the homonyms of a file need of its rows. */
const HOMONYM_COLUMNS = { id: true, table_id: true, row_ref: true, row_number: true, data: true, errors: true, existing_choice: true } as const;
type HomonymRecord = Pick<StagingRowRecord, keyof typeof HOMONYM_COLUMNS>;

/** Rows that repeat the name of another one of the file: left out, or asking for a document to be created apart. */
const KEPT_HOMONYM = { action: { in: ['skip', 'error'] }, matched_by: 'name', existing_id: null } satisfies Prisma.import_staging_rowsWhereInput;

const DUPLICATE_OPTIONS = [
  { value: 'keep_last', label: 'Quedarme con la última' },
  { value: 'keep_first', label: 'Quedarme con la primera' },
  { value: 'review', label: 'Revisarlas una por una' },
];

const REACTIVATE_OPTIONS = [
  { value: 'reactivate', label: 'Reactivarlos' },
  { value: 'skip', label: 'Omitirlos' },
];

const issue = (code: string, message: string, severity: 'error' | 'warning' = 'warning'): ImportRowIssue => ({
  code,
  message,
  severity,
});

/** Fields whose cell has an error of the sheet: what the target says of them («obligatorio») only repeats it. */
const failedFields = (issues: readonly ImportRowIssue[]): ReadonlySet<string | undefined> =>
  new Set(issues.filter((i) => i.severity === 'error' && i.field).map((i) => i.field));

const DUPLICATE_ISSUE = issue('duplicate_in_file', 'Esta fila se repite en el archivo: solo se tiene en cuenta la otra.');
/** What the row of a product says of how it is sold (u5-55): also when the person chose to bring it back. */
const MEASURE_NOTICES: ReadonlySet<string> = new Set([
  'measure_pending',
  'sold_by_measure',
  'measure_cost_as_price',
  'measure_cost_rounded',
  'measure_not_used',
  'quantity_without_unit',
  'quantity_doubtful',
]);
const REACTIVATE_ISSUE = issue('will_reactivate', 'Se reactivará');
const INACTIVE_ISSUE = issue('inactive_record', 'El registro existe pero está inactivo: decide si reactivarlo.');
const INACTIVE_SKIPPED_ISSUE = issue('inactive_skipped', 'El registro está inactivo: la fila se omite.');
const NOTHING_TO_CHANGE_ISSUE = issue(IMPORT_CHOICE_CODES.nothing, 'El archivo dice lo mismo que ya tienes: esta fila no cambia nada.');
const ARCHIVED_NEW_ISSUE = issue(
  'archived_record_new',
  'Se creará un registro nuevo: el anterior quedó archivado.',
);

/** Issues of the repeated rows a validation of the target does not know about. */
const EXISTING_NOTICE_CODES: ReadonlySet<string> = new Set([
  IMPORT_EXISTING_CODES.derived,
  IMPORT_EXISTING_CODES.conflict,
  IMPORT_EXISTING_CODES.sameName,
  IMPORT_EXISTING_CODES.sameNameInFile,
]);

/**
 * What a target says about bringing back an archived record. A table that only
 * creates never does it, so on a row with two keys of two records it would
 * advise a movement that is off.
 */
const REACTIVATION_CODES: ReadonlySet<string> = new Set([
  'will_reactivate',
  'reactivation_keeps_data',
  'reactivate_inactive',
  'reactivate_needs_update',
]);

/**
 * What a target says of a row it takes for a new record, or for one it cannot
 * change: a chosen row already has its record (§18.4.3).
 */
const CREATE_ONLY_CODES: ReadonlySet<string> = new Set([
  ...REACTIVATION_CODES,
  'required',
  'missing_legal_name',
  'name_or_document_required',
  'customer_exists',
  'exists_in_store',
  'not_found_for_update',
  // The code may be its own: the plan of the row says if another one has it.
  'barcode_in_use',
]);

const existingNotices = (errors: unknown): ImportRowIssue[] =>
  (Array.isArray(errors) ? (errors as ImportRowIssue[]) : []).filter((i) => EXISTING_NOTICE_CODES.has(i?.code));

const statusOf = (issues: ImportRowIssue[]): 'valid' | 'warning' | 'error' =>
  issues.some((i) => i.severity === 'error')
    ? 'error'
    : issues.some((i) => i.severity === 'warning')
      ? 'warning'
      : 'valid';

const keyText = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().toLowerCase();
  return text ? text : null;
};

/** Equal as stored: whatever the order `jsonb` gives the keys back in. */
const sameJson = (a: unknown, b: unknown): boolean => isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));

const dataOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * Stages 5–7 of the gateway over the staging (§3.1): projection of every row
 * through the table's layout and column map, in-file duplicates by
 * `match_key` in SQL, existing records by the batched relation resolver,
 * `validateRows` in pages of 500 and the reactivation rule of §9.4. No AI.
 */
@Injectable()
export class ImportStagingValidationService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly repo: ImportStagingRepository,
    private readonly registry: ImportTargetRegistry,
    private readonly decisions: ImportStagingDecisionsService,
  ) {}

  /**
   * Whole table: after the analysis, a mapping or layout change, a move.
   * `checkpoint` (analysis only) runs before each page and stops the work by
   * throwing; running it again starts the table over. `regrouped`: the
   * {@link documentTables} read before a change of module or of printed header.
   * `documents: false` when the caller checks the document once, after its
   * last table.
   */
  async revalidateTable(
    run: StagingRunRecord,
    tableId: bigint,
    checkpoint?: () => Promise<void>,
    { documents = true, regrouped }: { documents?: boolean; regrouped?: readonly bigint[] } = {},
  ): Promise<void> {
    const table = await this.validateTable(run, tableId, checkpoint);
    const pages = await this.documentTables(run, table, regrouped !== undefined);
    await this.revalidateDocuments(run, [...(regrouped ?? []), ...pages].filter((id) => id !== table.id), checkpoint);
    await this.revalidateStockSheets(run, table, checkpoint);
    if (documents && isDocumentTable(table)) await this.validateDocuments(run, table.source_id, checkpoint);
  }

  /**
   * {@link revalidateTable} of several tables that changed together (the pages
   * of one invoice, u4-09): each one, then once what depends on them. One by
   * one, every page would validate again all the others.
   */
  async revalidateTables(
    run: StagingRunRecord,
    tableIds: readonly bigint[],
    checkpoint?: () => Promise<void>,
    { documents = true, regrouped = [] }: { documents?: boolean; regrouped?: readonly bigint[] } = {},
  ): Promise<void> {
    const tables: StagingTableRecord[] = [];
    for (const id of new Set(tableIds)) tables.push(await this.validateTable(run, id, checkpoint));
    /** The first table of each `key`: it speaks for the rest. */
    const oneOf = (key: (table: StagingTableRecord) => string) =>
      [...new Map([...tables].sort((a, b) => (a.id < b.id ? 1 : -1)).map((table) => [key(table), table])).values()];
    const pages = new Set<bigint>([...regrouped, ...tables.map((table) => table.id)]);
    for (const table of oneOf((t) => `${t.source_id}|${t.target_key}`)) {
      (await this.documentTables(run, table)).forEach((id) => pages.add(id));
    }
    // The first ones were validated before their siblings had their columns.
    await this.revalidateDocuments(run, [...pages], checkpoint);
    for (const table of oneOf((t) => `${t.target_key}|${t.movement}`)) await this.revalidateStockSheets(run, table, checkpoint);
    if (!documents) return;
    for (const table of oneOf((t) => String(t.source_id))) {
      if (isDocumentTable(table)) await this.validateDocuments(run, table.source_id, checkpoint);
    }
  }

  /**
   * Tables whose document depends on `table` (u4-07). With `regroup`, the ones
   * a change of its module or header can put in another document: read before
   * the change and validated after it, because by then `table` may have left.
   */
  async documentTables(run: StagingRunRecord, table: StagingTableRecord, regroup = true): Promise<bigint[]> {
    const ids = await this.handlerOf(table)?.documentTables?.({ table_id: table.id.toString(), run_id: run.id, regroup });
    return (ids ?? []).map((id) => BigInt(id));
  }

  /** Validates again the tables of `ids` that are still part of a document. */
  async revalidateDocuments(run: StagingRunRecord, ids: readonly bigint[], checkpoint?: () => Promise<void>): Promise<void> {
    if (ids.length === 0) return;
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, id: { in: [...new Set(ids)] } },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    for (const table of tables) {
      if (this.makesDocuments(table)) await this.validateTable(run, table.id, checkpoint);
    }
  }

  /** Several tables may make one record of the module of `table`. */
  makesDocuments(table: StagingTableRecord): boolean {
    return !isStagingTableReplaced(table) && !!this.handlerOf(table)?.documentTables;
  }

  /** {@link revalidateTable} without the stock sheets that depend on the table. */
  private async validateTable(run: StagingRunRecord, tableId: bigint, checkpoint?: () => Promise<void>): Promise<StagingTableRecord> {
    const ctx: TableValidationContext = { ...(await this.contextOf(run, tableId)), checkpoint };

    // 1. Projection, page by page (resets actions; duplicates come next).
    const decimals = openDecimals(isDocumentTable(ctx.table) ? new Set() : ctx.figures, ctx.layout);
    await this.forEachPage(ctx, async (rows) => {
      for (const row of rows) addDecimals(decimals, row.row_ref, readRaw(row.raw), ctx.layout);
      const projected = await this.projectRows(ctx, rows);
      if (ctx.table.target_key === 'products') this.noteMeasures(ctx, projected);
      await this.repo.updateRows(ctx.tenant, run.id, projected);
    }, PAGE, PROJECTED_AT_ONCE);
    ctx.whole_table = true;

    await this.syncDecimalCards(ctx, decimals);
    await this.syncSegmentCard(ctx);

    // 2. In-file duplicates of the whole table (GROUP BY match_key).
    const groups = ctx.handler ? await this.repo.duplicateGroups(ctx.tenant, run.id, tableId) : [];
    await this.applyDuplicates(ctx, groups, groups.map((g) => g.match_key));

    // 3. Resolver over the whole table first, so `validateRows` (and the
    //    siblings it reads back from the staging) already sees the record each
    //    row matched (§3.1 etapa 6 before etapa 7).
    await this.forEachPage(ctx, async (rows) => {
      await this.markExisting(ctx, rows);
      for (let i = 0; i < rows.length; i += PAGE) await this.resolvePage(ctx, rows.slice(i, i + PAGE));
    }, MATCH_PAGE);

    // 4. Cards of the target, then validateRows + reactivation, page by page:
    //    the rows are told with the answers that still hold.
    await this.syncMeasureCard(ctx);
    await this.syncTargetCards(ctx);
    await this.syncTargetNotices(ctx);
    let personInactive = 0;
    await this.forEachPage(ctx, async (rows) => {
      personInactive += await this.validatePage(ctx, rows);
    });
    await this.syncReactivationCard(ctx, personInactive, true);
    // The answer the rows were told with no longer holds: they are told without it (once, the card is open now).
    if (await this.syncNewLocationsCard(ctx)) return this.validateTable(run, tableId, checkpoint);

    // 5. Homonyms inside the file, in the order of its sheets and rows, among
    //    the rows that will be created (§18.4.1, R21-6): decided here once,
    //    never at load. Also when the table is no longer of customers: the next
    //    sheets were compared with it.
    await this.revalidateHomonyms(run, ctx.table, checkpoint);
    await this.syncFileRepeats(run, ctx.table);
    await this.syncLocationCard(ctx);
    await this.syncCounts(ctx);

    const total = await this.prisma.import_staging_rows.count({ where: { run_id: run.id, table_id: tableId } });
    await this.prisma.import_tables.updateMany({
      where: { id: tableId, run_id: run.id },
      data: { row_count: total },
    });
    return ctx.table;
  }

  /**
   * An edited subset and its siblings (rows that share an old or new match
   * key): «editar una celda revalida la fila y sus hermanas». The whole
   * table when its target decides it as one ({@link decidesWholeTable}).
   * `documents: false` when the caller checks the document once, after its
   * last page. `batch`: one of the pages of a mass action; the caller counts
   * the repeated rows of the table, and asks about its expenses, once, with
   * {@link closeBatch}.
   */
  async revalidateRows(
    run: StagingRunRecord,
    tableId: bigint,
    rowIds: bigint[],
    { documents = true, batch }: { documents?: boolean; batch?: StagingEditBatch } = {},
  ): Promise<void> {
    if (rowIds.length === 0) return;
    const ctx = await this.contextOf(run, tableId);
    if (batch) {
      ctx.batch = batch;
      if (batch.duplicate) ctx.decisions = { ...ctx.decisions, duplicate: batch.duplicate };
    }
    if (this.decidesWholeTable(ctx.table)) return this.revalidateTable(run, tableId);
    if (this.comparesWholeTable(ctx.table)) {
      await this.validateTable(run, tableId);
      if (documents && isDocumentTable(ctx.table)) await this.validateDocuments(run, ctx.table.source_id);
      // Another warehouse may be of a store whose balance has to be asked about.
      if (isOrgStockSheet(ctx.table)) await this.revalidateStockSheets(run, ctx.table);
      return;
    }
    if (ctx.table.target_key === 'products' && (await this.touchesMeasure(ctx, rowIds))) {
      if (!batch) return this.revalidateTable(run, tableId, undefined, { documents });
      batch.measure = true;
    }
    // What the rows said before the edit also decided the ones with their name.
    const before = ctx.existing?.homonymOf ? await this.rowsByIds(run.id, tableId, rowIds) : [];
    const touched = await this.validateSubset(ctx, rowIds);
    // An edited variant came to a product the table asks about, or left it.
    if (ctx.table.target_key === 'products' && !batch?.measure && (await this.touchesMeasure(ctx, touched))) {
      if (!batch) return this.revalidateTable(run, tableId, undefined, { documents });
      batch.measure = true;
    }
    if (await this.syncNewLocationsCard(ctx)) await this.validateTable(run, tableId);
    if (ctx.existing?.homonymOf) await this.redecideHomonyms(ctx, before, touched);
    await this.syncFileRepeats(run, ctx.table);
    await this.syncLocationCard(ctx);
    await this.syncCounts(ctx);
    // The same table with other cells: no stock sheet reads the customers.
    if (['products', 'customers', 'suppliers', 'locations'].includes(ctx.table.target_key ?? '') || isInitialStockSheet(ctx.table)) {
      await this.revalidateStockSheets(run, ctx.table, undefined, { stock: ctx.table.target_key !== 'customers' });
    }
    if (ctx.table.target_key === EXPENSES_TARGET && !batch) await this.revalidateOpeningExpenses(run);
    if (documents && isDocumentTable(ctx.table)) await this.validateDocuments(run, ctx.table.source_id);
  }

  /** The cards of a mass action that look at the whole table, once all its pages are validated. */
  async closeBatch(run: StagingRunRecord, tableId: bigint, batch: StagingEditBatch): Promise<void> {
    if (batch.measure) return this.revalidateTable(run, tableId, undefined, { documents: false });
    const ctx = await this.contextOf(run, tableId);
    if (batch.duplicate) await this.countRepeats(ctx, null);
    if (ctx.table.target_key === EXPENSES_TARGET) await this.revalidateOpeningExpenses(run);
  }

  /**
   * Check of what was read from the documents of the run, or of one file (E4,
   * §7.2, u4-03): leaves in each row its doubts and its confidence, in each
   * table what the check found, and asks about a printed total that is not the
   * sum of the lines. By whole file, because a document goes on from one page
   * (and table) to the next. The lines written by hand for a page of the file
   * count too.
   */
  async validateDocuments(run: StagingRunRecord, sourceId?: number, checkpoint?: () => Promise<void>): Promise<void> {
    const tables = ((await this.prisma.import_tables.findMany({
      where: { run_id: run.id, ...(sourceId !== undefined ? { source_id: sourceId } : {}) },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[]).filter((table) => isDocumentTable(table) && !isStagingTableReplaced(table));
    if (!tables.length) return;
    // «Corregir ahora» only brings the rows that failed: what the document
    // prints is not the sum of those.
    const retried = new Set(
      run.parent_run_id === null
        ? []
        : (
            (await this.prisma.import_tables.findMany({
              where: { run_id: run.id, row_ledger: { path: ['retry'], equals: true } },
              select: { id: true },
            })) as { id: bigint }[]
          ).map(({ id }) => id.toString()),
    );
    const pageOf = (table: StagingTableRecord) => documentTablePage(table) ?? 0;
    const aside = new Map<string, 'box' | 'copy'>();
    for (const handler of new Set(tables.map((table) => this.handlerOf(table)))) {
      (await handler?.asideTables?.({ run_id: run.id, source_id: sourceId }))?.forEach((as, id) => aside.set(id, as));
    }
    for (const id of new Set(tables.map((table) => table.source_id))) {
      const mine = tables.filter((table) => table.source_id === id).sort((a, b) => pageOf(a) - pageOf(b) || (a.id < b.id ? -1 : 1));
      const source = (await this.prisma.import_sources.findFirst({
        where: { id, run_id: run.id },
        select: { format_class: true },
      })) as { format_class: string | null } | null;
      const rows = new Map<string, StagingRowRecord>();
      const read: DocumentCheckTable[] = [];
      for (const table of mine) {
        const key = table.id.toString();
        read.push({
          ...(await this.documentTable(run, table, source?.format_class === 'image', rows, checkpoint)),
          partial: retried.has(key),
          ...(aside.has(key) ? { included: false, copy: aside.get(key) === 'copy' } : {}),
        });
      }
      const result = validateDocumentExtraction(read);
      await this.saveDocumentDoubts(run, rows, result);
      for (const table of mine) {
        const stored = table.document_header;
        const header: Record<string, unknown> = Array.isArray(stored) ? { detected: stored } : { ...dataOf(stored) };
        delete header.check;
        const check = result.tables.get(table.id.toString());
        const document_header = { ...header, ...(check ? { check } : {}) };
        // An edit reads every table of the file; most of them stay the same.
        if (sameJson(document_header, stored ?? {})) continue;
        await this.prisma.import_tables.updateMany({
          where: { id: table.id, run_id: run.id },
          // With the header of the document, which is purged with the staging (D15).
          data: { document_header: document_header as unknown as Prisma.InputJsonValue },
        });
      }
      await this.syncDocumentTotalCards(run, mine, result);
      await this.retellTotals(run, mine, result, checkpoint);
    }
  }

  /**
   * A target that makes one record of a document says that its total does not
   * match unless the card of this check already asks (u5-26). Its rows were
   * validated before the check: they are again when the card opened, closed or
   * covers other pages. `tables` still have the header of before.
   */
  private async retellTotals(run: StagingRunRecord, tables: readonly StagingTableRecord[], result: DocumentCheckResult, checkpoint?: () => Promise<void>): Promise<void> {
    /** Each table → the first one that is asked about with it, and of how many lines; `null` = nothing is asked. */
    const asked = (totalOf: (table: StagingTableRecord) => unknown): (string | null)[] => {
      const keys = tables.map((table) => {
        const total = dataOf(totalOf(table));
        return total.balanced === false ? { all: JSON.stringify(total), lines: total.line_count } : null;
      });
      return keys.map((key) => key && `${keys.findIndex((other) => other?.all === key.all)}:${key.lines}`);
    };
    const before = asked((table) => dataOf(dataOf(table.document_header).check).total);
    const after = asked((table) => result.tables.get(table.id.toString())?.total);
    const again = new Set<bigint>();
    for (const [i, table] of tables.entries()) {
      if (before[i] === after[i] || again.has(table.id) || !this.handlerOf(table)?.asideTables) continue;
      again.add(table.id);
      (await this.documentTables(run, table, false)).forEach((id) => again.add(id));
    }
    await this.revalidateDocuments(run, [...again], checkpoint);
  }

  /** `rows` and the ones that take the same choice: a product goes with its variants (§18.4.3). */
  async choiceGroup(run: StagingRunRecord, tableId: bigint, rows: StagingRowRecord[]): Promise<bigint[]> {
    const ctx = await this.contextOf(run, tableId);
    const own = rows.map((row) => row.id);
    const { existing } = ctx;
    if (!existing || !hasChoiceHooks(existing) || !existing.choiceGroup) return own;
    const together = await existing.choiceGroup(rows.map((row) => this.stagingRow(ctx, row)), this.scopeOf(ctx));
    return [...new Set([...own, ...together.map(BigInt)])];
  }

  /**
   * Two rows are the same member when they find the same customer, whatever
   * they say (his email in one, his phone in the other): no `match_key` tells
   * it, so an edit validates the whole table again. Otherwise the row left out
   * for repeating the edited one would stay out. The same with the warehouses
   * of an organization, which a row names with or without its store (u3-19).
   */
  comparesWholeTable(table: Pick<StagingTableRecord, 'target_key'>): boolean {
    return table.target_key === SEGMENT_TARGET || table.target_key === ORG_STOCK_TARGET;
  }

  /**
   * Stock sheets of the run after `table` changed or left the load (§18.4.2):
   * they only load the stock of what the run creates, whichever sheet comes
   * first, and never twice for one product. A stock sheet only decides about
   * the ones after it. `null`: a whole file left the run. `answered`: the
   * person answered D17, which every stock and portfolio sheet reads.
   * `stock: false`: nothing the stock sheets read changed, only the others go.
   * `advances: false`: the call comes from {@link syncBookingAdvances}.
   * The counts and adjustments create nothing, but they may go to a warehouse
   * of the file (u6-07): they are read again when its sheet changes.
   */
  async revalidateStockSheets(
    run: StagingRunRecord,
    table: Pick<StagingTableRecord, 'id' | 'target_key' | 'movement'> | null,
    checkpoint?: () => Promise<void>,
    { answered = false, stock = true, advances = true } = {},
  ): Promise<void> {
    if (advances && !answered) await this.syncBookingAdvances(run, table, checkpoint);
    const asked = (await this.syncSubledgersCards(run)) || answered;
    // With another answer, no sheet keeps what it said before.
    const from = asked ? null : table;
    const batched = stock ? await this.revalidateBatches(run, from, checkpoint) : false;
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, target_key: { in: [STOCK_TARGET, ORG_STOCK_TARGET] }, movement: INITIAL_STOCK },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    let again = false;
    for (const sheet of sheets) {
      if (from && !stock) break;
      // It creates nothing: only the answer of D17 changes what its rows say.
      if (isOrgStockSheet(sheet) && !asked) continue;
      // With batches, what the sheet itself loads may be another now; without them, the sheet that changed may have been one.
      if (from && !batched && (sheet.id === from.id || (!importTargetEnabled(BATCHES_KEY) && isInitialStockSheet(from) && sheet.id < from.id))) continue;
      if (isStagingTableReplaced(sheet) || STAGING_IGNORED_TABLE_STATUSES.includes(sheet.status)) continue;
      await this.validateTable(run, sheet.id, checkpoint);
      again = true;
    }
    if (importTargetEnabled('locations') && !answered && (!table || table.target_key === 'locations')) {
      await this.revalidateSheets(run, checkpoint, (sheet) => sheet.movement !== INITIAL_STOCK, [STOCK_TARGET]);
    }
    if (!answered) await this.revalidateOpeningBalances(run, table, checkpoint);
    // Those sheets may load another amount now. An answer that no longer holds leaves its card open: nothing loads until it is answered.
    if (again) await this.syncSubledgersCards(run);
    // Before the portfolio, which asks about what they leave in its account.
    if (!from || ENTRIES_DEPEND_ON.includes(from.target_key)) await this.revalidateEntries(run, checkpoint);
    else if (from.target_key === ENTRIES_TARGET) await this.revalidateEntries(run, checkpoint, from.id);
    await this.revalidateSheets(run, checkpoint, (sheet) => {
      if (from && sheet.id === from.id) return false;
      return !from || (PORTFOLIO_DEPENDS_ON[sheet.target_key ?? ''] ?? []).includes(from.target_key ?? '');
    }, PORTFOLIO_TARGETS);
    // After them: it compares what every sheet of advances loads with the books.
    if (await this.syncAdvancesCards(run)) await this.revalidateAdvances(run, checkpoint);
    // «Antes y después» of a customer, and the stock left for a plan, count what the sheets before it bring.
    else if (from && ADVANCES_TARGETS.some((key) => key === from.target_key)) {
      // The advances of the bookings also look at the sheets after them: the customer may come in both.
      await this.revalidateSheets(run, checkpoint, (sheet) => sheet.id > from.id || (sheet.id !== from.id && isAdvancesTable(sheet)), [from.target_key as string]);
    }
    // After the balances: their cut-off and whether they load decide the question.
    await this.revalidateOpeningExpenses(run, checkpoint);
    if (!answered) await this.revalidateSegmentSheets(run, table, checkpoint);
    // Last: only now it is known which of those balances load.
    if (advances && importTargetEnabled(BOOKING_ADVANCES_TARGET)) for (const id of await sheetsSayingOtherwise(this.prisma, run)) await this.validateTable(run, id, checkpoint);
  }

  /**
   * The balances in favour the bookings of the run bring (u6-38), each sheet
   * with its own table: written, corrected or taken out after `table` changed
   * or left the load, before whatever looks at the advances. The sheets that
   * read who the customers are, or where the money goes, are told first.
   */
  async syncBookingAdvances(run: StagingRunRecord, table: Pick<StagingTableRecord, 'id' | 'target_key'> | null, checkpoint?: () => Promise<void>): Promise<void> {
    const wallets = this.registry.get(BOOKING_ADVANCES_TARGET) as { atomicity?: string } | undefined;
    const target = this.registry.get(BOOKINGS_TARGET) as unknown as Partial<BringsAdvances> | undefined;
    if (!wallets || !target?.advancesSheet || !importTargetEnabled(BOOKING_ADVANCES_TARGET)) return;
    const all = ((await this.prisma.import_tables.findMany({
      where: { run_id: run.id, target_key: BOOKINGS_TARGET },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[]).filter((t) => !isStagingTableReplaced(t));
    const sheets = all.filter((t) => !STAGING_IGNORED_TABLE_STATUSES.includes(t.status));
    const tables = await advancesTables(this.prisma, run.id);
    if (sheets.length + tables.length === 0) return;
    const deps = { prisma: this.prisma, repo: this.repo, atomicity: wallets.atomicity ?? 'table' };
    const keyOf = (t: Pick<StagingTableRecord, 'source_id' | 'table_key'>) => `${t.source_id}|${t.table_key}`;
    const own = new Map(tables.map((t) => [keyOf(t), t]));
    const tell = !table || table.target_key === 'customers' || table.target_key === 'services';
    for (const sheet of sheets) {
      const mine = own.get(keyOf({ source_id: sheet.source_id, table_key: advancesTableKey(sheet.table_key) })) ?? null;
      if (mine) own.delete(keyOf(mine));
      // Loaded already: «Continuar» finds them as they were.
      if (sheet.status === 'applied' || mine?.status === 'applied') continue;
      if (tell || (mine && table?.id === mine.id)) await this.validateTable(run, sheet.id, checkpoint);
      // Left out by the person: it stays there, and the sheet of bookings says how to load them later.
      if (mine && STAGING_IGNORED_TABLE_STATUSES.includes(mine.status)) continue;
      const wanted = (await target.advancesSheet({ table_id: sheet.id.toString(), run_id: run.id })) ?? [];
      const { table_id, changed } = await saveBookingAdvances(deps, run, sheet, mine, wanted);
      if (changed || (table_id !== null && table?.id === sheet.id)) await this.advancesChanged(run, mine?.id ?? table_id, table_id, checkpoint);
    }
    // Their sheet is gone, was left out or is of another module now.
    for (const orphan of own.values()) {
      if (orphan.status === 'applied') continue;
      const sheet = all.find((t) => keyOf({ source_id: t.source_id, table_key: advancesTableKey(t.table_key) }) === keyOf(orphan)) ?? null;
      // Both left out: its own answer waits for the sheet to come back.
      if (sheet && STAGING_IGNORED_TABLE_STATUSES.includes(orphan.status)) continue;
      const { table_id, changed } = await saveBookingAdvances(deps, run, sheet, orphan, []);
      if (changed) await this.advancesChanged(run, orphan.id, table_id, checkpoint);
    }
  }

  /** A table of advances has other rows, or is gone (`table_id: null`). */
  private async advancesChanged(run: StagingRunRecord, id: bigint | null, table_id: bigint | null, checkpoint?: () => Promise<void>): Promise<void> {
    if (table_id !== null) await this.validateTable(run, table_id, checkpoint);
    if (id === null) return;
    await this.revalidateStockSheets(run, { id, target_key: BOOKING_ADVANCES_TARGET, movement: 'opening_balance' }, checkpoint, { advances: false });
  }

  /**
   * Sheets of batches after `table` changed (u6-08), before the stock: they
   * are compared with it, and the stock of a product they bring is theirs.
   * The one that changed was just validated. Then the «Cantidad» of Products
   * asks for its warehouse only for what is left to it. Returns whether the
   * run brings batches.
   */
  private async revalidateBatches(
    run: StagingRunRecord,
    table: Pick<StagingTableRecord, 'id' | 'target_key'> | null,
    checkpoint?: () => Promise<void>,
  ): Promise<boolean> {
    if (!importTargetEnabled(BATCHES_KEY)) return false;
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, target_key: { in: [BATCHES_KEY, 'products'] } },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    const live = sheets.filter((sheet) => !isStagingTableReplaced(sheet) && !STAGING_IGNORED_TABLE_STATUSES.includes(sheet.status));
    const batches = live.filter((sheet) => sheet.target_key === BATCHES_KEY);
    for (const sheet of batches) if (sheet.id !== table?.id) await this.validateTable(run, sheet.id, checkpoint);
    for (const sheet of live) {
      if (sheet.target_key === 'products' && stockColumnMovement(sheet.column_map) !== null) await this.syncLocationCard(await this.contextOf(run, sheet.id));
    }
    return batches.length > 0;
  }

  /** Validates again the sheets of `targets` that `depends` picks. */
  private async revalidateSheets(
    run: StagingRunRecord,
    checkpoint: (() => Promise<void>) | undefined,
    depends: (sheet: StagingTableRecord) => boolean,
    targets: readonly string[],
  ): Promise<void> {
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, target_key: { in: [...targets] } },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    for (const sheet of sheets) {
      if (isStagingTableReplaced(sheet) || STAGING_IGNORED_TABLE_STATUSES.includes(sheet.status) || !depends(sheet)) continue;
      await this.validateTable(run, sheet.id, checkpoint);
    }
  }

  /**
   * Cards D17 (§6.4): «¿Tus saldos contables ya incluyen el inventario?», and
   * the same of the receivables and of the payables, once each for the whole
   * run. Opened, refreshed or withdrawn when a table changes. Returns whether
   * an answer in force is another one.
   */
  private async syncSubledgersCards(run: StagingRunRecord): Promise<boolean> {
    const target = this.registry.get(OPENING_TARGET) as unknown as Partial<AsksSubledgers> | undefined;
    if (!target?.subledgersCards) return false;
    const answersOf = (cards: readonly StagingDecisionRecord[]): string =>
      JSON.stringify(cards.map((card) => this.decisions.toView(card)).flatMap(({ column, chosen }) => (chosen ? [[column, chosen]] : [])).sort());
    const before = await this.decisions.ofRun(run.id, [IMPORT_SUBLEDGERS_KIND]);
    const tenant = { store_id: run.store_id, organization_id: run.organization_id };
    const cards = await target.subledgersCards(tenant, run.id, await subledgersPlaces(this.registry, run), (balance_day) => comingSubledgers(this.registry, run, balance_day));
    for (const card of before) {
      const column = decisionColumn(card.suggested);
      if (!cards.some((c) => c.column === column)) await this.decisions.obsolete(run.id, null, IMPORT_SUBLEDGERS_KIND, column);
    }
    for (const card of cards) {
      await this.decisions.ensure(run, { kind: IMPORT_SUBLEDGERS_KIND, table_id: null, impact: 'high', suggested_by: 'rule', ...card });
    }
    return answersOf(await this.decisions.ofRun(run.id, [IMPORT_SUBLEDGERS_KIND])) !== answersOf(before);
  }

  /**
   * Cards `opening_includes_advances` (§18.6.1): one per account for the whole
   * run, opened, refreshed or withdrawn when a table changes. Returns whether
   * some answer in force is another one.
   */
  private async syncAdvancesCards(run: StagingRunRecord): Promise<boolean> {
    const [target, ...others] = ADVANCES_TARGETS.map((key) => this.registry.get(key) as unknown as Partial<AsksAdvances> | undefined).filter(
      (found): found is AsksAdvances => !!found?.advancesCards,
    );
    if (!target) return false;
    const before = await this.decisions.ofRun(run.id, [ADVANCES_KIND]);
    const answers = new Map(before.map((d) => [decisionColumn(d.suggested), this.decisions.toView(d).chosen]));
    const cards = await target.advancesCards({ store_id: run.store_id, organization_id: run.organization_id }, run.id, others);
    let changed = false;
    for (const card of cards) {
      const saved = await this.decisions.ensure(run, { ...card, kind: ADVANCES_KIND, table_id: null, impact: 'high', suggested_by: 'rule', details: { ...card.details } });
      if ((this.decisions.toView(saved).chosen ?? null) !== (answers.get(card.column) ?? null)) changed = true;
    }
    for (const [column, answer] of answers) {
      if (cards.some((card) => card.column === column)) continue;
      await this.decisions.obsolete(run.id, null, ADVANCES_KIND, column);
      if (answer) changed = true;
    }
    return changed;
  }

  /** The sheets whose entries depend on what the person said of the advances. */
  revalidateAdvances(run: StagingRunRecord, checkpoint?: () => Promise<void>): Promise<void> {
    return this.revalidateSheets(run, checkpoint, () => true, [...ADVANCES_TARGETS]);
  }

  /**
   * Card `opening_includes_expenses` (§5.3.3, u5-41): one for the whole run,
   * opened, refreshed or withdrawn when a table changes. With another answer
   * in force, the sheets of expenses say again which ones load. `answered`:
   * the person just did.
   */
  async revalidateOpeningExpenses(run: StagingRunRecord, checkpoint?: () => Promise<void>, { answered = false } = {}): Promise<void> {
    if (!answered) {
      const target = this.registry.get(EXPENSES_TARGET) as unknown as Partial<AsksOpeningExpenses> | undefined;
      if (!target?.openingCard) return;
      const [before] = await this.decisions.ofRun(run.id, [OPENING_EXPENSES_KIND]);
      const card = await target.openingCard({ store_id: run.store_id, organization_id: run.organization_id }, run.id);
      if (!before && !card) return;
      const answer = before ? (this.decisions.toView(before).chosen ?? null) : null;
      if (card) {
        const saved = await this.decisions.ensure(run, {
          ...card,
          kind: OPENING_EXPENSES_KIND,
          table_id: null,
          impact: 'high',
          details: { ...card.details },
        });
        if ((this.decisions.toView(saved).chosen ?? null) === answer) return;
      } else {
        await this.decisions.obsolete(run.id, null, OPENING_EXPENSES_KIND);
        if (answer === null) return;
      }
    }
    await this.revalidateSheets(run, checkpoint, () => true, [EXPENSES_TARGET]);
  }

  /**
   * Segment sheets of the run after its customers changed or left the load
   * (u3-22): the people they name may be the ones that sheet creates,
   * whichever sheet comes first.
   */
  private async revalidateSegmentSheets(
    run: StagingRunRecord,
    table: Pick<StagingTableRecord, 'id' | 'target_key'> | null,
    checkpoint?: () => Promise<void>,
  ): Promise<void> {
    if (table && table.target_key !== 'customers') return;
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, target_key: SEGMENT_TARGET },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    for (const sheet of sheets) {
      if (isStagingTableReplaced(sheet) || STAGING_IGNORED_TABLE_STATUSES.includes(sheet.status)) continue;
      await this.validateTable(run, sheet.id, checkpoint);
    }
  }

  /**
   * Opening balances of the run after its chart of accounts, or another
   * opening balance, changed or left the load (§6.3): their accounts may be
   * the ones that chart creates, and only the first balance loads.
   */
  private async revalidateOpeningBalances(
    run: StagingRunRecord,
    table: Pick<StagingTableRecord, 'id' | 'target_key'> | null,
    checkpoint?: () => Promise<void>,
  ): Promise<void> {
    const own = table?.target_key === OPENING_TARGET;
    // The portfolio: the balance says when it brings one without its documents.
    if (table && !own && ![...PORTFOLIO_TARGETS, 'chart_of_accounts'].includes(table.target_key ?? '')) return;
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, target_key: OPENING_TARGET },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    for (const sheet of sheets) {
      if (own && sheet.id <= table.id) continue;
      if (isStagingTableReplaced(sheet) || STAGING_IGNORED_TABLE_STATUSES.includes(sheet.status)) continue;
      await this.validateTable(run, sheet.id, checkpoint);
    }
  }

  /**
   * Historical entries of the run after their accounts, the opening balance or
   * the initial stock changed (§6.5, u3-11). `changed`: a sheet of entries
   * did, so only the others that compare the inventory of the file ask again.
   */
  private async revalidateEntries(run: StagingRunRecord, checkpoint?: () => Promise<void>, changed?: bigint): Promise<void> {
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, target_key: ENTRIES_TARGET },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    const asking = changed === undefined
      ? null
      : new Set(
          (
            await this.prisma.import_decisions.findMany({
              where: { run_id: run.id, kind: { in: ['auto_entries_overlap', 'stock_difference'] }, status: { not: 'obsolete' }, table_id: { not: changed } },
              select: { table_id: true },
            })
          ).map((d: { table_id: bigint | null }) => String(d.table_id)),
        );
    for (const sheet of sheets) {
      if (asking && !asking.has(String(sheet.id))) continue;
      if (isStagingTableReplaced(sheet) || STAGING_IGNORED_TABLE_STATUSES.includes(sheet.status)) continue;
      await this.validateTable(run, sheet.id, checkpoint);
    }
  }

  /**
   * Card `location` (§5.3.2, §14.5): with several warehouses and rows with
   * stock that do not say theirs, the person chooses one for the table. Until
   * then the run cannot be loaded: that stock would be left out. A warehouse
   * that is no longer active stops being an answer and the card opens again.
   */
  private async syncLocationCard({ run, table, handler }: TableValidationContext): Promise<void> {
    const own = isStockTarget(table.target_key);
    if (!handler || (!own && table.target_key !== 'products')) return;
    const asks = own || stockColumnMovement(table.column_map) !== null;
    const target = this.registry.get(isStockTarget(table.target_key) ? table.target_key : STOCK_TARGET) as unknown as Partial<AsksLocation> | undefined;
    const card = asks ? await target?.locationCard?.(run.store_id, run.id, table) : null;
    if (!card) return this.decisions.obsolete(run.id, table.id, 'location');
    const { options, unavailable } = card;
    await this.decisions.ensure(run, {
      kind: 'location',
      table_id: table.id,
      impact: 'high',
      options,
      ...(unavailable ? { details: { unavailable } } : {}),
    });
  }

  /**
   * Card «Crear esta bodega» (§5.3.2, u6-07): the warehouses a stock sheet
   * names and nobody has. A name the card had not listed asks again. Returns
   * whether the rows were told that they will be created and it is no longer
   * so.
   */
  private async syncNewLocationsCard(ctx: TableValidationContext): Promise<boolean> {
    const { run, table, handler } = ctx;
    if (!handler || !isStockTarget(table.target_key)) return false;
    const target = this.registry.get(table.target_key) as unknown as Partial<AsksLocation> | undefined;
    const card = await target?.newLocationsCard?.(run.store_id, run.id, table);
    const told = (ctx.decisions as Partial<Record<string, string>>)[NEW_LOCATION_DECISION];
    if (!card) {
      await this.decisions.obsolete(run.id, table.id, 'location', NEW_LOCATION_COLUMN);
    } else {
      const { column, names, options } = card;
      const before = dataOf((await this.decisions.find(run.id, table.id, 'location', column))?.suggested);
      const listed = typeof before.subject === 'string' ? before.subject.split('\n') : [];
      await this.decisions.ensure(run, {
        kind: 'location',
        column,
        table_id: table.id,
        impact: 'low',
        options,
        details: { names },
        // The person answered about all of these: fewer of them is the same question.
        subject: names.every((name) => listed.includes(name)) ? listed.join('\n') : names.join('\n'),
      });
    }
    ctx.decisions = await this.decisions.resolvedOf(run.id, table.id);
    return told === NEW_LOCATION_ANSWER.create && (ctx.decisions as Partial<Record<string, string>>)[NEW_LOCATION_DECISION] !== told;
  }

  /**
   * Counts of the products the store already had whose record the person chose
   * to change (§18.4.3): the quantity of each one at its warehouse, before and
   * after, and the `approval` card when a flow of the store governs them. The
   * card is asked over every count of the table, also after the edit of a few
   * rows; without counts there is nothing to approve.
   */
  private async syncCounts(ctx: TableValidationContext): Promise<void> {
    const { run, table, existing } = ctx;
    if (table.target_key !== 'products') return;
    const target = this.registry.get(STOCK_TARGET) as unknown as Partial<CountsExisting> | undefined;
    const counted: ImportMatchRow[] = [];
    if (existing && hasChoiceHooks(existing) && target?.existingCounts && stockColumnMovement(table.column_map) !== null) {
      let cursor = 0n;
      for (;;) {
        const rows = (await this.prisma.import_staging_rows.findMany({
          where: { run_id: run.id, table_id: table.id, action: 'update', excluded: false, matched_by: { not: null }, id: { gt: cursor } },
          orderBy: { id: 'asc' },
          take: PAGE,
        })) as StagingRowRecord[];
        counted.push(...(await this.countPage(ctx, target.existingCounts.bind(target), rows)));
        if (rows.length < PAGE) break;
        cursor = rows[rows.length - 1].id;
      }
    }
    // Left out by the person: the answer stands while there is something to count.
    if (counted.length > 0 && ctx.decisions.approval === 'exclude') return;
    const governed = counted.flatMap((row) => {
      const stock = shownChanges(row.raw)?.stock;
      return stock ? [shownCountRow(row, stock)] : [];
    });
    const card = governed.length > 0 ? await target?.approvalCard?.(governed, { movement: IMPORT_CHOSEN_STOCK_MOVEMENT, decisions: ctx.decisions }) : null;
    if (!card) return this.decisions.obsolete(run.id, table.id, 'approval');
    await this.decisions.ensure(run, {
      kind: 'approval',
      table_id: table.id,
      impact: 'high',
      options: card.options,
      details: { governed: card.governed, message: card.message },
    });
  }

  /** Keeps the count of each row next to what else it changes; returns the rows that bring one. */
  private async countPage(
    ctx: TableValidationContext,
    existingCounts: CountsExisting['existingCounts'],
    rows: readonly StagingRowRecord[],
  ): Promise<ImportMatchRow[]> {
    const asked = rows.flatMap((row) => {
      const shown = shownChanges(row.raw);
      return shown?.count ? [{ row, shown, count: shown.count }] : [];
    });
    if (asked.length === 0) return [];
    const { run, table } = ctx;
    const found = await existingCounts(run.store_id, run.id, table.id.toString(), asked.map(({ row, count }) => ({ row_id: Number(row.id), ...count })));
    const updates = asked.map(({ row, shown, count }): StagingRowUpdate => {
      const { stock, issue: note } = found.get(Number(row.id)) ?? {};
      const { stock: _stock, stock_note, ...rest } = shown;
      const next: ImportShownChanges = { ...rest, count, ...(stock ? { stock } : {}), ...(note ? { stock_note: { code: note.code, message: note.message } } : {}) };
      const own = new Set<string>([IMPORT_CHOICE_CODES.nothing, ...(stock_note ? [stock_note.code] : [])]);
      const prior = (Array.isArray(row.errors) ? (row.errors as ImportRowIssue[]) : []).filter((i) => !own.has(i.code));
      const same = shown.changes.length === 0 && !stock && !shown.creates?.length && !saysDataKept(prior);
      const errors = [...prior, ...(same ? [NOTHING_TO_CHANGE_ISSUE] : []), ...(note ? [note] : [])];
      const raw = { ...readRaw(row.raw), shown: next };
      Object.assign(row, { raw });
      return { id: row.id, raw, errors, ...(note?.severity === 'error' ? { action: 'error', status: 'error' } : {}) };
    });
    await this.repo.updateRows(ctx.tenant, run.id, updates);
    return asked.map(({ row }) => ({ ...this.stagingRow(ctx, row), raw: { ...readRaw(row.raw) } }));
  }

  /**
   * The warehouses of the store changed after the review: the cards of the
   * «Cantidad» of its Products tables, the tables whose module asks for a
   * warehouse by itself (purchases, u4-07), and the stock sheets, whose rows
   * may also name a warehouse.
   */
  async refreshLocations(run: StagingRunRecord): Promise<void> {
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    for (const table of tables) {
      if (isStagingTableReplaced(table)) continue;
      if (table.target_key === 'products') {
        const ctx = await this.contextOf(run, table.id);
        await this.syncLocationCard(ctx);
        await this.syncCounts(ctx);
      } else if (this.isTargetCard(table, 'location')) await this.validateTable(run, table.id);
    }
    await this.revalidateStockSheets(run, null);
  }

  /**
   * «¿Cómo vienen los decimales?» by the field each column goes to: the
   * analysis only asks about the columns it took for figures, and one with many
   * words («Agotado») is text for it. A column that goes to a text, a code or a
   * SKU is not asked, and an open question about one that is not imported goes
   * away. The impact follows the field: in stock it stops the load. What was
   * answered stays. One question at a time: an open one about the same column
   * (split it, its unit) goes first.
   */
  private async syncDecimalCards(ctx: TableValidationContext, decimals: ReadonlyMap<string, ColumnDecimals>): Promise<void> {
    const { run, table, handler, columns, figures } = ctx;
    if (!handler) return;
    const cards = (await this.decisions.list(run.id, table.id)).filter((card) => card.kind === 'format');
    const asksDecimals = (card: (typeof cards)[number]) => Array.isArray(card.options) && card.options.some((o) => dataOf(o).value === 'comma');
    const high = !!handler.movements?.length && handler.movements.every((m) => (handler.impact ? handler.impact(m) === 'high' : IMPORT_MOVEMENT_CATALOG[m]?.vex_handoff));
    const impactOf = (field: string) => (high || IMPORT_STOCK_FIELDS.has(field) ? 'high' : 'low');
    const update = (id: bigint, data: { status?: string; impact?: string }) =>
      this.prisma.import_decisions.updateMany({ where: { id, run_id: run.id, status: 'open' }, data });

    const retired = new Set<bigint>();
    for (const card of cards) {
      if (!asksDecimals(card)) continue;
      const ref = decisionColumn(card.suggested);
      const field = columns.find((c) => c.ref === ref)?.field;
      // Nobody answered it: it was taken as said when the column was not stock.
      if (card.status === 'resolved' && card.chosen_by === 'suggested' && field && figures.has(ref!) && impactOf(field) === 'high') {
        await this.decisions.reopen(run.id, card.id, 'high');
        card.status = 'open';
        continue;
      }
      if (card.status !== 'open') continue;
      // Nobody asks again about a table read by the AI: its question waits for the field.
      if (!field && isDocumentTable(table)) continue;
      if (!field || !figures.has(ref!)) {
        await update(card.id, { status: 'obsolete' });
        retired.add(card.id);
      } else if (card.impact !== impactOf(field)) await update(card.id, { impact: impactOf(field) });
    }
    if (retired.size > 0 && !cards.some((card) => card.status === 'open' && !retired.has(card.id))) await this.dropDoubtfulNotice(ctx);

    // «Corregir ahora» and «Dividir» bring some rows of a column that already told it.
    const told = table.target_key === 'products' ? inheritedDecimals(table.decided_by) : null;
    const settled = told?.decimal === ',' || told?.decimal === '.' ? String(told.cell) : null;
    for (const { ref, field } of columns) {
      if (!figures.has(ref) || !decimals.get(ref)?.doubt) continue;
      if (field === 'stock_quantity' && ref === settled) continue;
      const mine = cards.filter((card) => !retired.has(card.id) && decisionColumn(card.suggested) === ref);
      if (mine.some((card) => card.status === 'open' || asksDecimals(card))) continue;
      await this.decisions.ensure(run, {
        kind: 'format',
        table_id: table.id,
        column: ref,
        impact: impactOf(field),
        options: formatOptionLabels({ index: Number(ref), header: '', kind: 'decimal_separator' }),
        details: { format_kind: 'decimal_separator' },
      });
    }
  }

  /** «Hay columnas con un formato dudoso» goes with the last open question about it. */
  private async dropDoubtfulNotice({ run, table }: TableValidationContext): Promise<void> {
    const decided = dataOf(table.decided_by);
    const before = Array.isArray(decided.notices) ? (decided.notices as unknown[]) : [];
    const notices = before.filter((n) => dataOf(n).key !== IMPORT_CASCADE_NOTICES.doubtfulFormat);
    if (notices.length === before.length) return;
    table.decided_by = { ...decided, notices } as unknown as StagingTableRecord['decided_by'];
    await this.prisma.import_tables.updateMany({
      where: { id: table.id, run_id: run.id },
      data: { decided_by: table.decided_by as unknown as Prisma.InputJsonValue },
    });
  }

  /**
   * Card `segment` (§2.3 M12): with several segments and rows that do not say
   * theirs, the person chooses one for the table. It asks before the rows are
   * validated, so a choice that is no longer offered never reaches them.
   */
  private async syncSegmentCard(ctx: TableValidationContext): Promise<void> {
    const { run, table, handler } = ctx;
    if (!handler || table.target_key !== SEGMENT_TARGET) return;
    const options = await (handler as unknown as Partial<AsksSegment>).segmentOptions?.(run.store_id, run.id, table);
    if (options) await this.decisions.ensure(run, { kind: 'segment', table_id: table.id, impact: 'low', options });
    else await this.decisions.obsolete(run.id, table.id, 'segment');
    ctx.decisions = await this.decisions.resolvedOf(run.id, table.id);
  }

  /** The answer of the table about how its products are sold, when it is by measure. */
  private measureAnswer(ctx: TableValidationContext): MeasureAnswer | null {
    return readMeasureAnswer((ctx.decisions as Partial<Record<string, string>>)[MEASURE_DECISION]);
  }

  /** What {@link syncMeasureCard} asks about, of a page just projected. */
  private noteMeasures(ctx: TableValidationContext, projected: readonly StagingRowUpdate[]): void {
    const answer = this.measureAnswer(ctx);
    for (const { id, data, excluded, status } of projected) {
      if (!data) continue;
      if (asksMeasure(data)) ctx.fractional.push(id);
      else if (answer && saysAnswered(data, answer)) ctx.weighed.push(id);
      else if (!excluded && status !== 'excluded' && countsWithoutUnit(data)) ctx.unitless = true;
    }
  }

  /**
   * One of the rows had, or has now, a quantity with decimals: the question of
   * the table may change. When none is left with them, the ones that stay by
   * measure are what the card tells.
   */
  private async touchesMeasure(ctx: TableValidationContext, rowIds: bigint[]): Promise<boolean> {
    const answer = this.measureAnswer(ctx);
    const card = answer ? await this.decisions.find(ctx.run.id, ctx.table.id, 'format', MEASURE_CARD) : null;
    const kept = !!(card?.suggested as { details?: { kept?: boolean } } | null)?.details?.kept;
    const touches = (data: Record<string, unknown>) => asksMeasure(data) || (kept && !!answer && saysAnswered(data, answer));
    for (let i = 0; i < rowIds.length; i += PAGE) {
      const rows = await this.rowsByIds(ctx.run.id, ctx.table.id, rowIds.slice(i, i + PAGE));
      if (rows.some((row) => touches(dataOf(row.data)))) return true;
      if ((await this.projectRows(ctx, rows)).some((row) => touches(dataOf(row.data)))) return true;
    }
    return false;
  }

  /**
   * How the products whose quantity has decimals are sold (u5-55): asked once
   * per table, with the conversion in view, before the rows are validated with
   * the answer. While nobody has said how the decimals of the column are
   * written there is nothing to convert yet. «Por peso» stays answered while a
   * row says one of its units, though none has decimals anymore: the person
   * already saw it converted.
   */
  private async syncMeasureCard(ctx: TableValidationContext): Promise<void> {
    const { run, table, handler } = ctx;
    const ask = (handler as unknown as Partial<AsksMeasure> | null)?.measureCard;
    if (table.target_key !== 'products' || !ask) return;
    const quantity = ctx.columns.find((c) => c.field === 'stock_quantity')?.ref;
    const format = quantity === undefined ? null : await this.decisions.find(run.id, table.id, 'format', quantity);
    const cardOf = async (ids: bigint[]) => {
      const rows: ImportMatchRow[] = [];
      for (let i = 0; i < ids.length; i += PAGE) {
        const page = await this.rowsByIds(run.id, table.id, ids.slice(i, i + PAGE));
        // A repeated one only counts when the person chose to change it: it may come back from the archive.
        const counted = page.filter((row) => !row.excluded && row.action !== 'skip' && (!row.matched_by || isChangingChoice(row.existing_choice)));
        rows.push(...counted.map((row) => this.stagingRow(ctx, row)));
      }
      return rows.length > 0 ? ask.call(handler, rows, this.scopeOf(ctx), ctx.unitless) : null;
    };
    const reads = quantity !== undefined && format?.status !== 'open';
    const card = reads ? ((await cardOf(ctx.fractional)) ?? (await cardOf(ctx.weighed))) : null;
    if (card) await this.decisions.ensure(run, { kind: 'format', table_id: table.id, column: MEASURE_CARD, impact: 'high', options: card.options, details: { ...card.details } });
    else await this.decisions.obsolete(run.id, table.id, 'format', MEASURE_CARD);
    ctx.decisions = await this.decisions.resolvedOf(run.id, table.id);
  }

  /** {@link revalidateRows} without the homonyms of the file; returns the ids it validated. */
  private async validateSubset(ctx: TableValidationContext, rowIds: bigint[]): Promise<bigint[]> {
    const { run } = ctx;
    const tableId = ctx.table.id;
    let subset = await this.rowsByIds(run.id, tableId, rowIds);
    // The rows whose verdict depended on what these said before the edit…
    subset = await this.withTogether(ctx, subset, subset);
    const oldKeys = subset.map((r) => r.match_key).filter((k): k is string => !!k);
    let projected = await this.projectRows(ctx, subset);
    await this.repo.updateRows(ctx.tenant, run.id, projected);
    if (ctx.existing) {
      // …and on what they say now.
      const before = subset.length;
      const now = (await this.rowsByIds(run.id, tableId, subset.map((r) => r.id))).filter((r) => !r.excluded);
      subset = await this.withTogether(ctx, subset, now);
      const added = subset.slice(before);
      oldKeys.push(...added.map((r) => r.match_key).filter((k): k is string => !!k));
      const more = await this.projectRows(ctx, added);
      await this.repo.updateRows(ctx.tenant, run.id, more);
      projected = [...projected, ...more];
    }
    const newKeys = projected.map((u) => u.match_key).filter((k): k is string => !!k);
    const keys = [...new Set([...oldKeys, ...newKeys])];

    if (ctx.handler && keys.length) {
      const groups = await this.repo.duplicateGroups(ctx.tenant, run.id, tableId, keys);
      await this.applyDuplicates(ctx, groups, keys, true);
    }
    // Every sibling (keyset pages, no cap), then `validateRows` in pages of
    // at most 500 like the whole-table pass.
    const siblings: StagingRowRecord[] = [];
    for (let i = 0; i < keys.length; i += PAGE) {
      const slice = keys.slice(i, i + PAGE);
      let cursor: bigint | null = null;
      for (;;) {
        const page = (await this.prisma.import_staging_rows.findMany({
          where: {
            run_id: run.id,
            table_id: tableId,
            match_key: { in: slice },
            ...(cursor !== null ? { id: { gt: cursor } } : {}),
          },
          orderBy: { id: 'asc' },
          take: PAGE,
        })) as StagingRowRecord[];
        siblings.push(...page);
        if (page.length < PAGE) break;
        cursor = page[page.length - 1].id;
      }
    }
    const ids = new Set(subset.map((r) => r.id.toString()));
    const seen = new Set<string>();
    const all = [
      ...(await this.rowsByIds(run.id, tableId, subset.map((r) => r.id))),
      ...siblings.filter((r) => !ids.has(r.id.toString())),
    ].filter((r) => !seen.has(r.id.toString()) && !!seen.add(r.id.toString()));
    let personInactive = 0;
    for (let i = 0; i < all.length; i += MATCH_PAGE) await this.markExisting(ctx, all.slice(i, i + MATCH_PAGE));
    for (let i = 0; i < all.length; i += PAGE) {
      const page = all.slice(i, i + PAGE);
      await this.resolvePage(ctx, page);
      personInactive += await this.validatePage(ctx, page);
    }
    await this.syncReactivationCard(ctx, personInactive, false);
    return all.map((r) => r.id);
  }

  /**
   * Homonyms of the file of `table` (or across every file when `repeatsAcrossFiles`),
   * after that table changed as a whole or left the load: its rows and the ones of
   * the sheets after it, which are compared with it. Without `table`, every remaining
   * cross-file homonym table is checked (a file was taken out).
   */
  async revalidateHomonyms(
    run: StagingRunRecord,
    table?: Pick<StagingTableRecord, 'id' | 'source_id'>,
    checkpoint?: () => Promise<void>,
  ): Promise<void> {
    const tables = await this.homonymTables(run, table?.source_id);
    if (tables.length === 0) return;
    if (table && !tables.some((t) => t.id >= table.id)) return;
    const toRelease = table ? tables.filter((t) => t.id > table.id) : tables;
    for (const next of toRelease) {
      const kept = await this.homonymRows(run.id, { table_id: next.id, ...KEPT_HOMONYM }, checkpoint);
      await this.releaseHomonyms(run, next.id, kept.map((row) => row.id));
    }
    const rows: HomonymRecord[] = [];
    for (const { id } of tables) rows.push(...(await this.homonymRows(run.id, { table_id: id, action: 'create' }, checkpoint)));
    await this.markHomonyms(run, tables, rows);
  }

  /** A row of the table may change the verdict of any other (the hierarchy of the PUC). */
  decidesWholeTable(table: StagingTableRecord): boolean {
    return !!this.handlerOf(table)?.decisionCards;
  }

  /** Its target writes the table in one transaction: when it fails, every row has the reason of the sheet. */
  loadsWhole(table: StagingTableRecord): boolean {
    const handler = this.handlerOf(table) as { atomicity?: unknown } | undefined;
    return handler?.atomicity === 'table';
  }

  /** The card is one the module of the table opens: its answer changes the rows. */
  isTargetCard(table: StagingTableRecord, kind: string): boolean {
    return (this.handlerOf(table)?.decisionKinds as readonly string[] | undefined)?.includes(kind) ?? false;
  }

  // ─── Steps ──────────────────────────────────────────────────────────────

  /** A table as the check of the document reads it; its rows go to `seen`. */
  private async documentTable(
    run: StagingRunRecord,
    table: StagingTableRecord,
    photo: boolean,
    seen: Map<string, StagingRowRecord>,
    checkpoint?: () => Promise<void>,
  ): Promise<DocumentCheckTable> {
    const layout = compileLayout(readLayoutOps(table.layout_ops));
    const map = readColumnMap(table.column_map);
    const figures = figureRefs(
      map.map((e) => ({ ref: entryRef(e) ?? '', field: e.field })),
      fieldReadings(this.handlerOf(table)?.fields ?? []),
    );
    const tablePage = documentTablePage(table) ?? 1;
    const rows: DocumentCheckRow[] = [];
    let width = map.reduce((max, e) => (typeof e.column_index === 'number' ? Math.max(max, e.column_index + 1) : max), 0) + layout.merges.length;
    let headerCells: string[] | null = null;
    for (let last = 0; ; ) {
      await checkpoint?.();
      const page = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: run.id, table_id: table.id, row_number: { gt: last } },
        orderBy: { row_number: 'asc' },
        take: PAGE,
      })) as StagingRowRecord[];
      for (const row of page) {
        const id = row.id.toString();
        const raw = readRaw(row.raw);
        seen.set(id, row);
        width = Math.max(width, raw.cells.length);
        if (row.row_ref === layout.headerRowRef) headerCells = applyStructural(raw.cells, layout);
        const refOf = (index: number) => columnRef(mergedColumn(index, layout));
        rows.push({
          id,
          row_number: row.row_number,
          page: Number(/^\d+:p(\d+):/.exec(row.row_ref)?.[1] ?? tablePage),
          values: layoutRow(row.row_ref, raw, layout, figures),
          read: Object.fromEntries(applyStructural(raw.cells, layout).map((cell, i) => [columnRef(i), cell])),
          excluded: row.excluded,
          edited: new Set(Object.keys(raw.edits ?? {})),
          uncertain: (raw.uncertain ?? []).map(refOf),
          unrecovered: (raw.unrecovered ?? []).map(refOf),
          ...(raw.doubt ? { doubt: raw.doubt } : {}),
        });
      }
      if (page.length < PAGE) break;
      last = page[page.length - 1].row_number;
    }
    return {
      id: table.id.toString(),
      page: tablePage,
      included: !STAGING_IGNORED_TABLE_STATUSES.includes(table.status),
      photo,
      manual: table.is_manual,
      columns: tableColumns(width, map, layout, headerCells).map(({ ref, header, field }) => ({ ref, header, field })),
      rows,
      header: table.document_header,
    };
  }

  /** Doubts and confidence of the rows that changed. */
  private async saveDocumentDoubts(run: StagingRunRecord, rows: ReadonlyMap<string, StagingRowRecord>, result: DocumentCheckResult): Promise<void> {
    const text = (doubts: readonly DocumentDoubt[]) => JSON.stringify(doubts.map((d) => [d.column, d.code, d.message]));
    const updates: StagingRowUpdate[] = [];
    for (const [id, { doubts, confidence }] of result.rows) {
      const row = rows.get(id);
      if (!row) continue;
      const raw = readRaw(row.raw);
      const before = row.extraction_confidence == null ? null : Number(row.extraction_confidence);
      const same = text(raw.doubts ?? []) === text(doubts) && (raw.doubts !== undefined || !raw.doubt);
      if (same && before === confidence) continue;
      updates.push({ id: row.id, ...(same ? {} : { raw: { ...raw, doubts } }), extraction_confidence: confidence });
    }
    const tenant = { store_id: run.store_id, organization_id: run.organization_id };
    for (let i = 0; i < updates.length; i += PAGE) await this.repo.updateRows(tenant, run.id, updates.slice(i, i + PAGE));
  }

  /**
   * Card `document_total` (§7.5): the table does not load while the total of
   * its document does not match, unless the person accepts THAT difference.
   * One per document, on its first table that is going to be loaded.
   */
  private async syncDocumentTotalCards(run: StagingRunRecord, tables: readonly StagingTableRecord[], result: DocumentCheckResult): Promise<void> {
    const asked = new Set<string>();
    for (const { table_ids, total } of result.totals) {
      if (total.balanced) continue;
      const table = tables.find((t) => table_ids.includes(t.id.toString()) && !!t.target_key && !STAGING_IGNORED_TABLE_STATUSES.includes(t.status));
      if (!table) continue;
      asked.add(table.id.toString());
      await this.decisions.ensure(run, {
        kind: 'document_total',
        table_id: table.id,
        impact: 'high',
        options: [{ value: `${ACCEPT_DOCUMENT_TOTAL}${documentTotalDigest(total)}`, label: 'Cargar con la diferencia' }],
        // The figures are data of the document: the view adds them (§4.2 rule 3).
        details: { lines: total.line_count },
      });
    }
    for (const card of await this.decisions.list(run.id)) {
      if (card.kind !== 'document_total' || card.table_id === null || asked.has(card.table_id.toString())) continue;
      if (tables.some((t) => t.id === card.table_id)) await this.decisions.obsolete(run.id, card.table_id, 'document_total');
    }
  }

  private async contextOf(run: StagingRunRecord, tableId: bigint): Promise<TableValidationContext> {
    const table = (await this.prisma.import_tables.findFirst({
      where: { id: tableId, run_id: run.id },
      omit: { row_ledger: true },
    })) as StagingTableRecord | null;
    if (!table) throw new Error(`import_tables ${tableId} not found in run ${run.id}`);
    const ignored = STAGING_IGNORED_TABLE_STATUSES.includes(table.status);
    const target = table.target_key && isImportTargetKey(table.target_key) ? table.target_key : null;
    const handler = this.handlerOf(table);
    const existing = this.existingOf(table);
    const decidesInactive = this.isTargetCard(table, 'reactivate_inactive');
    const mapped = readColumnMap(table.column_map)
      .filter((e) => !!e.field)
      .map((e) => ({ ref: entryRef(e), field: e.field as string, ...(e.header ? { header: String(e.header) } : {}) }))
      .filter((c): c is { ref: string; field: string; header?: string } => !!c.ref);
    const columns = [...mapped, ...virtualColumns(existing?.derivedFields ?? [], mapped)];
    const fields = fieldReadings(handler?.fields ?? []);
    return {
      run,
      tenant: { store_id: run.store_id, organization_id: run.organization_id },
      table,
      layout: compileLayout(readLayoutOps(table.layout_ops)),
      columns,
      unloaded: unloadedColumns(readColumnMap(table.column_map)),
      fields,
      figures: figureRefs(columns, fields),
      handler,
      // With the rule of the repeated rows a record of the store, archived or
      // not, is never reactivated nor updated by the table.
      lookup: !ignored && target && !existing && !decidesInactive ? (IMPORT_LOOKUPS[target] ?? null) : null,
      existing,
      notices: new Map(),
      decisions: await this.decisions.resolvedOf(run.id, tableId),
      hits: new Map(),
      pass: new Map(),
      fractional: [],
      weighed: [],
      unitless: false,
    };
  }

  private handlerOf(table: StagingTableRecord): ValidatingHandler | null {
    if (STAGING_IGNORED_TABLE_STATUSES.includes(table.status)) return null;
    if (!table.target_key || !isImportTargetKey(table.target_key)) return null;
    return (this.registry.get(table.target_key) as unknown as ValidatingHandler | undefined) ?? null;
  }

  /** Rule of the repeated rows of the table, or `null`. */
  private existingOf(table: StagingTableRecord): ImportExistingHooks | null {
    const handler = this.handlerOf(table);
    return handler && hasExistingHooks(handler) && importKeepsExisting(table.movement) ? handler : null;
  }

  /**
   * `fn` over the table page by page. `at_once` > 1 only for a `fn` that keeps
   * to the rows it gets: the pages may end in any order. Whatever stops it,
   * nothing of it is still writing when it returns.
   */
  private async forEachPage(
    ctx: TableValidationContext,
    fn: (rows: StagingRowRecord[]) => Promise<void>,
    size: number = PAGE,
    at_once = 1,
  ): Promise<void> {
    const going = new Set<Promise<void>>();
    try {
      await this.readPages(ctx, size, async (rows) => {
        if (at_once === 1) return fn(rows);
        const page: Promise<void> = fn(rows).then(() => void going.delete(page));
        // One that fails stays in `going` and is thrown below, not on its own.
        page.catch(() => undefined);
        going.add(page);
        if (going.size >= at_once) await Promise.race(going);
      });
      await Promise.all(going);
    } finally {
      await Promise.allSettled(going);
    }
  }

  private async readPages(ctx: TableValidationContext, size: number, fn: (rows: StagingRowRecord[]) => Promise<void>): Promise<void> {
    let cursor: bigint | null = null;
    for (;;) {
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: {
          run_id: ctx.run.id,
          table_id: ctx.table.id,
          ...(cursor !== null ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: size,
      })) as StagingRowRecord[];
      if (rows.length === 0) return;
      await ctx.checkpoint?.();
      await fn(rows);
      cursor = rows[rows.length - 1].id;
      if (rows.length < size) return;
    }
  }

  private async rowsByIds(runId: number, tableId: bigint, ids: bigint[]): Promise<StagingRowRecord[]> {
    return (await this.prisma.import_staging_rows.findMany({
      where: { run_id: runId, table_id: tableId, id: { in: ids } },
      orderBy: { id: 'asc' },
    })) as StagingRowRecord[];
  }

  /** {@link project} of a page. The first cell only its column can tell has the whole column read. */
  private async projectRows(ctx: TableValidationContext, rows: readonly StagingRowRecord[]): Promise<StagingRowUpdate[]> {
    const quantity = ctx.table.target_key === 'products' && ctx.decimal === undefined ? ctx.columns.find((c) => c.field === 'stock_quantity')?.ref : undefined;
    const unsettled =
      quantity !== undefined &&
      rows.some((row) => {
        const raw = readRaw(row.raw);
        const values = layoutRow(row.row_ref, raw, ctx.layout, ctx.figures);
        return !!values && !isFileNumber(raw, quantity, ctx.layout) && needsColumn(writtenTexts(raw, ctx.layout)[quantity] ?? values[quantity] ?? '');
      });
    if (unsettled) ctx.decimal = await (ctx.decimal_read ??= quantityDecimals(this.prisma.withoutScope(), ctx.table).then((found) => found?.decimal ?? null));
    return rows.map((row) => this.project(ctx, row));
  }

  /** Row → layout → field data + match key. Excluded rows keep their state. */
  private project(ctx: TableValidationContext, row: StagingRowRecord): StagingRowUpdate {
    const raw = readRaw(row.raw);
    const cells = layoutRow(row.row_ref, raw, ctx.layout, ctx.figures);
    if (!cells) {
      return {
        id: row.id,
        raw: { ...raw, layout_dropped: true },
        excluded: true,
        status: 'excluded',
        match_key: null,
      };
    }
    const wasDropped = !!raw.layout_dropped;
    const nextRaw: StagingRaw | undefined = wasDropped ? { ...raw, layout_dropped: undefined } : undefined;
    if (nextRaw) delete nextRaw.layout_dropped;
    const { values, written } = this.cellsOf(ctx, raw, cells);
    const read = this.readData(ctx, raw, values, written);
    // A missing SKU or supplier code comes from another cell of the row
    // before anything compares it (R21-4).
    const { data: keyed, issue: derived } = ctx.existing ? ctx.existing.deriveKeys(read) : { data: read, issue: undefined };
    const data = ctx.table.target_key === 'products' ? this.statedUnits(ctx, raw, values, written, keyed) : keyed;
    const match_key = ctx.handler ? (ctx.handler.matchKeyOf?.(data, (ctx.table.movement ?? null) as MovementKind | null) ?? matchKeyOf(data, ctx.handler.matchKeys)) || null : null;
    if (row.excluded && !wasDropped) {
      return { id: row.id, data, match_key, status: 'excluded' };
    }
    return {
      id: row.id,
      data,
      match_key,
      action: 'create',
      status: 'valid',
      // The resolver sets it again for the current target and key: a record
      // matched under another module or an old key never travels along.
      existing_id: null,
      matched_by: null,
      errors: derived ? [derived] : [],
      excluded: false,
      ...(nextRaw ? { raw: nextRaw } : {}),
    };
  }

  /** The currency of the store, read only when some cell names another one. */
  private async knowCurrency(ctx: TableValidationContext, rows: readonly Pick<StagingRowRecord, 'raw'>[]): Promise<void> {
    if (ctx.currency || !rows.some((row) => /us\$|usd|d[oó]lar|eur|€/i.test(JSON.stringify(row.raw ?? '')))) return;
    const found = await this.prisma.store_settings.findFirst({ where: { store_id: ctx.run.store_id }, select: { settings: true } });
    ctx.currency = mergeStoreSettingsWithDefaults(found?.settings as never)?.general?.currency || 'COP';
  }

  /** What the cells of a row say by themselves, whatever its target: an error of the sheet, or a figure that is not the one shown. */
  private cellIssues(ctx: TableValidationContext, row: Pick<StagingRowRecord, 'row_ref' | 'raw'>): ImportRowIssue[] {
    const raw = readRaw(row.raw);
    const cells = layoutRow(row.row_ref, raw, ctx.layout, ctx.figures);
    return [
      ...sheetErrorIssues(cells, ctx.columns),
      ...(ctx.currency ? foreignMoneyIssues(cells, writtenTexts(raw, ctx.layout), ctx.columns, ctx.fields, ctx.currency) : []),
      ...damagedCodeIssues(cells, writtenTexts(raw, ctx.layout), ctx.columns, ctx.fields, raw.native),
      ...shownNumberNotices(raw, ctx.layout, ctx.columns, ctx.fields, ctx.table.movement),
      ...(cells ? this.unloadedIssues(ctx, raw, cells) : []),
    ];
  }

  /** The cells of a row without the errors of the sheet and with its long codes whole. */
  private cellsOf(ctx: TableValidationContext, raw: StagingRaw, cells: Record<string, string>): { values: Record<string, string>; written: Record<string, string> } {
    return withWholeCodes(withoutSheetErrors(cells), withoutSheetErrors(writtenTexts(raw, ctx.layout)), ctx.columns, ctx.fields, raw.native);
  }

  private readData(ctx: TableValidationContext, raw: StagingRaw, values: Record<string, string>, written: Record<string, string>): Record<string, unknown> {
    const person = withPersonRead(rowData(values, ctx.columns, ctx.fields, written, ctx.table.movement), ctx.columns);
    const data = ctx.fields.has('document_type')
      ? withDocumentRead(person, (field) => {
          const ref = ctx.columns.find((column) => column.field === field && values[column.ref])?.ref;
          return ref === undefined ? undefined : (written[ref] ?? values[ref]);
        })
      : person;
    return withOtherPhone(data, { target: ctx.table.target_key, values, unloaded: ctx.unloaded }, this.leftEmpty(ctx, raw, 'phone'));
  }

  /** The person emptied the cell of `field`: nothing takes its place. */
  private leftEmpty(ctx: TableValidationContext, raw: StagingRaw, field: string): boolean {
    const ref = ctx.columns.find((column) => column.field === field)?.ref;
    return ref !== undefined && raw.edits?.[ref]?.trim() === '';
  }

  /** What the row says in columns that are not loaded. */
  private unloadedIssues(ctx: TableValidationContext, raw: StagingRaw, cells: Record<string, string>): ImportRowIssue[] {
    if (ctx.unloaded.length === 0) return [];
    const { values, written } = this.cellsOf(ctx, raw, cells);
    const data = rowData(values, ctx.columns, ctx.fields, written, ctx.table.movement);
    return unloadedNotices(
      { target: ctx.table.target_key, values, unloaded: ctx.unloaded },
      data,
      { ...(data.phone ? { phone: String(data.phone) } : {}), cleared: this.leftEmpty(ctx, raw, 'phone') },
    );
  }

  /** `data` with the units the row and the headers say (u5-55). */
  private statedUnits(
    ctx: TableValidationContext,
    raw: StagingRaw,
    values: Record<string, string>,
    written: Record<string, string>,
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    return withStatedUnits(
      data,
      readColumnMap(ctx.table.column_map).flatMap((entry) => {
        const ref = entryRef(entry);
        if (!ref) return [];
        const decimal = ctx.layout.parses.find((op) => columnRef(op.col) === ref && !!op.decimal)?.decimal;
        return [{ field: entry.field, header: entry.header, text: written[ref] ?? values[ref] ?? '', decimal, typed: raw.edits?.[ref] !== undefined, native: isFileNumber(raw, ref, ctx.layout) }];
      }),
      ctx.decimal ?? null,
    );
  }

  /**
   * The `duplicate` card (§14.5: «7 SKU se repiten», keep the last one by
   * default) and the rows it leaves out (`skip` with a warning).
   */
  private async applyDuplicates(
    ctx: TableValidationContext,
    groups: StagingDuplicateGroup[],
    keys: string[],
    subset = false,
  ): Promise<void> {
    const { run, table } = ctx;
    const { staying, repeated } = await this.repeatsOf(ctx, groups);
    if (!subset) {
      if (repeated.length === 0) {
        await this.decisions.obsolete(run.id, table.id, 'duplicate');
        return;
      }
    }
    let choice = ctx.decisions.duplicate ?? null;
    // The card is about the whole table, also when only some rows were edited:
    // the person may be going through the repeated ones, and its answer stays
    // while they do, even once none is left.
    if (repeated.length > 0 || choice) {
      if (ctx.batch) {
        // The card is written after the last page: until then, what it would answer.
        choice ??= 'keep_last';
        ctx.batch.duplicate = choice;
      } else choice = (await this.countRepeats(ctx, subset ? null : repeated)) ?? choice ?? 'keep_last';
      ctx.decisions = { ...ctx.decisions, duplicate: choice };
    }
    if (keys.length === 0) return;
    const byKey = new Map(repeated.map((g) => [g.match_key, g]));
    const updates: StagingRowUpdate[] = [];
    for (let i = 0; i < keys.length; i += PAGE) {
      const slice = keys.slice(i, i + PAGE);
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: run.id, table_id: table.id, match_key: { in: slice }, excluded: false },
        select: { id: true, row_number: true, match_key: true, action: true, errors: true },
      })) as Pick<StagingRowRecord, 'id' | 'row_number' | 'match_key' | 'action' | 'errors'>[];
      for (const row of rows) {
        const group = row.match_key ? byKey.get(row.match_key) : undefined;
        const stay = group && staying.get(group.match_key);
        const loser =
          !!group &&
          (choice === 'keep_last' || choice === 'keep_first') &&
          (stay ? !stay.has(row.id) : row.row_number !== (choice === 'keep_last' ? group.last_row : group.first_row));
        const derived = derivedIssues(row.errors);
        // `markExisting` runs next over these rows and says again what they repeat.
        const fresh = { existing_id: null, matched_by: null };
        if (loser) updates.push({ id: row.id, action: 'skip', status: 'warning', errors: [...derived, DUPLICATE_ISSUE], ...fresh });
        else if (subset && row.action === 'skip') updates.push({ id: row.id, action: 'create', status: 'valid', errors: derived, ...fresh });
      }
    }
    for (let i = 0; i < updates.length; i += PAGE) {
      await this.repo.updateRows(ctx.tenant, run.id, updates.slice(i, i + PAGE));
    }
  }

  /** Writes the `duplicate` card with the count of the whole table (`null`: read it), and returns its answer. */
  private async countRepeats(ctx: TableValidationContext, repeated: StagingDuplicateGroup[] | null): Promise<string | null> {
    const { run, table } = ctx;
    const all = repeated ?? (await this.repeatsOf(ctx, await this.repo.duplicateGroups(ctx.tenant, run.id, table.id))).repeated;
    const card = await this.decisions.ensure(run, {
      kind: 'duplicate',
      table_id: table.id,
      impact: 'low',
      options: DUPLICATE_OPTIONS,
      suggested: 'keep_last',
      suggested_by: 'rule',
      resolve_with_suggestion: true,
      details: { keys: all.length, rows: all.reduce((n, g) => n + g.count, 0) },
    });
    return card.chosen && typeof card.chosen === 'object' ? ((card.chosen as { value?: string }).value ?? null) : null;
  }

  /** The card is only about the rows that say nothing new (`repeated`), and the one it keeps. */
  private async repeatsOf(
    ctx: TableValidationContext,
    groups: readonly StagingDuplicateGroup[],
  ): Promise<{ staying: Map<string, Set<bigint>>; repeated: StagingDuplicateGroup[] }> {
    const staying = await this.rowsThatAdd(ctx, groups);
    const repeated = groups
      .map((g) => ({ ...g, count: g.count - Math.max(0, (staying.get(g.match_key)?.size ?? 0) - 1) }))
      .filter((g) => g.count > 1);
    return { staying, repeated };
  }

  /** The rows the `duplicate` card counts: the ones with `keys`, without the ones that add something of their own. */
  async repeatedRows(run: StagingRunRecord, tableId: bigint): Promise<{ keys: string[]; without: bigint[] }> {
    const ctx = await this.contextOf(run, tableId);
    const { staying, repeated } = await this.repeatsOf(ctx, await this.repo.duplicateGroups(ctx.tenant, run.id, tableId));
    const keys = repeated.map((g) => g.match_key);
    return { keys, without: keys.flatMap((key) => [...(staying.get(key) ?? [])].slice(1)) };
  }

  /**
   * Rows that stay of each group of `groups` where one adds something of its
   * own to the record it repeats (`repeatedAdds`): the one the card keeps and
   * the ones that add. Among three or more, a row that brings nothing gives its
   * place to the next one that does: nobody chose to lose it. A record the
   * store already has is not loaded twice: its rows follow the card as they are.
   */
  private async rowsThatAdd(ctx: TableValidationContext, groups: readonly StagingDuplicateGroup[]): Promise<Map<string, Set<bigint>>> {
    const { handler, existing } = ctx;
    const out = new Map<string, Set<bigint>>();
    if (!handler?.repeatedAdds || !existing) return out;
    for (let i = 0; i < groups.length; i += MATCH_PAGE) {
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: ctx.run.id, table_id: ctx.table.id, match_key: { in: groups.slice(i, i + MATCH_PAGE).map((g) => g.match_key) }, excluded: false },
        omit: { raw: true },
        orderBy: { row_number: ctx.decisions.duplicate === 'keep_first' ? 'asc' : 'desc' },
      })) as StagingRowRecord[];
      const saved = new Set<string>();
      // Without a row that adds something, a group keeps the one of the card: its record is not looked up.
      const adding = new Set(rows.filter((row) => handler.repeatedAdds?.(dataOf(row.data))).map((row) => row.match_key));
      const asked = rows.filter((row) => adding.has(row.match_key));
      for (let j = 0; j < asked.length; j += MATCH_PAGE) {
        const page = asked.slice(j, j + MATCH_PAGE);
        const verdicts = await existing.findExisting(page.map((row) => this.stagingRow(ctx, row)), this.scopeOf(ctx));
        for (const row of page) if (verdicts.get(Number(row.id))?.kind === 'skip') saved.add(row.match_key as string);
      }
      const many = new Set(groups.filter((g) => g.count > 2).map((g) => g.match_key));
      // The first row of each key is the one the card keeps.
      const kept = new Map<string, { record: string; seen: Set<string>; ids: Set<bigint>; moved: boolean } | null>();
      for (const row of rows) {
        const key = row.match_key as string;
        if (saved.has(key)) continue;
        const own = handler.repeatedAdds(dataOf(row.data));
        const first = kept.get(key);
        if (own && (first === undefined || (first === null && many.has(key)))) {
          kept.set(key, { record: own.record, seen: new Set([own.adds]), ids: new Set([row.id]), moved: first === null });
        } else if (first === undefined) kept.set(key, null);
        else if (first && own && own.record === first.record && !first.seen.has(own.adds)) {
          first.seen.add(own.adds);
          first.ids.add(row.id);
        }
      }
      for (const [key, first] of kept) if (first && (first.moved || first.ids.size > 1)) out.set(key, first.ids);
    }
    return out;
  }

  /**
   * Repeated rows (§18.4.1): the ones that repeat a record of the store stay
   * in the table as «Ya existe» or «Posible repetido» and are never loaded; a
   * row with two keys of two records is an error.
   */
  private async markExisting(ctx: TableValidationContext, rows: StagingRowRecord[]): Promise<void> {
    const live = rows.filter((row) => !row.excluded);
    if (!ctx.existing || live.length === 0) return;
    const verdicts = await ctx.existing.findExisting(live.map((row) => this.stagingRow(ctx, row)), this.scopeOf(ctx));
    const updates: StagingRowUpdate[] = [];
    for (const row of live) {
      const verdict = verdicts.get(Number(row.id));
      if (!verdict) continue;
      // Already out as a repeated row of the file: only a record with its same
      // key says more about it.
      const left_out = row.action === 'skip';
      if (verdict.kind !== 'skip') {
        if (!left_out) ctx.notices.set(Number(row.id), [verdict.issue]);
        continue;
      }
      if (left_out && verdict.matched_by === 'name') continue;
      const chosen = this.choiceFor(row, verdict);
      const next = applyExistingChoice(verdict, left_out ? 'keep' : chosen.existing_choice);
      const update = {
        action: next.action,
        status: next.action === 'error' ? ('error' as const) : ('warning' as const),
        matched_by: next.matched_by,
        existing_id: next.existing_id,
        // Chosen to change and out for repeating another row: it says why nothing happens with it.
        errors: [...derivedIssues(row.errors), next.issue, ...(left_out && isChangingChoice(chosen.existing_choice) ? [DUPLICATE_ISSUE] : [])],
        ...chosen,
      };
      Object.assign(row, update);
      updates.push({ id: row.id, ...update });
    }
    for (let i = 0; i < updates.length; i += PAGE) await this.repo.updateRows(ctx.tenant, ctx.run.id, updates.slice(i, i + PAGE));
  }

  /**
   * The choice of a repeated row is for the record it repeats (§18.4.3): a row
   * edited until it repeats another one goes back to «Dejar como está», so
   * nobody changes a record they did not choose. «Crear aparte» stays: it is
   * about the row, and changing its key is what it asks for.
   */
  private choiceFor(
    row: StagingRowRecord,
    verdict: Extract<ImportExistingVerdict, { kind: 'skip' }>,
  ): { existing_choice: ImportExistingChoice; raw?: StagingRaw } {
    const choice = isImportExistingChoice(row.existing_choice) ? row.existing_choice : 'keep';
    const raw = readRaw(row.raw);
    const { chosen_for, ...rest } = raw;
    if (isChangingChoice(choice)) {
      const record = choiceRecordOf(verdict, dataOf(row.data));
      if (chosen_for === record) return { existing_choice: choice };
      if (chosen_for === undefined) return { existing_choice: choice, raw: { ...raw, chosen_for: record } };
    }
    return { existing_choice: choice === 'create_separate' ? choice : 'keep', ...(chosen_for === undefined ? {} : { raw: rest }) };
  }

  /** Tables whose rows are compared by name, in the order the person sees them (across files when `repeatsAcrossFiles`). */
  private async homonymTables(run: StagingRunRecord, source_id?: number): Promise<StagingTableRecord[]> {
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    return tables.filter((table) => {
      if (isStagingTableReplaced(table)) return false;
      const hooks = this.existingOf(table);
      if (!hooks?.homonymOf) return false;
      const across = hasFileRepeats(hooks) && hooks.repeatsAcrossFiles;
      return across || (source_id !== undefined && table.source_id === source_id);
    });
  }

  /** Rows of the run in `where` without what the file says in their cells (`raw`). */
  private async homonymRows(
    runId: number,
    where: Prisma.import_staging_rowsWhereInput,
    checkpoint?: () => Promise<void>,
  ): Promise<HomonymRecord[]> {
    const out: HomonymRecord[] = [];
    for (;;) {
      const last = out[out.length - 1];
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: { AND: [where, last ? { id: { gt: last.id } } : {}], run_id: runId, excluded: false },
        select: HOMONYM_COLUMNS,
        orderBy: { id: 'asc' },
        take: PAGE,
      })) as HomonymRecord[];
      if (rows.length > 0) await checkpoint?.();
      out.push(...rows);
      if (rows.length < PAGE) return out;
    }
  }

  /** Rows left out for their name are validated again as new ones, before their name is decided again. */
  private async releaseHomonyms(run: StagingRunRecord, tableId: bigint, ids: readonly bigint[]): Promise<void> {
    if (ids.length === 0) return;
    const ctx = await this.contextOf(run, tableId);
    for (let i = 0; i < ids.length; i += PAGE) await this.validateSubset(ctx, ids.slice(i, i + PAGE));
  }

  /**
   * Homonyms after an edit: every row of the file, of any of its sheets, with
   * a name the `touched` rows had `before` or have now.
   */
  private async redecideHomonyms(ctx: TableValidationContext, before: StagingRowRecord[], touched: bigint[]): Promise<void> {
    const { run, existing } = ctx;
    if (!existing) return;
    const tables = await this.homonymTables(run, ctx.table.source_id);
    const now: StagingRowRecord[] = [];
    for (let i = 0; i < touched.length; i += PAGE) now.push(...(await this.rowsByIds(run.id, ctx.table.id, touched.slice(i, i + PAGE))));
    const named = await existing.rowsTogether([...before, ...now].map((row) => this.stagingRow(ctx, row)), {
      ...this.scopeOf(ctx),
      table_ids: tables.map((table) => table.id.toString()),
    });
    const together = [...new Set([...touched.map(Number), ...named])];
    const read = async (where: Prisma.import_staging_rowsWhereInput): Promise<HomonymRecord[]> => {
      const rows: HomonymRecord[] = [];
      for (let i = 0; i < together.length; i += PAGE) {
        rows.push(...(await this.homonymRows(run.id, { ...where, id: { in: together.slice(i, i + PAGE).map(BigInt) } })));
      }
      return rows;
    };
    const kept = await read(KEPT_HOMONYM);
    for (const { id } of tables) {
      await this.releaseHomonyms(run, id, kept.filter((row) => row.table_id === id).map((row) => row.id));
    }
    await this.markHomonyms(run, tables, await read({ action: 'create' }));
  }

  /**
   * Same name and no key of their own, among rows of the file that will be
   * created. Running it again over the same rows leaves them the same.
   */
  private async markHomonyms(
    run: StagingRunRecord,
    tables: readonly StagingTableRecord[],
    rows: readonly HomonymRecord[],
  ): Promise<void> {
    const sourceIds = [...new Set(tables.map((t) => t.source_id))];
    const sources =
      sourceIds.length > 1
        ? await this.prisma.import_sources.findMany({
            where: { run_id: run.id, id: { in: sourceIds } },
            select: { id: true, file_name: true },
          })
        : [];
    const fileNames = new Map<number, string>(sources.map((s) => [s.id, s.file_name]));
    const byId = new Map(
      tables.map((table) => [
        table.id,
        { sheet: table.locator, file: fileNames.get(table.source_id) ?? null, hooks: this.existingOf(table) },
      ]),
    );
    const verdicts = decideHomonyms(
      rows.flatMap((row): HomonymRow[] => {
        const table = byId.get(row.table_id);
        if (!table?.hooks?.homonymOf) return [];
        const { row_ref, row_number, table_id } = row;
        return [{ id: Number(row.id), row_ref, row_number, table_id, sheet: table.sheet, file: table.file, ...table.hooks.homonymOf(dataOf(row.data)) }];
      }),
    );
    const updates: StagingRowUpdate[] = [];
    for (const row of rows) {
      const verdict = verdicts.get(Number(row.id));
      if (verdict?.kind === 'skip') {
        // It repeats another row, not the record the person chose to change.
        const existing_choice = row.existing_choice === 'create_separate' ? row.existing_choice : 'keep';
        const next = applyExistingChoice(verdict, existing_choice);
        updates.push({
          id: row.id,
          action: next.action,
          status: next.action === 'error' ? 'error' : 'warning',
          matched_by: next.matched_by,
          existing_id: next.existing_id,
          errors: [...derivedIssues(row.errors), next.issue],
          existing_choice,
        });
        continue;
      }
      const prior = Array.isArray(row.errors) ? (row.errors as ImportRowIssue[]) : [];
      const noticed = prior.some((i) => i.code === IMPORT_EXISTING_CODES.sameNameInFile);
      if (!verdict && !noticed) continue;
      const errors = [...prior.filter((i) => i.code !== IMPORT_EXISTING_CODES.sameNameInFile), ...(verdict ? [verdict.issue] : [])];
      updates.push({ id: row.id, status: statusOf(errors), errors });
    }
    const tenant = { store_id: run.store_id, organization_id: run.organization_id };
    for (let i = 0; i < updates.length; i += PAGE) await this.repo.updateRows(tenant, run.id, updates.slice(i, i + PAGE));
  }

  /**
   * Notices about a key two rows of the file share, in any of its sheets
   * (`fileRepeats`), or in any file of the import (`repeatsAcrossFiles`): only
   * the rows whose notice changed are written. Without `table`, only the ones
   * across files: a file was taken out.
   */
  async syncFileRepeats(run: StagingRunRecord, table?: Pick<StagingTableRecord, 'source_id'>): Promise<void> {
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    const byHooks = new Map<ImportFileRepeatHooks, StagingTableRecord[]>();
    for (const own of tables) {
      // A target that compares with the records of the store does it only in the movement that keeps them.
      const handler = isStagingTableReplaced(own) ? null : this.handlerOf(own);
      const hooks = handler && hasExistingHooks(handler) ? this.existingOf(own) : handler;
      if (!hooks || !hasFileRepeats(hooks)) continue;
      if (hooks.repeatsAcrossFiles || own.source_id === table?.source_id) byHooks.set(hooks, [...(byHooks.get(hooks) ?? []), own]);
    }
    const tenant = { store_id: run.store_id, organization_id: run.organization_id };
    for (const [hooks, own] of byHooks) {
      const table_ids = own.map((t) => t.id.toString());
      const notices = await hooks.fileRepeats({ run_id: run.id, store_id: run.store_id, table_ids });
      const codes = new Set(hooks.fileRepeatCodes);
      const told = await this.repo.rowsWithIssue(tenant, run.id, table_ids, [...codes]);
      const ids = [...new Set([...told, ...[...notices.keys()].map(BigInt)])];
      for (let i = 0; i < ids.length; i += PAGE) {
        const rows = (await this.prisma.import_staging_rows.findMany({
          where: { run_id: run.id, id: { in: ids.slice(i, i + PAGE) } },
          select: { id: true, action: true, status: true, errors: true },
        })) as Pick<StagingRowRecord, 'id' | 'action' | 'status' | 'errors'>[];
        const updates = rows.flatMap((row): StagingRowUpdate[] => {
          const prior = Array.isArray(row.errors) ? (row.errors as ImportRowIssue[]) : [];
          const notice = notices.get(Number(row.id));
          const before = prior.filter((i) => codes.has(i.code));
          if (before.length === (notice ? 1 : 0) && before[0]?.message === notice?.message) return [];
          const errors = [...prior.filter((i) => !codes.has(i.code)), ...(notice ? [notice] : [])];
          return [{ id: row.id, errors, ...(row.action === 'skip' || row.status === 'excluded' ? {} : { status: statusOf(errors) }) }];
        });
        await this.repo.updateRows(tenant, run.id, updates);
      }
    }
  }

  /** `subset` plus the rows of the table whose verdict depends on `rows`. */
  private async withTogether(
    ctx: TableValidationContext,
    subset: StagingRowRecord[],
    rows: StagingRowRecord[],
  ): Promise<StagingRowRecord[]> {
    // The ones compared by name go apart, over the whole file (`redecideHomonyms`).
    if (!ctx.existing || ctx.existing.homonymOf || rows.length === 0) return subset;
    // As rows of the table, whatever their state: an excluded row still
    // decided the others until now.
    const asked = rows.map((row): ImportMatchRow => ({
      ...this.stagingRow(ctx, row),
      action: 'create',
      status: 'valid',
      matched_by: null,
    }));
    const known = new Set(subset.map((row) => row.id.toString()));
    const others = (await ctx.existing.rowsTogether(asked, this.scopeOf(ctx))).filter((id) => !known.has(String(id)));
    if (others.length === 0) return subset;
    return [...subset, ...(await this.rowsByIds(ctx.run.id, ctx.table.id, [...new Set(others)].map(BigInt)))];
  }

  private stagingRow(ctx: TableValidationContext, r: StagingRowRecord): ImportMatchRow {
    return {
      id: Number(r.id),
      table_id: r.table_id.toString(),
      row_ref: r.row_ref,
      row_number: r.row_number,
      data: dataOf(r.data),
      action: r.action as ImportStagingRow['action'],
      status: r.status as ImportStagingRow['status'],
      existing_id: this.resolvedExisting(ctx, r),
      issues: [],
      group_key: r.group_key,
      match_key: r.match_key,
      matched_by: r.matched_by ?? null,
      existing_choice: (r.existing_choice ?? null) as ImportStagingRow['existing_choice'],
    };
  }

  private scopeOf(ctx: TableValidationContext) {
    return {
      table_id: ctx.table.id.toString(),
      run_id: ctx.run.id,
      ...(ctx.table.movement ? { movement: ctx.table.movement as MovementKind } : {}),
      decisions: ctx.decisions,
      pass: ctx.pass,
      ...(ctx.whole_table ? { whole_table: true } : {}),
    };
  }

  /** Resolver + `validateRows` + reactivation for one page; returns person-inactive rows. */
  private async validatePage(ctx: TableValidationContext, rows: StagingRowRecord[]): Promise<number> {
    const live = rows.filter((r) => !r.excluded);
    if (live.length === 0) return 0;
    const byId = new Map(live.map((r) => [Number(r.id), r]));

    await this.resolvePage(ctx, live);
    const hits = new Map<number, ImportLookupHit>();
    for (const row of live) {
      const hit = ctx.hits.get(Number(row.id));
      if (hit) hits.set(Number(row.id), hit);
    }
    let reverted = new Set<number>();
    if (ctx.lookup?.reactivate) {
      const inactiveIds = [...new Set([...hits.values()].filter((h) => h.inactive).map((h) => h.id))];
      if (inactiveIds.length) reverted = await this.repo.revertedCreations(ctx.tenant, ctx.lookup.entity, inactiveIds, ctx.lookup.tenant);
    }

    // A repeated row is decided by its choice, whatever it is: for the target
    // it stays out, as part of its table.
    const stagingRows = live.map((row): ImportMatchRow => {
      const asked = this.stagingRow(ctx, row);
      return ctx.existing && asked.matched_by && asked.action !== 'skip' ? { ...asked, action: 'skip', status: 'warning' } : asked;
    });
    const validations: ImportRowValidation[] = ctx.handler
      ? await ctx.handler.validateRows(stagingRows, this.scopeOf(ctx))
      : stagingRows.map((r) => ({
          row_id: r.id,
          status: r.action === 'skip' ? 'warning' : 'valid',
          action: r.action === 'skip' ? 'skip' : 'create',
          existing_id: r.existing_id ?? null,
          issues: [],
        }));

    // Rows of other pages the target answered for (same key as one of these):
    // what they repeat is already in the staging.
    const others = new Map<number, StagingRowRecord>();
    if (ctx.existing) {
      const missing = validations.filter((v) => !byId.has(v.row_id)).map((v) => BigInt(v.row_id));
      if (missing.length) {
        for (const row of await this.rowsByIds(ctx.run.id, ctx.table.id, missing)) others.set(Number(row.id), row);
      }
    }
    // A table without the rule of the repeated rows also answers for rows of other pages: what their cells show is said again.
    const beside = ctx.existing
      ? []
      : validations.filter((v) => !byId.has(v.row_id)).map((v) => BigInt(v.row_id));
    const shownOf = new Map<number, ImportRowIssue[]>();
    const told = [...live, ...others.values(), ...(beside.length ? await this.rowsByIds(ctx.run.id, ctx.table.id, beside) : [])];
    await this.knowCurrency(ctx, told);
    for (const row of told) {
      shownOf.set(Number(row.id), this.cellIssues(ctx, row));
    }
    const answered = validations.filter((v) => {
      const other = others.get(v.row_id);
      // A repeated row out of this pass was decided by its choice: another row says nothing of it.
      if (other?.matched_by) return false;
      return !(ctx.existing && v.action === 'skip' && (other || byId.get(v.row_id)?.matched_by));
    });

    let personInactive = 0;
    const choice = ctx.decisions.reactivate_inactive ?? null;
    const updates: StagingRowUpdate[] = answered.map((v) => {
      const row = byId.get(v.row_id);
      const hit = hits.get(v.row_id);
      const kept =
        ctx.existing && v.action !== 'skip'
          ? row
            ? [...derivedIssues(row.errors), ...(ctx.notices.get(v.row_id) ?? [])]
            : existingNotices(others.get(v.row_id)?.errors)
          : [];
      const conflict = kept.some((i) => i.code === IMPORT_EXISTING_CODES.conflict);
      const shown = v.action === 'skip' ? [] : (shownOf.get(v.row_id) ?? []);
      const failed = failedFields(shown);
      const issues = [...kept, ...(v.issues ?? []).filter((i) => (!conflict || !REACTIVATION_CODES.has(i.code)) && !failed.has(i.field))];
      let status: ImportRowValidation['status'] = failed.size > 0 ? 'error' : kept.length > 0 ? statusOf(issues) : v.status;
      const action = status === 'error' && v.action !== 'skip' ? 'error' : v.action;
      if (row && row.action === 'skip' && v.action === 'skip') {
        // Kept out by the duplicate card: keep its warning (and its status).
        const prior = Array.isArray(row.errors) ? (row.errors as ImportRowIssue[]) : [];
        for (const p of prior) if (!issues.some((i) => i.code === p.code)) issues.push(p);
        if (status === 'valid') status = statusOf(issues);
      }
      if (v.action !== 'skip') {
        issues.push(...shown);
        if (status === 'valid') status = statusOf(issues);
      }
      const update: StagingRowUpdate = {
        id: BigInt(v.row_id),
        action,
        status,
        // The handler decides: it received the resolver's match as input. Two
        // keys of two records are no match, and one may be of another store.
        existing_id: conflict ? null : (v.existing_id ?? null),
        errors: issues,
        // Stock of a product the store already had: the row counts as «Ya existe».
        ...(issues.some((i) => i.code === IMPORT_OUTCOME_CODES.stockOfExisting) ? { matched_by: 'sku' } : {}),
        ...(v.data ? { data: v.data } : {}),
      };
      if (hit?.inactive && v.action !== 'skip' && row) {
        if (ctx.lookup?.reactivate) {
          const byImport = reverted.has(hit.id);
          if (byImport || choice === 'reactivate') {
            // The record exists (inactive): «no existe para actualizar» does not apply.
            for (let i = issues.length - 1; i >= 0; i--) if (issues[i].code === 'not_found_for_update') issues.splice(i, 1);
            update.action = issues.some((i) => i.severity === 'error') ? 'error' : 'update';
            update.existing_id = hit.id;
            // The reactivation patch travels under a reserved key: merged into
            // the data it would overwrite a FieldSpec field (customers'
            // `state` is «Departamento»).
            update.data = { ...(v.data ?? dataOf(row.data)), [IMPORT_REACTIVATE_DATA_KEY]: { ...ctx.lookup.reactivate } };
            update.raw = { ...readRaw(row.raw), before: hit.before };
            issues.push(REACTIVATE_ISSUE);
          } else if (choice === 'skip') {
            update.action = 'skip';
            issues.push(INACTIVE_SKIPPED_ISSUE);
          } else {
            personInactive++;
            issues.push(INACTIVE_ISSUE);
          }
        } else {
          issues.push(ARCHIVED_NEW_ISSUE);
        }
        update.status = update.action === 'skip' ? 'warning' : statusOf(issues);
        update.errors = issues;
      }
      return update;
    });
    await this.repo.updateRows(ctx.tenant, ctx.run.id, updates);
    await this.validateChosen(ctx, live);
    return personInactive;
  }

  /**
   * Rows whose record the person chose to change (§18.4.3): what the file
   * says wrong in them, and what they change now. That «antes y después» is
   * kept in the row: the load compares it before writing.
   */
  private async validateChosen(ctx: TableValidationContext, live: readonly StagingRowRecord[]): Promise<void> {
    const { existing, handler } = ctx;
    const chosen = live.flatMap((row): (ImportChosenRow & { record: StagingRowRecord })[] => {
      const asked = this.stagingRow(ctx, row);
      return isChosenRow(asked) && isChangingChoice(row.existing_choice) ? [{ ...asked, choice: row.existing_choice, record: row }] : [];
    });
    if (!existing || !handler || !hasChoiceHooks(existing) || chosen.length === 0) return;
    // Of a customer of another store only the link is added: its cells say nothing.
    const own = chosen.filter((row) => row.matched_by !== IMPORT_MATCHED_OTHER_STORE);
    const issues = new Map<number, ImportRowIssue[]>();
    /** With the measure a product that comes back from the archive is sold by (u5-55). */
    const measured = new Map<number, Record<string, unknown>>();
    if (own.length > 0) {
      const asked = own.map(({ record: _record, choice: _choice, ...row }) => ({ ...row, action: 'update' as const, status: 'valid' as const }));
      const validations = await handler.validateRows(asked, { ...this.scopeOf(ctx), movement: IMPORT_CHOSEN_MOVEMENT, pass: new Map() });
      // The email a row was recognised by is of its own record, whatever document it brings.
      const byEmail = new Set(own.filter((row) => row.matched_by === 'email').map((row) => row.id));
      for (const v of validations) {
        const found = (v.issues ?? []).filter((i) => (i.severity === 'error' || MEASURE_NOTICES.has(i.code)) && !CREATE_ONLY_CODES.has(i.code));
        if (v.data && ctx.table.target_key === 'products') measured.set(v.row_id, v.data);
        issues.set(v.row_id, found.filter((i) => !(i.code === 'email_in_use' && byEmail.has(v.row_id))));
      }
    }
    const mapped = mappedFields(ctx.table.column_map);
    const asPlanned = chosen.map((row) => ({ ...row, data: measured.get(row.id) ?? row.data }));
    const plans = await existing.planExisting(asPlanned, { mapped }, importReadCtx(this.prisma, ctx.run, RequestContextService.getContext() ?? {}));
    await this.knowCurrency(ctx, chosen.map((row) => row.record));
    const updates = chosen.map((row): StagingRowUpdate => {
      const plan = plans.get(row.id);
      const cells = this.cellIssues(ctx, row.record);
      const broken = failedFields(cells);
      const found = [...[...(issues.get(row.id) ?? []), ...(plan?.issues ?? [])].filter((i) => !broken.has(i.field)), ...cells];
      const prior = Array.isArray(row.record.errors) ? (row.record.errors as ImportRowIssue[]) : [];
      const failed = found.some((i) => i.severity === 'error');
      const { issues: _issues, ...shown } = plan ?? { changes: [], issues: [] };
      // A quantity may still change its stock: `syncCounts` says whether it does.
      // What the row asks for and stays as it is (a tax, the category of a variant) is not «lo mismo que ya tienes».
      const same =
        !!plan &&
        shown.changes.length === 0 &&
        !shown.count &&
        !shown.creates?.length &&
        row.matched_by !== IMPORT_MATCHED_OTHER_STORE &&
        !saysDataKept(found);
      const { stock_note } = shown;
      if (stock_note) found.push({ field: 'stock_quantity', ...stock_note, severity: 'warning' });
      return {
        id: row.record.id,
        action: failed ? 'error' : 'update',
        status: failed ? 'error' : 'warning',
        errors: [...prior, ...(same && !failed ? [NOTHING_TO_CHANGE_ISSUE] : []), ...found],
        ...(measured.has(row.id) ? { data: measured.get(row.id) } : {}),
        raw: { ...readRaw(row.record.raw), shown },
      };
    });
    await this.repo.updateRows(ctx.tenant, ctx.run.id, updates);
  }

  /**
   * Batched relation resolver (§3.1 etapa 6, `= ANY($1)` with the explicit
   * tenant): looks up the rows of this pass not resolved yet, remembers the
   * hits and stores each row's active match in `existing_id` (null without
   * one), so a sibling read back from the staging carries it too.
   */
  private async resolvePage(ctx: TableValidationContext, rows: StagingRowRecord[]): Promise<void> {
    const lookup = ctx.lookup;
    if (!lookup) return;
    const pending = rows.filter((r) => !r.excluded && !ctx.hits.has(Number(r.id)));
    if (pending.length === 0) return;
    const keyOfRow = new Map<number, string>();
    for (const row of pending) {
      const key = keyText(dataOf(row.data)[lookup.key_field]);
      if (key) keyOfRow.set(Number(row.id), key);
    }
    const found = keyOfRow.size ? await this.repo.lookup(lookup, ctx.tenant, [...new Set(keyOfRow.values())]) : new Map();
    const updates: StagingRowUpdate[] = [];
    for (const row of pending) {
      const key = keyOfRow.get(Number(row.id));
      const hit = (key ? found.get(key) : undefined) ?? null;
      ctx.hits.set(Number(row.id), hit);
      const existing = hit && !hit.inactive ? hit.id : null;
      if (row.existing_id !== existing) {
        row.existing_id = existing;
        updates.push({ id: row.id, existing_id: existing });
      }
    }
    if (updates.length) await this.repo.updateRows(ctx.tenant, ctx.run.id, updates);
  }

  /** `existing_id` handed to `validateRows`: the resolver's when the target has one. */
  private resolvedExisting(ctx: TableValidationContext, row: StagingRowRecord): number | null {
    if (!ctx.lookup) return row.existing_id;
    const hit = ctx.hits.get(Number(row.id));
    return hit && !hit.inactive ? hit.id : null;
  }

  /**
   * Cards of the target over the whole table; the ones that no longer apply
   * are withdrawn. A card that asks again takes its answer out of this pass,
   * and what depended on it is worked out once more.
   */
  private async syncTargetCards(ctx: TableValidationContext): Promise<void> {
    const { handler, run, table } = ctx;
    if (!handler?.decisionCards) return;
    const cards = await handler.decisionCards(this.scopeOf(ctx));
    const reopened = new Set<string>();
    const answers = ctx.decisions as Partial<Record<string, string>>;
    for (const { kind, impact, options, message, details, subject, column } of cards) {
      const saved = await this.decisions.ensure(run, { kind, table_id: table.id, impact, options, details: { ...details, message }, subject, column });
      const key = importDecisionKey(kind, column);
      if (saved.status === 'open' && answers[key]) reopened.add(key);
    }
    const open = new Set(cards.map((card) => importDecisionKey(card.kind, card.column)));
    const own: readonly string[] = handler.decisionKinds ?? [];
    for (const { kind, suggested } of await this.decisions.list(run.id, table.id)) {
      const column = decisionColumn(suggested);
      // The total of the document is not the target's either, only the one of its batches (`document_total:batches`).
      if (kind === 'document_total' && column === null) continue;
      // A card about a column of the file is not the target's.
      if (!own.includes(kind) || (column !== null && importDecisionKey(kind, column) === kind)) continue;
      if (!open.has(importDecisionKey(kind, column))) await this.decisions.obsolete(run.id, table.id, kind as ImportDecisionKind, column);
    }
    if (reopened.size === 0) return;
    ctx.decisions = Object.fromEntries(Object.entries(ctx.decisions).filter(([key]) => !reopened.has(key)));
    ctx.pass = new Map();
    await this.syncTargetCards(ctx);
  }

  /** The notices of the target replace the ones it gave before; the rest of the table's stay. */
  private async syncTargetNotices(ctx: TableValidationContext): Promise<void> {
    const { handler, run, table } = ctx;
    if (!handler?.tableNotices) return;
    const own = await handler.tableNotices(this.scopeOf(ctx));
    const [fresh] = (await this.prisma.import_tables.findMany({
      where: { id: table.id, run_id: run.id },
      select: { decided_by: true },
    })) as Pick<StagingTableRecord, 'decided_by'>[];
    const stored = (fresh ?? table).decided_by;
    const decided = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
    const before = Array.isArray(decided.notices) ? (decided.notices as unknown[]) : [];
    const notices = [...before.filter((n) => !isTargetNotice(n)), ...own];
    if (isDeepStrictEqual(notices, before)) return;
    table.decided_by = { ...decided, notices } as unknown as StagingTableRecord['decided_by'];
    await this.prisma.import_tables.updateMany({
      where: { id: table.id, run_id: run.id },
      data: { decided_by: table.decided_by as unknown as Prisma.InputJsonValue },
    });
  }

  /**
   * «3 cuentas estaban desactivadas · Reactivarlas · Omitirlas» (§14.5, high
   * impact for accounts only): only for records a PERSON deactivated; one an importer undo
   * deactivated is reactivated without asking (§9.4).
   */
  private async syncReactivationCard(ctx: TableValidationContext, rows: number, complete: boolean): Promise<void> {
    if (ctx.existing && complete) {
      // Nothing is reactivated: a card of another movement has nothing to ask.
      if (!ctx.decisions.reactivate_inactive) await this.decisions.obsolete(ctx.run.id, ctx.table.id, 'reactivate_inactive');
      return;
    }
    if (!ctx.lookup?.reactivate) return;
    if (rows > 0) {
      await this.decisions.ensure(ctx.run, {
        kind: 'reactivate_inactive',
        table_id: ctx.table.id,
        // D13: high impact is only stock and accounting. Customers and
        // suppliers keep the card (it still holds «Importar») without
        // blocking «Listo».
        impact: ctx.lookup.entity === 'chart_of_accounts' ? 'high' : 'low',
        options: REACTIVATE_OPTIONS,
        details: complete ? { rows } : undefined,
      });
    } else if (complete && !ctx.decisions.reactivate_inactive) {
      await this.decisions.obsolete(ctx.run.id, ctx.table.id, 'reactivate_inactive');
    }
  }
}
