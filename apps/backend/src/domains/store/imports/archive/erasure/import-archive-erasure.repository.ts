import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, importScopedTx, tenantSql, tenantWhere } from '../../common/import-tenant-sql';
import { updateImportSourcesKeepingClock } from '../../cleanup/import-source-clock';
import { forgetDocument, forgetRows } from '../../reports/migration-reconciliation/reconciliation.fingerprints';
import type { StagingRunRecord } from '../../staging/staging.types';
import { IMPORT_RUN_ACTIVE_STATUSES } from '../../contracts/imports-contract';
import { attachmentNumberKey } from '../attachments/import-attachment-names';
import { importNumberToken, isImportNumberToken } from '../import-archive-index';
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

/** A row with the number of a voucher; the previous system may have started its numbers again, so its day counts too. */
export interface NumberedRow extends IndexedRow {
  number: string;
  entry_date: Date | null;
}

/** What is erased of one set. */
export interface SetErasure {
  /** Rows of the person: they stay, empty. */
  rows: readonly number[];
  /** Rows of somebody else that only named the person. */
  mentions: readonly number[];
  /** Of those, the ones whose number was one of the cells erased. */
  unnumbered: readonly number[];
  /** Of those, the ones whose name in the index was the one of the person. */
  unnamed: readonly number[];
  /** Their document in the index goes when it is one of these. */
  hmacs: readonly string[];
  /** Of any set of the import: the PDF of an invoice may be next to its products. */
  attachments: readonly number[];
  name: string | null;
  columns: { name: string }[] | null;
  /** Its original has the person too, and goes once this is confirmed. */
  original: boolean;
}

/** An attachment linked to a number of the person. */
export interface NumberedAttachment {
  id: number;
  archive_id: number;
  file_name: string;
  document_number: string;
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
  sameNumber(set: ImportArchiveSet, rows: readonly number[]): Promise<NumberedRow[]> {
    const store = { store_id: set.run.store_id };
    return importScopedQueryRaw(
      this.db,
      importScopedSql`SELECT e."row_number", e."chunk", e."document_number" AS number, e."entry_date" FROM "import_archive_entries" e
        WHERE e."archive_id" = ${set.id} AND ${tenantSql(store, 'e')} AND e."state" <> 'erased' AND e."chunk" IS NOT NULL
          AND e."document_number" IN (
            SELECT m."document_number" FROM "import_archive_entries" m
            WHERE m."archive_id" = ${set.id} AND ${tenantSql(store, 'm')} AND m."row_number" = ANY(${[...rows]}::int[]) AND m."document_number" IS NOT NULL
          )
          AND NOT (e."row_number" = ANY(${[...rows]}::int[]))
        ORDER BY e."row_number"`,
    );
  }

  /** Number and day in the index of those rows. */
  numbersOf(set: ImportArchiveSet, rows: readonly number[]): Promise<{ row_number: number; document_number: string | null; entry_date: Date | null }[]> {
    return this.db.import_archive_entries.findMany({
      where: tenantWhere({ store_id: set.run.store_id }, { archive_id: set.id, row_number: { in: [...rows] } }),
      select: { row_number: true, document_number: true, entry_date: true },
    });
  }

  /** Attachments of the whole store with one of those numbers, however it is written. */
  async numberedAttachments(storeId: number, numbers: readonly string[]): Promise<NumberedAttachment[]> {
    const keys = [...new Set(numbers.map(attachmentNumberKey))].filter((key) => key !== '');
    if (keys.length === 0) return [];
    return importScopedQueryRaw(
      this.db,
      importScopedSql`SELECT t."id", t."archive_id", t."file_name", t."document_number" FROM "import_archive_attachments" t
        WHERE ${tenantSql({ store_id: storeId }, 't')} AND t."deleted_at" IS NULL AND t."document_number" IS NOT NULL
          AND UPPER(REGEXP_REPLACE(NORMALIZE(t."document_number", NFKD), '[^A-Za-z0-9]', '', 'g')) = ANY(${keys}::text[])
        ORDER BY t."id"`,
    );
  }

  async setsOf(storeId: number, ids: readonly number[]): Promise<ImportArchiveSet[]> {
    return (await this.db.import_archives.findMany({
      where: tenantWhere({ store_id: storeId }, { id: { in: [...ids] } }),
      select: IMPORT_ARCHIVE_SET_SELECT,
    })) as ImportArchiveSet[];
  }

  /** The other sets of its import. */
  async othersOfRun(set: ImportArchiveSet): Promise<ImportArchiveSet[]> {
    return (await this.db.import_archives.findMany({
      where: tenantWhere({ store_id: set.run.store_id }, { run_id: set.run.id, id: { not: set.id } }),
      select: IMPORT_ARCHIVE_SET_SELECT,
      orderBy: { id: 'asc' },
    })) as ImportArchiveSet[];
  }

  /** Rows of a set with those numbers, still with their data. */
  async withNumbers(set: ImportArchiveSet, numbers: readonly string[]): Promise<NumberedRow[]> {
    const rows = await this.db.import_archive_entries.findMany({
      where: tenantWhere({ store_id: set.run.store_id }, { archive_id: set.id, document_number: { in: [...numbers] }, state: { not: 'erased' } }),
      select: { row_number: true, chunk: true, document_number: true, entry_date: true },
    });
    return rows.map(({ document_number, ...row }) => ({ ...row, number: document_number! }));
  }

  /** What a deletion that was cut left: attachments that nobody sees any more, an original that had to go, and old versions of its rows. */
  async leftovers(set: ImportArchiveSet): Promise<{ attachments: number; original: boolean; pending: boolean }> {
    const store = { store_id: set.run.store_id };
    const [attachments, original, pending] = await Promise.all([
      this.db.import_archive_attachments.count({ where: tenantWhere(store, { archive_id: set.id, deleted_at: { not: null } }) }),
      this.db.import_sources.count({
        where: tenantWhere(store, { id: set.source_id, archive_erase_requested_at: { not: null }, archived_at: { not: null }, archive_deleted_at: null }),
      }),
      this.db.import_archives.count({ where: tenantWhere(store, { id: set.id, erase_started_at: { not: null } }) }),
    ]);
    return { attachments, original: original > 0, pending: pending > 0 };
  }

  /** Nothing of what was erased is left in the objects of its rows. */
  async settled(set: ImportArchiveSet): Promise<void> {
    await importScopedExecuteRaw(
      this.db,
      importScopedSql`UPDATE "import_archives" a SET "erase_started_at" = NULL
        WHERE a."id" = ${set.id} AND ${tenantSql({ store_id: set.run.store_id }, 'a')} AND a."erase_started_at" IS NOT NULL`,
    );
  }

  /** One id for each original, also when a retry has the copy of its parent; and whether some of it was never read. */
  async originalOf(set: ImportArchiveSet): Promise<{ id: number; unread: boolean }> {
    const store = { store_id: set.run.store_id };
    const source = await this.db.import_sources.findFirst({ where: tenantWhere(store, { id: set.source_id }), select: { archive_key: true } });
    const [first, unread] = await Promise.all([
      source?.archive_key
        ? this.db.import_sources.findFirst({ where: tenantWhere(store, { archive_key: source.archive_key }), select: { id: true }, orderBy: { id: 'asc' } })
        : null,
      this.db.import_archives.count({ where: tenantWhere(store, { source_id: set.source_id, table_key: IMPORT_ARCHIVE_ORIGINAL_KEY }) }),
    ]);
    return { id: first?.id ?? set.source_id, unread: unread > 0 };
  }

  /** An Excel made while its objects were being written again is of another content. */
  async touch(set: ImportArchiveSet): Promise<void> {
    await importScopedExecuteRaw(
      this.db,
      importScopedSql`UPDATE "import_archives" a SET "updated_at" = clock_timestamp() WHERE a."id" = ${set.id} AND ${tenantSql({ store_id: set.run.store_id }, 'a')}`,
    );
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
    const { rows, mentions, unnumbered, unnamed, hmacs, attachments, name, columns, original } = erasure;
    // The numbers that are theirs go too; the other ones stay, also in a row that loses its name.
    const numbers = [...hmacs].filter(isImportNumberToken).map(importNumberToken);
    return this.db.$transaction(async (tx: Prisma.TransactionClient) => {
      // The same lock as whoever writes the states of its rows.
      await importScopedQueryRaw(tx, importScopedSql`SELECT a."id" FROM "import_archives" a WHERE a."id" = ${set.id} AND ${tenantSql(store, 'a')} FOR UPDATE`);
      await this.condemn(set, attachments, tx);
      // S3 cannot go back, so the original waits for this to be confirmed; the mark says that it is still to go.
      if (original) await updateImportSourcesKeepingClock(tx, { store_id: store.store_id, id: set.source_id }, { archive_erase_requested_at: new Date() });
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_archive_entries" e
          SET "state" = 'erased', "reason" = NULL, "entity" = NULL, "entity_id" = NULL, "entry_date" = NULL, "document_number" = NULL, "document_prefix" = NULL,
            "document_hmac" = NULL, "name_hmacs" = NULL, "total" = NULL, "updated_at" = now()
          WHERE e."archive_id" = ${set.id} AND ${tenantSql(store, 'e')} AND e."row_number" = ANY(${[...rows]}::int[])`,
      );
      // What the report of the migration kept to know them in another file (u6-13).
      await forgetRows(tx, store.store_id, set, rows);
      if (mentions.length > 0) {
        await importScopedExecuteRaw(
          tx,
          importScopedSql`UPDATE "import_archive_entries" e
            SET "document_hmac" = CASE WHEN e."document_hmac" = ANY(${[...hmacs]}::text[]) THEN NULL ELSE e."document_hmac" END,
              "document_number" = CASE WHEN e."row_number" = ANY(${[...unnumbered]}::int[]) THEN NULL ELSE e."document_number" END,
              "document_prefix" = CASE WHEN e."row_number" = ANY(${[...unnumbered]}::int[]) THEN NULL ELSE e."document_prefix" END,
              "name_hmacs" = NULLIF(ARRAY(SELECT w.hmac FROM unnest(e."name_hmacs") AS w(hmac)
                WHERE w.hmac <> ALL(${numbers}::text[]) AND (w.hmac LIKE 'n%' OR e."row_number" <> ALL(${[...unnamed]}::int[]))), '{}'), "updated_at" = now()
            WHERE e."archive_id" = ${set.id} AND ${tenantSql(store, 'e')} AND e."row_number" = ANY(${[...mentions]}::int[])`,
        );
      }
      await importScopedExecuteRaw(
        tx,
        importScopedSql`UPDATE "import_archives" a SET "updated_at" = clock_timestamp(), "erase_started_at" = now(),
            "name" = COALESCE(${name}::text, a."name"), "columns" = COALESCE(${columns === null ? null : JSON.stringify(columns)}::jsonb, a."columns")
          WHERE a."id" = ${set.id} AND ${tenantSql(store, 'a')}`,
      );
    }, TX);
  }

  /** The report of the migration does not know them any more by their document, in any import of the store (u6-13). */
  forgetDocument(storeId: number, documents: readonly string[]): Promise<void> {
    return forgetDocument(this.db, storeId, documents);
  }

  /** Attachments nobody sees any more: S3 still has to let go of them. Each one with a name of its own: the same PDF may be there twice, with two names. */
  async condemn(set: ImportArchiveSet, attachments: readonly number[], db: Parameters<typeof importScopedExecuteRaw>[0] = this.db): Promise<void> {
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_archive_attachments" t
        SET "deleted_at" = now(), "document_number" = NULL, "file_name" = ${IMPORT_ERASED_FILE}::text || '-' || t."id"
        WHERE ${tenantSql({ store_id: set.run.store_id }, 't')} AND t."id" = ANY(${[...attachments]}::int[]) AND t."deleted_at" IS NULL`,
    );
  }

  /** Rows in doubt that stay as they are: a search for that document does not answer them any more. */
  async unindex(set: ImportArchiveSet, rows: readonly number[], hmacs: readonly string[]): Promise<void> {
    await importScopedExecuteRaw(
      this.db,
      importScopedSql`UPDATE "import_archive_entries" e SET "document_hmac" = NULL, "updated_at" = now()
        WHERE e."archive_id" = ${set.id} AND ${tenantSql({ store_id: set.run.store_id }, 'e')} AND e."row_number" = ANY(${[...rows]}::int[]) AND e."document_hmac" = ANY(${[...hmacs]}::text[])`,
    );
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
   * and u6-16); `failed`: somebody has to look. `reviewing`: nobody confirmed
   * them yet, and once confirmed what they have is kept again.
   */
  async incomplete(storeId: number): Promise<{ open: number; failed: number; reviewing: number }> {
    const reviewing = await this.db.import_runs.count({
      where: tenantWhere({ store_id: storeId }, { status: { in: [...IMPORT_RUN_ACTIVE_STATUSES] }, sources: { some: {}, none: { archived_at: { not: null } } } }),
    });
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
    return { open: rows.length - failed, failed, reviewing };
  }

  /**
   * What nobody can look into: documents without a link, and originals with
   * something that no set has: not read whole, with a sheet whose rows were
   * deleted and the file left on purpose, or without a set at all (its only
   * line took the place of the header).
   */
  async unknown(storeId: number): Promise<{ unlinked: number; unread: number }> {
    const store = { store_id: storeId };
    const [unlinked, [{ unread }]] = await Promise.all([
      this.db.import_archive_attachments.count({ where: tenantWhere(store, { document_number: null, deleted_at: null, stored_at: { not: null } }) }),
      // A retry has the copy of its parent: one original is one.
      importScopedQueryRaw<{ unread: number }[]>(
        this.db,
        importScopedSql`SELECT COUNT(DISTINCT COALESCE(s."archive_key", s."id"::text))::int AS unread
          FROM "import_sources" s JOIN "import_runs" r ON r."id" = s."run_id" AND ${tenantSql(store, 'r')}
          WHERE ${tenantSql(store, 's')} AND s."archived_at" IS NOT NULL AND s."archive_deleted_at" IS NULL AND (
            s."archive_rows_deleted_at" IS NOT NULL
            OR EXISTS (SELECT 1 FROM "import_archives" a WHERE a."source_id" = s."id" AND ${tenantSql(store, 'a')} AND a."table_key" = ${IMPORT_ARCHIVE_ORIGINAL_KEY})
            OR (r."archive_status" = 'complete' AND NOT EXISTS (
              SELECT 1 FROM "import_archives" a JOIN "import_sources" o ON o."id" = a."source_id"
              WHERE ${tenantSql(store, 'a')} AND ${tenantSql(store, 'o')} AND (o."id" = s."id" OR o."archive_key" = s."archive_key")
            ))
          )`,
      ),
    ]);
    return { unlinked, unread };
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
   * Its index, once nothing of it is left in S3. The file is marked: its
   * original may still have what was in those rows ({@link unknown}). When it
   * was the last one of its file it has another mark, so that the writer does
   * not make it again (`isSourceArchived`).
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
      const left = await tx.import_archives.count({ where: tenantWhere(store, { run_id: set.run.id, source_id: set.source_id }) });
      const now = new Date();
      await updateImportSourcesKeepingClock(tx, { store_id: store.store_id, id: set.source_id }, { archive_rows_deleted_at: now, ...(left === 0 ? { archive_tables_deleted_at: now } : {}) });
    });
    return rows;
  }
}

/** Name of an attachment while S3 lets go of it. */
const IMPORT_ERASED_FILE = 'eliminado';
