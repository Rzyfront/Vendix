import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { IMPORT_STOCK_NOT_LOADED } from '../../apply/import-apply.types';
import { IMPORT_ARCHIVE_SECRET_ENV } from '../../archive/import-archive-index';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, importScopedTx, tenantSql, tenantWhere } from '../../common/import-tenant-sql';
import type { ImportTargetKey } from '../../contracts/imports-contract';
import { IMPORT_EXISTING_CODES } from '../../match/import-existing.types';
import { quantityTotal } from '../../staging/quantity-decimals';
import { STAGING_IGNORED_TABLE_STATUSES, STAGING_REPLACED_BY_KEY } from '../../staging/staging.types';
import { IMPORT_OUTCOME_CODES } from '../../outcomes/import-row-outcomes.types';
import { periodOrigin } from '../../split/import-periods.rules';
import { STOCK_TARGETS, hasBalances, printedLines, unitsTotalText } from './reconciliation-totals';
import { KEY_CHARS, PART_CHARS, fingerprint, recordKey, taxIdOf, type RecordKey } from './reconciliation.fingerprints';
import type { RecordRow, RepeatedRecords, StoredRecord } from './reconciliation.records';
import type { MissingGroup, RetriedFigures, StoredLine, StoredReconciliation, StoredReconciliationTable } from './reconciliation.types';

/**
 * Figures of the report (S26b). They are written once, when the load ends and
 * in its same transaction: the preview is purged seven days later and what
 * Vendix has changes with the first sale, so nobody could work them out again.
 * Amounts, row numbers, ids and fingerprints only: no value of the file.
 */

type Db = Prisma.TransactionClient;
type Run = { id: number; store_id: number };

const TARGETS: readonly ImportTargetKey[] = [
  'products', 'customers', 'inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches', 'receivables_opening',
  'payables_opening', 'wallets_opening', 'layaway_opening', 'opening_balances', 'journal_entries',
];
/** What the report does not add up: it only says whether some row of theirs is missing. */
export const UNCOMPARED_TARGETS: readonly ImportTargetKey[] = ['suppliers', 'employees'];
const LOADED = ['created', 'updated', 'unchanged'];
/** Not a row of the list, or its stock is the one of another row of the file. */
const NOT_ITS_OWN: string[] = ['total_row', 'zero_balance', IMPORT_OUTCOME_CODES.stockInBatches, IMPORT_OUTCOME_CODES.batchNotChosen];

/** Warning of the preview (`STOCK_ALREADY_LOADED`): another sheet or column of the import brings the same quantity. */
const STOCK_ALREADY_LOADED = 'stock_already_loaded';

const text = (field: string): Prisma.Sql => Prisma.sql`btrim(COALESCE(s."data" ->> ${field}::text, ''))`;
/** Figure of a cell; NULL when it cannot be read. */
const figure = (field: string): Prisma.Sql => Prisma.sql`(CASE WHEN ${text(field)} ~ '^[-+]?[0-9]{1,18}([.][0-9]+)?$' THEN (${text(field)})::numeric END)`;
/** The same, and nothing written is a zero. */
const orZero = (field: string): Prisma.Sql => Prisma.sql`(CASE WHEN ${text(field)} = '' THEN 0 ELSE ${figure(field)} END)`;

/** The stock of a row as the file says it, when it is loaded in another unit (u5-55, u5-60). */
const said = (key: 'quantity' | 'value'): Prisma.Sql =>
  Prisma.sql`(CASE WHEN jsonb_typeof(COALESCE(s."data" #> '{__measure,file}', s."data" #> '{__stocked,file}') -> ${key}::text) = 'number'
    THEN (COALESCE(s."data" #> '{__measure,file}', s."data" #> '{__stocked,file}') ->> ${key}::text)::numeric END)`;
/** That stock as it is loaded, in the unit of the inventory. */
const keptUnits = Prisma.sql`(CASE WHEN t."target_key" = 'products' THEN COALESCE(s."data" #>> '{__measure,quantity}', s."data" #>> '{__stocked,quantity}')::numeric ELSE ${figure('quantity')} END)`;
/** What the cost of a measured product adds when it is kept with two decimals. */
const roundedCost = Prisma.sql`(CASE WHEN ${said('value')} IS NULL THEN NULL
    WHEN t."target_key" = 'products' THEN round((s."data" #>> '{__measure,quantity}')::numeric * (s."data" #>> '{__measure,cost}')::numeric, 2) - ${said('value')}
    WHEN t."movement" = 'initial_stock' THEN round(${figure('quantity')} * ${figure('unit_cost')}, 2) - ${said('value')} END)`;

/** The row brings no cost: it is not a figure that could not be read. */
const NO_COST = 'no_cost';
/** What the stock of a row is worth, without rounding: only the total is ({@link StoredLine.inexact}). */
const worth = (units: Prisma.Sql, cost: string): Prisma.Sql => Prisma.sql`CASE
    WHEN ${units} IS NULL THEN NULL
    WHEN ${units} = 0 THEN to_jsonb(0)
    WHEN ${said('value')} IS NOT NULL THEN to_jsonb(${said('value')})
    WHEN ${text(cost)} = '' THEN to_jsonb(${NO_COST}::text)
    -- The cost its product brings in another sheet of the file, already per unit of inventory.
    WHEN s."data" #> '{__stocked,from}' IS NOT NULL AND btrim(COALESCE(s."data" #>> '{__stocked,from,unit_cost}', '')) = '' THEN to_jsonb(${figure('quantity')} * ${figure(cost)})
    WHEN ${said('quantity')} IS NOT NULL THEN NULL
    ELSE to_jsonb(${units} * ${figure(cost)}) END`;
const unitsOf = (raw: Prisma.Sql): Prisma.Sql => Prisma.sql`COALESCE(${said('quantity')}, ${raw})`;

/** `line -> figure` of a row, in the terms of the report; `null` = it could not be read. */
const rowFigures = Prisma.sql`CASE
    WHEN s."target_key" = 'customers' THEN jsonb_build_object('customers', 1)
    WHEN s."target_key" = 'products' THEN jsonb_build_object('products', 1)
      || CASE WHEN s.has_stock THEN jsonb_build_object('inventory_units', ${unitsOf(orZero('stock_quantity'))},
        'inventory_value', ${worth(unitsOf(orZero('stock_quantity')), 'cost_price')})
        ELSE '{}'::jsonb END
    WHEN s."target_key" IN ('inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches') THEN jsonb_build_object('inventory_units', ${unitsOf(figure('quantity'))},
      'inventory_value', ${worth(unitsOf(figure('quantity')), 'unit_cost')})
    WHEN s."target_key" = 'receivables_opening' THEN jsonb_build_object('receivables', round(${figure('balance')}, 2))
    WHEN s."target_key" = 'payables_opening' THEN jsonb_build_object('payables', round(${figure('balance')}, 2))
    WHEN s."target_key" = 'wallets_opening' THEN jsonb_build_object('wallets', round(${figure('balance')}, 2))
    -- Each row of a plan repeats its figures: the first one has them.
    WHEN s."target_key" = 'layaway_opening' THEN CASE WHEN s."row_number" = s.plan_head
      THEN jsonb_build_object('layaway', round(COALESCE(${figure('paid')}, ${figure('total')} - ${figure('pending')},
        CASE WHEN ${text('paid')} = '' AND ${text('pending')} = '' THEN 0 END), 2))
      ELSE '{}'::jsonb END
    WHEN s."target_key" = 'journal_entries' THEN jsonb_build_object('journal_debit:' || s.year, round(${orZero('debit')}, 2),
      'journal_credit:' || s.year, round(${orZero('credit')}, 2))
    -- A trial balance with its balances says no total to compare: the debits of a period are not the ones of the opening entry.
    WHEN s."target_key" = 'opening_balances' THEN CASE WHEN s.only_movements
      THEN jsonb_build_object('opening_debit', round(${orZero('debit')}, 2), 'opening_credit', round(${orZero('credit')}, 2))
      ELSE jsonb_build_object('opening_debit', NULL, 'opening_credit', NULL) END
  END`;

const VARIANT_AXES = ['variant_size', 'variant_color', 'variant_diameter', 'variant_material'];
const ofVariant = Prisma.sql`(${Prisma.join(VARIANT_AXES.map((field) => Prisma.sql`${text(field)} <> ''`), ' OR ')})`;
/**
 * The row of a product whose variants bring their own quantity in other rows:
 * the load leaves its «Cantidad» out (`parent_stock_ignored`), and adding it
 * up would count the same stock twice.
 */
const headOfVariants = Prisma.sql`(t."target_key" = 'products' AND NOT ${ofVariant}
    AND COALESCE(BOOL_OR(${ofVariant} AND ${text('stock_quantity')} <> '') OVER (PARTITION BY s."table_id", COALESCE(s."group_key", s."row_ref")), false))`;

const plain = (field: string): Prisma.Sql => Prisma.sql`regexp_replace(lower(${text(field)}), '\\s+', ' ', 'g')`;
const taxId = (field: string): Prisma.Sql => taxIdOf(text(field));
const isoDate = (value: Prisma.Sql): Prisma.Sql => Prisma.sql`COALESCE(substring(${value} FROM '^[0-9]{4}-[0-9]{2}-[0-9]{2}'), '')`;
/** Type and number, as the load names an entry (`journal-entries.plan.ts`): «CE 1» and «RC 1» of the same day are two. */
const voucher = Prisma.sql`(CASE WHEN ${plain('voucher')} = '' THEN NULL
    WHEN ${plain('voucher_type')} = '' OR (starts_with(${plain('voucher')}, ${plain('voucher_type')}) AND (substr(${plain('voucher')}, length(${plain('voucher_type')}) + 1) ~ '^[-[:space:]_./#:]'
      OR (${plain('voucher_type')} ~ '[[:alpha:]]$' AND substr(${plain('voucher')}, length(${plain('voucher_type')}) + 1) ~ '^[0-9]'))) THEN ${plain('voucher')}
    ELSE ${plain('voucher_type')} || '-' || ${plain('voucher')} END)`;
const size = Prisma.sql`concat_ws('|', ${plain('name')}, ${plain('variant_size')}, ${plain('variant_color')}, ${plain('variant_diameter')}, ${plain('variant_material')})`;
/**
 * Document of a customer, as the load names it (`customerDocumentKey`): each
 * more address of a customer is a row of its own with the same one.
 */
const customerDocument = Prisma.sql`(CASE WHEN ${taxId('document_number')} <> '' THEN
    COALESCE(NULLIF(${plain('document_type')}, ''), CASE WHEN ${plain('person_type')} LIKE 'jur%' THEN 'nit' ELSE 'cc' END) || ':' || ${taxId('document_number')} END)`;
const customerName = Prisma.sql`COALESCE(NULLIF(${plain('full_name')}, ''), NULLIF(${plain('legal_name')}, ''), btrim(${plain('first_name')} || ' ' || ${plain('last_name')}))`;

/**
 * What tells that a row of another file is of the same record
 * ({@link StoredRecord}): the invoice by its number, its party and its date.
 */
const rowKeys = (secret: RecordKey | null): Prisma.Sql => {
  const key = (kind: string, value: Prisma.Sql): Prisma.Sql => fingerprint(secret, Prisma.sql`${kind}::text || NULLIF(${value}, '')`, KEY_CHARS);
  const keysOf = (names: Prisma.Sql[], party: Prisma.Sql = Prisma.sql`''`, date: Prisma.Sql = Prisma.sql`''`): Prisma.Sql =>
    Prisma.sql`jsonb_build_object('k', to_jsonb(array_remove(ARRAY[${Prisma.join(names)}]::text[], NULL)), 'p', ${fingerprint(secret, party, PART_CHARS)}, 'd', ${fingerprint(secret, date, PART_CHARS)})`;
  return Prisma.sql`CASE s."target_key"
    WHEN 'customers' THEN jsonb_build_object('own', ${keysOf([key('doc:', taxId('document_number')), key('mail:', plain('email')), key('name:', customerName)], taxId('document_number'))})
    WHEN 'suppliers' THEN jsonb_build_object('own', ${keysOf([key('doc:', taxId('tax_id')), key('code:', plain('code')), key('name:', plain('name'))], taxId('tax_id'))})
    WHEN 'employees' THEN jsonb_build_object('own', ${keysOf([key('doc:', taxId('document_number')), key('name:', customerName)], taxId('document_number'))})
    WHEN 'products' THEN jsonb_build_object('own', ${keysOf([key('sku:', plain('sku')), key('bar:', plain('barcode')), key('name:', plain('name'))], plain('sku'))},
      'stock', ${keysOf([key('sku:', plain('sku')), Prisma.sql`CASE WHEN ${text('sku')} = '' THEN ${key('name:', size)} END`])})
    WHEN 'receivables_opening' THEN jsonb_build_object('own', ${keysOf([key('', plain('document_number'))], taxId('party_tax_id'), isoDate(text('due_date')))})
    WHEN 'payables_opening' THEN jsonb_build_object('own', ${keysOf([key('', plain('document_number'))], taxId('party_tax_id'), isoDate(text('due_date')))})
    WHEN 'wallets_opening' THEN jsonb_build_object('own', ${keysOf([key('doc:', taxId('party_tax_id')), Prisma.sql`CASE WHEN ${text('party_tax_id')} = '' THEN ${key('name:', plain('party_name'))} END`])})
    WHEN 'layaway_opening' THEN jsonb_build_object('own', ${keysOf([key('', plain('plan_number'))], taxId('party_tax_id'))})
    WHEN 'opening_balances' THEN jsonb_build_object('own', ${keysOf([key('', plain('account_code'))], taxId('third_party_tax_id'))})
    WHEN 'journal_entries' THEN jsonb_build_object('own', ${keysOf([key('', Prisma.sql`s.entry_voucher`)], undefined, isoDate(Prisma.sql`s.entry_on`))})
    ELSE jsonb_build_object('stock', ${keysOf([key('sku:', plain('sku'))], plain('location'), plain('batch'))}) END`;
};

const mapsField = (field: string): Prisma.Sql => Prisma.sql`t."column_map" @> ${JSON.stringify([{ field }])}::jsonb`;

interface FileLineRow {
  table_id: string;
  line: string;
  file: string;
  /** Rows with a figure, without one that could be read, and without a cost. */
  read: number;
  unread: number;
  silent: number;
  unvalued: number;
  kept: string;
  rounding: string;
  /** Rows worth a part of a cent: {@link StoredLine.inexact}. */
  inexact: number;
  /** Rows whose stock another sheet of the import already brought, what they add up to and how many do not say it. */
  twice: number;
  twice_amount: string;
  twice_silent: number;
}

/**
 * Stock each row left, in the unit of its row («12,375 kg»), the one of the
 * total of the previous system: `entered`, by table and row.
 */
const enteredStock = (run: Run): Prisma.Sql => {
  const store = { store_id: run.store_id };
  return Prisma.sql`receipts AS MATERIALIZED (
        SELECT t."id" AS table_id, t."target_key", i."movement", i."row_ref", e."kind", e."ref_table", e."ref_id", e."qty", e."amount"
        FROM "import_run_effects" e
        JOIN "import_run_items" i ON i."id" = e."item_id" AND i."run_id" = e."run_id"
        JOIN "import_tables" t ON t."id" = i."table_id" AND t."run_id" = i."run_id"
        WHERE e."run_id" = ${run.id} AND ${tenantSql(store, 'e')} AND e."kind" IN ('accounting_entry', 'inventory_adjustment')
          AND t."target_key" = ANY(${[...TARGETS]}::text[])
      ), measured AS MATERIALIZED (
        SELECT s."table_id", s."row_ref", ${said('quantity')} AS said, ${keptUnits} AS kept
        FROM "import_tables" t JOIN "import_staging_rows" s ON s."table_id" = t."id" AND s."run_id" = t."run_id" AND ${tenantSql(store, 's')}
        WHERE t."run_id" = ${run.id} AND ${tenantSql(store, 't')} AND t."target_key" = ANY(${[...STOCK_TARGETS]}::text[]) AND ${said('quantity')} IS NOT NULL
      ), stock AS (
        SELECT r.table_id, r."movement", r."ref_id", MAX(r."row_ref") AS row_ref, MAX(r."qty") FILTER (WHERE r."kind" = 'inventory_adjustment') AS qty,
          abs(MAX(r."amount") FILTER (WHERE r."kind" = 'accounting_entry')) AS cost
        FROM receipts r WHERE r."ref_table" = 'inventory_adjustments' GROUP BY r.table_id, r."movement", r."ref_id"
      ), adjusted AS (
        -- A count leaves what the file says; the rest adds to what there was.
        SELECT s.table_id, s.row_ref, s."movement", CASE WHEN s."movement" = 'stock_count' THEN a."quantity_after" ELSE s.qty END AS units, s.qty, COALESCE(s.cost, 0) AS cost,
          concat_ws(':', a."product_id", COALESCE(a."product_variant_id", 0), a."location_id", a."batch_id") AS place
        FROM stock s JOIN "inventory_adjustments" a ON a."id" = s."ref_id"
          AND a."organization_id" = (SELECT r."organization_id" FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql(store, 'r')})
      ), entered AS MATERIALIZED (
        SELECT j.table_id, j.row_ref, MAX(j."movement") AS movement, CASE WHEN COUNT(*) = 1 THEN MAX(j.place) END AS place,
          -- A product with variants is loaded by unit even if its row says a measure: what entered is already what the file says.
          SUM(CASE WHEN m.said IS NULL OR COALESCE(m.kept, 0) = 0 OR (abs(j.units) = abs(m.said) AND abs(j.units) <> abs(m.kept)) THEN j.units ELSE round(j.units * m.said / m.kept, 6) END) AS units,
          SUM(CASE WHEN j.qty = 0 THEN 0 ELSE round(j.units * j.cost / abs(j.qty), 2) END) AS value
        FROM adjusted j LEFT JOIN measured m ON m."table_id" = j.table_id AND m."row_ref" = j.row_ref
        GROUP BY j.table_id, j.row_ref
      )`;
};

/**
 * What the rows of the file add up to, by table and line, and what each row
 * that did not load was worth (`import_row_outcomes.figures`), with what tells
 * it from the ones of other files (`record`). Rows of the
 * staging and results are put together by grouping: a join turns quadratic
 * while Postgres has no statistics of the run.
 *
 * A product may take several rows, one per variant, and a customer one per
 * address: the first row counts it, and it is in Vendix when any of them loaded.
 */
function fileLines(tx: Db, run: Run): Promise<FileLineRow[]> {
  const store = { store_id: run.store_id };
  return importScopedQueryRaw<FileLineRow[]>(
    tx,
    importScopedSql`WITH tables AS MATERIALIZED (
        SELECT t."id", t."source_id", t."table_key", t."target_key", t."movement",
          ${mapsField('stock_quantity')} AS has_stock,
          NOT (${mapsField('final_balance')} OR ${mapsField('previous_balance')}) AS only_movements
        FROM "import_tables" t
        WHERE t."run_id" = ${run.id} AND ${tenantSql(store, 't')} AND t."target_key" = ANY(${[...TARGETS]}::text[])
          AND t."row_ledger" IS NOT NULL AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[])
          AND COALESCE(t."decided_by" ->> ${STAGING_REPLACED_BY_KEY}::text, '') = ''
      ), ${enteredStock(run)}, staged AS MATERIALIZED (
        SELECT t."id" AS table_id, t."source_id", t."table_key", t."target_key", t.has_stock AND NOT ${headOfVariants} AS has_stock, t.only_movements,
          s."row_number", s."data", CASE WHEN t."target_key" = 'products' THEN COALESCE(s."group_key", s."row_ref") WHEN t."target_key" = 'customers' THEN ${customerDocument} END AS product,
          s."store_id", ${roundedCost} AS rounded, n.table_id IS NOT NULL AS moved, n.place, COALESCE(n.movement, t."movement") AS movement,
          CASE WHEN n.table_id IS NOT NULL THEN jsonb_build_object('inventory_units', n.units::text, 'inventory_value', n.value::text) END AS left_in,
          -- Another sheet of the import already brings this same quantity: the load did not add it again.
          s."errors" @> ${JSON.stringify([{ code: STOCK_ALREADY_LOADED, severity: 'warning' }])}::jsonb AS repeated,
          CASE WHEN t."target_key" = 'layaway_opening' THEN MIN(s."row_number") OVER (PARTITION BY s."table_id",
            COALESCE(NULLIF(lower(btrim(COALESCE(s."data" ->> 'plan_number', ''))), ''), '#' || s."row_number")) END AS plan_head,
          -- Only the first line of an entry may bring its date.
          CASE WHEN t."target_key" = 'journal_entries' THEN COALESCE(NULLIF(${text('entry_date')}, ''), MAX(NULLIF(${text('entry_date')}, '')) OVER entry) END AS entry_on,
          CASE WHEN t."target_key" = 'journal_entries' THEN COALESCE(${voucher}, MAX(${voucher}) OVER entry, '') END AS entry_voucher
        FROM tables t JOIN "import_staging_rows" s ON s."table_id" = t."id" AND s."run_id" = ${run.id} AND ${tenantSql(store, 's')}
          LEFT JOIN entered n ON n.table_id = s."table_id" AND n.row_ref = s."row_ref"
        WINDOW entry AS (PARTITION BY s."table_id", COALESCE(s."group_key", '#' || s."row_number"))
      ), read AS MATERIALIZED (
        SELECT t.*, COALESCE(substring(t.entry_on FROM '^([0-9]{4})-[0-9]{2}-[0-9]{2}'), 'none') AS year FROM staged t
      ), result AS MATERIALIZED (
        SELECT x."source_id", x."table_key", x."row_number", MAX(x.id) AS id, MAX(x.table_id) AS table_id, MAX(x.outcome) AS outcome, MAX(x.code) AS code,
          MAX(x.product) AS product, MAX(x.rounded) AS rounded, BOOL_OR(x.moved) AS moved, (array_agg(x.figures) FILTER (WHERE x.figures IS NOT NULL))[1] AS figures,
          MAX(x.target) AS target, MAX(x.movement) AS movement, BOOL_OR(x.repeated) AS repeated, MAX(x.place) AS place, MAX(x.entity) AS entity,
          (array_agg(x.left_in) FILTER (WHERE x.left_in IS NOT NULL))[1] AS left_in, (array_agg(x.keys) FILTER (WHERE x.keys IS NOT NULL))[1] AS keys
        FROM (
          SELECT s."source_id", s."table_key", s."row_number", s.table_id, NULL::bigint AS id, NULL::text AS outcome, NULL::text AS code, s.product, s.rounded, s.moved, ${rowFigures} AS figures,
            s."target_key" AS target, s.movement, s.repeated, s.place, NULL::text AS entity, s.left_in, ${rowKeys(recordKey(run.store_id))} AS keys
          FROM read s
          UNION ALL
          SELECT o."source_id", o."table_key", o."row_number", NULL::bigint, o."id", o."outcome", o."failure_code", NULL::text, NULL::numeric, NULL::boolean, NULL::jsonb,
            NULL::text, NULL::text, NULL::boolean, NULL::text, CASE WHEN o."entity" IN ('products', 'customers') THEN o."entity_id"::text END, NULL::jsonb, NULL::jsonb
          FROM "import_row_outcomes" o
          WHERE o."run_id" = ${run.id} AND ${tenantSql(store, 'o')} AND o."outcome" NOT IN ('discarded', 'out_of_scope')
        ) x
        GROUP BY x."source_id", x."table_key", x."row_number"
        HAVING MAX(x.id) IS NOT NULL AND MAX(x.table_id) IS NOT NULL
      ), named AS MATERIALIZED (
        -- A customer goes by its record of Vendix; without one in any of its rows, by its document.
        SELECT r.*, CASE WHEN r.target = 'customers'
            THEN COALESCE('id:' || COALESCE(r.entity, MAX(r.entity) OVER (PARTITION BY r.table_id, COALESCE(r.product, '#' || r."row_number"))), r.product)
            ELSE r.product END AS one
        FROM result r
      ), graded AS MATERIALIZED (
        SELECT r.*, r."row_number" = MIN(r."row_number") FILTER (WHERE COALESCE(r.code, '') <> ALL(${[...NOT_ITS_OWN, IMPORT_OUTCOME_CODES.duplicateInFile]}::text[])) OVER product AS first_row,
          MAX(r.entity) OVER product AS record_id,
          -- The load skips it: its quantity is the one another sheet of the import already put.
          (COALESCE(r.repeated, false) OR (r.target IN ('inventory_adjustments', 'org_inventory_adjustments') AND r.movement = 'initial_stock' AND r.outcome = 'unchanged'))
            AND NOT COALESCE(r.moved, false) AS twice,
          BOOL_OR(r.outcome = ANY(${[...LOADED, 'existing']}::text[]) AND COALESCE(r.code, '') <> ALL(${[IMPORT_EXISTING_CODES.otherStore, IMPORT_EXISTING_CODES.possible]}::text[])) OVER product AS product_in
        FROM named r WINDOW product AS (PARTITION BY r.table_id, COALESCE(r.one, '#' || r."row_number"))
      ), lined AS MATERIALIZED (
        SELECT r.id, r.table_id, f.key AS line, CASE WHEN jsonb_typeof(f.value) = 'number' THEN (f.value #>> '{}')::numeric END AS amount,
          COALESCE(f.value #>> '{}', '') = ${NO_COST} AS silent, r.rounded,
          CASE WHEN f.key IN ('products', 'customers') THEN r.product_in
            WHEN f.key LIKE 'inventory%' THEN r.outcome = ANY(${LOADED}::text[]) AND r.code IS DISTINCT FROM ${IMPORT_STOCK_NOT_LOADED}
            ELSE r.outcome = ANY(${LOADED}::text[]) END AS loaded,
          -- A count (or product stock row) that found what the file says moves nothing, and it is in Vendix.
          f.key LIKE 'inventory%' AND r.outcome IN ('unchanged', 'updated') AND r.code IS DISTINCT FROM ${IMPORT_STOCK_NOT_LOADED} AND NOT COALESCE(r.moved, false) AND (r.movement = 'stock_count' OR r.target = 'products') AS same_stock,
          f.key LIKE 'inventory%' AND r.twice AS twice
        FROM graded r CROSS JOIN LATERAL jsonb_each(r.figures) AS f(key, value)
        WHERE COALESCE(r.code, '') <> ALL(${NOT_ITS_OWN}::text[]) AND (f.key NOT IN ('products', 'customers') OR r.first_row)
      ), left_out AS MATERIALIZED (
        SELECT l.id, jsonb_object_agg(l.line, l.amount::text) AS figures FROM lined l
        WHERE NOT l.loaded AND NOT l.silent AND NOT l.twice AND l.amount IS DISTINCT FROM 0 GROUP BY l.id
      ), told AS MATERIALIZED (
        SELECT l.id, jsonb_object_agg(l.line, l.amount::text) AS said FROM lined l WHERE NOT l.silent AND NOT l.twice GROUP BY l.id
      ), saved AS (
        UPDATE "import_row_outcomes" o SET "figures" = n.figures, "record" = CASE WHEN n.said IS NOT NULL THEN n.record || jsonb_build_object('said', n.said) END
        FROM (
          SELECT x.id, (array_agg(x.figures) FILTER (WHERE x.figures IS NOT NULL))[1] AS figures, (array_agg(x.record) FILTER (WHERE x.record IS NOT NULL))[1] AS record,
            (array_agg(x.said) FILTER (WHERE x.said IS NOT NULL))[1] AS said
          FROM (
            SELECT r.id, NULL::jsonb AS figures, jsonb_strip_nulls(r.keys || jsonb_build_object('entity', r.record_id, 'place', r.place, 'left', r.left_in,
              'move', CASE WHEN r.movement = 'stock_count' OR (r.target = 'products' AND r.outcome IN ('updated', 'unchanged')) THEN 'count' WHEN r.movement = 'stock_adjustment' THEN 'delta' END)) AS record, NULL::jsonb AS said FROM graded r
            UNION ALL SELECT l.id, l.figures, NULL::jsonb, NULL::jsonb FROM left_out l
            UNION ALL SELECT d.id, NULL::jsonb, NULL::jsonb, d.said FROM told d
          ) x GROUP BY x.id
        ) n
        WHERE o."id" = n.id AND ${tenantSql(store, 'o')}
      )
      SELECT l.table_id::text AS table_id, l.line, COALESCE(SUM(l.amount) FILTER (WHERE NOT l.twice), 0)::text AS file, (COUNT(l.amount) FILTER (WHERE NOT l.twice))::int AS read,
        (COUNT(*) FILTER (WHERE l.amount IS NULL AND NOT l.silent AND NOT l.twice))::int AS unread, (COUNT(*) FILTER (WHERE l.silent AND NOT l.twice))::int AS silent,
        (COUNT(*) FILTER (WHERE l.twice))::int AS twice, COALESCE(SUM(l.amount) FILTER (WHERE l.twice), 0)::text AS twice_amount,
        (COUNT(*) FILTER (WHERE l.twice AND l.amount IS NULL))::int AS twice_silent,
        (COUNT(*) FILTER (WHERE l.silent AND NOT l.twice AND l.loaded AND l.same_stock))::int AS unvalued,
        COALESCE(SUM(l.rounded) FILTER (WHERE l.line = 'inventory_value' AND l.loaded AND NOT l.same_stock), 0)::text AS rounding,
        -- The stock in another unit keeps its worth already rounded: with cents, it may have had more decimals.
        (COUNT(*) FILTER (WHERE l.line = 'inventory_value' AND NOT l.twice AND (l.amount <> round(l.amount, 2) OR (l.rounded IS NOT NULL AND l.amount <> trunc(l.amount)))))::int AS inexact,
        COALESCE(SUM(l.amount) FILTER (WHERE l.loaded AND NOT l.twice AND (l.same_stock OR l.line IN ('products', 'customers'))), 0)::text AS kept
      FROM lined l GROUP BY l.table_id, l.line`,
  );
}

/**
 * Who each row of suppliers and employees is: the report adds nothing up of
 * them, and it still has to know that one that failed came corrected in
 * another file ({@link unsolvedTargets}).
 */
async function keepWhoTheyAre(tx: Db, run: Run): Promise<void> {
  const secret = recordKey(run.store_id);
  if (!secret) return;
  const store = { store_id: run.store_id };
  await importScopedExecuteRaw(
    tx,
    importScopedSql`UPDATE "import_row_outcomes" o SET "record" = jsonb_strip_nulls(r.keys) || '{"said": {}}'::jsonb
      FROM (
        SELECT s."source_id", s."table_key", s."row_number", ${rowKeys(secret)} AS keys FROM (
          SELECT t."source_id", t."table_key", t."target_key", x."row_number", x."data", NULL::text AS entry_voucher, NULL::text AS entry_on
          FROM "import_tables" t JOIN "import_staging_rows" x ON x."table_id" = t."id" AND x."run_id" = t."run_id" AND ${tenantSql(store, 'x')}
          WHERE t."run_id" = ${run.id} AND ${tenantSql(store, 't')} AND t."target_key" = ANY(${[...UNCOMPARED_TARGETS]}::text[])
        ) s
      ) r
      WHERE o."run_id" = ${run.id} AND ${tenantSql(store, 'o')} AND o."source_id" = r."source_id" AND o."table_key" = r."table_key" AND o."row_number" = r."row_number"`,
  );
}

/**
 * What the load left in Vendix, by table and line: its own receipts, read in
 * its transaction.
 */
function vendixLines(tx: Db, run: Run): Promise<{ table_id: string; line: string; amount: string }[]> {
  const store = { store_id: run.store_id };
  return importScopedQueryRaw(
    tx,
    importScopedSql`WITH ${enteredStock(run)}, entries AS (
        SELECT DISTINCT r.table_id, r."target_key", e."id", e."total_debit", e."total_credit", to_char(e."entry_date", 'YYYY') AS year
        FROM receipts r JOIN "accounting_entries" e ON e."id" = r."ref_id"
          AND e."organization_id" = (SELECT n."organization_id" FROM "import_runs" n WHERE n."id" = ${run.id} AND ${tenantSql(store, 'n')})
        WHERE r."ref_table" = 'accounting_entries' AND r."target_key" IN ('journal_entries', 'opening_balances')
      )
      SELECT x.table_id::text AS table_id, x.line, SUM(x.amount)::text AS amount FROM (
        SELECT table_id, 'inventory_units' AS line, units AS amount FROM entered
        UNION ALL SELECT table_id, 'inventory_value', value FROM entered
        UNION ALL SELECT table_id, CASE "target_key" WHEN 'receivables_opening' THEN 'receivables' WHEN 'payables_opening' THEN 'payables'
            WHEN 'wallets_opening' THEN 'wallets' ELSE 'layaway' END, round("amount", 2)
          FROM receipts WHERE "kind" = 'accounting_entry'
            AND "target_key" IN ('receivables_opening', 'payables_opening', 'wallets_opening', 'layaway_opening')
        UNION ALL SELECT table_id, CASE "target_key" WHEN 'journal_entries' THEN 'journal_debit:' || year ELSE 'opening_debit' END, "total_debit" FROM entries
        UNION ALL SELECT table_id, CASE "target_key" WHEN 'journal_entries' THEN 'journal_credit:' || year ELSE 'opening_credit' END, "total_credit" FROM entries
      ) x GROUP BY x.table_id, x.line`,
  );
}

/**
 * The rows of this load were written moments ago: Postgres has no statistics
 * of them, takes them for a handful and goes through one list once per row of
 * the other (25.000 rows, more than a minute). Only for these reads.
 */
async function withoutLoops<T>(tx: Db, read: () => Promise<T>): Promise<T> {
  const [before] = await tx.$queryRaw<{ nest: string; merge: string }[]>`SELECT current_setting('enable_nestloop') AS nest, current_setting('enable_mergejoin') AS merge`;
  await tx.$executeRaw`SELECT set_config('enable_nestloop', 'off', true), set_config('enable_mergejoin', 'off', true)`;
  const found = await read();
  await tx.$executeRaw`SELECT set_config('enable_nestloop', ${before.nest}, true), set_config('enable_mergejoin', ${before.merge}, true)`;
  return found;
}

/** Lines a table always has, also when nothing of it was loaded or read. */
const ALWAYS: Partial<Record<ImportTargetKey, readonly string[]>> = {
  products: ['products'],
  customers: ['customers'],
  inventory_adjustments: ['inventory_units', 'inventory_value'],
  org_inventory_adjustments: ['inventory_units', 'inventory_value'],
  inventory_batches: ['inventory_units', 'inventory_value'],
  receivables_opening: ['receivables'],
  payables_opening: ['payables'],
  wallets_opening: ['wallets'],
  layaway_opening: ['layaway'],
  opening_balances: ['opening_debit', 'opening_credit'],
};

const logger = new Logger('ImportReconciliation');
/** Of all its reads together: a slow base takes the totals of the report, never the end of the load (`LOAD_END_TX`, 100 s). 20.000 rows take 3 s. */
const SAVE_MS = 30_000;

/** Runs one read with the time the ones before left; without any it fails instead of starting. */
type Step = <T>(read: () => Promise<T>) => Promise<T>;

export function withinBudget(tx: Pick<Db, '$executeRaw'>, ms: number): Step {
  const until = Date.now() + ms;
  return async (read) => {
    const left = until - Date.now();
    if (left <= 0) throw new Error(`its ${ms} ms are over`);
    await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(left)}::text, true)`;
    return read();
  };
}

/** What failed, by its code: the message of Postgres may bring a value of the row. */
const faultOf = (error: unknown): string => {
  const { code, meta, name, message } = (error ?? {}) as { code?: string; meta?: { code?: string }; name?: string; message?: string };
  return code ? [name, code, meta?.code].filter(Boolean).join(' ') : `${name ?? 'Error'}: ${message ?? ''}`;
};

/**
 * Runs in the transaction that ends the load, after the results of its rows
 * are written. What fails here only leaves the import without its totals, and
 * the report says so: the load is already in Vendix and has to end.
 */
export async function saveReconciliation(tx: Db, run: Run, ms = SAVE_MS): Promise<void> {
  await tx.$executeRaw`SAVEPOINT import_reconciliation`;
  try {
    const [{ before }] = await tx.$queryRaw<{ before: string }[]>`SELECT current_setting('statement_timeout') AS before`;
    await writeReconciliation(tx, run, withinBudget(tx, ms));
    await tx.$executeRaw`SELECT set_config('statement_timeout', ${before}::text, true)`;
  } catch (error) {
    // The transaction itself gone (a lost connection): this fails too and the load is closed again.
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT import_reconciliation`;
    logger.error(`run=${run.id}: ${faultOf(error)}`);
  }
  await tx.$executeRaw`RELEASE SAVEPOINT import_reconciliation`;
}

async function writeReconciliation(tx: Db, run: Run, step: Step): Promise<void> {
  const store = { store_id: run.store_id };
  const tables = await step(() => importScopedQueryRaw<
    { table_id: string; source_id: number; table_key: string; sha256: string; target_key: ImportTargetKey; retry: boolean; column_map: unknown; source_totals: unknown; layout_ops: unknown; decided_by: unknown; origin_ref: string | null; staged: boolean; plans_repeat: boolean }[]
  >(
    tx,
    importScopedSql`SELECT t."id"::text AS table_id, t."source_id", t."table_key", c."sha256", t."target_key", t."column_map", t."source_totals", t."layout_ops", t."decided_by", c."origin_ref",
        COALESCE((t."row_ledger" ->> 'retry')::boolean, false) AS retry,
        EXISTS (SELECT 1 FROM "import_staging_rows" s WHERE s."run_id" = t."run_id" AND s."table_id" = t."id" AND ${tenantSql(store, 's')}) AS staged,
        t."target_key" = 'layaway_opening' AND EXISTS (SELECT 1 FROM "import_staging_rows" p WHERE p."run_id" = t."run_id" AND p."table_id" = t."id" AND ${tenantSql(store, 'p')}
          GROUP BY lower(btrim(COALESCE(p."data" ->> 'plan_number', ''))) HAVING COUNT(*) > 1) AS plans_repeat
      FROM "import_tables" t JOIN "import_sources" c ON c."id" = t."source_id" AND c."run_id" = t."run_id"
      WHERE t."run_id" = ${run.id} AND ${tenantSql(store, 't')} AND t."target_key" = ANY(${[...TARGETS]}::text[])
        AND t."row_ledger" IS NOT NULL AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[])
        AND COALESCE(t."decided_by" ->> ${STAGING_REPLACED_BY_KEY}::text, '') = ''
      ORDER BY t."id"`,
  ));
  const stored = await step(() => tx.import_runs.findFirst({ where: tenantWhere(store, { id: run.id }), select: { reconciliation: true } }));
  const earlier = new Map(((stored?.reconciliation as unknown as StoredReconciliation | null)?.tables ?? []).map((t) => [t.table_id, t]));
  const [files, loaded] = tables.length
    ? await withoutLoops(tx, async () => [await step(() => fileLines(tx, run)), await step(() => vendixLines(tx, run))] as const)
    : [[], []];
  await withoutLoops(tx, () => step(() => keepWhoTheyAre(tx, run)));
  const wholes = await wholeTables(tx, run.store_id, tables.map((table) => table.origin_ref), step);
  const totals = new Map<string, string | null>();
  for (const { table_id, retry, target_key, column_map, source_totals, layout_ops, decided_by, staged } of tables) {
    const written = staged && !retry ? unitsTotalText(target_key, column_map, source_totals, layout_ops) : null;
    if (written !== null) totals.set(table_id, await step(() => quantityTotal(tx, { id: BigInt(table_id), run_id: run.id, ...store, target_key, column_map, layout_ops, decided_by }, written)));
  }
  const keyed = recordKey(run.store_id) !== null;
  if (!keyed) logger.error(`run=${run.id}: ${IMPORT_ARCHIVE_SECRET_ENV} is not set, its records keep no fingerprints`);
  const result: StoredReconciliation = {
    ...(keyed ? {} : { unkeyed: true as const }),
    tables: tables.map(({ column_map, source_totals, layout_ops, decided_by: _decided, origin_ref, staged, plans_repeat, ...table }): StoredReconciliationTable => {
      const kept = earlier.get(table.table_id);
      // Closed again with the preview already purged: what it said then stays.
      if (!staged && kept) return kept;
      const lines: Record<string, StoredLine> = {};
      const line = (key: string): StoredLine => (lines[key] ??= { file: '0', unread: 0, vendix: '0' });
      for (const key of ALWAYS[table.target_key] ?? []) line(key);
      for (const row of files) {
        if (row.table_id !== table.table_id) continue;
        const { silent, unvalued, unread, rounding, inexact } = row;
        // All of it is in another sheet of the import: this one brings no stock.
        if (row.twice > 0 && row.read + unread + silent === 0) {
          delete lines[row.line];
          continue;
        }
        // A sum with rows that say nothing is not the one of the file, and neither is the one of no row.
        const file = silent > 0 || (unread > 0 && row.read === 0) ? null : row.file;
        Object.assign(line(row.line), { file, unread, vendix: row.kept, ...(silent > 0 ? { silent } : {}), ...(unvalued > 0 ? { unvalued } : {}), ...(Number(rounding) !== 0 ? { rounding } : {}), ...(inexact > 0 ? { inexact } : {}) });
      }
      if (table.target_key === 'opening_balances' && hasBalances(column_map)) {
        for (const own of Object.values(lines)) Object.assign(own, { file: null, unread: 0 });
      }
      for (const row of loaded) {
        if (row.table_id !== table.table_id) continue;
        const own = line(row.line);
        own.vendix = new Prisma.Decimal(own.vendix).add(row.amount).toFixed();
      }
      const whole = wholes.get(origin_ref ?? '');
      if (whole && !table.retry) return { ...table, lines, ...whole };
      const printed = table.retry ? {} : printedLines(table.target_key, column_map, source_totals, { plans_repeat, lines: Object.keys(lines), layout_ops, units: totals.get(table.table_id) });
      for (const row of files) {
        if (row.table_id !== table.table_id || row.twice === 0 || printed[row.line] === undefined) continue;
        // Its «Total» has what the other sheet already brought.
        if (row.twice_silent > 0 || !lines[row.line]) delete printed[row.line];
        else printed[row.line] = new Prisma.Decimal(printed[row.line]).sub(row.twice_amount).toFixed();
      }
      return { ...table, lines, printed };
    }),
  };
  await step(() => tx.import_runs.updateMany({
    where: tenantWhere(store, { id: run.id }),
    data: { reconciliation: result as unknown as Prisma.InputJsonValue },
  }));
}

/**
 * The book Vendix split by periods (§10.4): its parts are files of their own
 * without the «Total» row, which stayed in the table of the whole one.
 */
async function wholeTables(tx: Db, store_id: number, refs: readonly (string | null)[], step: Step): Promise<Map<string, Pick<StoredReconciliationTable, 'whole' | 'printed'>>> {
  const found = new Map<string, Pick<StoredReconciliationTable, 'whole' | 'printed'>>();
  for (const ref of new Set(refs)) {
    const origin = periodOrigin(ref);
    if (!ref || !origin) continue;
    const table = await step(() => tx.import_tables.findFirst({
      where: tenantWhere({ store_id }, { id: origin.table_id, run_id: origin.run_id }),
      select: { target_key: true, column_map: true, source_totals: true, layout_ops: true },
    }));
    const { column_map, source_totals, layout_ops } = table ?? {};
    // Of all its years: a part does not know which ones the others have.
    found.set(ref, { whole: ref, printed: printedLines('journal_entries', column_map, source_totals, { plans_repeat: false, lines: [], layout_ops }) });
  }
  return found;
}

// ─── Reading a migration ──────────────────────────────────────────────────

type Reader = Parameters<typeof importScopedQueryRaw>[0];

/** The imports of the same migration: the ones it retries or that retry it, the parts of its file and the ones the person put together. */
export async function migrationRunIds(db: Reader, store_id: number, runId: number, grouped = true): Promise<number[]> {
  const store = { store_id };
  const together = grouped ? Prisma.sql`OR r."migration_id" = g."migration_id"` : Prisma.empty;
  const rows = await importScopedQueryRaw<{ id: number }[]>(
    db,
    importScopedSql`WITH RECURSIVE g AS (
        SELECT r."id", r."parent_run_id", r."split_group_id", r."migration_id" FROM "import_runs" r WHERE r."id" = ${runId} AND ${tenantSql(store, 'r')}
        UNION
        SELECT r."id", r."parent_run_id", r."split_group_id", r."migration_id" FROM g JOIN "import_runs" r
          ON r."parent_run_id" = g."id" OR r."id" = g."parent_run_id" OR r."split_group_id" = g."split_group_id" ${together}
        WHERE ${tenantSql(store, 'r')}
      ) SELECT g."id" FROM g ORDER BY g."id"`,
  );
  return rows.map((row) => Number(row.id));
}

/** Reads of the results of a whole load, right after it: see {@link withoutLoops}. */
export function readResults<T>(db: Parameters<typeof importScopedTx>[0], store_id: number, read: (tx: Db) => Promise<T>): Promise<T> {
  return importScopedTx(db, { store_id }, (tx) => withoutLoops(tx, () => read(tx)), { maxWait: 5_000, timeout: 30_000 });
}

/**
 * In Vendix by the result of its row: a product or a customer that was already
 * there is too. A product goes by the first of its rows: failed and without a
 * figure, another one of them loaded it. A customer, by the record its rows share.
 */
const inVendix = (line: Prisma.Sql): Prisma.Sql => Prisma.sql`(y."outcome" = ANY(${LOADED}::text[])
    OR (y."outcome" = 'existing' AND ${line} IN ('products', 'customers') AND COALESCE(y."failure_code", '') <> ALL(${[IMPORT_EXISTING_CODES.otherStore, IMPORT_EXISTING_CODES.possible]}::text[]))
    OR (y."outcome" IN ('error', 'pending') AND (${line} = 'products' OR (${line} = 'customers' AND jsonb_exists(COALESCE(y."record", '{}'::jsonb), 'entity')))))
  AND NOT jsonb_exists(COALESCE(y."figures", '{}'::jsonb), ${line})`;

/**
 * Each row of the file once, with its last result (§18.1): a row is the same
 * one in every import by its file, its table and its number. It is not here
 * when some import of the group did load it, nor when a row of another file is
 * the same record (`solved`). `runIds`: in the order they were loaded.
 */
const lastResults = (store_id: number, runIds: readonly number[], solved: RepeatedRecords['solved'], line?: string): Prisma.Sql => Prisma.sql`
    SELECT DISTINCT ON (c."sha256", o."table_key", o."row_number", f.key)
      o."id", o."store_id", o."run_id", o."source_id", o."table_key", o."row_number", o."outcome", o."failure_code", f.key AS line, f.value::numeric AS amount
    FROM "import_row_outcomes" o
    JOIN "import_sources" c ON c."id" = o."source_id" AND c."run_id" = o."run_id"
    CROSS JOIN LATERAL jsonb_each_text(o."figures") AS f(key, value)
    WHERE o."run_id" = ANY(${[...runIds]}::int[]) AND ${tenantSql({ store_id }, 'o')} AND o."figures" IS NOT NULL
      ${line ? Prisma.sql`AND f.key = ${line}` : Prisma.empty}
      ${solved.length > 0 ? Prisma.sql`AND (o."id", f.key) NOT IN (SELECT u.id, u.line FROM unnest(${solved.map(({ id }) => id)}::bigint[], ${solved.map((row) => row.line)}::text[]) AS u(id, line))` : Prisma.empty}
      AND NOT EXISTS (
        SELECT 1 FROM "import_sources" z JOIN "import_row_outcomes" y ON y."run_id" = z."run_id" AND y."source_id" = z."id"
        WHERE z."run_id" = ANY(${[...runIds]}::int[]) AND z."run_id" <> o."run_id" AND z."sha256" = c."sha256"
          AND ${tenantSql({ store_id }, 'y')} AND y."table_key" = o."table_key" AND y."row_number" = o."row_number"
          AND ${inVendix(Prisma.sql`f.key`)})
    ORDER BY c."sha256", o."table_key", o."row_number", f.key, array_position(${[...runIds]}::int[], o."run_id") DESC`;

/** A table whose records may be in another one. */
export interface RecordTable {
  run_id: number;
  source_id: number;
  table_key: string;
  target_key: ImportTargetKey;
  /** See {@link RecordRow}. */
  file: string;
  part: string;
}

export interface SharedRecords {
  rows: (Omit<RecordRow, 'file' | 'part' | 'out'> & { out: string[]; table: number })[];
  /** Tables with records that are in no other one, by line. */
  alone: { table: number; line: string }[];
  /** Tables with more repeated records than `max`: none of theirs is here. */
  over: number[];
}

/** Records of the same kind: the stock of a product is also in the tables of inventory. */
const familyOf = (target: ImportTargetKey): string => (STOCK_TARGETS.includes(target) ? 'products' : target);

/**
 * The rows of some tables that may be of the same record: only the ones with
 * a key in two files, or with stock left twice by the same one, leave the
 * database. The parts of a book share none: their keys carry the date.
 */
export async function sharedRecords(db: Reader, store_id: number, tables: readonly RecordTable[], max: number): Promise<SharedRecords> {
  const numbers = (names: readonly string[]): number[] => names.map((name) => names.indexOf(name));
  const families = tables.map((table) => familyOf(table.target_key));
  const found = await importScopedQueryRaw<{ id: string | null; table: number | null; run_id: number; row_number: number; record: StoredRecord; out: string[]; line: string | null; family: string | null }[]>(
    db,
    importScopedSql`WITH tables AS MATERIALIZED (
        SELECT * FROM unnest(${tables.map((_, i) => i)}::int[], ${tables.map((t) => t.run_id)}::int[], ${tables.map((t) => t.source_id)}::int[], ${tables.map((t) => t.table_key)}::text[],
          ${families}::text[], ${numbers(tables.map((t) => t.file))}::int[], ${numbers(tables.map((t) => t.part))}::int[]) AS u(n, run_id, source_id, table_key, family, file, part)
      ), kept AS MATERIALIZED (
        SELECT o."id", t.n, t.family, t.file, t.part, o."run_id", o."row_number", o."record", o."figures"
        FROM "import_row_outcomes" o JOIN tables t ON t.run_id = o."run_id" AND t.source_id = o."source_id" AND t.table_key = o."table_key"
        WHERE ${tenantSql({ store_id }, 'o')} AND o."record" IS NOT NULL
      ), tags AS MATERIALIZED (
        SELECT k."id", k.n, k.family, k.file, g.tag, g.stock, g.alike, jsonb_exists(k."record", 'left') AS moved
        FROM kept k CROSS JOIN LATERAL (
          -- With another date it is another one; without it, it may be of any.
          SELECT concat_ws('|', 'day', x.key, k."record" #>> '{own,d}') AS tag, false AS stock, true AS alike FROM jsonb_array_elements_text(k."record" #> '{own,k}') AS x(key) WHERE k."record" #>> '{own,d}' IS NOT NULL
          UNION ALL SELECT concat_ws('|', 'key', x.key), false, k."record" #>> '{own,d}' IS NULL FROM jsonb_array_elements_text(k."record" #> '{own,k}') AS x(key)
          UNION ALL SELECT concat_ws('|', 'stock', x.key), true, true FROM jsonb_array_elements_text(k."record" #> '{stock,k}') AS x(key)
          UNION ALL SELECT concat_ws('|', 'entity', k."record" ->> 'entity'), false, true WHERE jsonb_exists(k."record", 'entity')
          UNION ALL SELECT concat_ws('|', 'place', k."record" ->> 'place'), true, true WHERE jsonb_exists(k."record", 'place')
        ) g
      ), repeated AS MATERIALIZED (
        SELECT g.family, g.tag FROM tags g GROUP BY g.family, g.tag
        HAVING BOOL_OR(g.alike) AND (MIN(g.file) <> MAX(g.file) OR (BOOL_OR(g.stock) AND MIN(g.n) FILTER (WHERE g.moved) <> MAX(g.n) FILTER (WHERE g.moved)))
      ), picked AS MATERIALIZED (
        SELECT DISTINCT g."id" FROM tags g JOIN repeated r ON r.family = g.family AND r.tag = g.tag
      ), places AS MATERIALIZED (
        SELECT DISTINCT k.part, k."row_number" FROM kept k JOIN picked p ON p."id" = k."id"
      ), shared AS MATERIALIZED (
        -- With what its same row said in another import, whatever key it had.
        SELECT k."id", k.family FROM kept k JOIN places a ON a.part = k.part AND a."row_number" = k."row_number"
      ), fits AS MATERIALIZED (
        SELECT z.family, SUM(z.rows) OVER (ORDER BY z.rows, z.family) <= ${max}::int AS fit FROM (SELECT s.family, COUNT(*) AS rows FROM shared s GROUP BY s.family) z
      )
      SELECT x."id"::text AS id, x.n AS table, x."run_id", x."row_number", x."record", x.out, x.line, x.family FROM (
        SELECT k."id", k.n, k."run_id", k."row_number", k."record", ARRAY(SELECT jsonb_object_keys(COALESCE(k."figures", '{}'::jsonb))) AS out, NULL::text AS line, NULL::text AS family
          FROM kept k JOIN shared s ON s."id" = k."id" JOIN fits f ON f.family = k.family AND f.fit
        UNION ALL SELECT DISTINCT NULL::bigint, k.n, NULL::int, NULL::int, NULL::jsonb, NULL::text[], l.line, NULL::text
          FROM kept k LEFT JOIN shared s ON s."id" = k."id" CROSS JOIN LATERAL jsonb_object_keys(k."record" -> 'said') AS l(line) WHERE s."id" IS NULL
        UNION ALL SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, f.family FROM fits f WHERE NOT f.fit
      ) x ORDER BY x."id"`,
  );
  const out: SharedRecords = { rows: [], alone: [], over: [] };
  for (const { id, table, line, family, ...row } of found) {
    if (family !== null) out.over.push(...tables.flatMap((_, i) => (families[i] === family ? [i] : [])));
    else if (line !== null) out.alone.push({ table: Number(table), line });
    else out.rows.push({ ...row, id: id!, table: Number(table) });
  }
  return out;
}

export function missingGroups(db: Reader, store_id: number, runIds: readonly number[], solved: RepeatedRecords['solved'] = []): Promise<MissingGroup[]> {
  return importScopedQueryRaw<MissingGroup[]>(
    db,
    importScopedSql`SELECT l.line, l."outcome", l."failure_code" AS code, COUNT(*)::int AS rows, COALESCE(SUM(l.amount), 0)::text AS amount
      FROM (${lastResults(store_id, runIds, solved)}) l WHERE ${tenantSql({ store_id }, 'l')}
      GROUP BY l.line, l."outcome", l."failure_code" ORDER BY COUNT(*) DESC, l."failure_code"`,
  );
}

/** What the rows loaded again were worth in the import they come from: they count with their last figure only. */
export function retriedFigures(db: Reader, store_id: number, runIds: readonly number[]): Promise<RetriedFigures[]> {
  return importScopedQueryRaw<RetriedFigures[]>(
    db,
    // Its rows are read once: as an `EXISTS` Postgres goes through all of them for each one.
    importScopedSql`WITH results AS MATERIALIZED (
        SELECT o."run_id", r."parent_run_id", c."sha256", o."table_key", o."row_number", o."figures"
        FROM "import_row_outcomes" o
        JOIN "import_sources" c ON c."id" = o."source_id" AND c."run_id" = o."run_id"
        JOIN "import_runs" r ON r."id" = o."run_id" AND ${tenantSql({ store_id }, 'r')}
        WHERE o."run_id" = ANY(${[...runIds]}::int[]) AND ${tenantSql({ store_id }, 'o')}
      )
      SELECT f.key AS line, COALESCE(SUM(f.value::numeric), 0)::text AS amount, (COUNT(*) FILTER (WHERE f.value IS NULL))::int AS unread
      FROM results x CROSS JOIN LATERAL jsonb_each_text(x."figures") AS f(key, value)
      WHERE (x."run_id", x."sha256", x."table_key", x."row_number") IN
        (SELECT y."parent_run_id", y."sha256", y."table_key", y."row_number" FROM results y WHERE y."parent_run_id" IS NOT NULL)
      GROUP BY f.key`,
  );
}

/**
 * Modules of `tables` with rows that did not load and that no later import of
 * the group brought in: one corrected with «Corregir ahora» is solved, and so
 * is the one that came right in another file, known by its document, its code
 * or its name (never with two different documents).
 */
export async function unsolvedTargets(db: Reader, store_id: number, runIds: readonly number[], tables: readonly { table_key: string; target_key: string | null }[]): Promise<ImportTargetKey[]> {
  const targets = [...new Set(tables.flatMap((table) => table.target_key ?? []))];
  if (runIds.length === 0 || targets.length === 0) return [];
  const found = await importScopedQueryRaw<{ target_key: ImportTargetKey }[]>(
    db,
    // Each row with the last import that loaded it, in one pass: as an `EXISTS` Postgres goes through all of them for each one.
    importScopedSql`WITH results AS MATERIALIZED (
        SELECT o."id", o."run_id", o."source_id", o."table_key", o."outcome", c."sha256", o."record" #> '{own,k}' AS keys, o."record" #>> '{own,p}' AS party,
          MAX(o."run_id") FILTER (WHERE o."outcome" = ANY(${[...LOADED, 'existing']}::text[])) OVER (PARTITION BY c."sha256", o."table_key", o."row_number") AS loaded_in
        FROM "import_row_outcomes" o
        JOIN "import_sources" c ON c."id" = o."source_id" AND c."run_id" = o."run_id"
        WHERE o."run_id" = ANY(${[...runIds]}::int[]) AND ${tenantSql({ store_id }, 'o')}
          AND o."table_key" = ANY(${[...new Set(tables.map((table) => table.table_key))]}::text[])
      ), failed AS MATERIALIZED (
        SELECT * FROM results WHERE "outcome" IN ('error', 'pending') AND COALESCE(loaded_in, 0) < "run_id"
      ), known AS MATERIALIZED (
        SELECT r."id", r."run_id", r."sha256", r.party, r."outcome", k.key, t."target_key"
        FROM results r JOIN "import_tables" t ON t."run_id" = r."run_id" AND t."source_id" = r."source_id" AND t."table_key" = r."table_key"
          CROSS JOIN LATERAL jsonb_array_elements_text(r.keys) AS k(key)
        WHERE t."target_key" = ANY(${targets}::text[]) AND ${tenantSql({ store_id }, 't')}
      ), elsewhere AS (
        SELECT DISTINCT f."id" FROM known f
        JOIN known y ON y.key = f.key AND y."target_key" = f."target_key" AND y."sha256" <> f."sha256" AND y."run_id" >= f."run_id"
        WHERE f."outcome" IN ('error', 'pending') AND y."outcome" = ANY(${[...LOADED, 'existing']}::text[]) AND (f.party IS NULL OR y.party IS NULL OR f.party = y.party)
      )
      SELECT DISTINCT t."target_key" FROM failed f
      JOIN "import_tables" t ON t."run_id" = f."run_id" AND t."source_id" = f."source_id" AND t."table_key" = f."table_key"
      WHERE t."target_key" = ANY(${targets}::text[]) AND ${tenantSql({ store_id }, 't')} AND f."id" NOT IN (SELECT e."id" FROM elsewhere e)`,
  );
  return found.map((row) => row.target_key).sort();
}

/** Modules of {@link UNCOMPARED_TARGETS} with rows the person left out in Revisar, and how many: no total says it. */
export async function leftOutTargets(db: Reader, store_id: number, runIds: readonly number[]): Promise<{ target_key: ImportTargetKey; rows: number }[]> {
  if (runIds.length === 0) return [];
  return importScopedQueryRaw<{ target_key: ImportTargetKey; rows: number }[]>(
    db,
    importScopedSql`WITH results AS MATERIALIZED (
        SELECT t."target_key", c."sha256", o."table_key", o."row_number", o."outcome", o."failure_code"
        FROM "import_row_outcomes" o
        JOIN "import_sources" c ON c."id" = o."source_id" AND c."run_id" = o."run_id"
        JOIN "import_tables" t ON t."run_id" = o."run_id" AND t."source_id" = o."source_id" AND t."table_key" = o."table_key"
        WHERE o."run_id" = ANY(${[...runIds]}::int[]) AND ${tenantSql({ store_id }, 'o')} AND ${tenantSql({ store_id }, 't')}
          AND t."target_key" = ANY(${[...UNCOMPARED_TARGETS]}::text[])
      ), places AS (
        SELECT r."target_key" FROM results r GROUP BY r."target_key", r."sha256", r."table_key", r."row_number"
        HAVING BOOL_OR(r."outcome" = 'excluded' AND r."failure_code" IS NULL) AND NOT BOOL_OR(r."outcome" = ANY(${[...LOADED, 'existing']}::text[]))
      )
      SELECT p."target_key", COUNT(*)::int AS rows FROM places p GROUP BY p."target_key" ORDER BY p."target_key"`,
  );
}

export interface MissingRow {
  run_id: number;
  source_id: number;
  table_key: string;
  row_number: number;
  outcome: string;
  failure_code: string | null;
  amount: string | null;
  /** Number of the invoice, voucher or product, as the file calls it; of a customer, the name. */
  document: string | null;
  total: number;
}

/** Fields that name a row of each line; never the document of a person: the one of a list of customers is a cédula. */
const NAMED_BY = ['document_number', 'voucher', 'plan_number', 'sku', 'name', 'product_name', 'account_code'];
const CUSTOMER_NAMED_BY = ['full_name', 'legal_name', 'name'];

/**
 * The rows of a line that did not get to Vendix. Their number comes from the
 * preview and, once it is purged (D15), from the archive for whoever may read it.
 */
export function missingRows(
  db: Reader,
  store_id: number,
  runIds: readonly number[],
  line: string,
  { offset, limit, archive, solved }: { offset: number; limit: number; archive: boolean; solved: RepeatedRecords['solved'] },
): Promise<MissingRow[]> {
  const store = { store_id };
  const cell = (field: string): Prisma.Sql => Prisma.sql`NULLIF(btrim(COALESCE(s."data" ->> ${field}::text, '')), '')`;
  const named = line === 'customers'
    ? Prisma.sql`${Prisma.join(CUSTOMER_NAMED_BY.map(cell), ', ')}, NULLIF(concat_ws(' ', ${cell('first_name')}, ${cell('last_name')}), '')`
    : Prisma.join(NAMED_BY.map(cell), ', ');
  const kept = archive && line !== 'customers'
    ? Prisma.sql`(SELECT e."document_number" FROM "import_archive_entries" e WHERE e."row_number" = p."row_number" AND ${tenantSql(store, 'e')} AND e."archive_id" =
        (SELECT a."id" FROM "import_archives" a WHERE a."run_id" = p."run_id" AND ${tenantSql(store, 'a')} AND a."source_id" = p."source_id" AND a."table_key" = p."table_key" LIMIT 1) LIMIT 1)`
    : Prisma.sql`NULL`;
  return importScopedQueryRaw<MissingRow[]>(
    db,
    importScopedSql`WITH found AS MATERIALIZED (${lastResults(store_id, runIds, solved, line)}), paged AS MATERIALIZED (
        SELECT l.*, (COUNT(*) OVER ())::int AS total FROM found l WHERE ${tenantSql(store, 'l')}
        -- The ones that can be corrected go first: the button that does it comes with their page.
        ORDER BY (l."outcome" = 'error') DESC, abs(l.amount) DESC NULLS LAST, l."run_id", l."source_id", l."table_key", l."row_number"
        OFFSET ${offset}::int LIMIT ${limit}::int
      )
      SELECT p."run_id", p."source_id", p."table_key", p."row_number", p."outcome", p."failure_code", p.amount::text AS amount, p.total,
        COALESCE((SELECT COALESCE(${named}) FROM "import_staging_rows" s WHERE s."row_number" = p."row_number" AND ${tenantSql(store, 's')} AND s."table_id" =
          (SELECT t."id" FROM "import_tables" t WHERE t."run_id" = p."run_id" AND ${tenantSql(store, 't')} AND t."source_id" = p."source_id" AND t."table_key" = p."table_key" LIMIT 1) LIMIT 1), ${kept}) AS document
      FROM paged p
      ORDER BY (p."outcome" = 'error') DESC, abs(p.amount) DESC NULLS LAST, p."run_id", p."source_id", p."table_key", p."row_number"`,
  );
}

/** Of those imports, the ones whose rows that failed are still in the preview. */
export async function fixableRuns(db: Reader, store_id: number, runIds: readonly number[]): Promise<number[]> {
  const rows = await importScopedQueryRaw<{ id: number }[]>(
    db,
    importScopedSql`SELECT r."id" FROM "import_runs" r WHERE r."id" = ANY(${[...runIds]}::int[]) AND ${tenantSql({ store_id }, 'r')}
      AND EXISTS (SELECT 1 FROM "import_staging_rows" s WHERE s."run_id" = r."id" AND ${tenantSql({ store_id }, 's')} AND s."status" = 'error' AND NOT s."excluded")`,
  );
  return rows.map(({ id }) => Number(id));
}

export interface ConsultGroup {
  run_id: number;
  source_id: number;
  table_key: string;
  outcome: string;
  code: string | null;
  rows: number;
}

/** What stayed only to be consulted: what Vendix does not load yet and what the person left out. */
export function consultGroups(db: Reader, store_id: number, runIds: readonly number[]): Promise<ConsultGroup[]> {
  const chosen: string[] = [IMPORT_OUTCOME_CODES.tableSkipped, IMPORT_OUTCOME_CODES.pageExcluded];
  return importScopedQueryRaw<ConsultGroup[]>(
    db,
    importScopedSql`SELECT o."run_id", o."source_id", o."table_key", o."outcome", o."failure_code" AS code, COUNT(*)::int AS rows
      FROM "import_row_outcomes" o
      WHERE o."run_id" = ANY(${[...runIds]}::int[]) AND ${tenantSql({ store_id }, 'o')}
        AND (o."outcome" = 'out_of_scope' OR (o."outcome" = 'excluded' AND o."failure_code" = ANY(${chosen}::text[])))
      GROUP BY o."run_id", o."source_id", o."table_key", o."outcome", o."failure_code"
      ORDER BY o."run_id", o."source_id", o."table_key", o."outcome", o."failure_code"`,
  );
}

// ─── Changes of the person ────────────────────────────────────────────────

/** One change of the migrations of a store at a time: two at once would leave two of the same one. */
export async function lockMigrations(tx: Db, store_id: number): Promise<void> {
  // No row is read: the lock carries the store itself.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('import-migration:' || ${store_id}::text))`;
}

/** Raw: `updated_at` is the clock of other sweeps and this is not a change of the import. */
export async function setMigration(tx: Db, store_id: number, runIds: readonly number[], migration_id: number | null): Promise<void> {
  if (runIds.length === 0) return;
  await importScopedExecuteRaw(
    tx,
    importScopedSql`UPDATE "import_runs" SET "migration_id" = ${migration_id}::int WHERE "id" = ANY(${[...runIds]}::int[]) AND ${tenantSql({ store_id })}`,
  );
}
