import type { Prisma } from '@prisma/client';

/** What the clock-keeping write needs: the base client or a transaction. */
type ImportSourcesWriter = Pick<Prisma.TransactionClient, 'import_sources'>;

/** Attempts per row before giving up on a row that keeps moving. */
const CLOCK_WRITE_ATTEMPTS = 3;

/**
 * Writes the chat attachment and archive (`archive_*`, u6-01) columns of
 * `import_sources` WITHOUT moving `updated_at` (§11.3 point 4). `updated_at`
 * is the clock of the original's backoff (`delete_failed`) and of the
 * `delete_pending` grace; a write about the chat attachment or the kept copy
 * must neither restart it nor set it back.
 *
 * Each matching row is written with the `updated_at` it has right now, and
 * only while it still has it (`updated_at` in the `where`): a concurrent
 * write of the original (a new failure) makes the row miss, and it is read
 * again and retried with its new value. The match is the read millisecond
 * (`[t, t + 1 ms)`): Postgres keeps microseconds (`now()` of an insert) and
 * Prisma reads milliseconds, so an equality would never match such a row.
 * `where` must carry `store_id`. Returns the rows written.
 */
export async function updateImportSourcesKeepingClock(
  db: ImportSourcesWriter,
  where: Prisma.import_sourcesWhereInput & { store_id: number },
  data: Prisma.import_sourcesUncheckedUpdateManyInput,
): Promise<number> {
  let pending = (await db.import_sources.findMany({
    where,
    select: { id: true, updated_at: true },
  })) as { id: number; updated_at: Date }[];
  let written = 0;
  for (let attempt = 0; attempt < CLOCK_WRITE_ATTEMPTS && pending.length > 0; attempt++) {
    const missed: number[] = [];
    for (const row of pending) {
      const res = await db.import_sources.updateMany({
        where: {
          ...where,
          id: row.id,
          updated_at: { gte: row.updated_at, lt: new Date(row.updated_at.getTime() + 1) },
        },
        data: { ...data, updated_at: row.updated_at },
      });
      if (res.count > 0) written += res.count;
      else missed.push(row.id);
    }
    if (missed.length === 0) break;
    // Moved meanwhile (or no longer matches `where`): read what is left.
    pending = (await db.import_sources.findMany({
      where: { ...where, id: { in: missed } },
      select: { id: true, updated_at: true },
    })) as { id: number; updated_at: Date }[];
  }
  return written;
}
