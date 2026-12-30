import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { ImportRunStatus } from '../../contracts/imports-contract';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql, tenantWhere } from '../../common/import-tenant-sql';
import { IMPORT_ARCHIVE_ORIGINAL_KEY, ImportArchiveGoneError } from '../import-archive.repository';

/** `reason` of the only entry of a file whose owner deleted its original before its rows were archived (u6-16). */
export const IMPORT_ARCHIVE_ORIGINAL_DELETED = 'original_deleted';

/** An import that ended: the result of its rows is known. A draft that was discarded has none. */
const ENDED = ['completed', 'partial', 'failed', 'reverted', 'partially_reverted'] as const satisfies readonly ImportRunStatus[];
const TX = { maxWait: 10_000, timeout: 60_000 } as const;

/**
 * Imports from before the historical archive (u6-02): `archive_status` was
 * never asked for (NULL), and there is an original kept, or there was one.
 */
const DUE = {
  archive_status: null,
  status: { in: [...ENDED] },
  sources: { some: { OR: [{ archived_at: { not: null } }, { archive_deleted_at: { not: null } }] } },
} satisfies Prisma.import_runsWhereInput;

export interface BackfillStore {
  store_id: number;
  organization_id: number;
}

export interface BackfillRun extends BackfillStore {
  id: number;
  public_id: string;
  user_id: number;
  parent_run_id: number | null;
  sources: { id: number; file_name: string; archive_deleted_at: Date | null }[];
}

/** What the backfill reads and writes of `import_*`: the store goes in every query but the first one. */
@Injectable()
export class ImportArchiveBackfillRepository {
  constructor(private readonly prisma: StorePrismaService) {}

  private get db() {
    return this.prisma.withoutScope();
  }

  /** Cross-store scan of a system job: only ids. */
  async stores(): Promise<BackfillStore[]> {
    const groups = await this.db.import_runs.groupBy({
      by: ['store_id', 'organization_id'],
      where: DUE,
      orderBy: { store_id: 'asc' },
    });
    return groups.map(({ store_id, organization_id }) => ({ store_id, organization_id }));
  }

  /** Archives of the store that somebody still has to write. */
  open(store: BackfillStore): Promise<number> {
    return this.db.import_runs.count({
      where: tenantWhere({ store_id: store.store_id }, { archive_status: { in: ['pending', 'writing'] } }),
    });
  }

  /** The oldest first: an import goes before its retries, whose results are written on its rows. */
  due(store: BackfillStore, take: number): Promise<BackfillRun[]> {
    return this.db.import_runs.findMany({
      where: tenantWhere({ store_id: store.store_id }, DUE),
      select: {
        id: true,
        public_id: true,
        store_id: true,
        organization_id: true,
        user_id: true,
        parent_run_id: true,
        sources: { select: { id: true, file_name: true, archive_deleted_at: true }, orderBy: { id: 'asc' } },
      },
      orderBy: { id: 'asc' },
      take,
    }) as Promise<BackfillRun[]>;
  }

  /**
   * Asks for the archive of the import: from here on it is one more of the
   * writer and of the reconciler. `false` when another worker did, or the
   * import moved. Without touching `updated_at`, which other sweeps read as a clock.
   */
  async ask(run: BackfillRun): Promise<boolean> {
    const asked = await importScopedExecuteRaw(
      this.db,
      importScopedSql`UPDATE "import_runs" SET "archive_status" = 'pending'
        WHERE "id" = ${run.id} AND ${tenantSql({ store_id: run.store_id })}
          AND "archive_status" IS NULL AND "status" = ANY(${[...ENDED]}::text[])`,
    );
    return asked > 0;
  }

  /**
   * One entry that says the owner deleted the file. It is written before the
   * archive is asked for, so a cut in between only writes it again; and as
   * `complete`, so the writer (which skips a deleted original) leaves it there.
   */
  async noteDeleted(run: BackfillRun, sourceId: number, name: string): Promise<void> {
    const store = { store_id: run.store_id };
    await this.db.$transaction(async (tx: Prisma.TransactionClient) => {
      const [archive] = await importScopedQueryRaw<{ id: number }[]>(
        tx,
        importScopedSql`INSERT INTO "import_archives" AS a
            ("run_id", "store_id", "organization_id", "source_id", "table_key", "kind", "name", "row_count", "status")
          SELECT r."id", r."store_id", r."organization_id", ${sourceId}, ${IMPORT_ARCHIVE_ORIGINAL_KEY}, 'document', ${name}, 1, 'complete'
          FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql(store, 'r')}
          ON CONFLICT ("run_id", "source_id", "table_key") DO UPDATE
            SET "row_count" = 1, "status" = EXCLUDED."status", "updated_at" = now()
          RETURNING a."id"`,
      );
      if (!archive) throw new ImportArchiveGoneError();
      await importScopedExecuteRaw(
        tx,
        importScopedSql`INSERT INTO "import_archive_entries" ("archive_id", "store_id", "organization_id", "row_number", "reason")
          SELECT a."id", a."store_id", a."organization_id", 1, ${IMPORT_ARCHIVE_ORIGINAL_DELETED}
          FROM "import_archives" a WHERE a."id" = ${archive.id} AND ${tenantSql(store, 'a')}
          ON CONFLICT ("archive_id", "row_number") DO UPDATE SET "reason" = EXCLUDED."reason", "updated_at" = now()`,
      );
    }, TX);
  }
}
