import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, importScopedTx, tenantSql, tenantWhere } from '../../common/import-tenant-sql';
import { updateImportSourcesKeepingClock } from '../../cleanup/import-source-clock';
import type { StagingRunRecord } from '../../staging/staging.types';
import { IMPORT_ARCHIVE_SET_SELECT, type ImportArchiveSet } from '../import-archive-query.service';
import { IMPORT_ARCHIVE_ORIGINAL_KEY } from '../import-archive.repository';

const TX = { maxWait: 10_000, timeout: 60_000 } as const;
/** Entries deleted per statement: a set may have a million. */
const DELETE_ROWS = 20_000;

/** One row of the index, as the search of a person needs it. */
export interface IndexedRow {
  row_number: number;
  chunk: number | null;
}

/** What is erased of one set. */
export interface SetErasure {
  /** Rows of the person: they stay, empty. */
  rows: readonly number[];
  /** Rows of somebody else that only named the person. */
  mentions: readonly number[];
  /** Of those, the ones whose number says the document. */
  unnumbered: readonly number[];
  /** Their document in the index goes when it is one of these. */
  hmacs: readonly string[];
  /** Attachments whose own name says who they are of. */
  attachments: readonly number[];
  name: string | null;
  columns: { name: string }[] | null;
}

@Injectable()
export class ImportArchiveErasureRepository {
  constructor(private readonly prisma: StorePrismaService) {}

  private get db() {
    return this.prisma.withoutScope();
  }

  /** Every set of the store past `after`, whoever imported it: a person is erased from all of them. */
  async sets(storeId: number, after: number, take: number): Promise<ImportArchiveSet[]> {
    return (await this.db.import_archives.findMany({
      where: tenantWhere({ store_id: storeId }, { id: { gt: after } }),
      select: IMPORT_ARCHIVE_SET_SELECT,
      orderBy: { id: 'asc' },
      take,
    })) as ImportArchiveSet[];
  }

  async run(set: ImportArchiveSet): Promise<StagingRunRecord & { archive_status: string | null }> {
    const run = await this.db.import_runs.findFirst({ where: tenantWhere({ store_id: set.run.store_id }, { id: set.run.id }) });
    if (!run) throw new Error(`import run ${set.run.id} is not there any more`);
    return run as unknown as StagingRunRecord & { archive_status: string | null };
  }

  async chunks(set: ImportArchiveSet): Promise<number[]> {
    const rows = await importScopedQueryRaw<{ chunk: number }[]>(
      this.db,
      importScopedSql`SELECT DISTINCT e."chunk" FROM "import_archive_entries" e
        WHERE e."archive_id" = ${set.id} AND ${tenantSql({ store_id: set.run.store_id }, 'e')} AND e."chunk" IS NOT NULL ORDER BY 1`,
    );
    return rows.map((row) => row.chunk);
  }

  /** Rows whose document in the index is that one, still with their data. */
  byDocument(set: ImportArchiveSet, hmacs: readonly string[]): Promise<IndexedRow[]> {
    return this.db.import_archive_entries.findMany({
      where: tenantWhere({ store_id: set.run.store_id }, { archive_id: set.id, document_hmac: { in: [...hmacs] }, state: { not: 'erased' } }),
      select: { row_number: true, chunk: true },
    });
  }

  /** Rows already erased: what an attempt that was cut left of them in S3 goes too. */
  async erased(set: ImportArchiveSet): Promise<Set<number>> {
    const rows = await this.db.import_archive_entries.findMany({
      where: tenantWhere({ store_id: set.run.store_id }, { archive_id: set.id, state: 'erased' }),
      select: { row_number: true },
    });
    return new Set(rows.map((row) => row.row_number));
  }

  /** The other rows with the number of an invoice of `rows`. */
  sameNumber(set: ImportArchiveSet, rows: readonly number[]): Promise<(IndexedRow & { number: string })[]> {
    const store = { store_id: set.run.store_id };
    return importScopedQueryRaw(
      this.db,
      importScopedSql`SELECT e."row_number", e."chunk", e."document_number" AS number FROM "import_archive_entries" e
        WHERE e."archive_id" = ${set.id} AND ${tenantSql(store, 'e')} AND e."state" <> 'erased' AND e."chunk" IS NOT NULL
          AND e."document_number" IN (
            SELECT m."document_number" FROM "import_archive_entries" m
            WHERE m."archive_id" = ${set.id} AND ${tenantSql(store, 'm')} AND m."row_number" = ANY(${[...rows]}::int[]) AND m."document_number" IS NOT NULL
          )
          AND NOT (e."row_number" = ANY(${[...rows]}::int[]))
        ORDER BY e."row_number"`,
    );
  }

  /** Number in the index of those rows. */
  numbersOf(set: ImportArchiveSet, rows: readonly number[]): Promise<{ row_number: number; document_number: string | null }[]> {
    return this.db.import_archive_entries.findMany({
      where: tenantWhere({ store_id: set.run.store_id }, { archive_id: set.id, row_number: { in: [...rows] } }),
      select: { row_number: true, document_number: true },
    });
  }

  /** Attachments linked to a number of those rows. */
  async attachmentsOf(set: ImportArchiveSet, rows: readonly number[]): Promise<number[]> {
    const store = { store_id: set.run.store_id };
    const found = await importScopedQueryRaw<{ id: number }[]>(
      this.db,
      importScopedSql`SELECT t."id" FROM "import_archive_attachments" t
        WHERE t."archive_id" = ${set.id} AND ${tenantSql(store, 't')} AND t."deleted_at" IS NULL AND t."document_number" IN (
          SELECT m."document_number" FROM "import_archive_entries" m
          WHERE m."archive_id" = ${set.id} AND ${tenantSql(store, 'm')} AND m."row_number" = ANY(${[...rows]}::int[])
        )`,
    );
    return found.map((row) => row.id);
  }

  /**
   * Everything Postgres has of the person in one set, at once: whatever is cut
   * after this, nobody finds them any more and the next attempt sees which
   * rows and attachments still have something in S3.
   *
   * The clock of the set moves by itself (`clock_timestamp`): an Excel already
   * made, or being made, is of another content.
   */
  erase(set: ImportArchiveSet, erasure: SetErasure): Promise<void> {
    const store = { store_id: set.run.store_id };
    const { rows, mentions, unnumbered, hmacs, attachments, name, columns } = erasure;
    return this.db.$transaction(async (tx: Prisma.TransactionClient) => {
      // The same lock as whoever writes the states of its rows.
      await importScopedQueryRaw(tx, importScopedSql`SELECT a."id" FROM "import_archives" a WHERE a."id" = ${set.id} AND ${tenantSql(store, 'a')} FOR UPDATE`);
      await tx.import_archive_attachments.updateMany({
        where: tenantWhere(store, { archive_id: set.id, id: { in: [...attachments] }, deleted_at: null }),
        data: { deleted_at: new Date(), document_number: null, file_name: IMPORT_ERASED_FILE },
      });
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_archive_entries" e
          SET "state" = 'erased', "reason" = NULL, "entity" = NULL, "entity_id" = NULL, "entry_date" = NULL, "document_number" = NULL,
            "document_hmac" = NULL, "name_hmacs" = NULL, "total" = NULL, "updated_at" = now()
          WHERE e."archive_id" = ${set.id} AND ${tenantSql(store, 'e')} AND e."row_number" = ANY(${[...rows]}::int[])`,
      );
      if (mentions.length > 0) {
        await importScopedExecuteRaw(
          tx,
          importScopedSql`UPDATE "import_archive_entries" e
            SET "document_hmac" = CASE WHEN e."document_hmac" = ANY(${[...hmacs]}::text[]) THEN NULL ELSE e."document_hmac" END,
              "document_number" = CASE WHEN e."row_number" = ANY(${[...unnumbered]}::int[]) THEN NULL ELSE e."document_number" END, "updated_at" = now()
            WHERE e."archive_id" = ${set.id} AND ${tenantSql(store, 'e')} AND e."row_number" = ANY(${[...mentions]}::int[])`,
        );
      }
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_archives" a SET "updated_at" = clock_timestamp(),
            "name" = COALESCE(${name}::text, a."name"), "columns" = COALESCE(${columns === null ? null : JSON.stringify(columns)}::jsonb, a."columns")
          WHERE a."id" = ${set.id} AND ${tenantSql(store, 'a')}`,
      );
    }, TX);
  }

  /** Name of the original, in every import that has it, when it says who the person is. */
  async renameOriginal(set: ImportArchiveSet, fileName: string): Promise<void> {
    const store = { store_id: set.run.store_id };
    const source = await this.db.import_sources.findFirst({ where: tenantWhere(store, { id: set.source_id }), select: { archive_key: true } });
    const same = source?.archive_key ? { archive_key: source.archive_key } : { id: set.source_id };
    await updateImportSourcesKeepingClock(this.db, tenantWhere(store, same) as { store_id: number }, { file_name: fileName });
  }

  /**
   * Imports with an original that still have not kept every row: nobody knows
   * yet whether the person is in them. `open`: they end by themselves (u6-02
   * and u6-16); `failed`: somebody has to look.
   */
  async incomplete(storeId: number): Promise<{ open: number; failed: number }> {
    const rows = await this.db.import_runs.findMany({
      where: tenantWhere(
        { store_id: storeId },
        {
          status: { notIn: ['cancelled', 'expired'] },
          OR: [{ archive_status: null }, { archive_status: { not: 'complete' } }],
          sources: { some: { archived_at: { not: null }, archive_deleted_at: null } },
        },
      ),
      select: { archive_status: true },
    });
    const failed = rows.filter((row) => row.archive_status === 'failed').length;
    return { open: rows.length - failed, failed };
  }

  /** What nobody can look into: documents without a link, and originals that were not read whole. */
  async unknown(storeId: number): Promise<{ unlinked: number; unread: number }> {
    const store = { store_id: storeId };
    const [unlinked, unread, alone] = await Promise.all([
      this.db.import_archive_attachments.count({ where: tenantWhere(store, { document_number: null, deleted_at: null, stored_at: { not: null } }) }),
      this.db.import_archives.count({
        where: tenantWhere(store, { table_key: IMPORT_ARCHIVE_ORIGINAL_KEY, source: { archived_at: { not: null }, archive_deleted_at: null } }),
      }),
      // Its rows were deleted and its original was left on purpose.
      this.db.import_sources.count({
        where: tenantWhere(store, { archive_tables_deleted_at: { not: null }, archived_at: { not: null }, archive_deleted_at: null, archives: { none: {} } }),
      }),
    ]);
    return { unlinked, unread: unread + alone };
  }

  // ─── A whole set ────────────────────────────────────────────────────────

  /** The other sets of the same file. */
  siblings(set: ImportArchiveSet): Promise<{ status: string }[]> {
    return this.db.import_archives.findMany({
      where: tenantWhere({ store_id: set.run.store_id }, { run_id: set.run.id, source_id: set.source_id, id: { not: set.id } }),
      select: { status: true },
    });
  }

  /**
   * Its index, once nothing of it is left in S3. When it was the last one of its
   * file, the file is marked in the same transaction: its original may still be
   * there, and the writer would make the set again (`isSourceArchived`).
   */
  async dropSet(set: ImportArchiveSet): Promise<number> {
    const store = { store_id: set.run.store_id };
    let rows = 0;
    for (let deleted = DELETE_ROWS; deleted === DELETE_ROWS; rows += deleted) {
      deleted = await importScopedExecuteRaw(
        this.db,
        importScopedSql`DELETE FROM "import_archive_entries" e WHERE ${tenantSql(store, 'e')} AND e."id" IN (
            SELECT x."id" FROM "import_archive_entries" x WHERE x."archive_id" = ${set.id} AND ${tenantSql(store, 'x')} LIMIT ${DELETE_ROWS}
          )`,
      );
    }
    await importScopedTx(this.prisma, store, async (tx, tenant) => {
      await importScopedQueryRaw(tx, importScopedSql`SELECT "id" FROM "import_archives" WHERE "source_id" = ${set.source_id} AND ${tenant} ORDER BY "id" FOR UPDATE`);
      await tx.import_archive_entries.deleteMany({ where: tenantWhere(store, { archive_id: set.id }) });
      await tx.import_archives.deleteMany({ where: tenantWhere(store, { id: set.id }) });
      if ((await tx.import_archives.count({ where: tenantWhere(store, { run_id: set.run.id, source_id: set.source_id }) })) === 0) {
        await updateImportSourcesKeepingClock(tx, { store_id: store.store_id, id: set.source_id }, { archive_tables_deleted_at: new Date() });
      }
    });
    return rows;
  }
}

/** Name of an attachment while S3 lets go of it. */
const IMPORT_ERASED_FILE = 'eliminado';
