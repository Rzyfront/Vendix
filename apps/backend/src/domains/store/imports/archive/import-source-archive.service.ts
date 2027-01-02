import { createHash, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type Redis from 'ioredis';

import { AuditService } from '@common/audit/audit.service';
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
import { importSourceDisposalReason } from '../cleanup/import-source-disposal.service';
import { importScopedQueryRaw, importScopedSql, importScopedTx } from '../common/import-tenant-sql';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import type { StagingRunRecord } from '../staging/staging.types';
import { importArchivePayrollPermissions, type ImportArchiveTable, type ImportArchiveTargetCard } from './import-archive-payroll';
import { ImportReadRowsGoneError, ImportRowsArchive, NOTHING_BY_HAND, type HandWrittenRows, type ImportReadRow } from './import-rows-archive';

/** Files copied at once: a run holds up to 10, of up to 50 MB each. */
const COPY_CONCURRENCY = 3;

/** One confirmation of a run copies at a time (a double click waits outside). */
const LOCK_TTL_SECONDS = 10 * 60;
const RELEASE_LOCK = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/** §14 «Archivo no guardado». */
export const IMPORT_ARCHIVE_FAILED_TEXT = 'No pudimos guardar tu archivo, así que no cargamos nada. Intenta de nuevo.';
const FILE_GONE_TEXT = 'El archivo de esta importación ya no está disponible. Súbelo de nuevo; no cargamos nada.';
/** The copy of the parent of a retry was lost: trying again changes nothing. */
export const IMPORT_INHERITED_COPY_GONE_TEXT =
  'La copia del archivo original de la importación de origen ya no está, así que no cargamos nada. ' +
  'Pide al dueño de la tienda que entre a la importación de origen y elimine su archivo original; después podrás cargar estas filas, sin copia.';
/** One alert per import and lost copy, however many times it is tried. */
const GONE_ALERT_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Said when another «Importar» of the group is still copying, or was cut short and its lock has not ended. */
export const IMPORT_ORIGINAL_COPYING = 'copying';
const COPYING_TEXT = 'Ya estamos guardando tu archivo para cargarlo. Espera un momento.';

const DELETED_TEXT = 'El archivo original ya se eliminó.';
const NOT_KEPT_TEXT = 'Esta importación no tiene un archivo original guardado.';
const LOST_TEXT = 'No encontramos el archivo original. Ya avisamos a soporte.';
const DOWNLOAD_FAILED_TEXT = 'No pudimos leer el archivo original. Intenta de nuevo en un momento.';
const DELETE_FAILED_TEXT = 'No pudimos eliminar el archivo original. Intenta de nuevo en un momento.';
const STILL_LOADING_TEXT = 'La importación todavía no termina. Cuando termine puedes eliminar su archivo original.';

/** What the person types to delete an original (§14 «Eliminar original»). */
export const IMPORT_ORIGINAL_DELETE_WORD = 'ELIMINAR';

/** `audit_logs.resource` and actions (§9.3). */
const AUDIT_RESOURCE = 'import_run';
export const IMPORT_ORIGINAL_AUDIT_ACTIONS = {
  downloaded: 'import.original_downloaded',
  deleted: 'import.original_deleted',
} as const;

/** What the person must know about the original of a run they just confirmed. */
export interface ImportArchiveNotice {
  code: 'original_deleted' | 'original_unavailable' | 'upload_incomplete';
  message: string;
}

const NOTICES: Readonly<Record<ImportArchiveNotice['code'], string>> = {
  original_deleted: 'El archivo original ya se eliminó. Puedes cargar estas filas, pero no quedará copia.',
  original_unavailable: 'La importación de origen no guardó su archivo original. Puedes cargar estas filas, pero no quedará copia.',
  upload_incomplete: 'Un archivo no terminó de subir: no se guardó ni se cargó. Si lo necesitas, súbelo en otra importación.',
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
  /** The rows as read, next to the original (u6-23). */
  archive_rows_key: string | null;
  file_name: string;
}

/** A file of the run being confirmed, with what was read of it. */
type SecuredSource = ArchiveSource & { ai_batches: unknown };

/** A source whose original is kept right now. */
type KeptSource = ArchiveSource & { archive_key: string };

/** What the payroll rule needs of a file: also of one that is not kept yet. */
type PayrollSource = Pick<ArchiveSource, 'id' | 'sha256' | 'archive_key'>;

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
  archive_rows_key: true,
  file_name: true,
} as const;

/** The working copy in `imports/` is not there any more: only a new upload helps. */
class ImportWorkingCopyGoneError extends Error {}

/** S3 answered that the copy this retry holds from its parent is not there (or is another file). */
class ImportInheritedCopyGoneError extends Error {}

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
 *
 * What cannot be read again for free (a scanned PDF, a photo, a pasted text, a
 * table written by hand) also keeps its rows as they were read, in the same
 * step and under the same rules (`ImportRowsArchive`, u6-23).
 *
 * `download` and `remove` work on that copy, from the import that made it or
 * from any retry that holds the same key.
 */
@Injectable()
export class ImportSourceArchiveService {
  private readonly logger = new Logger(ImportSourceArchiveService.name);
  private readonly rowsArchive: ImportRowsArchive;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    @Inject(REDIS_CLIENT) private readonly redis: Pick<Redis, 'set' | 'eval'>,
    private readonly release: ImportSourceArchiveReleaseService,
    private readonly access: ImportRunAccessService,
    private readonly audit: AuditService,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {
    this.rowsArchive = new ImportRowsArchive(prisma, s3);
  }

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
      if (!locked) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, COPYING_TEXT, { reason: IMPORT_ORIGINAL_COPYING });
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

  /**
   * The kept original, byte by byte as it was uploaded. A file with employees
   * or payroll also asks for the read permission of that module, whichever
   * import of the file its tables were read for.
   */
  async download(publicId: string, sourceId: string): Promise<{ file_name: string; body: Readable; size: number }> {
    const run = await this.access.visible(publicId);
    const source = await this.keptSource(run, sourceId);
    await this.assertPayroll(run, source);
    const file = await this.keptStream(run, source);
    try {
      await this.record(run, source, IMPORT_ORIGINAL_AUDIT_ACTIONS.downloaded);
    } catch (error) {
      file.body.destroy();
      throw error;
    }
    return { file_name: source.file_name, ...file };
  }

  /**
   * The kept original for a step of the server that never shows it nor hands
   * it to the person («Registrar» of a received XML): not a download, so it is
   * not audited as one, and what other files of the same ZIP hold asks for
   * nothing. Whoever calls it checks the permission of its own step.
   */
  async readForServer(publicId: string, sourceId: string): Promise<Buffer> {
    const run = await this.access.visible(publicId);
    return this.keptBody(run, await this.keptSource(run, sourceId));
  }

  /**
   * The rows of a file as they were read, with the number of their result: also
   * once the staging is gone, and without asking the AI anything. The same
   * permissions as its original. Empty in a file with columns: its original
   * says it.
   */
  async rows(publicId: string, sourceId: string): Promise<ImportReadRow[]> {
    const run = await this.access.visible(publicId);
    const source = await this.keptSource(run, sourceId);
    await this.assertPayroll(run, source);
    const key = source.archive_rows_key;
    if (!key) return [];
    return this.readable(run, () => this.rowsArchive.read(key));
  }

  /**
   * «Eliminar archivo original»: every version of the copy, for good, and
   * every source of the store that points at it (the import and its retries).
   * What was loaded does not change.
   */
  async remove(publicId: string, sourceId: string, typedConfirmation: unknown): Promise<{ source_id: number; deleted_at: string }> {
    const run = await this.access.visible(publicId);
    const source = await this.keptSource(run, sourceId);
    if (typeof typedConfirmation !== 'string' || typedConfirmation.trim().toUpperCase() !== IMPORT_ORIGINAL_DELETE_WORD) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `Escribe ${IMPORT_ORIGINAL_DELETE_WORD} para confirmar.`,
      );
    }
    if (await this.stillLoading(run, source)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, STILL_LOADING_TEXT);
    }
    const { deleted_at, sources } = await this.purge(run, source);
    await this.record(run, source, IMPORT_ORIGINAL_AUDIT_ACTIONS.deleted, { sources });
    return { source_id: source.id, deleted_at };
  }

  /**
   * What the deletion of the data of a person (u6-14) may do with the original
   * their rows came from: an original is never edited. `waiting`: some import
   * that holds it has not kept all of its rows yet (`archive_status`), so
   * deleting it would lose the ones of everybody else.
   */
  async erasable(run: StagingRunRecord, sourceId: number): Promise<'none' | 'waiting' | 'ready'> {
    const source = await this.keptSource(run, String(sourceId)).catch((error: unknown) => {
      if (error instanceof VendixHttpException && error.getStatus() === 404) return null;
      throw error;
    });
    if (!source) return 'none';
    if (await this.stillLoading(run, source)) return 'waiting';
    const holders = await this.holdersOf(run, source);
    const runs = (await this.prisma.import_runs.findMany({
      where: { store_id: run.store_id, id: { in: holders.map((h) => h.run_id) } },
      select: { id: true, status: true, failure_code: true, archive_status: true },
    })) as { id: number; status: string; failure_code: string | null; archive_status: string | null }[];
    // A retry that did not load yet, or was discarded, has no rows of its own to keep.
    const loaded = runs.filter((r) => r.id === run.id || importSourceDisposalReason(r) === 'load_finished');
    return loaded.every((r) => r.archive_status === 'complete') ? 'ready' : 'waiting';
  }

  /** Deletes that original: only when {@link erasable} says `ready`. Its trace never says its name, which may be the one of the person. */
  async erase(run: StagingRunRecord, sourceId: number): Promise<void> {
    const source = await this.keptSource(run, String(sourceId));
    const { sources } = await this.purge(run, source);
    await this.record(run, source, IMPORT_ORIGINAL_AUDIT_ACTIONS.deleted, { sources, files: [{ sha256: source.sha256 }], reason: 'person_erased' });
  }

  /** Every version of the copy and of its rows as read; then every source that points at it says so. */
  private async purge(run: StagingRunRecord, source: KeptSource): Promise<{ deleted_at: string; sources: number }> {
    try {
      // The rows first: while one of them is left, nothing says it was deleted.
      for (const key of [...(await this.rowsKeysOf(run, source)), source.archive_key]) {
        const { complete } = await purgeImportArchiveKey(this.s3, run, key);
        if (!complete) throw new Error(`versions of ${key} left`);
      }
    } catch (error) {
      // Nothing is marked: the same action finishes the job later.
      this.alertCopy(run, 'IMPORT_SOURCE_ARCHIVE_DELETE_FAILED', 'El importador no pudo eliminar un archivo original', error);
      throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, DELETE_FAILED_TEXT);
    }
    const now = new Date();
    const userId = this.access.context().user_id;
    const marked = await importScopedTx(this.prisma, { store_id: run.store_id }, async (tx, tenant) => {
      // A retry being created reads its parent's row under a shared lock:
      // either it sees the mark or it is here to be marked.
      await importScopedQueryRaw(
        tx,
        importScopedSql`SELECT "id" FROM "import_sources"
          WHERE "archive_key" = ${source.archive_key} AND ${tenant} ORDER BY "id" FOR UPDATE`,
      );
      return updateImportSourcesKeepingClock(
        tx,
        { store_id: run.store_id, archive_key: source.archive_key, archive_deleted_at: null },
        { archive_deleted_at: now, archive_deleted_by: userId },
      );
    });
    return { deleted_at: now.toISOString(), sources: marked };
  }

  // ─── Reading and deleting ───────────────────────────────────────────────

  /**
   * The payroll rule of the download, for whoever shows part of a file (the
   * page viewer): with employees or payroll in it, or without knowing what it
   * holds, seeing one page asks for the same as taking it whole.
   */
  async assertMayShow(run: StagingRunRecord, sourceId: number): Promise<void> {
    const source = (await this.prisma.import_sources.findFirst({
      where: { id: sourceId, run_id: run.id, store_id: run.store_id },
      select: { id: true, sha256: true, archive_key: true },
    })) as PayrollSource | null;
    if (!source) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
    await this.assertPayroll(run, source, 'verlo');
  }

  /** The copies of the rows of that original: each part of «Dividir» has its own. */
  private async rowsKeysOf(run: StagingRunRecord, source: KeptSource): Promise<string[]> {
    const holders = (await this.prisma.import_sources.findMany({
      where: { store_id: run.store_id, archive_key: source.archive_key, archive_rows_key: { not: null } },
      select: { archive_rows_key: true },
    })) as { archive_rows_key: string | null }[];
    return [...new Set(holders.flatMap((h) => h.archive_rows_key ?? []))];
  }

  /**
   * The copy in chunks, for whoever downloads it: an original may be of
   * 500 MB and never fits whole in the API. It is read twice, so that a copy
   * that is not the file says so before the first byte leaves.
   */
  private keptStream(run: StagingRunRecord, source: KeptSource): Promise<{ body: Readable; size: number }> {
    return this.readable(run, async () => {
      const kept = await this.s3.hashObject(source.archive_key);
      if (kept.sha256 !== source.sha256.toLowerCase()) {
        throw new Error(`kept copy ${source.archive_key} does not match its sha256`);
      }
      const { body } = await this.s3.downloadStream(source.archive_key);
      return { body, size: kept.size };
    });
  }

  /** Whole in memory: only for the steps of the server that read a file of the analysis. */
  private keptBody(run: StagingRunRecord, source: KeptSource): Promise<Buffer> {
    return this.readable(run, async () => {
      const body = await this.s3.downloadFile(source.archive_key);
      if (createHash('sha256').update(body).digest('hex') !== source.sha256.toLowerCase()) {
        throw new Error(`kept copy ${source.archive_key} does not match its sha256`);
      }
      return body;
    });
  }

  private async readable<T>(run: StagingRunRecord, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      const lost = isS3NotFoundError(error);
      this.alertCopy(run, 'IMPORT_SOURCE_ARCHIVE_UNREADABLE', 'El importador no pudo leer un archivo original guardado', error);
      throw lost
        ? new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, LOST_TEXT)
        : new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, DOWNLOAD_FAILED_TEXT);
    }
  }

  private async keptSource(run: StagingRunRecord, sourceId: string): Promise<KeptSource> {
    const id = /^\d{1,10}$/.test(sourceId) ? Number(sourceId) : 0;
    const source =
      id > 0 && id <= 2_147_483_647
        ? ((await this.prisma.import_sources.findFirst({
            where: { id, run_id: run.id, store_id: run.store_id },
            select: SOURCE_SELECT,
          })) as ArchiveSource | null)
        : null;
    if (!source) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
    if (source.archive_deleted_at) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, DELETED_TEXT);
    if (!source.archive_key || !source.archived_at) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, NOT_KEPT_TEXT);
    }
    return source as KeptSource;
  }

  /**
   * Every file row that is this original: the ones that point at the copy,
   * and the same file in every part of a «Dividir», loaded, waiting or
   * discarded. A part that was never confirmed has no copy of its own, but
   * its tables also say what the file holds (u2-10).
   */
  private async holdersOf(run: StagingRunRecord, source: PayrollSource): Promise<{ id: number; run_id: number }[]> {
    const kept = source.archive_key
      ? await this.prisma.import_sources.findMany({
          where: { store_id: run.store_id, archive_key: source.archive_key },
          select: { id: true, run_id: true },
        })
      : // Not kept yet (in review): only this import holds it.
        [{ id: source.id, run_id: run.id }];
    const runs = await this.prisma.import_runs.findMany({
      where: { store_id: run.store_id, id: { in: kept.map((s) => s.run_id) } },
      select: { split_group_id: true },
    });
    const groups = [...new Set(runs.flatMap((r) => r.split_group_id ?? []))];
    if (!groups.length) return kept;
    const group = await this.prisma.import_runs.findMany({
      where: { store_id: run.store_id, split_group_id: { in: groups } },
      select: { id: true },
    });
    const parts = await this.prisma.import_sources.findMany({
      where: { store_id: run.store_id, sha256: source.sha256, run_id: { in: group.map((r) => r.id) } },
      select: { id: true, run_id: true },
    });
    return [...new Map([...kept, ...parts].map((s) => [s.id, s])).values()];
  }

  private async assertPayroll(run: StagingRunRecord, source: PayrollSource, action: 'descargarlo' | 'verlo' = 'descargarlo'): Promise<void> {
    const ctx = this.access.context();
    if (ctx.is_super_admin) return;
    const holders = await this.holdersOf(run, source);
    const tables = (await this.prisma.import_tables.findMany({
      where: { store_id: run.store_id, source_id: { in: holders.map((h) => h.id) } },
      select: { id: true, source_id: true, target_key: true, deferred_kind: true, unsupported_kind: true, is_payroll: true, column_map: true, is_manual: true, decided_by: true },
    })) as (ImportArchiveTable & { id: bigint; source_id: number; is_manual: boolean })[];
    // Every card, obsolete too: a new analysis replaces them and never deletes them.
    const cards = (await this.prisma.import_decisions.findMany({
      where: { store_id: run.store_id, kind: 'target', table_id: { in: tables.map((t) => t.id) } },
      select: { suggested: true, chosen: true },
    })) as ImportArchiveTargetCard[];
    const granted = ctx.permissions ?? [];
    // Kept without reading a table (an unreadable file saved with others): what it holds is unknown.
    // A table the person wrote by hand says nothing about the file. Every holder is the SAME file, so
    // one that read it answers for all: a retry of only that table asks for nothing more (u6-23).
    const unread = !tables.some((table) => !table.is_manual);
    const missing = importArchivePayrollPermissions(tables, cards, { unread }).filter((permission) => !granted.includes(permission));
    if (missing.length === 0) return;
    throw new VendixHttpException(
      ErrorCodes.SYS_FORBIDDEN_001,
      unread
        ? `No leímos las tablas de este archivo y puede traer datos de empleados o de nómina. Para ${action} necesitas permiso para ver Nómina.`
        : `Este archivo tiene datos de empleados o de nómina. Para ${action} necesitas permiso para ver Nómina.`,
      { missing_permissions: missing.map((permission) => ({ permission })) },
    );
  }

  /** Whether the import that made the copy (or a part of its «Dividir») has not ended. */
  private async stillLoading(run: StagingRunRecord, source: KeptSource): Promise<boolean> {
    const key = source.archive_key;
    const holders = await this.holdersOf(run, source);
    const runs = (await this.prisma.import_runs.findMany({
      where: { store_id: run.store_id, id: { in: holders.map((h) => h.run_id) } },
      select: { id: true, public_id: true, store_id: true, organization_id: true, status: true, failure_code: true, split_group_id: true },
    })) as (ImportArchiveRun & { status: string; failure_code: string | null })[];
    // A retry that has not loaded yet does not block: it loads with a notice.
    return runs.some(
      (r) => (ownsImportArchiveKey(r, key) || r.split_group_id !== null) && importSourceDisposalReason(r) === null,
    );
  }

  private async record(
    run: StagingRunRecord,
    source: KeptSource,
    action: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await this.audit.log({
      userId: this.access.context().user_id,
      storeId: run.store_id,
      organizationId: run.organization_id,
      action,
      resource: AUDIT_RESOURCE,
      resourceId: run.id,
      metadata: {
        public_id: run.public_id,
        origin: run.origin,
        source_id: source.id,
        files: [{ file_name: source.file_name, sha256: source.sha256 }],
        ...extra,
      },
    });
  }

  private alertCopy(run: StagingRunRecord, errorType: string, title: string, error: unknown): void {
    const message = (error as Error)?.message ?? String(error);
    this.logger.error(`Import run ${run.public_id}: ${title}: ${message}`);
    this.alerts?.capture({
      source: 'http',
      process: '/store/imports/:public_id/sources/:source_id/original',
      errorType,
      severity: 'critical',
      title,
      message: message.slice(0, 500),
      details: { run_id: run.id },
      storeId: run.store_id,
      organizationId: run.organization_id,
      groupKey: errorType.toLowerCase().replace(/_/g, '-'),
      context: { module: 'Importador', action: 'archivo original de una importación (D21)', origin: 'http:importador/original' },
    });
  }

  // ─── Copy ───────────────────────────────────────────────────────────────

  private async secureSources(run: ImportArchiveRun): Promise<ImportArchiveNotice[]> {
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, store_id: run.store_id },
      select: { ...SOURCE_SELECT, ai_batches: true },
      orderBy: { id: 'asc' },
    })) as SecuredSource[];
    await this.rowsArchive.assertReadKept(run, sources);
    const handWritten = await this.rowsArchive.handWritten(run);
    const codes = new Set<ImportArchiveNotice['code']>();
    for (let i = 0; i < sources.length; i += COPY_CONCURRENCY) {
      const batch = await Promise.allSettled(
        sources.slice(i, i + COPY_CONCURRENCY).map((source) => this.secureSource(run, source, handWritten.get(source.id) ?? NOTHING_BY_HAND)),
      );
      // Every copy of the batch settles before the lock goes.
      for (const result of batch) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value) codes.add(result.value);
      }
    }
    return [...codes].map((code) => ({ code, message: NOTICES[code] }));
  }

  private async secureSource(
    run: ImportArchiveRun,
    source: SecuredSource,
    byHand: HandWrittenRows,
  ): Promise<ImportArchiveNotice['code'] | null> {
    // The owner already deleted it from the import it came from.
    if (source.archive_deleted_at) return 'original_deleted';
    // An upload that never arrived or never passed its check (u6-21a): the
    // analysis read nothing of it, whatever is in S3 now. Copying it could only
    // fail, or keep a file whose payroll nobody looked for.
    if (source.storage_status === 'pending_upload') return 'upload_incomplete';
    // The parent's copy (§13.5): nothing is copied, it only has to be there.
    if (source.archive_key && !run.split_group_id && !ownsImportArchiveKey(run, source.archive_key)) {
      const head = await this.s3.headObjectMeta(source.archive_key);
      if (!head || head.contentLength !== Number(source.size_bytes)) {
        throw new ImportInheritedCopyGoneError(`inherited copy ${source.archive_key} of source ${source.id} is missing`);
      }
      const inherited = await this.rowsArchive.inheritedKey(run, source);
      if (!inherited) {
        await this.rowsArchive.secure(run, source, byHand.rows);
        return null;
      }
      if (!(await this.rowsArchive.isThere(inherited))) {
        throw new ImportInheritedCopyGoneError(`inherited rows ${inherited} of source ${source.id} are missing`);
      }
      await this.rowsArchive.secureRetry(run, source, inherited, byHand);
      return null;
    }
    if (source.archive_key && source.archived_at && (await this.isKept(source))) {
      await this.rowsArchive.secure(run, source, byHand.rows);
      return null;
    }
    if (!source.s3_key) {
      // Retry of an import confirmed before originals were kept.
      if (run.parent_run_id != null && source.delete_reason === null) return 'original_unavailable';
      throw new ImportWorkingCopyGoneError(`source ${source.id} has no file left in imports/`);
    }
    await this.copy(run, source, source.s3_key);
    await this.rowsArchive.secure(run, source, byHand.rows);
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
    const inherited = error instanceof ImportInheritedCopyGoneError;
    if (!inherited || (await this.firstGoneAlert(run))) this.alertNotKept(run, message);
    if (inherited) {
      return new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, IMPORT_INHERITED_COPY_GONE_TEXT, {
        reason: 'inherited_original_gone',
      });
    }
    return error instanceof ImportWorkingCopyGoneError || error instanceof ImportReadRowsGoneError
      ? new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, FILE_GONE_TEXT, { reason: 'original_gone' })
      : new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, IMPORT_ARCHIVE_FAILED_TEXT);
  }

  /** Whether this import has not alerted yet that its parent's copy is gone. In doubt it alerts. */
  private async firstGoneAlert(run: ImportArchiveRun): Promise<boolean> {
    return this.redis
      .set(`import:archive:gone:${run.public_id}`, '1', 'EX', GONE_ALERT_TTL_SECONDS, 'NX')
      .then((set) => set === 'OK')
      .catch(() => true);
  }

  private alertNotKept(run: ImportArchiveRun, message: string): void {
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
  }
}
