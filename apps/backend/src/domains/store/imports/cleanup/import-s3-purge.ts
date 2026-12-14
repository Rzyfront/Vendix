import type { S3Service } from '@common/services/s3.service';

import { IMPORT_S3_PURGE_MAX_PAGES } from './import-cleanup.constants';

/** What the purge needs from `S3Service` (u1-03 added both methods). */
export type S3VersionPurger = Pick<S3Service, 'listObjectVersions' | 'deleteFile'>;

export interface S3PurgeResult {
  /** Versions and delete markers removed. */
  deleted: number;
  /** `false` when the listing still had pages left (the next call continues). */
  complete: boolean;
}

/**
 * Deletes EVERY version and delete marker under `prefix` (or of the exact key
 * `prefix` with `exactKey`), each one with its `VersionId` (§11.3 point 3):
 * on a versioned bucket a plain `DeleteObject` only adds a marker and the
 * bytes stay. On an unversioned bucket each object comes once with version
 * `'null'`, which S3 accepts as the null version. Throws on the first S3
 * error (the caller records the failed attempt); deleting what is already
 * gone is a no-op, so a retry after a partial run is safe.
 */
export async function purgeS3Versions(
  s3: S3VersionPurger,
  prefix: string,
  opts: { exactKey?: boolean; maxPages?: number } = {},
): Promise<S3PurgeResult> {
  const maxPages = opts.maxPages ?? IMPORT_S3_PURGE_MAX_PAGES;
  let deleted = 0;
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const listed = await s3.listObjectVersions(prefix, { keyMarker, versionIdMarker });
    for (const v of listed.versions) {
      if (opts.exactKey && v.key !== prefix) continue;
      await s3.deleteFile(v.key, v.version_id);
      deleted++;
    }
    if (!listed.next_key_marker) return { deleted, complete: true };
    keyMarker = listed.next_key_marker;
    versionIdMarker = listed.next_version_id_marker ?? undefined;
  }
  return { deleted, complete: false };
}
