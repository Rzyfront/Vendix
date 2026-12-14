import type { Prisma } from '@prisma/client';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { tenantWhere } from '../common/import-tenant-sql';

const HOUR_MS = 3_600_000;

/**
 * A run sent back to «Listo para cargar» (`queued`/`applying` → `ready`: dead
 * before its first page, queue exhausted, `deadline_at`, lost job) gets a
 * fresh draft life: the person can load it again, and neither the
 * reconciler nor the retention sweep expires it right away (its
 * `expires_at` was set when it was analysed, maybe long ago). Only moves
 * the date forward, and only while the run is still `ready`.
 */
export async function renewImportDraftLife(
  db: Pick<Prisma.TransactionClient, 'import_runs'>,
  run: { id: number; store_id: number },
  now: Date,
): Promise<void> {
  const fresh = new Date(now.getTime() + IMPORT_LIMITS.unconfirmedStagingTtlHours * HOUR_MS);
  await db.import_runs.updateMany({
    where: tenantWhere(
      { store_id: run.store_id },
      { id: run.id, status: 'ready', OR: [{ expires_at: null }, { expires_at: { lt: fresh } }] },
    ),
    data: { expires_at: fresh },
  });
}
