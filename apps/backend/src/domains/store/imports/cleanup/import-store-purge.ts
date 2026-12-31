import { Logger } from '@nestjs/common';
import type { PrismaClient } from '@prisma/client';

import type { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { IMPORTS_S3_PREFIX } from '../contracts/imports-contract';
import { importStoreArchivePrefix } from './import-archive-key';
import { purgeS3Versions, type S3VersionPurger } from './import-s3-purge';

/** Rounds of `purgeS3Versions` (20.000 versions each) before giving up on a prefix. */
const MAX_ROUNDS = 25;

type ImportTablesClient = Pick<
  PrismaClient,
  | 'import_archive_attachments'
  | 'import_archive_entries'
  | 'import_archives'
  | 'import_run_effects'
  | 'import_run_items'
  | 'import_row_outcomes'
  | 'import_reverts'
  | 'import_staging_rows'
  | 'import_decisions'
  | 'import_tables'
  | 'import_sources'
  | 'import_runs'
  | 'import_migrations'
  | 'import_mapping_cache'
>;

/**
 * Physical deletion of a store (§18.2, u6-01): every `import_*` row it has, in
 * dependency order, as queries not yet run, for the caller's BATCH
 * transaction together with `stores.delete`. Every FK of these tables is
 * RESTRICT, so without this a store that imported once can never be deleted;
 * and if the store does not go because of any other FK, nothing here goes.
 *
 * A new `import_*` table is added HERE by the unit that creates it
 * (`import-store-purge.spec.ts` compares this list with the schema).
 *
 * Pass an UNSCOPED client (`withoutScope()`), like `storeTemplatesCleanup`.
 */
export function storeImportsCleanup(client: ImportTablesClient, store_id: number) {
  const where = { store_id };
  return [
    client.import_archive_attachments.deleteMany({ where }),
    client.import_archive_entries.deleteMany({ where }),
    client.import_archives.deleteMany({ where }),
    client.import_run_effects.deleteMany({ where }),
    client.import_run_items.deleteMany({ where }),
    client.import_reverts.deleteMany({ where }),
    client.import_row_outcomes.deleteMany({ where }),
    client.import_staging_rows.deleteMany({ where }),
    client.import_decisions.deleteMany({ where }),
    client.import_tables.deleteMany({ where }),
    client.import_sources.deleteMany({ where }),
    // A retry points at its parent, which may be a retry too: one RESTRICT
    // delete cannot take a chain, so the links go first.
    client.import_runs.updateMany({ where: { store_id, parent_run_id: { not: null } }, data: { parent_run_id: null } }),
    client.import_runs.deleteMany({ where }),
    client.import_migrations.deleteMany({ where }),
    client.import_mapping_cache.deleteMany({ where }),
  ] as const;
}

/**
 * Whether the deleted store ever imported: some query of its
 * `storeImportsCleanup` took a row. Every file in S3 has a row that names it
 * (`archive_key` is written before the copy), so without rows there is
 * nothing to look for, and a store that never imported does not depend on
 * the S3 policy of `imports-archive/`.
 */
export function storeHadImports(
  cleanup: readonly unknown[],
  batch: readonly unknown[],
  results: readonly unknown[],
): boolean {
  return cleanup.some((query) => (results[batch.indexOf(query)] as { count?: number } | undefined)?.count !== 0);
}

/**
 * Every file of a store that no longer exists: its kept originals
 * (`imports-archive/`) and the working copies of the last days (`imports/`),
 * with all their versions. Call it AFTER the commit. Never throws: the store
 * is already gone; what S3 did not let go raises a platform alert with the
 * prefix, because no row is left to retry from.
 */
export async function purgeStoreImportFiles(
  s3: S3VersionPurger,
  store: { id: number; organization_id: number },
  alerts?: Pick<PlatformAlertService, 'capture'>,
): Promise<void> {
  const prefixes = [
    importStoreArchivePrefix(store.organization_id, store.id),
    `${IMPORTS_S3_PREFIX}${store.organization_id}/${store.id}/`,
  ];
  for (const prefix of prefixes) {
    try {
      let complete = false;
      for (let round = 0; round < MAX_ROUNDS && !complete; round++) {
        ({ complete } = await purgeS3Versions(s3, prefix));
      }
      if (!complete) throw new Error('versions left after the last round');
    } catch (error) {
      tellStoreFilesLeft(store, prefix, error, alerts);
    }
  }
}

/** Nobody is left to try again what S3 did not let go of a store that no longer exists: a person has to. */
export function tellStoreFilesLeft(
  store: { id: number; organization_id: number },
  prefix: string,
  error: unknown,
  alerts?: Pick<PlatformAlertService, 'capture'>,
): void {
  const message = (error as Error)?.message ?? String(error);
  new Logger('ImportStorePurge').error(`Files under ${prefix} of deleted store ${store.id} not deleted: ${message}`);
  alerts?.capture({
    source: 'http',
    process: 'borrado de tienda · archivos del importador',
    errorType: 'IMPORT_STORE_FILES_DELETE_FAILED',
    severity: 'critical',
    title: 'Quedaron archivos importados de una tienda eliminada',
    message: `Hay que borrar a mano ${prefix} con todas sus versiones: ${message}`.slice(0, 500),
    details: { prefix },
    organizationId: store.organization_id,
    groupKey: `import-store-files-delete-failed:${store.id}`,
    context: {
      module: 'Importador',
      action: 'borrar los archivos importados de una tienda eliminada (D21)',
      origin: 'http:tiendas/eliminar',
    },
  });
}
