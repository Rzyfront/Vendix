import { Prisma } from '@prisma/client';
import { IMPORT_STOCK_NOT_LOADED } from '../apply/import-apply.types';
import { IMPORT_ROW_OUTCOMES } from '../contracts/imports-contract';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql, tenantWhere } from '../common/import-tenant-sql';
import { IMPORT_CHOICE_CODES } from '../match/import-existing-choice';
import { IMPORT_EXISTING_CODES } from '../match/import-existing.types';
import { saveReconciliation } from '../reports/migration-reconciliation/reconciliation.store';
import { STAGING_IGNORED_TABLE_STATUSES, STAGING_REPLACED_BY_KEY } from '../staging/staging.types';
import { LOADED_NOTICES, NOTICED_CHOICES, NOTICED_OUTCOMES, REFERENCE_ENTITIES, TAX_NOTICE } from './import-loaded-notices';
import {
  IMPORT_EXCLUSION_CODES,
  IMPORT_OUTCOME_CODES,
  type ImportLoadedRow,
  type ImportOutcomeCounts,
  type ImportRunTally,
  type ImportStoredTableTally,
} from './import-row-outcomes.types';

/**
 * Writes `import_row_outcomes` and `import_runs.tally` (§18.1, u6-21). Always
 * inside a transaction of the load: the page writes the result of its rows,
 * and the move that ends the load completes the rest from the staging and
 * `row_ledger` ({@link settleRowOutcomes}). Everything is an upsert by row of
 * the file, so a resumed or continued load never counts a row twice.
 *
 * No value of the file is ever stored: row numbers, ids and codes only.
 */

type Db = Prisma.TransactionClient;
type Run = { id: number; store_id: number };

const EXISTING_CODES: string[] = [
  IMPORT_EXISTING_CODES.existing,
  IMPORT_EXISTING_CODES.possible,
  IMPORT_EXISTING_CODES.otherStore,
  IMPORT_OUTCOME_CODES.stockOfExisting,
  IMPORT_CHOICE_CODES.changed,
  IMPORT_CHOICE_CODES.repeated,
  IMPORT_CHOICE_CODES.nothing,
  // Chosen to change, and another row of the file goes instead of it.
  IMPORT_OUTCOME_CODES.duplicateInFile,
];

/** Why an `excluded` row stayed out, when its staging says it. */
const LEFT_OUT_CODES: string[] = [IMPORT_OUTCOME_CODES.duplicateInFile, IMPORT_OUTCOME_CODES.stockInBatches, IMPORT_OUTCOME_CODES.batchNotChosen, IMPORT_OUTCOME_CODES.batchEmpty, ...IMPORT_EXCLUSION_CODES];

/** A code of a module as it comes; anything that does not look like one is not kept. */
const safeCode = (code: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`CASE WHEN ${code} IS NULL THEN NULL WHEN ${code} ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$' THEN ${code} ELSE 'other' END`;

const isReplaced = Prisma.sql`COALESCE(t."decided_by" ->> ${STAGING_REPLACED_BY_KEY}::text, '') <> ''`;
const isIgnored = Prisma.sql`t."status" = ANY(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[])`;
/** Every row it brought was a total: there was nothing to load nor to leave out. */
const isTotalsOnly = Prisma.sql`(t."status" = 'skipped' AND COALESCE(t."decided_by" ->> 'ignored_reason', '') = 'totals')`;
/** The person left it out. What does not load anyway stays out of scope. */
const isSkipped = Prisma.sql`(t."status" = 'skipped' AND t."unsupported_kind" IS NULL AND t."deferred_kind" IS NULL)`;
const isLoadTable = Prisma.sql`(NOT ${isIgnored} AND t."target_key" IS NOT NULL)`;
/** A received XML with its record in Documentos recibidos (§18.10): «Cargar» never writes it. */
const isRegistered = Prisma.sql`(t."target_key" = 'received_documents_xml' AND t."decided_by" #>> '{received_document,status}' = 'registered')`;
const isRetry = Prisma.sql`COALESCE((t."row_ledger" ->> 'retry')::boolean, false)`;

/**
 * A row read from a PDF, a photo or a text that is not in the staging any more:
 * the person left its page out («Excluir página»). Only until the staging is
 * purged: after that nothing tells it from the ones nobody loaded.
 */
const isPageLeftOut = (run: Run): Prisma.Sql => Prisma.sql`(NOT t."is_manual" AND t."table_key" ~ '^(ai-)?p[0-9]'
    AND COALESCE(t."decided_by" ->> 'retention', '') <> 'purged' AND NOT EXISTS (
      SELECT 1 FROM "import_staging_rows" x
      WHERE x."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'x')} AND x."table_id" = t."id"
        AND x."row_number" = r.row_number))`;

const COLUMNS = Prisma.sql`("run_id", "store_id", "organization_id", "source_id", "table_key", "row_number",
  "outcome", "failure_code", "matched_by", "entity", "entity_id", "created_at", "updated_at")`;

const TABLE_COLUMNS = Prisma.sql`t."run_id", t."store_id", t."organization_id", t."source_id", t."table_key"`;

/** `keep`: known results the new one never replaces. */
const onConflict = (keep: Prisma.Sql = Prisma.sql`false`) => Prisma.sql`ON CONFLICT ("run_id", "source_id", "table_key", "row_number") DO UPDATE SET
    "outcome" = EXCLUDED."outcome", "failure_code" = EXCLUDED."failure_code", "matched_by" = EXCLUDED."matched_by",
    "entity" = EXCLUDED."entity", "entity_id" = EXCLUDED."entity_id", "updated_at" = now()
  WHERE (o."outcome", o."failure_code", o."matched_by", o."entity", o."entity_id")
    IS DISTINCT FROM (EXCLUDED."outcome", EXCLUDED."failure_code", EXCLUDED."matched_by", EXCLUDED."entity", EXCLUDED."entity_id")
    AND NOT (${keep})`;

/** Results the writer gave, in the transaction of its page. */
export async function saveLoadedRows(tx: Db, run: Run, tableId: bigint, rows: readonly ImportLoadedRow[]): Promise<void> {
  if (rows.length === 0) return;
  const values = rows.map((row) => ({
    row_id: row.row_id,
    outcome: row.outcome,
    failure_code: row.failure_code ?? null,
    entity: row.entity ?? null,
    entity_id: row.entity_id ?? null,
  }));
  await importScopedExecuteRaw(
    tx,
    importScopedSql`INSERT INTO "import_row_outcomes" AS o ${COLUMNS}
      SELECT ${TABLE_COLUMNS}, s."row_number", v.outcome, ${safeCode(Prisma.sql`v.failure_code`)}, NULL, v.entity, v.entity_id, now(), now()
      FROM jsonb_to_recordset(${JSON.stringify(values)}::jsonb)
        AS v(row_id bigint, outcome text, failure_code text, entity text, entity_id int)
      -- Each row by its key, whatever the statistics say (OFFSET 0): a page never reads the
      -- whole run, and the 50.000 rows of an entry are never compared with each other.
      CROSS JOIN LATERAL (
        SELECT r."run_id", r."table_id", r."row_number" FROM "import_staging_rows" r
        WHERE r."id" = v.row_id AND r."run_id" + 0 = ${run.id}::int AND r."table_id" + 0 = ${tableId}::bigint OFFSET 0
      ) s
      JOIN "import_tables" t ON t."id" = s."table_id" AND t."run_id" = s."run_id"
      WHERE ${tenantSql({ store_id: run.store_id }, 't')} AND t."row_ledger" IS NOT NULL
      ${onConflict()}`,
  );
}

/**
 * Results the staging already tells: excluded, with an error and repeated
 * rows. A row still to load is not one of them, and one that is already in the
 * store keeps its result whatever its staging says later. One the load looked at
 * and left as it was is not «Ya existía»: a cut page marks it to not load it again.
 */
export async function saveStagedRows(
  tx: Db,
  run: Run,
  /** Without it, every table of the run that loads. */
  only?: { table_id: bigint; row_ids?: readonly number[] },
): Promise<void> {
  const table = only ? Prisma.sql`AND t."id" = ${only.table_id}` : Prisma.empty;
  const rows = only?.row_ids ? Prisma.sql`AND s."id" = ANY(${only.row_ids.map((id) => BigInt(id))}::bigint[])` : Prisma.empty;
  await importScopedExecuteRaw(
    tx,
    importScopedSql`INSERT INTO "import_row_outcomes" AS o ${COLUMNS}
      SELECT ${TABLE_COLUMNS}, r."row_number", r.outcome,
        CASE WHEN r.outcome = 'error' THEN COALESCE(${safeCode(Prisma.sql`r.code`)}, 'other')
          WHEN r.outcome = 'excluded' AND ${isRegistered} THEN ${IMPORT_OUTCOME_CODES.registered}
          ELSE ${safeCode(Prisma.sql`r.code`)} END,
        CASE WHEN r.outcome = 'existing' THEN r."matched_by" END,
        CASE WHEN r.outcome = 'existing' AND r."existing_id" IS NOT NULL THEN t."target_key" END,
        CASE WHEN r.outcome = 'existing' THEN r."existing_id" END, now(), now()
      FROM "import_tables" t
      JOIN (
        SELECT q.*, (
          SELECT i.issue ->> 'code'
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(q."errors") = 'array' THEN q."errors" ELSE '[]'::jsonb END)
            WITH ORDINALITY AS i(issue, n)
          WHERE CASE q.outcome
            WHEN 'error' THEN COALESCE(i.issue ->> 'severity', 'error') <> 'warning'
            WHEN 'existing' THEN i.issue ->> 'code' = ANY(${EXISTING_CODES}::text[])
            ELSE i.issue ->> 'code' = ANY(${LEFT_OUT_CODES}::text[]) END
          ORDER BY i.n DESC LIMIT 1
        ) AS code
        FROM (
          SELECT s."table_id", s."row_number", s."errors", s."matched_by", s."existing_id",
            CASE
              WHEN s."excluded" OR s."status" = 'excluded' THEN 'excluded'
              WHEN s."status" = 'error' OR s."action" = 'error' THEN 'error'
              WHEN s."matched_by" IS NOT NULL OR s."existing_id" IS NOT NULL
                OR s."errors" @> ${JSON.stringify([{ code: IMPORT_OUTCOME_CODES.stockOfExisting }])}::jsonb THEN 'existing'
              ELSE 'excluded'
            END AS outcome
          FROM "import_staging_rows" s
          WHERE s."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 's')} ${rows}
            AND (s."excluded" OR s."status" IN ('excluded', 'error') OR s."action" IN ('error', 'skip'))
        ) q
      ) r ON r."table_id" = t."id"
      WHERE t."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 't')} ${table}
        AND t."row_ledger" IS NOT NULL AND ${isLoadTable} AND NOT ${isReplaced}
      ${onConflict(Prisma.sql`o."outcome" IN ('created', 'updated') OR (o."outcome" = 'unchanged' AND EXCLUDED."outcome" = 'existing')`)}`,
  );
}

/**
 * A received XML registered after its import loaded: its rows, left out by
 * «Cargar», say that the document is in Documentos recibidos. The counts of
 * the tally do not change. The archived row says it too: if the import has its
 * historical archive (or waits for it), its states are read again (u6-02).
 */
export async function recordRegisteredRows(
  db: Pick<Db, 'import_row_outcomes' | '$executeRaw'>,
  table: { run_id: number; store_id: number; source_id: number; table_key: string },
): Promise<void> {
  const { count } = await db.import_row_outcomes.updateMany({
    where: tenantWhere(
      { store_id: table.store_id },
      { run_id: table.run_id, source_id: table.source_id, table_key: table.table_key, outcome: { in: ['excluded', 'pending'] } },
    ),
    data: { failure_code: IMPORT_OUTCOME_CODES.registered },
  });
  if (count === 0) return;
  // Raw: `updated_at` is the clock of other sweeps and this is not a change of the import.
  await importScopedExecuteRaw(
    db,
    importScopedSql`UPDATE "import_runs" SET "archive_status" = 'pending'
      WHERE "id" = ${table.run_id} AND ${tenantSql({ store_id: table.store_id })} AND "archive_status" IS NOT NULL`,
  );
}

/** A load that ends without loading anything leaves no result (§18.2). */
export async function clearRowOutcomes(tx: Db, run: Run): Promise<void> {
  await tx.import_row_outcomes.deleteMany({ where: tenantWhere({ store_id: run.store_id }, { run_id: run.id }) });
}

/** Rows of a sheet that does not load written per statement: about half a second each. */
export const OUTCOME_STRETCH_ROWS = 20_000;

/**
 * Every row of the ledger already has its result, the ones of the other part of
 * «Dividir» aside. A retry counts its staging instead.
 */
const isCovered = (run: Run): Prisma.Sql => Prisma.sql`(NOT ${isRetry} AND (
    SELECT COUNT(*) FROM "import_row_outcomes" c
    WHERE c."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'c')}
      AND c."source_id" = t."source_id" AND c."table_key" = t."table_key" AND c."outcome" <> 'pending'
      AND c."row_number" BETWEEN (t."row_ledger" ->> 'first_row')::int AND (t."row_ledger" ->> 'last_row')::int
  ) = (t."row_ledger" ->> 'last_row')::int - (t."row_ledger" ->> 'first_row')::int + 1 - (
    SELECT COALESCE(SUM((p.range ->> 'to')::int - (p.range ->> 'from')::int + 1), 0)
    FROM jsonb_array_elements(COALESCE(t."row_ledger" -> 'other_part', '[]'::jsonb)) AS p(range)
  ))`;

/**
 * Writes the results of the sheets that do not load BEFORE the transaction of
 * the move, one committed stretch at a time: a hidden sheet has no row cap, so
 * only this keeps the closing move short. Those results depend on the ledger
 * alone, so a stretch written twice, or a worker that died between two of
 * them, changes nothing. `db` is the base client, never a transaction.
 */
export async function writeOutcomesOutsideTheLoad(db: Db, run: Run, stretch = OUTCOME_STRETCH_ROWS): Promise<void> {
  const store = { store_id: run.store_id };
  const tables = await importScopedQueryRaw<{ id: bigint; first_row: number; last_row: number }[]>(
    db,
    importScopedSql`SELECT t."id", (t."row_ledger" ->> 'first_row')::int AS first_row, (t."row_ledger" ->> 'last_row')::int AS last_row
      FROM "import_tables" t
      WHERE t."run_id" = ${run.id} AND ${tenantSql(store, 't')} AND t."row_ledger" IS NOT NULL
        AND NOT ${isReplaced} AND NOT ${isLoadTable} AND NOT ${isRetry} AND NOT ${isCovered(run)}
      ORDER BY t."id"`,
  );
  for (const table of tables) {
    for (let from = table.first_row; from <= table.last_row; from += stretch) {
      await insertReceivedRows(db, run, { table_id: table.id, from, to: Math.min(from + stretch - 1, table.last_row) });
    }
  }
}

/**
 * Rows the file brought that have no result yet. The unique index tells the
 * ones that do: a join would turn quadratic while Postgres has no statistics
 * of the table.
 */
async function insertReceivedRows(db: Db, run: Run, only?: { table_id: bigint; from: number; to: number }): Promise<void> {
  const store = { store_id: run.store_id };
  const which = only ? Prisma.sql`t."id" = ${only.table_id}` : Prisma.sql`NOT ${isCovered(run)}`;
  const from = (value: Prisma.Sql): Prisma.Sql => (only ? Prisma.sql`GREATEST(${value}, ${only.from}::int)` : value);
  const to = (value: Prisma.Sql): Prisma.Sql => (only ? Prisma.sql`LEAST(${value}, ${only.to}::int)` : value);
  await importScopedExecuteRaw(
    db,
    importScopedSql`WITH tables AS MATERIALIZED (
        SELECT t.*, ${isLoadTable} AS loads, ${isRetry} AS retry,
          (NOT ${isLoadTable} AND NOT ${isTotalsOnly} AND NOT ${isSkipped}) AS out_of_scope
        FROM "import_tables" t
        WHERE t."run_id" = ${run.id} AND ${tenantSql(store, 't')} AND t."row_ledger" IS NOT NULL AND NOT ${isReplaced}
          AND ${which}
      ), discarded AS MATERIALIZED (
        SELECT t."id" AS table_id, g.n AS row_number, d.range ->> 'reason' AS reason
        FROM tables t
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(t."row_ledger" -> 'discarded', '[]'::jsonb)) AS d(range)
        CROSS JOIN LATERAL generate_series(${from(Prisma.sql`(d.range ->> 'from')::int`)}, ${to(Prisma.sql`(d.range ->> 'to')::int`)}) AS g(n)
      ), received AS MATERIALIZED (
        (SELECT t."id" AS table_id, g.n AS row_number
        FROM tables t
        CROSS JOIN LATERAL generate_series(${from(Prisma.sql`(t."row_ledger" ->> 'first_row')::int`)}, ${to(Prisma.sql`(t."row_ledger" ->> 'last_row')::int`)}) AS g(n)
        WHERE NOT t.retry
        EXCEPT ALL
        SELECT t."id", g.n
        FROM tables t
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(t."row_ledger" -> 'other_part', '[]'::jsonb)) AS p(range)
        CROSS JOIN LATERAL generate_series(${from(Prisma.sql`(p.range ->> 'from')::int`)}, ${to(Prisma.sql`(p.range ->> 'to')::int`)}) AS g(n))
        UNION ALL
        SELECT t."id", s."row_number"
        FROM tables t
        JOIN "import_staging_rows" s ON s."table_id" = t."id" AND s."run_id" = t."run_id" AND ${tenantSql(store, 's')}
        WHERE t.retry AND s."row_number" <= (t."row_ledger" ->> 'last_row')::int
      )
      INSERT INTO "import_row_outcomes" AS o ${COLUMNS}
      SELECT ${TABLE_COLUMNS}, r.row_number,
        CASE
          WHEN t.out_of_scope THEN 'out_of_scope'
          WHEN d.row_number IS NOT NULL THEN 'discarded'
          WHEN t."status" = 'skipped' OR ${isPageLeftOut(run)} THEN 'excluded'
          ELSE 'pending'
        END,
        CASE
          WHEN t.out_of_scope THEN COALESCE(t."unsupported_kind", t."deferred_kind")
          WHEN d.row_number IS NOT NULL THEN d.reason
          WHEN ${isPageLeftOut(run)} THEN ${IMPORT_OUTCOME_CODES.pageExcluded}
          WHEN t."status" = 'skipped' THEN ${IMPORT_OUTCOME_CODES.tableSkipped}
        END, NULL, NULL, NULL, now(), now()
      FROM tables t
      JOIN received r ON r.table_id = t."id"
      LEFT JOIN discarded d ON d.table_id = r.table_id AND d.row_number = r.row_number
      ${onConflict(Prisma.sql`EXCLUDED."outcome" = 'pending' OR (EXCLUDED."failure_code" IS NOT DISTINCT FROM ${IMPORT_OUTCOME_CODES.pageExcluded} AND o."outcome" <> 'pending')`)}`,
  );
}

/**
 * The end of a load: every row the file brought gets its one result, and the
 * count goes to `import_runs.tally`. Runs in the transaction of the move.
 *
 * Rows of the file are the ones between the first and the last of the ledger.
 * What the person writes counts when nobody else could say it later: the rows
 * of a table written by hand, and the ones added to a table the AI read
 * (`ai-p…`), which confirming puts in the ledger (`ImportRowsArchive.handWritten`)
 * next to the ones that were read; those keep their own result, also when their
 * page was left out. A row added to a sheet comes after the ones of the file,
 * or takes the number of a discarded one, and is never counted.
 */
export async function settleRowOutcomes(tx: Db, run: Run): Promise<ImportRunTally> {
  const store = { store_id: run.store_id };
  // Tables gone with a corrected file, and rows that are not of the file.
  await importScopedExecuteRaw(
    tx,
    importScopedSql`DELETE FROM "import_row_outcomes" o
      WHERE o."run_id" = ${run.id} AND ${tenantSql(store, 'o')} AND NOT EXISTS (
        SELECT 1 FROM "import_tables" t
        WHERE t."run_id" = o."run_id" AND ${tenantSql(store, 't')}
          AND t."source_id" = o."source_id" AND t."table_key" = o."table_key" AND NOT ${isReplaced}
          AND o."row_number" BETWEEN (t."row_ledger" ->> 'first_row')::int AND (t."row_ledger" ->> 'last_row')::int)`,
  );
  await saveStagedRows(tx, run);
  // Rows that count in the other part of «Dividir» (u2-10): here their numbers
  // can only be of rows added to a sheet.
  await importScopedExecuteRaw(
    tx,
    importScopedSql`DELETE FROM "import_row_outcomes" o
      USING "import_tables" t
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(t."row_ledger" -> 'other_part', '[]'::jsonb)) AS p(range)
      WHERE o."run_id" = ${run.id} AND ${tenantSql(store, 'o')} AND t."run_id" = o."run_id" AND ${tenantSql(store, 't')}
        AND t."source_id" = o."source_id" AND t."table_key" = o."table_key"
        AND o."row_number" BETWEEN (p.range ->> 'from')::int AND (p.range ->> 'to')::int`,
  );
  // What the file brought: every row of a retry is in its staging; of the
  // rest, every number between the first and the last one. The sheets that do
  // not load come already written ({@link writeOutcomesOutsideTheLoad}).
  await insertReceivedRows(tx, run);
  const tally = await readTally(tx, run);
  await tx.import_runs.updateMany({
    where: tenantWhere(store, { id: run.id }),
    data: { tally: tally as unknown as Prisma.InputJsonValue },
  });
  // Now or never: the staging is purged and what Vendix has changes with the first sale (u6-13).
  await saveReconciliation(tx, run);
  return tally;
}

export const emptyOutcomes = (): ImportOutcomeCounts =>
  Object.fromEntries(IMPORT_ROW_OUTCOMES.map((outcome) => [outcome, 0])) as ImportOutcomeCounts;

/**
 * Why the stock of the rows created, updated or left as they were (they only
 * brought a count) was not loaded:
 * the reason is in the notice the load leaves in the staging (the preview may
 * leave one of its own before it, without a reason). Both sides are grouped by row instead of joined: a
 * join turns quadratic while Postgres has no statistics of the run.
 */
function stockReasons(tx: Db, run: Run): Promise<{ table_id: string; outcome: 'created' | 'updated' | 'unchanged'; reason: string; n: number }[]> {
  const store = { store_id: run.store_id };
  return importScopedQueryRaw(
    tx,
    importScopedSql`SELECT p.table_id::text AS table_id, p.outcome, p.reason, COUNT(*)::int AS n
      FROM (
        SELECT MAX(x.table_id) AS table_id, MAX(x.outcome) AS outcome, MAX(x.reason) AS reason
        FROM (
          SELECT o."source_id", o."table_key", o."row_number", o."outcome", NULL::bigint AS table_id, NULL::text AS reason
          FROM "import_row_outcomes" o
          WHERE o."run_id" = ${run.id} AND ${tenantSql(store, 'o')} AND o."failure_code" = ${IMPORT_STOCK_NOT_LOADED}
            AND o."outcome" IN ('created', 'updated', 'unchanged')
          UNION ALL
          SELECT t."source_id", t."table_key", s."row_number", NULL::text, t."id", COALESCE(${safeCode(Prisma.sql`i.issue ->> 'reason'`)}, 'other')
          FROM "import_staging_rows" s
          JOIN "import_tables" t ON t."id" = s."table_id" AND t."run_id" = s."run_id"
          CROSS JOIN LATERAL (
            SELECT e.issue FROM jsonb_array_elements(s."errors") WITH ORDINALITY AS e(issue, n)
            WHERE e.issue ->> 'code' = ${IMPORT_STOCK_NOT_LOADED}
            ORDER BY (e.issue ->> 'reason') IS NULL, e.n DESC LIMIT 1
          ) i
          WHERE s."run_id" = ${run.id} AND ${tenantSql(store, 's')} AND NOT ${isReplaced}
            AND s."errors" @> ${JSON.stringify([{ code: IMPORT_STOCK_NOT_LOADED }])}::jsonb
        ) x
        GROUP BY x."source_id", x."table_key", x."row_number"
        HAVING COUNT(*) = 2
      ) p
      GROUP BY p.table_id, p.outcome, p.reason`,
  );
}

/**
 * Rows the load reached that left something to check, by table: the same ones
 * the download brings (`ImportReportsService.loadedRows`). Of a row of the file
 * its result says it; of one written by hand, its item, or that the load went
 * past it ({@link handwrittenReached}). A row that failed or never loaded is
 * not one of them, also when its page did create its category or its brand.
 * Grouped by row for the same reason as {@link stockReasons}.
 */
function loadedNotices(
  tx: Pick<Db, '$queryRaw'>,
  run: Run,
  notices: readonly (typeof LOADED_NOTICES)[number][] = LOADED_NOTICES,
): Promise<{ table_id: string; n: number }[]> {
  const store = { store_id: run.store_id };
  const says = Prisma.join(notices.map((notice) => Prisma.sql`s."errors" @> ${JSON.stringify([notice])}::jsonb`), ' OR ');
  return importScopedQueryRaw(
    tx,
    importScopedSql`WITH noticed AS MATERIALIZED (
        SELECT s."id", t."id" AS table_id, t."source_id", t."table_key", s."row_number", s."row_ref",
          (s."action" = 'update' AND NOT s."excluded" AND s."status" <> 'error' AND s."matched_by" IS NOT NULL
            AND s."existing_choice" = ANY(${[...NOTICED_CHOICES]}::text[])
            AND (t."status" = 'applied' OR s."id" <= COALESCE((t."apply_cursor" ->> 'last_row_id')::bigint, 0))) AS reached
        FROM "import_staging_rows" s
        JOIN "import_tables" t ON t."id" = s."table_id" AND t."run_id" = s."run_id"
        WHERE s."run_id" = ${run.id} AND ${tenantSql(store, 's')} AND NOT ${isReplaced} AND (${says})
      ), by_result AS (
        SELECT MAX(x.id) AS id, MAX(x.table_id) AS table_id, MAX(x.row_ref) AS row_ref,
          COALESCE(BOOL_OR(x.reached), false) AS reached, MAX(x.outcome) AS outcome
        FROM (
          SELECT n."source_id", n."table_key", n."row_number", n."id", n.table_id, n."row_ref", n.reached, NULL::text AS outcome FROM noticed n
          UNION ALL
          SELECT o."source_id", o."table_key", o."row_number", NULL::bigint, NULL::bigint, NULL::text, NULL::boolean, o."outcome"
          FROM "import_row_outcomes" o
          WHERE o."run_id" = ${run.id} AND ${tenantSql(store, 'o')} AND EXISTS (SELECT 1 FROM noticed)
        ) x
        GROUP BY x."source_id", x."table_key", x."row_number"
        HAVING MAX(x.id) IS NOT NULL
      ), by_item AS (
        SELECT y.table_id, BOOL_OR(y.item) AS item, COALESCE(BOOL_OR(y.reached), false) AS reached, MAX(y.outcome) AS outcome
        FROM (
          SELECT r.table_id, r.row_ref, r.id, false AS item, r.reached, r.outcome FROM by_result r
          UNION ALL
          SELECT i."table_id", i."row_ref", NULL::bigint, true, NULL::boolean, NULL::text
          FROM "import_run_items" i
          WHERE i."run_id" = ${run.id} AND ${tenantSql(store, 'i')} AND i."row_ref" IS NOT NULL
            AND i."entity" <> ALL(${[...REFERENCE_ENTITIES]}::text[]) AND EXISTS (SELECT 1 FROM noticed)
        ) y
        GROUP BY y.table_id, y.row_ref
        HAVING MAX(y.id) IS NOT NULL
      )
      SELECT b.table_id::text AS table_id, COUNT(*)::int AS n FROM by_item b
      WHERE CASE WHEN COALESCE(b.outcome, 'discarded') = 'discarded' THEN b.item OR b.reached
        ELSE b.outcome = ANY(${[...NOTICED_OUTCOMES]}::text[]) END
      GROUP BY b.table_id`,
  );
}

/** Rows the load reached whose tax stayed as it was: only its approver may change it. */
export async function countTaxesNotChanged(db: Pick<Db, '$queryRaw'>, run: Run): Promise<number> {
  return (await loadedNotices(db, run, [TAX_NOTICE])).reduce((sum, { n }) => sum + n, 0);
}

async function readTally(tx: Db, run: Run): Promise<ImportRunTally> {
  const store = { store_id: run.store_id };
  const rows = await importScopedQueryRaw<
    { table_id: string; source_id: number; counted: boolean; retry: boolean; outcome: string | null; n: number; no_stock: number; kept_stock: number; same_stock: number }[]
  >(
    tx,
    // Counted before the join: one read of the results, not one per table.
    importScopedSql`WITH counts AS MATERIALIZED (
        SELECT o."source_id", o."table_key", o."outcome", COUNT(*)::int AS n,
          (COUNT(*) FILTER (WHERE o."failure_code" = ${IMPORT_STOCK_NOT_LOADED} AND o."outcome" = 'created'))::int AS no_stock,
          (COUNT(*) FILTER (WHERE o."failure_code" = ${IMPORT_STOCK_NOT_LOADED} AND o."outcome" = 'updated'))::int AS kept_stock,
          (COUNT(*) FILTER (WHERE o."failure_code" = ${IMPORT_STOCK_NOT_LOADED} AND o."outcome" = 'unchanged'))::int AS same_stock
        FROM "import_row_outcomes" o
        WHERE o."run_id" = ${run.id} AND ${tenantSql(store, 'o')}
        GROUP BY o."source_id", o."table_key", o."outcome"
      )
      SELECT t."id"::text AS table_id, t."source_id", (t."row_ledger" IS NOT NULL) AS counted, ${isRetry} AS retry,
        c."outcome", COALESCE(c.n, 0) AS n, COALESCE(c.no_stock, 0) AS no_stock, COALESCE(c.kept_stock, 0) AS kept_stock, COALESCE(c.same_stock, 0) AS same_stock
      FROM "import_tables" t
      LEFT JOIN counts c ON c."source_id" = t."source_id" AND c."table_key" = t."table_key"
      WHERE t."run_id" = ${run.id} AND ${tenantSql(store, 't')} AND NOT ${isReplaced}
        AND (t."row_ledger" IS NOT NULL OR NOT t."is_manual")
      ORDER BY t."id"`,
  );
  const storedTally = async (): Promise<ImportRunTally | null> => {
    const stored = await tx.import_runs.findFirst({ where: tenantWhere(store, { id: run.id }), select: { tally: true } });
    return (stored?.tally as unknown as ImportRunTally | null) ?? null;
  };
  const reasons = rows.some((row) => row.no_stock + row.kept_stock + row.same_stock > 0) ? await stockReasons(tx, run) : [];
  const tables = new Map<string, ImportStoredTableTally>();
  const total: ImportRunTally['total'] = { received: 0, outcomes: emptyOutcomes(), created_without_stock: 0 };
  for (const row of rows) {
    const table = tables.get(row.table_id) ?? {
      table_id: row.table_id,
      source_id: row.source_id,
      received: row.counted ? 0 : null,
      outcomes: row.counted ? emptyOutcomes() : null,
      created_without_stock: 0,
      stock_reasons: {},
      ...(row.retry ? { retry: true as const } : {}),
    };
    tables.set(row.table_id, table);
    if (!table.outcomes || !row.outcome) continue;
    const outcome = row.outcome as keyof ImportOutcomeCounts;
    table.outcomes[outcome] = row.n;
    table.received = (table.received ?? 0) + row.n;
    table.created_without_stock += row.no_stock;
    total.outcomes[outcome] += row.n;
    total.received += row.n;
    total.created_without_stock += row.no_stock;
    if (row.kept_stock > 0) {
      table.updated_without_stock = (table.updated_without_stock ?? 0) + row.kept_stock;
      total.updated_without_stock = (total.updated_without_stock ?? 0) + row.kept_stock;
    }
    if (row.same_stock > 0) {
      table.unchanged_without_stock = (table.unchanged_without_stock ?? 0) + row.same_stock;
      total.unchanged_without_stock = (total.unchanged_without_stock ?? 0) + row.same_stock;
    }
  }
  for (const { table_id, outcome, reason, n } of reasons) {
    const table = tables.get(table_id);
    if (!table) continue;
    if (outcome === 'created') table.stock_reasons[reason] = n;
    else if (outcome === 'unchanged') table.unchanged_stock_reasons = { ...table.unchanged_stock_reasons, [reason]: n };
    else table.updated_stock_reasons = { ...table.updated_stock_reasons, [reason]: n };
  }
  // Once the staging is purged nobody can say why again: what an earlier close kept stays.
  const unexplained = [...tables.values()].filter(
    (t) =>
      (t.created_without_stock > 0 && Object.keys(t.stock_reasons).length === 0) ||
      (t.updated_without_stock && !t.updated_stock_reasons) ||
      (t.unchanged_without_stock && !t.unchanged_stock_reasons),
  );
  if (unexplained.length > 0) {
    const kept = new Map(((await storedTally())?.tables ?? []).map((t) => [t.table_id, t]));
    for (const table of unexplained) {
      const earlier = kept.get(table.table_id);
      if (table.created_without_stock > 0 && Object.keys(table.stock_reasons).length === 0) table.stock_reasons = { ...earlier?.stock_reasons };
      if (table.updated_without_stock && !table.updated_stock_reasons && earlier?.updated_stock_reasons) {
        table.updated_stock_reasons = { ...earlier.updated_stock_reasons };
      }
      if (table.unchanged_without_stock && !table.unchanged_stock_reasons && earlier?.unchanged_stock_reasons) {
        table.unchanged_stock_reasons = { ...earlier.unchanged_stock_reasons };
      }
    }
  }
  // Not only when a row of the file was loaded: one written by hand has no result.
  const noticed = new Map((await loadedNotices(tx, run)).map((row) => [row.table_id, row.n]));
  const earlier = await storedTally();
  const earlierOf = new Map((earlier?.tables ?? []).map((t) => [t.table_id, t.loaded_with_notice ?? 0]));
  // A loaded row never loses its notice: fewer than before means the staging was purged.
  for (const table of tables.values()) {
    const count = Math.max(noticed.get(table.table_id) ?? 0, earlierOf.get(table.table_id) ?? 0);
    if (count > 0) table.loaded_with_notice = count;
  }
  // The total also has the rows of a table written whole by hand, which has no count of its own.
  const counted = [...tables.values()].reduce((sum, table) => sum + (table.loaded_with_notice ?? 0), 0);
  const byHand = [...noticed].reduce((sum, [id, n]) => (tables.has(id) ? sum : sum + n), 0);
  const all = Math.max(counted + byHand, earlier?.total?.loaded_with_notice ?? 0);
  if (all > 0) total.loaded_with_notice = all;
  const list = [...tables.values()];
  return { tables: list, total, uncounted_tables: list.filter((t) => t.received === null).length };
}
