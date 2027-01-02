import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql, tenantWhere } from '../common/import-tenant-sql';
import type { ImportRowLedger } from '../normalize/row-ledger';
import type { ArchiveRowIndex } from './import-archive-index';

/**
 * Rows of `import_archives` and `import_archive_entries` (§18.2, u6-02): the
 * index of the historical archive. Every write is idempotent by
 * `(archive_id, row_number)`, and no route of the person writes here: the
 * content never changes after it is archived, only its state.
 *
 * `import_runs.archive_status` is the durable request of the work: `pending`
 * (its rows or their results changed), `writing`, `complete`, `failed`. It is
 * written without touching `updated_at`, which other sweeps read as a clock.
 */

export type ImportArchiveStatus = 'pending' | 'writing' | 'complete' | 'failed';

/** `reason` of the only entry of a document that was not read whole: its original says the rest. */
export const IMPORT_ARCHIVE_NOT_FULLY_READ = 'not_fully_read';
/** `table_key` of that entry's archive. */
export const IMPORT_ARCHIVE_ORIGINAL_KEY = 'original';

export interface ArchiveRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  parent_run_id: number | null;
  split_group_id: string | null;
  split_part: number | null;
  archive_status: ImportArchiveStatus | null;
}

export interface ArchiveSource {
  id: number;
  sha256: string;
  file_name: string;
  mime: string | null;
  size_bytes: bigint;
  archive_key: string | null;
  archive_deleted_at: Date | null;
  archive_rows_key: string | null;
  pages_pending: number[];
  pages_failed_ai: unknown;
  ai_batches: unknown;
}

/** `retried`: the rows a retry brought, once the ones written by hand in it count too. */
export type ArchiveLedger = ImportRowLedger & { retry?: boolean; retried?: Pick<ImportRowLedger, 'received' | 'last_row'> };

export interface ArchiveTable {
  source_id: number;
  table_key: string;
  locator: string | null;
  target_key: string | null;
  deferred_kind: string | null;
  unsupported_kind: string | null;
  source_system: string | null;
  column_map: unknown;
  decided_by: unknown;
  row_ledger: ArchiveLedger | null;
}

export interface ArchiveHead {
  source_id: number;
  table_key: string;
  kind: string;
  source_system: string | null;
  name: string;
  columns: { name: string }[];
}

export interface ArchiveEntry extends ArchiveRowIndex {
  row_number: number;
  /** `null`: the entry is the original itself. */
  chunk: number | null;
  reason: string | null;
}

/** The stretch of states that follows. */
export interface ArchiveCursor {
  archive_id: number;
  row: number;
}

type RunRef = Pick<ArchiveRun, 'id' | 'store_id'>;

/** The store or the import was deleted meanwhile: there is nothing to archive. */
export class ImportArchiveGoneError extends Error {}

/**
 * Times in a row an original is read without success before nobody tries
 * again by itself: a damaged file does not get better. S3 or the database
 * down never count.
 */
export const IMPORT_ARCHIVE_MAX_UNREADABLE = 5;
/** The entry of an original nobody could read: while it is there, `row_count` is how many times in a row. */
const UNREADABLE = { table_key: IMPORT_ARCHIVE_ORIGINAL_KEY, status: 'failed' } as const;
/** The same entry after an attempt that ended before looking at it: it keeps the count and says nothing of the other files. */
const UNREADABLE_BEFORE = 'pending' satisfies ImportArchiveStatus;

const TABLE_SELECT = {
  source_id: true,
  table_key: true,
  locator: true,
  target_key: true,
  deferred_kind: true,
  unsupported_kind: true,
  source_system: true,
  column_map: true,
  decided_by: true,
  row_ledger: true,
} as const;

/**
 * Records a load creates for its table and not for one row (a category, the
 * supplier of an invoice): their item names the first row that used them, but
 * whether they stay says nothing of that row. Unless they are what the table loads.
 */
const SHARED_ENTITIES: readonly string[] = ['categories', 'brands', 'membership_plans', 'suppliers'];
/** Rows whose state is written per statement. */
const STATE_STRETCH_ROWS = 5_000;
const SYNC_TX = { maxWait: 10_000, timeout: 60_000 } as const;

@Injectable()
export class ImportArchiveRepository {
  constructor(private readonly prisma: StorePrismaService) {}

  /** A worker has no request scope: the store goes in every query. */
  private get db() {
    return this.prisma.withoutScope();
  }

  // ─── The run ────────────────────────────────────────────────────────────

  run(ref: RunRef): Promise<ArchiveRun | null> {
    return this.db.import_runs.findFirst({
      where: tenantWhere({ store_id: ref.store_id }, { id: ref.id }),
      select: {
        id: true,
        public_id: true,
        store_id: true,
        organization_id: true,
        user_id: true,
        parent_run_id: true,
        split_group_id: true,
        split_part: true,
        archive_status: true,
      },
    }) as Promise<ArchiveRun | null>;
  }

  /** Compare-and-set of `archive_status`; `false` when it was in none of `from`. */
  async move(ref: RunRef, from: readonly ImportArchiveStatus[], to: ImportArchiveStatus): Promise<boolean> {
    const moved = await importScopedExecuteRaw(
      this.db,
      importScopedSql`UPDATE "import_runs" SET "archive_status" = ${to}
        WHERE "id" = ${ref.id} AND ${tenantSql({ store_id: ref.store_id })} AND "archive_status" = ANY(${[...from]}::text[])`,
    );
    return moved > 0;
  }

  /**
   * Starts to write the archive of a run; answers the version its row is left
   * in, or `null` when it is not due. With `version`, only if nobody touched the
   * row since: whoever changes a result of the load asks for its archive there.
   */
  async begin(ref: RunRef, version?: string): Promise<string | null> {
    const [begun] = await importScopedQueryRaw<{ version: string }[]>(
      this.db,
      importScopedSql`UPDATE "import_runs" SET "archive_status" = 'writing'
        WHERE "id" = ${ref.id} AND ${tenantSql({ store_id: ref.store_id })}
          AND CASE WHEN ${version ?? null}::text IS NULL THEN "archive_status" IN ('pending', 'writing', 'failed')
            ELSE "archive_status" = 'writing' AND xmin::text = ${version ?? null}::text END
        RETURNING xmin::text AS version`,
    );
    return begun?.version ?? null;
  }

  sources(run: RunRef): Promise<ArchiveSource[]> {
    return this.db.import_sources.findMany({
      where: tenantWhere({ store_id: run.store_id }, { run_id: run.id }),
      select: {
        id: true,
        sha256: true,
        file_name: true,
        mime: true,
        size_bytes: true,
        archive_key: true,
        archive_deleted_at: true,
        archive_rows_key: true,
        pages_pending: true,
        pages_failed_ai: true,
        ai_batches: true,
      },
      orderBy: { id: 'asc' },
    }) as Promise<ArchiveSource[]>;
  }

  async originalDeleted(run: RunRef, sourceId: number): Promise<boolean> {
    const source = await this.db.import_sources.findFirst({
      where: tenantWhere({ store_id: run.store_id }, { id: sourceId, run_id: run.id }),
      select: { archive_deleted_at: true },
    });
    return !source || source.archive_deleted_at !== null;
  }

  tables(run: RunRef, sourceId: number): Promise<ArchiveTable[]> {
    return this.db.import_tables.findMany({
      where: tenantWhere({ store_id: run.store_id }, { run_id: run.id, source_id: sourceId }),
      select: TABLE_SELECT,
      orderBy: { id: 'asc' },
    }) as unknown as Promise<ArchiveTable[]>;
  }

  /** Tables of the same file in the other part of «Dividir». */
  async siblingTables(run: ArchiveRun, source: Pick<ArchiveSource, 'sha256'>): Promise<ArchiveTable[]> {
    if (!run.split_group_id) return [];
    const store = { store_id: run.store_id };
    const parts = await this.db.import_runs.findMany({
      where: tenantWhere(store, { split_group_id: run.split_group_id, id: { not: run.id } }),
      select: { id: true },
    });
    return this.db.import_tables.findMany({
      where: tenantWhere(store, { run_id: { in: parts.map((p) => p.id) }, source: { sha256: source.sha256 } }),
      select: TABLE_SELECT,
    }) as unknown as Promise<ArchiveTable[]>;
  }

  /** Rows of a table past `after` that counted in this run. */
  async rowsWithResult(run: RunRef, sourceId: number, tableKey: string, after: number): Promise<Set<number>> {
    const rows = await this.db.import_row_outcomes.findMany({
      where: tenantWhere({ store_id: run.store_id }, { run_id: run.id, source_id: sourceId, table_key: tableKey, row_number: { gt: after } }),
      select: { row_number: true },
    });
    return new Set(rows.map((r) => r.row_number));
  }

  // ─── The archives ───────────────────────────────────────────────────────

  /**
   * Whether everything of the file is already archived: only states may have
   * changed since. Also when its owner deleted all of it (u6-14): the original
   * may still be there, and nobody writes again what they deleted. The mark is
   * read after the archives, which go in the same transaction that sets it.
   */
  async isSourceArchived(run: RunRef, sourceId: number): Promise<boolean> {
    const archives = await this.db.import_archives.findMany({
      where: tenantWhere({ store_id: run.store_id }, { run_id: run.id, source_id: sourceId }),
      select: { status: true },
    });
    if (archives.length > 0) return archives.every((a) => a.status === 'complete');
    const deleted = await this.db.import_sources.count({
      where: tenantWhere({ store_id: run.store_id }, { id: sourceId, run_id: run.id, archive_tables_deleted_at: { not: null } }),
    });
    return deleted > 0;
  }

  /** The archive of a table, and the chunks an earlier attempt already indexed. */
  async open(run: ArchiveRun, head: ArchiveHead): Promise<{ id: number; chunks: Set<number> }> {
    const [archive] = await importScopedQueryRaw<{ id: number }[]>(
      this.db,
      importScopedSql`INSERT INTO "import_archives" AS a
          ("run_id", "store_id", "organization_id", "source_id", "table_key", "kind", "source_system", "name", "columns", "status")
        SELECT r."id", r."store_id", r."organization_id", ${head.source_id}, ${head.table_key}, ${head.kind}, ${head.source_system},
          ${head.name}, ${JSON.stringify(head.columns)}::jsonb, 'writing'
        FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')}
        ON CONFLICT ("run_id", "source_id", "table_key") DO UPDATE SET "status" = 'writing', "updated_at" = now()
        RETURNING a."id"`,
    );
    if (!archive) throw new ImportArchiveGoneError();
    const chunks = await importScopedQueryRaw<{ chunk: number }[]>(
      this.db,
      importScopedSql`SELECT DISTINCT e."chunk" FROM "import_archive_entries" e
        WHERE e."archive_id" = ${archive.id} AND ${tenantSql({ store_id: run.store_id }, 'e')} AND e."chunk" IS NOT NULL`,
    );
    return { id: archive.id, chunks: new Set(chunks.map((c) => c.chunk)) };
  }

  /** The rows of one chunk, in one statement: they are all there or none. Answers how many it wrote. */
  async insertEntries(run: ArchiveRun, archiveId: number, entries: readonly ArchiveEntry[]): Promise<number> {
    if (entries.length === 0) return 0;
    return importScopedExecuteRaw(
      this.db,
      importScopedSql`INSERT INTO "import_archive_entries"
          ("archive_id", "store_id", "organization_id", "row_number", "chunk", "entry_date", "document_number", "document_prefix", "document_hmac", "name_hmacs", "total", "reason")
        SELECT a."id", a."store_id", a."organization_id", v.row_number, v.chunk, v.entry_date, v.document_number, v.document_prefix, v.document_hmac, v.name_hmacs, v.total, v.reason
        FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb) AS v(row_number int, chunk int, entry_date date,
          document_number text, document_prefix text, document_hmac text, name_hmacs varchar[], total numeric(20,4), reason text)
        JOIN "import_archives" a ON a."id" = ${archiveId}::int AND a."run_id" = ${run.id}::int AND ${tenantSql({ store_id: run.store_id }, 'a')}
        ON CONFLICT ("archive_id", "row_number") DO NOTHING`,
    );
  }

  async countEntries(run: RunRef, archiveId: number): Promise<number> {
    return this.db.import_archive_entries.count({ where: tenantWhere({ store_id: run.store_id }, { archive_id: archiveId }) });
  }

  /** Every table of the file is whole: `counts` = rows by archive. */
  async closeSource(run: RunRef, sourceId: number, counts: ReadonlyMap<number, { rows: number; columns: { name: string }[] }>): Promise<void> {
    if (counts.size === 0) return;
    const values = [...counts].map(([id, { rows, columns }]) => ({ id, rows, columns }));
    await importScopedExecuteRaw(
      this.db,
      importScopedSql`UPDATE "import_archives" a SET "row_count" = v.rows, "columns" = v.columns, "status" = 'complete', "updated_at" = now()
        FROM jsonb_to_recordset(${JSON.stringify(values)}::jsonb) AS v(id int, rows int, columns jsonb)
        WHERE a."id" = v.id AND a."run_id" = ${run.id} AND a."source_id" = ${sourceId} AND ${tenantSql({ store_id: run.store_id }, 'a')}`,
    );
  }

  /** A failed attempt leaves its half-written tables to be seen; the next one takes them again. */
  async failOpen(run: RunRef, sourceId?: number): Promise<void> {
    await importScopedExecuteRaw(
      this.db,
      importScopedSql`UPDATE "import_archives" SET "status" = 'failed', "updated_at" = now()
        WHERE "run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id })} AND "status" = 'writing'
          AND ("source_id" = ${sourceId ?? null}::int OR ${sourceId ?? null}::int IS NULL)`,
    );
  }

  /** Tables of a file that no attempt finished. */
  unfinished(run: RunRef, sourceId: number): Promise<{ id: number; table_key: string }[]> {
    return this.db.import_archives.findMany({
      where: tenantWhere({ store_id: run.store_id }, { run_id: run.id, source_id: sourceId, status: { not: 'complete' } }),
      select: { id: true, table_key: true },
    });
  }

  /** Takes an unfinished table out of the archive, with its rows. */
  async drop(run: RunRef, archiveId: number): Promise<void> {
    const store = { store_id: run.store_id };
    await this.db.import_archive_entries.deleteMany({
      where: tenantWhere(store, { archive_id: archiveId, archive: { run_id: run.id, status: { not: 'complete' } } }),
    });
    await this.db.import_archives.deleteMany({ where: tenantWhere(store, { id: archiveId, run_id: run.id, status: { not: 'complete' } }) });
  }

  // ─── An original nobody can read ────────────────────────────────────────

  /** Leaves in the archive why the original could not be read; answers how many times in a row. */
  async noteUnreadable(run: ArchiveRun, sourceId: number, name: string, reason: string): Promise<number> {
    return this.db.$transaction(async (tx: Prisma.TransactionClient) => {
      const [archive] = await importScopedQueryRaw<{ id: number; times: number }[]>(
        tx,
        importScopedSql`INSERT INTO "import_archives" AS a
            ("run_id", "store_id", "organization_id", "source_id", "table_key", "kind", "name", "row_count", "status")
          SELECT r."id", r."store_id", r."organization_id", ${sourceId}, ${UNREADABLE.table_key}, 'document', ${name}, 1, ${UNREADABLE.status}
          FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')}
          ON CONFLICT ("run_id", "source_id", "table_key") DO UPDATE
            SET "row_count" = a."row_count" + 1, "status" = EXCLUDED."status", "updated_at" = now()
          RETURNING a."id", a."row_count" AS times`,
      );
      if (!archive) throw new ImportArchiveGoneError();
      await importScopedExecuteRaw(
        tx,
        importScopedSql`INSERT INTO "import_archive_entries" ("archive_id", "store_id", "organization_id", "row_number", "reason")
          SELECT a."id", a."store_id", a."organization_id", 1, ${reason}
          FROM "import_archives" a WHERE a."id" = ${archive.id} AND ${tenantSql({ store_id: run.store_id }, 'a')}
          ON CONFLICT ("archive_id", "row_number") DO UPDATE SET "reason" = EXCLUDED."reason", "updated_at" = now()`,
      );
      return Number(archive.times);
    }, SYNC_TX);
  }

  /**
   * An attempt that S3, the database or the key cut does not know whether every
   * state was written: the mark of an earlier one no longer says that they are
   * (`ImportArchiveQueryService.standing`). The next attempt that gets to the
   * end puts it back and goes on counting.
   */
  async doubtUnreadable(run: RunRef): Promise<void> {
    await this.db.import_archives.updateMany({
      where: tenantWhere({ store_id: run.store_id }, { ...UNREADABLE, run_id: run.id }),
      data: { status: UNREADABLE_BEFORE },
    });
  }

  /** The import changed, its original was read after all or its owner deleted it: the count starts again. */
  async forgetUnreadable(run: RunRef, sourceId?: number): Promise<void> {
    const store = { store_id: run.store_id };
    const mine = { ...UNREADABLE, status: { in: [UNREADABLE.status, UNREADABLE_BEFORE] }, run_id: run.id, ...(sourceId === undefined ? {} : { source_id: sourceId }) };
    await this.db.import_archive_entries.deleteMany({ where: tenantWhere(store, { archive: mine }) });
    await this.db.import_archives.deleteMany({ where: tenantWhere(store, mine) });
  }

  // ─── State of the rows ──────────────────────────────────────────────────

  /**
   * What happened to each archived row, from the results of the load, its
   * undo and the ones of its retries. A retry shares the original of its
   * import: its results go to the archive of the import that kept the rows,
   * so the archives of every import above `run` are looked at too.
   *
   * `loaded`: some try loaded it and it is still there; `reverted`: it was
   * loaded and undone («Carga deshecha»); `archive_only`: the rest, with its
   * reason. A record that was already gone when it was undone
   * (`not_applicable`) is undone too, and so is every line of a document this
   * import created: its other lines say `unchanged`, which of a record that was
   * there before the import means that it still is. A row whose personal data
   * was erased (u6-14) keeps saying so.
   *
   * What a row left are the items of its record and the ones of its table with
   * its `row_ref`: the stock of a product is an `inventory_adjustments` of its
   * own, and any of them still there keeps the row `loaded`. The `row_ref` is
   * in the staging, which is purged: without it, the one of a sheet is made of
   * its table and number, and a row already `reverted` stays that way.
   *
   * `stop` is asked between two stretches, so every call writes at least one.
   * Answers where to go on (`from`), or `null` at the end.
   */
  async syncStates(run: RunRef, stop: () => boolean = () => false, from: ArchiveCursor | null = null): Promise<ArchiveCursor | null> {
    const store = { store_id: run.store_id };
    const archives = await importScopedQueryRaw<{ id: number; first: number | null; last: number | null }[]>(
      this.db,
      importScopedSql`WITH RECURSIVE above AS (
          SELECT r."id", r."parent_run_id" FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql(store, 'r')}
          UNION
          SELECT p."id", p."parent_run_id" FROM "import_runs" p JOIN above ON p."id" = above."parent_run_id" WHERE ${tenantSql(store, 'p')}
        )
        SELECT a."id", MIN(e."row_number")::int AS first, MAX(e."row_number")::int AS last
        FROM "import_archives" a
        JOIN "import_archive_entries" e ON e."archive_id" = a."id" AND e."chunk" IS NOT NULL AND ${tenantSql(store, 'e')}
        WHERE a."run_id" IN (SELECT "id" FROM above) AND ${tenantSql(store, 'a')}
        GROUP BY a."id" ORDER BY a."id"`,
    );
    let written = false;
    for (const { id, first, last } of archives) {
      if (first === null || last === null || (from && id < from.archive_id)) continue;
      for (let row = from?.archive_id === id ? from.row : first; row <= last; row += STATE_STRETCH_ROWS) {
        if (written && stop()) return { archive_id: id, row };
        await this.syncStretch(run.store_id, id, row, Math.min(row + STATE_STRETCH_ROWS - 1, last));
        written = true;
      }
    }
    return null;
  }

  /**
   * Holds the archive while it writes: an import and its retry may do it at
   * once, and the one that waits reads the results after the other wrote.
   *
   * After a big load the statistics of Postgres still say there is nothing in
   * those tables, and it would compare every row with every row until the
   * transaction is cut: here, and only here, it is told not to. Without the
   * merge too, that joined a stretch with the whole load by its import alone:
   * what is left joins by every key at once.
   */
  private syncStretch(storeId: number, archiveId: number, from: number, to: number): Promise<void> {
    return this.db.$transaction(async (tx: Prisma.TransactionClient) => {
      await importScopedQueryRaw(
        tx,
        importScopedSql`SELECT a."id", set_config('enable_nestloop', 'off', true) AS no_loops, set_config('enable_mergejoin', 'off', true) AS no_merges
          FROM "import_archives" a WHERE a."id" = ${archiveId} AND ${tenantSql({ store_id: storeId }, 'a')} FOR UPDATE`,
      );
      await this.writeStates(tx, storeId, archiveId, from, to);
    }, SYNC_TX);
  }

  private async writeStates(tx: Prisma.TransactionClient, storeId: number, archiveId: number, from: number, to: number): Promise<void> {
    const store = { store_id: storeId };
    // Known beforehand, the rows of these imports come by their index, whatever others left in the same tables.
    const known = await importScopedQueryRaw<{ id: number }[]>(
      tx,
      importScopedSql`WITH RECURSIVE runs AS (
          SELECT a."run_id" AS id FROM "import_archives" a WHERE a."id" = ${archiveId} AND ${tenantSql(store, 'a')}
          UNION
          SELECT c."id" FROM "import_runs" c JOIN runs ON c."parent_run_id" = runs.id WHERE ${tenantSql(store, 'c')}
        )
        SELECT id FROM runs`,
    );
    const runs = known.map((run) => run.id);
    await importScopedExecuteRaw(
      tx,
      importScopedSql`WITH RECURSIVE target AS (
          SELECT a."id", a."run_id", a."source_id", a."table_key", s."archive_key"
          FROM "import_archives" a JOIN "import_sources" s ON s."id" = a."source_id" AND s."run_id" = a."run_id"
          WHERE a."id" = ${archiveId} AND ${tenantSql(store, 'a')}
        ), runs AS (
          SELECT t."run_id" AS id FROM target t
          UNION
          SELECT c."id" FROM "import_runs" c JOIN runs ON c."parent_run_id" = runs.id WHERE ${tenantSql(store, 'c')}
        ), tries AS MATERIALIZED (
          SELECT t."run_id", t."source_id", t."table_key", o."id" AS table_id, o."target_key", ${to}::int AS last_row
          FROM target t
          LEFT JOIN "import_tables" o ON o."run_id" = t."run_id" AND o."source_id" = t."source_id" AND o."table_key" = t."table_key"
            AND ${tenantSql(store, 'o')}
          UNION ALL
          SELECT x."run_id", x."source_id", x."table_key", x."id", x."target_key",
            LEAST(${to}::int, COALESCE((x."row_ledger" #>> '{retried,last_row}')::int, (x."row_ledger" ->> 'last_row')::int))
          FROM target t
          JOIN runs ON runs.id <> t."run_id"
          JOIN "import_tables" x ON x."run_id" = runs.id AND x."table_key" = t."table_key" AND ${tenantSql(store, 'x')}
          JOIN "import_sources" cs ON cs."id" = x."source_id" AND cs."run_id" = x."run_id" AND cs."archive_key" = t."archive_key"
          WHERE COALESCE((x."row_ledger" ->> 'retry')::boolean, false)
        ), row_items AS MATERIALIZED (
          -- Without the file: a retry keeps the ref of the one of its import.
          SELECT m."table_id", SUBSTR(m."row_ref", STRPOS(m."row_ref", ':') + 1) AS ref,
            BOOL_OR(m."revert_status" = 'reverted') AS reverted,
            BOOL_OR(m."revert_status" = 'not_applicable') AS gone,
            BOOL_OR(m."revert_status" NOT IN ('reverted', 'not_applicable')) AS live
          FROM tries y
          JOIN "import_run_items" m ON m."run_id" = y."run_id" AND m."table_id" = y.table_id AND ${tenantSql(store, 'm')}
          WHERE m."run_id" = ANY(${runs}::int[]) AND m."row_ref" IS NOT NULL
            AND (m."entity" <> ALL(${[...SHARED_ENTITIES]}::text[]) OR m."entity" = y."target_key")
          GROUP BY 1, 2
        ), said AS MATERIALIZED (
          SELECT o."run_id", o."row_number", o."table_key", o."failure_code", o."outcome", o."entity", o."entity_id", y.table_id
          FROM tries y
          JOIN "import_row_outcomes" o ON o."run_id" = y."run_id" AND o."source_id" = y."source_id" AND o."table_key" = y."table_key"
            AND o."row_number" BETWEEN ${from}::int AND y.last_row AND o."run_id" = ANY(${runs}::int[]) AND ${tenantSql(store, 'o')}
        ), records AS MATERIALIZED (
          -- All at once: record by record it went through the whole load for each row.
          SELECT m."run_id", m."entity", m."entity_id",
            BOOL_OR(m."revert_status" = 'reverted') AS reverted,
            BOOL_OR(m."revert_status" = 'not_applicable') AS gone,
            BOOL_OR(m."revert_status" = 'not_applicable' AND m."action" = 'created') AS made_and_gone,
            BOOL_OR(m."revert_status" NOT IN ('reverted', 'not_applicable')) AS live
          FROM (SELECT DISTINCT "run_id", "entity", "entity_id" FROM said) k
          JOIN "import_run_items" m ON m."run_id" = k."run_id" AND m."entity" = k."entity" AND m."entity_id" = k."entity_id"
            AND m."run_id" = ANY(${runs}::int[]) AND ${tenantSql(store, 'm')}
          GROUP BY 1, 2, 3
        ), results AS MATERIALIZED (
          SELECT DISTINCT ON (q."row_number") q.*
          FROM (
            SELECT o."run_id", o."row_number", o."failure_code", o."outcome", o."entity", o."entity_id",
              CASE WHEN o."outcome" NOT IN ('created', 'updated', 'unchanged') THEN 'archive_only'
                WHEN (i.reverted OR i.made_and_gone OR ri.reverted OR ((i.gone OR ri.gone) AND o."outcome" <> 'unchanged'))
                  AND NOT COALESCE(i.live, false) AND NOT COALESCE(ri.live, false)
                  THEN 'reverted' ELSE 'loaded' END AS state,
              s."id" IS NULL AS purged
            FROM said o
            LEFT JOIN "import_staging_rows" s ON s."table_id" = o.table_id AND s."row_number" = o."row_number"
              AND s."run_id" = ANY(${runs}::int[]) AND ${tenantSql(store, 's')}
            LEFT JOIN row_items ri ON ri."table_id" = o.table_id
              AND ri.ref = COALESCE(SUBSTR(s."row_ref", STRPOS(s."row_ref", ':') + 1), o."table_key" || ':' || o."row_number")
            LEFT JOIN records i ON i."run_id" = o."run_id" AND i."entity" = o."entity" AND i."entity_id" = o."entity_id"
          ) q
          ORDER BY q."row_number", CASE q.state WHEN 'loaded' THEN 0 WHEN 'reverted' THEN 1 ELSE 2 END, q."run_id" DESC
        ), next AS (
          SELECT e."id",
            CASE WHEN r.state = 'loaded' AND r.purged AND e."state" = 'reverted' THEN 'reverted' ELSE COALESCE(r.state, 'archive_only') END AS state,
            CASE WHEN r."row_number" IS NULL THEN 'out_of_scope'
              WHEN r.state = 'archive_only' THEN COALESCE(r."failure_code", r."outcome") ELSE r."failure_code" END AS reason,
            r."entity", r."entity_id"
          FROM "import_archive_entries" e LEFT JOIN results r ON r."row_number" = e."row_number"
          WHERE e."archive_id" = ${archiveId} AND ${tenantSql(store, 'e')} AND e."row_number" BETWEEN ${from}::int AND ${to}::int
            AND e."chunk" IS NOT NULL AND e."state" <> 'erased'
        )
        UPDATE "import_archive_entries" e
        SET "state" = n.state, "reason" = n.reason, "entity" = n."entity", "entity_id" = n."entity_id", "updated_at" = now()
        FROM next n
        WHERE e."id" = n."id" AND ${tenantSql(store, 'e')} AND e."state" <> 'erased'
          AND (e."state", e."reason", e."entity", e."entity_id") IS DISTINCT FROM (n.state, n.reason, n."entity", n."entity_id")`,
    );
  }
}
