import type { S3Service } from '@common/services/s3.service';

import { IMPORT_S3_PURGE_CONCURRENCY, IMPORT_S3_PURGE_MAX_PAGES } from './import-cleanup.constants';

/** What the purge needs from `S3Service` (u1-03 added both methods). */
export type S3VersionPurger = Pick<S3Service, 'listObjectVersions' | 'deleteFile'>;

export interface S3PurgeResult {
  /** Versions and delete markers removed. */
  deleted: number;
  /** `false` when the listing still had pages left (the next call continues). */
  complete: boolean;
}

/**
 * Deletes EVERY version and delete marker under `prefix`, each one with its
 * `VersionId` (§11.3 point 3):
 * on a versioned bucket a plain `DeleteObject` only adds a marker and the
 * bytes stay. On an unversioned bucket each object comes once with version
 * `'null'`, which S3 accepts as the null version. The versions of a page go
 * `IMPORT_S3_PURGE_CONCURRENCY` at a time. Throws on the first S3 error (the
 * caller records the failed attempt); deleting what is already gone is a
 * no-op, so a retry after a partial run is safe. With `exactKey` only the
 * object named `prefix` goes, not the ones whose key merely starts like it.
 */
export async function purgeS3Versions(
  s3: S3VersionPurger,
  prefix: string,
  opts: { maxPages?: number; concurrency?: number; exactKey?: boolean } = {},
): Promise<S3PurgeResult> {
  const maxPages = opts.maxPages ?? IMPORT_S3_PURGE_MAX_PAGES;
  const concurrency = Math.max(1, opts.concurrency ?? IMPORT_S3_PURGE_CONCURRENCY);
  let deleted = 0;
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const listed = await s3.listObjectVersions(prefix, { keyMarker, versionIdMarker });
    const versions = opts.exactKey ? listed.versions.filter((v) => v.key === prefix) : listed.versions;
    for (let i = 0; i < versions.length; i += concurrency) {
      const chunk = versions.slice(i, i + concurrency);
      await Promise.all(chunk.map((v) => s3.deleteFile(v.key, v.version_id)));
      deleted += chunk.length;
    }
    if (!listed.next_key_marker) return { deleted, complete: true };
    keyMarker = listed.next_key_marker;
    versionIdMarker = listed.next_version_id_marker ?? undefined;
  }
  return { deleted, complete: false };
}
