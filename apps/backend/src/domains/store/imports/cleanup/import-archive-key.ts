import type { S3PurgeResult, S3VersionPurger } from './import-s3-purge';
import { purgeS3Versions } from './import-s3-purge';

/**
 * Prefix of the kept originals (D21, §18.2). Apart from `imports/`, whose
 * 4-day lifecycle rule must never reach them (RUNBOOK §8).
 */
export const IMPORTS_ARCHIVE_S3_PREFIX = 'imports-archive/';

interface ArchiveRun {
  organization_id: number;
  store_id: number;
  public_id: string;
}

/** `imports-archive/<org>/<store>/`: everything a store keeps. */
export function importStoreArchivePrefix(organizationId: number, storeId: number): string {
  return `${IMPORTS_ARCHIVE_S3_PREFIX}${organizationId}/${storeId}/`;
}

/** `imports-archive/<org>/<store>/<public_id>/`: the copies a run made. */
export function importRunArchivePrefix(run: ArchiveRun): string {
  return `${importStoreArchivePrefix(run.organization_id, run.store_id)}${run.public_id.toLowerCase()}/`;
}

/** Idempotent key of a source's copy: the same source always lands here. */
export function importSourceArchiveKey(run: ArchiveRun, sourceId: number): string {
  return `${importRunArchivePrefix(run)}${sourceId}`;
}

/**
 * Whether `run` made the copy at `key`. A «Reintentar filas con error» child
 * holds its parent's key: it never owns it, so it never deletes it.
 */
export function ownsImportArchiveKey(run: ArchiveRun, key: string): boolean {
  return key.startsWith(importRunArchivePrefix(run));
}

/**
 * Deletes every version of ONE archived object. S3 lists by prefix and the
 * keys end in the source id, so `…/12` also lists `…/123`: only the exact key
 * goes. A key outside the store's prefix is refused.
 */
export async function purgeImportArchiveKey(
  s3: S3VersionPurger,
  owner: { organization_id: number; store_id: number },
  key: string,
): Promise<S3PurgeResult> {
  if (!key.startsWith(importStoreArchivePrefix(owner.organization_id, owner.store_id))) {
    throw new Error(`archive key outside the store's prefix: ${key}`);
  }
  return purgeS3Versions(s3, key, { exactKey: true });
}
