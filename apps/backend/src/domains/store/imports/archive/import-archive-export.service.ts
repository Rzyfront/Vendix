import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { withJobOrigin } from '@common/queue/job-origin';
import { XLSX_CONTENT_TYPE, buildReportFilename } from '@common/reports/report-response.util';
import { S3Service, isS3NotFoundError } from '@common/services/s3.service';
import { resolveStoreTimezoneOrDefault } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_PERMISSIONS, IMPORTS_S3_PREFIX, importRunRequestId } from '../contracts/imports-contract';
import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';
import { neutralizeReportText, type ImportReportCell } from '../reports/import-report-cells';
import { writeImportReportWorkbook, type ImportReportSheet } from '../reports/import-report-workbook';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { purgeS3Versions } from '../cleanup/import-s3-purge';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import type { ImportArchiveFilterDto } from './dto/import-archive.dto';
import {
  IMPORT_ARCHIVE_AUDIT_ACTIONS,
  ImportArchiveQueryService,
  importArchiveLabel,
  type ImportArchiveChunk,
  type ImportArchiveFilter,
  type ImportArchiveSet,
} from './import-archive-query.service';
import { IMPORT_ARCHIVE_ORIGINAL_KEY } from './import-archive.repository';

/** Its own queue: a big download never waits for a load, nor makes one wait. */
export const IMPORT_ARCHIVE_EXPORT_QUEUE = 'import-archive-export';
export const IMPORT_ARCHIVE_EXPORT_JOB = 'import-archive-export';
/** How long the file can be downloaded; then it is asked for again. */
export const IMPORT_ARCHIVE_EXPORT_TTL_SECONDS = 24 * 60 * 60;

/** Downloads a store may have being made at once: they are made one at a time for every store. */
export const IMPORT_ARCHIVE_EXPORTS_PER_STORE = 3;
/** States of a job that still takes its turn. */
const IN_PROGRESS = ['waiting', 'active', 'delayed', 'prioritized', 'paused'] as const;

/** Rows of an Excel sheet, without its header. */
const SHEET_ROWS = 1_048_575;
/** Only a test gives another one. */
export const IMPORT_ARCHIVE_SHEET_ROWS = 'IMPORT_ARCHIVE_SHEET_ROWS';
/** Characters of an Excel cell: with one more the file does not open. */
const CELL_CHARS = 32_767;
const CUT_NOTE = '… (sigue en el archivo original)';
/** Rows of the index read at once: those of two objects of S3. */
const PAGE_ROWS = 1_000;

const EXPIRED_TEXT = 'Esta descarga ya no está disponible. Pídela de nuevo.';
const TOO_MANY_TEXT = `Ya hay ${IMPORT_ARCHIVE_EXPORTS_PER_STORE} descargas en curso en esta tienda. Espera a que termine una y vuelve a pedir esta.`;
const NOT_READY_TEXT = 'Todavía estamos armando el archivo.';
const STILL_WRITING_TEXT = 'Todavía estamos guardando estos datos. Intenta de nuevo en unos minutos.';
/** Its attempt failed and is made again: nobody knows when. */
const NOT_READY_YET_TEXT = 'Estos datos aún no están listos para descargar. Mientras tanto puedes consultarlos aquí.';
const FAILED_TEXT = 'No pudimos armar este archivo. Pídelo de nuevo.';
const CHANGED_TEXT = 'El estado de estas filas cambió mientras armábamos el archivo. Pídelo de nuevo en unos minutos.';
const NOT_WHOLE_TEXT = 'Estos datos no quedaron guardados completos y no se pueden descargar en Excel. Usa el archivo original.';
const ONLY_ORIGINAL_TEXT = 'Este documento se descarga desde su archivo original.';
const NOTHING_TEXT = 'Ninguna fila cumple esos filtros.';
const NO_READ_TEXT = 'Para descargar estos datos también necesitas permiso para consultarlos.';

export interface ImportArchiveExportJobData extends ImportJobSnapshot {
  archive_id: number;
  export_id: string;
  /** Never the document nor the name somebody searched: only their HMAC. */
  filter: ImportArchiveFilter;
  rows: number;
  file_name: string;
}

export interface ImportArchiveExportView {
  export_id: string;
  archive_id: number;
  status: 'queued' | 'running' | 'ready' | 'failed';
  /** Rows already written, of `rows`. */
  rows_done: number;
  rows: number;
  file_name: string;
  /** When it was made, with the states its rows had then; `null` while there is no file. */
  made_at: string | null;
  expires_at: string | null;
  /** Why there is no file, when `failed`. */
  message: string | null;
}

/** `size` null: no file was made, because the state of its rows is being updated. */
export interface ImportArchiveExportResult {
  rows: number;
  size: number | null;
  /** {@link ImportArchiveExportService.statesOf} the set when it was made: with others, the file is old. */
  states?: string;
}

const jobIdOf = (exportId: string): string => `import-archive-export-${exportId}`;

/**
 * `imports/<org>/<store>/archive-exports/<export_id>.xlsx`: a copy that can be
 * made again, so it lives where S3 deletes everything after 4 days and where
 * the deletion of a store looks (RUNBOOK), and not next to what is kept.
 */
export const importArchiveExportKey = (owner: { organization_id: number; store_id: number }, exportId: string): string =>
  `${IMPORTS_S3_PREFIX}${owner.organization_id}/${owner.store_id}/archive-exports/${exportId}.xlsx`;

/**
 * Excel of the rows of a set (§18.2, u6-04), made behind by
 * `ImportArchiveExportProcessor`: every column as it came, with the row of the
 * file, its state and why. The same filters as the screen; every row that
 * meets them, not only the page.
 *
 * It asks for `store:imports:archive:export` besides what consulting the set
 * asks for, when it is requested and again when it is downloaded. Only whoever
 * asked for it gets it. A store has at most
 * {@link IMPORT_ARCHIVE_EXPORTS_PER_STORE} being made, so it does not make the others wait.
 */
@Injectable()
export class ImportArchiveExportService {
  private readonly logger = new Logger(ImportArchiveExportService.name);

  constructor(
    @InjectQueue(IMPORT_ARCHIVE_EXPORT_QUEUE) private readonly queue: Queue,
    private readonly archive: ImportArchiveQueryService,
    private readonly access: ImportRunAccessService,
    private readonly s3: S3Service,
    private readonly prisma: StorePrismaService,
    @Optional() @Inject(IMPORT_ARCHIVE_SHEET_ROWS) private readonly sheetRows: number = SHEET_ROWS,
  ) {}

  // ─── Whoever asks ───────────────────────────────────────────────────────

  async request(archiveId: string, dto: ImportArchiveFilterDto): Promise<ImportArchiveExportView> {
    const set = await this.open(archiveId);
    if (set.table_key === IMPORT_ARCHIVE_ORIGINAL_KEY) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, ONLY_ORIGINAL_TEXT);
    if (set.status !== 'complete') {
      // What is left half-written of a deleted original is not tried again.
      const over = set.status === 'failed' && set.source.archive_deleted_at !== null;
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, over ? NOT_WHOLE_TEXT : STILL_WRITING_TEXT);
    }
    // An Excel stays with whoever downloads it: it never says a state that is not the last word.
    const standing = await this.archive.standing(set);
    if (standing !== 'settled') {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, standing === 'late' ? NOT_READY_YET_TEXT : STILL_WRITING_TEXT);
    }
    const filter = await this.archive.searchOf(set, dto);
    const rows = await this.archive.count(set, filter);
    if (rows === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, NOTHING_TEXT);

    const { user_id, store_id, organization_id } = this.access.context();
    // The same download asked for twice is one: while it is being made, it is only looked at.
    const export_id = createHash('sha256').update(JSON.stringify([store_id, user_id, set.id, filter])).digest('hex').slice(0, 40);
    const jobId = jobIdOf(export_id);
    const earlier = (await this.queue.getJob(jobId)) as Job<ImportArchiveExportJobData> | undefined;
    const making = earlier ? await this.viewOf(earlier) : null;
    if (making?.status === 'queued' || making?.status === 'running') return making;
    // Before taking out the one already made: whoever has to wait keeps it.
    if ((await this.inProgress(store_id)).length >= IMPORT_ARCHIVE_EXPORTS_PER_STORE) throw tooMany();
    if (earlier) {
      // A finished one is made again: the state of its rows may have changed.
      try {
        await earlier.remove();
      } catch (error) {
        // Somebody asked for the same at once, and the new one is already being made.
        const now = (await this.queue.getJob(jobId)) as Job<ImportArchiveExportJobData> | undefined;
        const again = now ? await this.viewOf(now) : null;
        if (again?.status === 'queued' || again?.status === 'running') return again;
        throw error;
      }
    }
    const tz = await resolveStoreTimezoneOrDefault(this.prisma, store_id);
    const data: ImportArchiveExportJobData = {
      run_id: set.run.id,
      public_id: set.run.public_id,
      store_id,
      organization_id,
      user_id,
      roles: [],
      permissions: [],
      request_id: importRunRequestId(set.run.public_id),
      archive_id: set.id,
      export_id,
      filter,
      rows,
      file_name: buildReportFilename(`${importArchiveLabel(set.kind)} ${set.name}`.replace(/\./g, ' '), { tz }),
    };
    const job = (await this.queue.add(IMPORT_ARCHIVE_EXPORT_JOB, withJobOrigin(data, 'http:importador/archivo-exportar'), {
      jobId,
      attempts: 2,
      backoff: { type: 'fixed', delay: 30_000 },
      removeOnComplete: { age: IMPORT_ARCHIVE_EXPORT_TTL_SECONDS },
      removeOnFail: { age: IMPORT_ARCHIVE_EXPORT_TTL_SECONDS },
    })) as Job<ImportArchiveExportJobData>;
    // Several asked for at once all saw room: the last ones give their place back, unless they already have their turn.
    // Two in the same millisecond may both stay: one more, never a queue without an end.
    const place = (await this.inProgress(store_id)).findIndex((other) => other.id === job.id);
    if (place >= IMPORT_ARCHIVE_EXPORTS_PER_STORE && (await job.remove().then(() => true, () => false))) throw tooMany();
    await this.archive.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.export_requested, { export_id, rows, filters: Object.keys(filter) });
    return this.viewOf(job);
  }

  async status(exportId: string): Promise<ImportArchiveExportView> {
    const job = await this.mine(exportId);
    return this.viewNow(job, await this.open(job.data.archive_id));
  }

  async download(exportId: string): Promise<{ file_name: string; body: Readable; size: number | null }> {
    const job = await this.mine(exportId);
    // Again: the permission or the set itself may be gone since it was asked for.
    const set = await this.open(job.data.archive_id);
    const view = await this.viewNow(job, set);
    if (view.status !== 'ready') throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, view.message ?? NOT_READY_TEXT);
    let file: { body: Readable; size: number | null };
    try {
      file = await this.s3.downloadStream(importArchiveExportKey(job.data, exportId));
    } catch (error) {
      if (isS3NotFoundError(error)) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, EXPIRED_TEXT);
      this.logger.error(`Archive export ${exportId} not read: ${(error as Error)?.message}`);
      throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE);
    }
    await this.archive.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.export_downloaded, {
      export_id: exportId,
      rows: job.data.rows,
      filters: Object.keys(job.data.filter),
    });
    return { file_name: job.data.file_name, ...file };
  }

  /** Downloads of the store still to be made, in the order they were asked for. */
  private async inProgress(storeId: number): Promise<Job<ImportArchiveExportJobData>[]> {
    const jobs = (await this.queue.getJobs([...IN_PROGRESS])) as (Job<ImportArchiveExportJobData> | undefined)[];
    return jobs
      .filter((job): job is Job<ImportArchiveExportJobData> => job?.data?.store_id === storeId)
      .sort((a, b) => a.timestamp - b.timestamp || String(a.id).localeCompare(String(b.id)));
  }

  /** The guard lets in whoever has ANY of the permissions of a route: here they are two. */
  private open(archiveId: string | number): Promise<ImportArchiveSet> {
    const ctx = this.access.context();
    if (!ctx.is_super_admin && !(ctx.permissions ?? []).includes(IMPORT_PERMISSIONS.archive_read)) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001, NO_READ_TEXT, {
        missing_permissions: [{ permission: IMPORT_PERMISSIONS.archive_read }],
      });
    }
    return this.archive.open(archiveId);
  }

  /** The job of that export, only for whoever asked for it in this store. */
  private async mine(exportId: string): Promise<Job<ImportArchiveExportJobData>> {
    const { store_id, organization_id, user_id } = this.access.context();
    const job = /^[a-f0-9]{40}$/.test(exportId) ? ((await this.queue.getJob(jobIdOf(exportId))) as Job<ImportArchiveExportJobData> | undefined) : undefined;
    if (!job || job.data.store_id !== store_id || job.data.organization_id !== organization_id || job.data.user_id !== user_id) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, EXPIRED_TEXT);
    }
    // `removeOnComplete` only looks when another job ends: the time it was told is kept here.
    if (job.finishedOn && job.finishedOn + IMPORT_ARCHIVE_EXPORT_TTL_SECONDS * 1000 <= Date.now() && (await job.getState()) === 'completed') {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, EXPIRED_TEXT);
    }
    return job;
  }

  /**
   * The same, looking again at the states of the set: after an undo, a retry or
   * an erased row, the file that was made says what is not true any more, so it
   * is as if there was none. Asked for again, it is made with the ones of today.
   */
  private async viewNow(job: Job<ImportArchiveExportJobData>, set: ImportArchiveSet): Promise<ImportArchiveExportView> {
    const view = await this.viewOf(job);
    if (view.status !== 'ready') return view;
    const made = (job.returnvalue as ImportArchiveExportResult | null)?.states;
    // The states first: an undo that starts in between is seen by the other one.
    const same = made !== undefined && made === (await this.statesOf(set)) && (await this.archive.standing(set)) === 'settled';
    return same ? view : { ...view, status: 'failed', rows_done: 0, made_at: null, expires_at: null, message: CHANGED_TEXT };
  }

  /**
   * Whoever asked for a file of this store loses it (u6-14): it may have the
   * data that was just deleted. One being made right now sees that its set
   * changed ({@link statesOf}) and leaves no file.
   */
  async forgetStore(owner: { store_id: number; organization_id: number }): Promise<void> {
    const jobs = (await this.queue.getJobs([...IN_PROGRESS, 'completed', 'failed'])) as (Job<ImportArchiveExportJobData> | undefined)[];
    for (const job of jobs) {
      if (job?.data?.store_id !== owner.store_id) continue;
      // Locked by its worker: it ends by itself, without a file.
      await job.remove().catch((error: unknown) => this.logger.warn(`Archive export ${job.id} not removed: ${(error as Error)?.message}`));
    }
    const { complete } = await purgeS3Versions(this.s3, importArchiveExportKey(owner, '').replace(/\.xlsx$/, ''));
    if (!complete) throw new Error('versions of archive exports left');
  }

  /**
   * The state of every row of the set and why, in one figure: with one that
   * changes, it is another. Also with what was deleted of its content, which moves
   * the clock of the set.
   */
  private async statesOf(set: ImportArchiveSet): Promise<string> {
    const [{ states }] = await importScopedQueryRaw<{ states: string }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT COUNT(*)::text || ':' || COALESCE(SUM(hashtextextended(
          jsonb_build_array(e."row_number", e."state", e."reason", e."entity", e."entity_id")::text, 0)), 0)::text
          || ':' || COALESCE((SELECT a."updated_at"::text FROM "import_archives" a WHERE a."id" = ${set.id} AND ${tenantSql({ store_id: set.run.store_id }, 'a')}), '') AS states
        FROM "import_archive_entries" e WHERE e."archive_id" = ${set.id} AND ${tenantSql({ store_id: set.run.store_id }, 'e')}`,
    );
    return states;
  }

  private async viewOf(job: Job<ImportArchiveExportJobData>): Promise<ImportArchiveExportView> {
    const state = await job.getState();
    const unmade = state === 'completed' && (job.returnvalue as ImportArchiveExportResult | null)?.size === null;
    const status = unmade ? 'failed' : state === 'completed' ? 'ready' : state === 'failed' ? 'failed' : state === 'active' ? 'running' : 'queued';
    const { export_id, archive_id, rows, file_name } = job.data;
    return {
      export_id,
      archive_id,
      status,
      rows_done: status === 'ready' ? rows : typeof job.progress === 'number' ? job.progress : 0,
      rows,
      file_name,
      made_at: status === 'ready' && job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
      expires_at: status === 'ready' && job.finishedOn ? new Date(job.finishedOn + IMPORT_ARCHIVE_EXPORT_TTL_SECONDS * 1000).toISOString() : null,
      message: status === 'failed' ? (unmade ? CHANGED_TEXT : FAILED_TEXT) : null,
    };
  }

  // ─── The job ────────────────────────────────────────────────────────────

  /**
   * Makes the file and leaves it in S3. It never holds the rows nor the file:
   * they go object by object to disk and from there to S3. Made twice, it is
   * the same key.
   *
   * An undo or a retry may have sent the import back to `pending` since it was
   * asked for, or changed its states while it is made: then there is no file.
   */
  async build(data: ImportArchiveExportJobData, progress: (rows: number) => Promise<unknown> = async () => undefined): Promise<ImportArchiveExportResult> {
    const set = await this.archive.find(data.archive_id);
    if (!set || set.run.organization_id !== data.organization_id) throw new Error(`archive ${data.archive_id} is not of store ${data.store_id} any more`);
    if ((await this.archive.standing(set)) !== 'settled') return { rows: 0, size: null };
    const states = await this.statesOf(set);
    const last = await this.archive.lastChunk(set);
    if (last === null) throw new Error(`archive ${set.id} has no rows`);
    const { columns } = await this.archive.readChunk(set, last);
    const total = await this.archive.count(set, data.filter);
    const rows = this.rowsOf(set, data.filter, progress);
    const sheets: ImportReportSheet[] = Array.from({ length: Math.max(1, Math.ceil(total / this.sheetRows)) }, () => ({
      name: set.name,
      headers: ['Fila', 'Estado', 'Detalle', ...columns.map(headerText)],
      rows: take(rows, this.sheetRows),
    }));

    const path = join(tmpdir(), `vendix-archive-export-${randomUUID()}.xlsx`);
    const file = createWriteStream(path, { mode: 0o600 });
    const broken = new Promise<never>((_, reject) => file.once('error', reject));
    broken.catch(() => undefined);
    try {
      await Promise.race([writeImportReportWorkbook(file, sheets), broken]);
      if (states !== (await this.statesOf(set)) || (await this.archive.standing(set)) !== 'settled') return { rows: 0, size: null };
      const key = importArchiveExportKey(data, data.export_id);
      const { size } = await this.s3.putFileEncrypted(key, path, XLSX_CONTENT_TYPE);
      // Deleted while it was sent: whoever deleted it may have looked before this file arrived.
      if (states !== (await this.statesOf(set))) {
        await purgeS3Versions(this.s3, key, { exactKey: true });
        return { rows: 0, size: null };
      }
      return { rows: total, size, states };
    } finally {
      file.destroy();
      await rm(path, { force: true });
    }
  }

  private async *rowsOf(set: ImportArchiveSet, filter: ImportArchiveFilter, progress: (rows: number) => Promise<unknown>): AsyncGenerator<ImportReportCell[]> {
    let at: number | null = null;
    let chunk: ImportArchiveChunk | null = null;
    let done = 0;
    for (let after = 0; ; ) {
      const entries = await this.archive.page(set, filter, after, PAGE_ROWS);
      if (entries.length === 0) return;
      const views = await this.archive.views(set, entries, 'settled');
      for (const [i, entry] of entries.entries()) {
        const { state_text, detail } = views[i];
        const cells: ImportReportCell[] = [{ kind: 'number', value: entry.row_number }, text(state_text), text(detail)];
        // A row whose data was erased keeps its place, empty.
        if (entry.chunk !== null && entry.state !== 'erased') {
          // Rows and objects go in the same order: each object is read once.
          if (!chunk || at !== entry.chunk) {
            chunk = await this.archive.readChunk(set, entry.chunk);
            at = entry.chunk;
          }
          const row = chunk.rows.get(entry.row_number);
          if (!row) throw new Error(`row ${entry.row_number} is not in chunk ${entry.chunk} of archive ${set.id}`);
          cells.push(...row.cells.map(text));
        }
        yield cells;
      }
      done += entries.length;
      await progress(done);
      after = entries[entries.length - 1].row_number;
    }
  }
}

/** The next `count` of `rows`, leaving it open for the following sheet. */
async function* take<T>(rows: AsyncGenerator<T>, count: number): AsyncGenerator<T> {
  for (let i = 0; i < count; i += 1) {
    const next = await rows.next();
    if (next.done) return;
    yield next.value;
  }
}

/** A cell exactly as it came, as text and never as a formula (u2-08). */
function text(value: string): ImportReportCell {
  if (value === '') return { kind: 'empty' };
  return { kind: 'text', value: fitted(neutralizeReportText(value)) };
}

/** What fits in a cell of Excel. */
const fitted = (value: string): string => (value.length > CELL_CHARS ? `${value.slice(0, CELL_CHARS - CUT_NOTE.length)}${CUT_NOTE}` : value);

/** The name of a column, as long as a cell once the workbook has neutralized it. */
function headerText(name: string): string {
  const added = neutralizeReportText(name).length - name.length;
  return name.length + added > CELL_CHARS ? `${name.slice(0, CELL_CHARS - CUT_NOTE.length - added)}${CUT_NOTE}` : name;
}

const tooMany = (): VendixHttpException => new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, TOO_MANY_TEXT);
