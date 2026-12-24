import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type Redis from 'ioredis';

import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { S3Service, isS3NotFoundError } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { importSourceArchiveKey, ownsImportArchiveKey, purgeImportArchiveKey } from '../cleanup/import-archive-key';
import {
  ImportSourceArchiveReleaseService,
  importRunKeepsNoArchive,
} from '../cleanup/import-source-archive-release.service';
import { updateImportSourcesKeepingClock } from '../cleanup/import-source-clock';
import { importScopedQueryRaw, importScopedSql, importScopedTx } from '../common/import-tenant-sql';

/** Files copied at once: a run holds up to 10, of up to 50 MB each. */
const COPY_CONCURRENCY = 3;

/** One confirmation of a run copies at a time (a double click waits outside). */
const LOCK_TTL_SECONDS = 10 * 60;
const RELEASE_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/** §14 «Archivo no guardado». */
export const IMPORT_ARCHIVE_FAILED_TEXT = 'No pudimos guardar tu archivo, así que no cargamos nada. Intenta de nuevo.';
const FILE_GONE_TEXT = 'El archivo de esta importación ya no está disponible. Súbelo de nuevo; no cargamos nada.';
const COPYING_TEXT = 'Ya estamos guardando tu archivo para cargarlo. Espera un momento.';

/** What the person must know about the original of a run they just confirmed. */
export interface ImportArchiveNotice {
  code: 'original_deleted' | 'original_unavailable';
  message: string;
}

const NOTICES: Readonly<Record<ImportArchiveNotice['code'], string>> = {
  original_deleted: 'El archivo original ya se eliminó. Puedes cargar estas filas, pero no quedará copia.',
  original_unavailable: 'La importación de origen no guardó su archivo original. Puedes cargar estas filas, pero no quedará copia.',
};

/** The run being confirmed (`ready`). */
export interface ImportArchiveRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  split_group_id: string | null;
  parent_run_id?: number | null;
}

interface ArchiveSource {
  id: number;
  s3_key: string | null;
  sha256: string;
  size_bytes: bigint | number;
  storage_status: string;
  delete_reason: string | null;
  archive_key: string | null;
  archive_version_id: string | null;
  archived_at: Date | null;
  archive_deleted_at: Date | null;
}

const SOURCE_SELECT = {
  id: true,
  s3_key: true,
  sha256: true,
  size_bytes: true,
  storage_status: true,
  delete_reason: true,
  archive_key: true,
  archive_version_id: true,
  archived_at: true,
  archive_deleted_at: true,
} as const;

/** The working copy in `imports/` is not there any more: only a new upload helps. */
class ImportWorkingCopyGoneError extends Error {}

/**
 * The original of an import, kept (D21, §18.2, u6-01).
 *
 * `secure` runs while the run is still `ready`, before «Importar» moves it to
 * `queued`: every file is copied to
 * `imports-archive/<org>/<store>/<public_id>/<source_id>` (AES256) and the
 * stored bytes are read back (size and sha256) before the row says so. If
 * any of it fails nothing is loaded, the run stays `ready` and the platform
 * alert leaves at the first failure. The key is always the same for a source,
 * so a retry reuses the copy it finds.
 */
@Injectable()
export class ImportSourceArchiveService {
  private readonly logger = new Logger(ImportSourceArchiveService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    @Inject(REDIS_CLIENT) private readonly redis: Pick<Redis, 'set' | 'eval'>,
    private readonly release: ImportSourceArchiveReleaseService,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  /**
   * Leaves every file of the run kept and verified, or throws. Answers what
   * the person must know when a retry has no original to keep any more.
   */
  async secure(run: ImportArchiveRun): Promise<ImportArchiveNotice[]> {
    const lockKey = `import:archive:${run.split_group_id ?? run.public_id}`;
    const token = randomUUID();
    let locked = false;
    try {
      locked = (await this.redis.set(lockKey, token, 'EX', LOCK_TTL_SECONDS, 'NX')) === 'OK';
      if (!locked) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, COPYING_TEXT);
      return await this.secureSources(run);
    } catch (error) {
      throw await this.refusal(run, error);
    } finally {
      if (locked) {
        await this.redis.eval(RELEASE_LOCK, 1, lockKey, token).catch((error: unknown) => {
          this.logger.warn(`Lock ${lockKey} not released (it expires): ${(error as Error)?.message}`);
        });
      }
    }
  }

  /**
   * «Importar» lost the race after the copy. A run that only changed (an
   * edit, another click) reuses the copy; one that ended meanwhile (discarded
   * in another tab) keeps none.
   */
  async discardIfEnded(run: Pick<ImportArchiveRun, 'id' | 'store_id'>): Promise<void> {
    try {
      await this.release.releaseRun(run.id, run.store_id);
    } catch (error) {
      this.logger.warn(`Copies of import run ${run.id} not released (the sweep retries): ${(error as Error)?.message}`);
    }
  }

  // ─── Copy ───────────────────────────────────────────────────────────────

  private async secureSources(run: ImportArchiveRun): Promise<ImportArchiveNotice[]> {
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, store_id: run.store_id },
      select: SOURCE_SELECT,
      orderBy: { id: 'asc' },
    })) as ArchiveSource[];
    const codes = new Set<ImportArchiveNotice['code']>();
    for (let i = 0; i < sources.length; i += COPY_CONCURRENCY) {
      const batch = await Promise.allSettled(
        sources.slice(i, i + COPY_CONCURRENCY).map((source) => this.secureSource(run, source)),
      );
      // Every copy of the batch settles before the lock goes.
      for (const result of batch) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value) codes.add(result.value);
      }
    }
    return [...codes].map((code) => ({ code, message: NOTICES[code] }));
  }

  private async secureSource(run: ImportArchiveRun, source: ArchiveSource): Promise<ImportArchiveNotice['code'] | null> {
    // The owner already deleted it from the import it came from.
    if (source.archive_deleted_at) return 'original_deleted';
    // The parent's copy (§13.5): nothing is copied, it only has to be there.
    if (source.archive_key && !run.split_group_id && !ownsImportArchiveKey(run, source.archive_key)) {
      const head = await this.s3.headObjectMeta(source.archive_key);
      if (!head || head.contentLength !== Number(source.size_bytes)) {
        throw new Error(`inherited copy ${source.archive_key} of source ${source.id} is missing`);
      }
      return null;
    }
    if (source.archive_key && source.archived_at && (await this.isKept(source))) return null;
    if (!source.s3_key) {
      // Retry of an import confirmed before originals were kept.
      if (run.parent_run_id != null && source.delete_reason === null) return 'original_unavailable';
      throw new ImportWorkingCopyGoneError(`source ${source.id} has no file left in imports/`);
    }
    // An upload the browser never finished: nothing arrived, nothing was read.
    if (source.storage_status === 'pending_upload' && !(await this.s3.headObjectMeta(source.s3_key))) return null;
    await this.copy(run, source, source.s3_key);
    return null;
  }

  /** The verified copy of an earlier attempt, untouched since then. */
  private async isKept(source: ArchiveSource): Promise<boolean> {
    const head = await this.s3.headObjectMeta(source.archive_key as string);
    return (
      !!head &&
      head.serverSideEncryption === 'AES256' &&
      head.contentLength === Number(source.size_bytes) &&
      head.versionId === source.archive_version_id
    );
  }

  private async copy(run: ImportArchiveRun, source: ArchiveSource, workingKey: string): Promise<void> {
    // The intention first: whatever is written from here on has a row that
    // names it, so a crash never leaves an object nobody can find.
    const key = await this.claimKey(run, source);
    let version = await this.verified(source, key);
    if (version === undefined) {
      try {
        await this.s3.copyObjectEncrypted(workingKey, key);
      } catch (error) {
        if (isS3NotFoundError(error)) {
          throw new ImportWorkingCopyGoneError(`object ${workingKey} of source ${source.id} is not in S3`);
        }
        throw error;
      }
      version = await this.verified(source, key);
      if (version === undefined) throw new Error(`copy ${key} does not match source ${source.id} (size, sha256 or AES256)`);
    }
    const kept = await updateImportSourcesKeepingClock(
      this.prisma,
      { id: source.id, run_id: run.id, store_id: run.store_id, archive_key: key },
      { archive_version_id: version, archived_at: new Date() },
    );
    if (kept === 0) {
      // Discarded meanwhile: its release already went by.
      await purgeImportArchiveKey(this.s3, run, key);
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
  }

  /**
   * Reads the object back. `undefined` = not there or not this file;
   * otherwise its version (`null` on a bucket without versions).
   */
  private async verified(source: ArchiveSource, key: string): Promise<string | null | undefined> {
    const head = await this.s3.headObjectMeta(key);
    const size = Number(source.size_bytes);
    if (!head || head.serverSideEncryption !== 'AES256' || head.contentLength !== size) return undefined;
    const read = await this.s3.hashObject(key, head.versionId ?? undefined);
    return read.sha256 === source.sha256.toLowerCase() && read.size === size ? head.versionId : undefined;
  }

  /**
   * Writes the key of the copy to come. The parts of «Dividir» share one: under
   * the lock of the group's runs, a sibling's key for the same file wins
   * unless that sibling ended without loading (its copy is going away).
   */
  private async claimKey(run: ImportArchiveRun, source: ArchiveSource): Promise<string> {
    const claim = async (db: Pick<Prisma.TransactionClient, 'import_sources'>, key: string): Promise<string> => {
      const claimed = await updateImportSourcesKeepingClock(
        db,
        { id: source.id, run_id: run.id, store_id: run.store_id, archive_deleted_at: null },
        { archive_key: key, archive_version_id: null, archived_at: null },
      );
      if (claimed === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      return key;
    };
    const own = importSourceArchiveKey(run, source.id);
    const group = run.split_group_id;
    if (!group) return claim(this.prisma, own);
    return importScopedTx(this.prisma, { store_id: run.store_id }, async (tx, tenant) => {
      await importScopedQueryRaw(
        tx,
        importScopedSql`SELECT "id" FROM "import_runs"
          WHERE "split_group_id" = ${group}::uuid AND ${tenant} ORDER BY "id" FOR UPDATE`,
      );
      const siblings = (
        await tx.import_runs.findMany({
          where: { split_group_id: group, store_id: run.store_id },
          select: { id: true, status: true, failure_code: true },
        })
      ).filter((r) => !importRunKeepsNoArchive(r));
      const shared = await tx.import_sources.findFirst({
        where: {
          store_id: run.store_id,
          run_id: { in: siblings.map((r) => r.id) },
          sha256: source.sha256,
          archive_key: { not: null },
          archive_deleted_at: null,
        },
        select: { archive_key: true },
        orderBy: { id: 'asc' },
      });
      return claim(tx, shared?.archive_key ?? own);
    });
  }

  // ─── Failures ───────────────────────────────────────────────────────────

  /** What the person gets; anything but a conflict also alerts, at the first failure. */
  private async refusal(run: ImportArchiveRun, error: unknown): Promise<VendixHttpException> {
    if (error instanceof VendixHttpException) {
      await this.discardIfEnded(run);
      return error;
    }
    const current = await this.prisma.import_runs
      .findFirst({ where: { id: run.id, store_id: run.store_id }, select: { status: true } })
      .catch(() => null);
    if (current && current.status !== 'ready') {
      // Discarded while it copied (its working copy went away): not a failure.
      await this.discardIfEnded(run);
      return new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    const message = (error as Error)?.message ?? String(error);
    this.logger.error(`Import run ${run.public_id} not confirmed, its files could not be kept: ${message}`);
    this.alerts?.capture({
      source: 'http',
      process: 'POST /store/imports/:public_id/confirm · copia del archivo original',
      errorType: 'IMPORT_SOURCE_ARCHIVE_FAILED',
      severity: 'critical',
      title: 'El importador no pudo guardar el archivo original y no cargó la importación',
      message: message.slice(0, 500),
      details: { run_id: run.id },
      storeId: run.store_id,
      organizationId: run.organization_id,
      groupKey: 'import-source-archive-failed',
      context: {
        module: 'Importador',
        action: 'guardar el archivo original al confirmar la importación (D21)',
        origin: 'http:importador/confirm',
      },
    });
    return error instanceof ImportWorkingCopyGoneError
      ? new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, FILE_GONE_TEXT, { reason: 'original_gone' })
      : new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, IMPORT_ARCHIVE_FAILED_TEXT);
  }
}
