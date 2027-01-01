import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { withJobOrigin } from '@common/queue/job-origin';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_ANALYZE_JOB_NAME,
  IMPORT_ANALYZE_JOB_RETENTION_SECONDS,
  importAnalyzeJobId,
  type ImportAnalyzeJobData,
} from '../analysis/import-analyze.types';
import { retriedAnalysisSources } from '../analysis/analysis-sources';
import { stockEntrySnapshot, type ImportStockEntryBlock } from '../accounting/import-stock-entry.check';
import { ImportSourceArchiveService, type ImportArchiveNotice } from '../archive/import-source-archive.service';
import { maskClassifierText } from '../classify/masker';
import { assertDeclaredFormat, assertImportTablesInScope, declaredFormatRefusal } from '../common/import-scope';
import {
  IMPORT_ARCHIVE_MAX_BYTES,
  IMPORT_LIMITS,
  importCanContinueUntil,
  importManualExtension,
} from '../contracts/import-decisions';
import {
  IMPORT_ANALYZE_QUEUE,
  checkImportRunTransition,
  importRunRequestId,
  isNeedsInputReason,
  type ImportRunStatus,
  type ImportUploadUrlRequest,
  type ImportUploadUrlResponse,
} from '../contracts/imports-contract';
import { sha256Hex } from '../../bulk-uploads/bulk-file-fingerprint.util';
import { ImportDuplicateFileCheck } from '../ingest/duplicate-file.check';
import {
  ImportIngestService,
  type ImportArchivedOriginal,
  type ImportCopiedAttachment,
  type ImportIngestTarget,
  type ImportStoredObject,
} from '../ingest/import-ingest.service';
import { IMPORT_LARGE_MODE_KEY, importLargeOn } from '../extract/tabular/tabular-limits';
import { importFilesRowLimit } from '../split/import-split.rules';
import { AgentImportCounterService } from '../vex/agent-import-counter.service';
import { parseImportVexRowReservation, type ImportVexRowReservation } from '../runs/import-run-events';
import { ImportApplyLauncher } from './import-apply-launcher';
import { ImportRunAccessService } from './import-run-access.service';
import { ImportRunViewService, type StagingMissingPermission } from './import-run-view.service';
import { ImportStagingDecisionsService } from './import-staging-decisions.service';
import {
  IMPORT_ANALYSIS_SOURCES_KEY,
  IMPORT_PENDING_ANALYSIS_KEY,
  importPendingAnalysis,
  type StagingRunRecord,
} from './staging.types';

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The context without what was chosen for a file over the cap (u6-12). */
const withoutLargeMode = (value: unknown): Record<string, unknown> => {
  const { [IMPORT_LARGE_MODE_KEY]: _mode, ...context } = record(value);
  return context;
};

const STOCK_WITHOUT_LOCATION = 'Hay inventario sin bodega. Elige en Revisar a cuál entra antes de cargar.';

/**
 * Rows an assistant sets aside in its conversation when it confirms (u5-12a,
 * §10.3): taken right before the run moves, kept in the run, and given back
 * when the run does not end up queued.
 */
export interface ImportConfirmHold {
  take(): Promise<ImportVexRowReservation | null>;
  release(reservation: ImportVexRowReservation): Promise<void>;
}

/** Statuses in which files can be added (before confirming, §7.6). */
const ADD_FILES_STATUSES: readonly string[] = ['uploaded', 'ready', 'needs_input'];

/** A file name as stored: base name, no control characters, masked (§4). */
export function importSourceFileName(name: string | undefined): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return maskClassifierText(clean || 'archivo').slice(0, 255);
}

/**
 * Run actions around the preview (§2.2, §4.4, §7.6, §11.1). All of them are
 * AUTHOR-ONLY: confirm, discard, extend, continue, add files and (re)analyze
 * answer 403 `IMPORT_RUN_AUTHOR_ONLY` to anyone else of the store.
 */
@Injectable()
export class ImportRunLifecycleService {
  private readonly logger = new Logger(ImportRunLifecycleService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @InjectQueue(IMPORT_ANALYZE_QUEUE) private readonly queue: Queue,
    private readonly access: ImportRunAccessService,
    private readonly view: ImportRunViewService,
    private readonly decisions: ImportStagingDecisionsService,
    private readonly ingest: ImportIngestService,
    private readonly launcher: ImportApplyLauncher,
    private readonly archive: ImportSourceArchiveService,
    /** u5-10: same file in another import, and its fingerprint (absent in unit specs). */
    @Optional() private readonly duplicates?: ImportDuplicateFileCheck,
    /** u5-12b: rows of a conversation, given back when the person confirms instead (absent in unit specs). */
    @Optional() private readonly rows?: AgentImportCounterService,
  ) {}

  /**
   * «Importar»: freezes the confirmed revision and hands the run to the load
   * (`ready → queued`, compare-and-set on revision + status). With rows read
   * by AI the person must acknowledge the review (`ai_review_ack`, 422
   * `IMPORT_RUN_AI_REVIEW_REQUIRED`). The «Cargar» permission of every
   * movement is re-checked here (§3.1 etapa 8, §5.5): without it, 403 and
   * the run stays `ready`.
   *
   * «Guardar archivo» (`confirm_mode = save_only`, §18.2): with nothing to
   * load the run is confirmed the same way, asking for no module permission.
   * `context.confirm.mode` tells the load which of the two it is.
   *
   * D21 (§18.2): before the run moves, every file is kept in
   * `imports-archive/` and verified. If that fails, confirming fails: nothing
   * loads and the run stays `ready`. `notices` says when a retry loads
   * without an original (its owner already deleted it).
   *
   * `hold` comes only when an assistant confirms: its rows travel in the same
   * write that queues the run, and the end of the load settles them.
   */
  async confirm(
    publicId: string,
    body: { revision: number; ai_review_ack?: boolean; skip_invalid?: boolean },
    hold?: ImportConfirmHold,
  ): Promise<{ revision: number; confirmed_revision: number; status: 'queued'; notices?: ImportArchiveNotice[] }> {
    const run = await this.access.authored(publicId);
    if (run.status !== 'ready') throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    this.assertRevision(run, body.revision);
    // An edit still writing its staging: the revision to freeze is not whole yet.
    this.access.assertNoEditInFlight(run);
    const view = await this.view.view(run);
    const tables = await this.view.tables(run.id);
    if (view.confirm_mode === 'load') {
      // What nobody can load is said before what this person cannot.
      const counts = new Map(view.tables.map((t) => [t.table_id, t.counts]));
      const limit = this.view.loadRowLimit(tables, counts);
      if (limit) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ROW_LIMIT, limit.reason, { row_limit: limit });
      // A draft from before the scope changed says which part is off.
      assertImportTablesInScope(this.view.scopedTables(tables, counts));
      // §18.3: whatever path the table took to get here.
      const history = await this.view.historyToLoad(run, tables);
      if (history) {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, await this.view.stockHistoryMessage(run, history), {
          reason: 'stock_history',
          table_id: history.id.toString(),
        });
      }
      // §18.4.2: read again with the view above, whatever the preview said.
      const block = view.stock_entry?.block ?? null;
      const without_location = view.stock_entry?.without_location ?? 0;
      if (without_location > 0 && !block?.mapping_keys.length) {
        // §5.3.2: the warehouses may have changed after the review. Opening the
        // import again asks for the one that is missing.
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, block?.message ?? STOCK_WITHOUT_LOCATION, {
          reason: 'stock_location',
          without_location,
        });
      }
      if (block) throw this.stockEntryRefusal(block);
    }
    this.assertCanLoad(view.missing_permissions);
    if (!view.can_confirm) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'La importación todavía no está lista para cargar.');
    }
    if (this.view.hasAiTables(tables) && body.ai_review_ack !== true) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_AI_REVIEW_REQUIRED);
    }
    const notices = await this.archive.secure(run);
    const ctx = this.access.context();
    const context = record(run.context);
    // Rows of an attempt that went back to `ready` without writing: given back before asking
    // again, also when it is the person who confirms: what they load is not the assistant's.
    const stale = hold || this.rows ? parseImportVexRowReservation(run.vex_row_reservation) : null;
    if (stale && (await this.clearReservation(run))) await (hold ? hold.release(stale) : this.rows?.settle(stale, 0));
    const held = (await hold?.take()) ?? null;
    const giveBack = async () => {
      if (held) await hold?.release(held);
    };
    let moved: { count: number } | undefined;
    try {
      moved = await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision: run.revision, status: 'ready' },
        data: {
          status: 'queued',
          ...(held ? { vex_row_reservation: { ...held } } : {}),
          confirmed_revision: run.revision,
          confirmed_at: new Date(),
          confirmed_by: ctx.user_id,
          // A stop asked to a load that died before its first page (back to `ready`).
          cancel_requested_at: null,
          context: {
            ...context,
            confirm: {
              mode: view.confirm_mode,
              skip_invalid: body.skip_invalid === true,
              ai_review_ack: body.ai_review_ack === true,
              ...(view.stock_entry ? { stock_entry: stockEntrySnapshot(view.stock_entry) } : {}),
            },
          } as unknown as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      await giveBack();
      throw error;
    }
    if ((moved?.count ?? 0) === 0) {
      await giveBack();
      await this.archive.discardIfEnded(run);
      throw await this.conflict(run);
    }
    try {
      await this.launcher.launch({ id: run.id, public_id: run.public_id, confirmed_revision: run.revision }, 'confirm');
    } catch (error) {
      // Only if it went back to `ready`: a run still `queued` is settled when it ends.
      if (held && (await this.clearReservation(run))) await giveBack();
      throw error;
    }
    return {
      revision: run.revision,
      confirmed_revision: run.revision,
      status: 'queued',
      ...(notices.length > 0 ? { notices } : {}),
    };
  }

  /** «Guardar 2 días más»: one manual extension per draft; the second answers 409. */
  async extend(publicId: string): Promise<{ expires_at: string; can_extend: false }> {
    const run = await this.access.authored(publicId);
    // Same rule as `can_extend`: an editable draft only.
    if (!this.access.isEditable(run) || !run.expires_at) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    const context = record(run.context);
    const draft = record(context.draft);
    const next = importManualExtension(
      { created_at: run.created_at, expires_at: run.expires_at, manual_extension_used: draft.manual_extension_used === true },
      new Date(),
    );
    if (!next) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Ya usaste la extensión de este borrador.');
    const moved = await this.prisma.import_runs.updateMany({
      where: { id: run.id, status: run.status, expires_at: run.expires_at },
      data: {
        expires_at: next,
        context: { ...context, draft: { ...draft, manual_extension_used: true } } as Prisma.InputJsonValue,
      },
    });
    if ((moved?.count ?? 0) === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    return { expires_at: next.toISOString(), can_extend: false };
  }

  /** «Continuar»: a partial load resumes (`partial → queued`) while undo is still open. */
  async continuePartial(publicId: string): Promise<{ status: 'queued' }> {
    const run = await this.access.authored(publicId);
    const until = importCanContinueUntil(run.undo_until);
    if (run.status !== 'partial' || !until || until.getTime() <= Date.now()) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    assertImportTablesInScope(await this.view.scopedTablesOf(run));
    // Said when it is pressed, not when the load ends: nothing moves.
    this.assertCanLoad(await this.view.missingPermissionsOnContinue(run));
    const erased = await this.view.erasedDocument(run);
    if (erased) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, erased.message, {
        reason: 'document_header_erased',
        table_id: erased.table_id,
      });
    }
    const { block, snapshot } = await this.view.stockEntryOnContinue(run);
    if (block) throw this.stockEntryRefusal(block);
    const context = record(run.context);
    const moved = await this.prisma.import_runs.updateMany({
      where: { id: run.id, status: 'partial' },
      data: {
        status: 'queued',
        // «Detener» was answered by the load that ended in `partial`: kept, the
        // resumed load would stop before its first page (and «Detener» again
        // would not be recorded).
        cancel_requested_at: null,
        ...(snapshot
          ? { context: { ...context, confirm: { ...record(context.confirm), stock_entry: snapshot } } as unknown as Prisma.InputJsonValue }
          : {}),
      },
    });
    if ((moved?.count ?? 0) === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    await this.launcher.launch({ id: run.id, public_id: run.public_id, confirmed_revision: run.confirmed_revision }, 'continue');
    return { status: 'queued' };
  }

  /** Going on with a load that waits asks for what launching it asked: the rows still to be written. */
  async assertCanResume(publicId: string): Promise<void> {
    const run = await this.access.authored(publicId);
    assertImportTablesInScope(await this.view.scopedTablesOf(run));
    this.assertCanLoad(await this.view.missingPermissionsOnContinue(run));
  }

  private assertCanLoad(missing_permissions: StagingMissingPermission[]): void {
    if (missing_permissions.length === 0) return;
    throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001, missing_permissions[0].message, { missing_permissions });
  }

  private stockEntryRefusal({ message, mapping_keys, path }: ImportStockEntryBlock): VendixHttpException {
    return new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, message, {
      reason: mapping_keys.length > 0 ? 'stock_mapping' : 'stock_not_checked',
      mapping_keys,
      path,
    });
  }

  /** «Corregir ahora» copies the parent's tables: same scope as any load (§16.1). */
  async assertRetryInScope(publicId: string): Promise<void> {
    const run = await this.access.authored(publicId);
    assertImportTablesInScope(await this.view.scopedTablesOf(run));
  }

  /**
   * «Analizar» (after adding or correcting files) and «Reintentar análisis»
   * (`staging_capacity`): the run goes back to `analyzing` with a new
   * revision and a new analysis job; a job of an older revision skips.
   *
   * After an analysis that did not fit, the new one covers the same files plus
   * the ones added since, never one the AI already read.
   */
  async analyze(publicId: string, body: { revision: number }): Promise<{ revision: number; status: 'analyzing' }> {
    const run = await this.access.authored(publicId);
    this.assertRevision(run, body.revision);
    this.access.assertNoEditInFlight(run);
    const reason = isNeedsInputReason(run.needs_input_reason) ? run.needs_input_reason : null;
    const from = { status: run.status as ImportRunStatus, needs_input_reason: reason };
    const allowed =
      run.status === 'uploaded' ||
      checkImportRunTransition(from, { status: 'analyzing', needs_input_reason: null }, { pages_done: 0, completed_at: run.completed_at }).ok;
    if (!allowed || !(run.status === 'uploaded' || this.access.isEditable(run))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    const sources = await this.view.sources(run.id);
    if (sources.length === 0) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, 'Sube al menos un archivo.');
    // One file the scope reads is enough: the analysis says which ones it does not.
    if (sources.every((s) => declaredFormatRefusal(s.file_name, s.mime ?? ''))) {
      assertDeclaredFormat(sources[0].file_name, sources[0].mime ?? '');
    }
    const revision = run.revision + 1;
    const pending = importPendingAnalysis(run);
    // What to do with a big file was said of that file: with others in its place it is asked again.
    const { live_ids } = importFilesRowLimit(run, sources);
    const context = pending.length > 0 && live_ids.every((id) => pending.includes(id)) ? withoutLargeMode(run.context) : record(run.context);
    const recounted = (await this.decisions.list(run.id)).filter(
      (d) => d.table_id === null && (d.kind === 'staging_capacity' || d.kind === 'row_limit') && d.status !== 'obsolete',
    );
    const didNotFit = recounted.some((d) => d.kind === 'staging_capacity');
    const moved = await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: run.revision, status: run.status },
      data: {
        status: 'analyzing',
        needs_input_reason: null,
        revision,
        // The new analysis covers every file added since the last one; the
        // pipeline reads which ones in `analysis_sources` (only those are analyzed).
        context: {
          ...context,
          [IMPORT_PENDING_ANALYSIS_KEY]: [],
          [IMPORT_ANALYSIS_SOURCES_KEY]: didNotFit ? retriedAnalysisSources(run.context, pending, sources) : pending,
        } as Prisma.InputJsonValue,
      },
    });
    if ((moved?.count ?? 0) === 0) throw await this.conflict(run);
    // The new analysis recounts and reserves again: it reopens them if they
    // still hold. They go BEFORE the job exists, so a fast worker's fresh
    // card is never the one marked obsolete.
    await this.decisions.obsolete(run.id, null, 'staging_capacity');
    await this.decisions.obsolete(run.id, null, 'row_limit');
    try {
      // A queue failure gives back the reviewed preview (never `failed`), with its cards.
      await this.enqueue(run, revision, {
        status: run.status,
        needs_input_reason: run.needs_input_reason ?? null,
        context: (run.context ?? {}) as Prisma.InputJsonValue,
      });
    } catch (error) {
      for (const card of recounted) {
        await this.prisma.import_decisions.updateMany({ where: { id: card.id, run_id: run.id }, data: { status: card.status } });
      }
      throw error;
    }
    return { revision, status: 'analyzing' };
  }

  /**
   * `POST …/upload-url` (> 5 MB, §11.2): a presigned PUT for a new source of
   * the run. `replaces_source_id` = corrected file of an existing source.
   */
  async uploadUrl(
    publicId: string,
    body: ImportUploadUrlRequest & { replaces_source_id?: number },
  ): Promise<ImportUploadUrlResponse> {
    const run = await this.addFilesRun(publicId, body.replaces_source_id);
    await this.duplicates?.assertNotOpenElsewhere(run, body.sha256);
    const signed = await this.ingest.presignUpload(this.target(run), body);
    const source = await this.addSource(run, {
      s3_key: signed.s3_key,
      sha256: body.sha256,
      size_bytes: body.size_bytes,
      mime: body.mime,
      file_name: body.file_name,
      storage_status: 'pending_upload',
      replaces_source_id: body.replaces_source_id,
    });
    return { source_id: source, upload_url: signed.upload_url, headers: signed.headers, expires_at: signed.expires_at };
  }

  /** `POST …/sources` multipart (≤ 5 MB, §11.2). */
  async uploadSmall(
    publicId: string,
    file: { buffer: Buffer; mimetype: string; originalname: string } | undefined,
    body: { sha256?: string; replaces_source_id?: number },
  ): Promise<{ source_id: number }> {
    if (!file?.buffer) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, 'Adjunta el archivo.');
    const run = await this.addFilesRun(publicId, body.replaces_source_id);
    await this.duplicates?.assertNotOpenElsewhere(run, sha256Hex(file.buffer));
    const stored = await this.ingest.storeSmallSource(this.target(run), {
      buffer: file.buffer,
      mime: file.mimetype,
      file_name: file.originalname,
      sha256: body.sha256,
    });
    const source = await this.addSource(run, {
      ...this.storedFields(stored),
      ...(await this.duplicates?.received({
        buffer: file.buffer,
        file_name: file.originalname,
        mime: file.mimetype,
      })),
      mime: file.mimetype,
      file_name: file.originalname,
      storage_status: 'stored',
      replaces_source_id: body.replaces_source_id,
    });
    return { source_id: source };
  }

  /** `POST …/sources/vex-attachment`: copies a chat attachment into the run (§3.1). */
  async attachVex(publicId: string, body: { attachment_id: string }): Promise<{ source_id: number }> {
    const run = await this.addFilesRun(publicId);
    return this.addCopied(
      run,
      await this.ingest.copyVexAttachment(this.target(run), body.attachment_id, (sha256) =>
        this.duplicates?.assertNotOpenElsewhere(run, sha256),
      ),
    );
  }

  /** «Importar ahora» (u6-16): the original a previous import kept, without uploading it again. */
  async attachArchived(publicId: string, original: ImportArchivedOriginal): Promise<{ source_id: number }> {
    const run = await this.addFilesRun(publicId);
    return this.addCopied(
      run,
      await this.ingest.copyArchivedOriginal(this.target(run), original, (sha256) =>
        this.duplicates?.assertNotOpenElsewhere(run, sha256),
      ),
    );
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  private async addCopied(run: StagingRunRecord, copied: ImportCopiedAttachment): Promise<{ source_id: number }> {
    const source = await this.addSource(run, {
      ...this.storedFields(copied),
      ...(await this.duplicates?.stored({
        s3_key: copied.s3_key,
        size_bytes: copied.size_bytes,
        file_name: copied.original_name,
        mime: copied.mime,
      })),
      mime: copied.mime,
      file_name: copied.original_name,
      storage_status: 'stored',
      origin_ref: copied.origin_ref,
    });
    return { source_id: source };
  }

  /** Takes the reservation out of a run that is back in `ready`; `false` when it is not there to take. */
  private async clearReservation(run: StagingRunRecord): Promise<boolean> {
    const cleared = await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: run.revision, status: 'ready', vex_row_reservation: { not: Prisma.DbNull } },
      data: { vex_row_reservation: Prisma.DbNull },
    });
    return (cleared?.count ?? 0) > 0;
  }

  private assertRevision(run: StagingRunRecord, revision: unknown): void {
    if (typeof revision !== 'number' || revision !== run.revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: run.revision });
    }
  }

  private async conflict(run: StagingRunRecord): Promise<VendixHttpException> {
    const current = await this.access.reload(run);
    return current.status !== run.status
      ? new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT)
      : new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: current.revision });
  }

  private target(run: StagingRunRecord): ImportIngestTarget {
    return { organization_id: run.organization_id, store_id: run.store_id, public_id: run.public_id };
  }

  private takesFiles(run: StagingRunRecord): boolean {
    return ADD_FILES_STATUSES.includes(run.status) && (run.status === 'uploaded' || this.access.isEditable(run));
  }

  /** Author, a status that admits files, room for one more, and a valid replaced source. */
  private async addFilesRun(publicId: string, replacesSourceId?: number): Promise<StagingRunRecord> {
    const run = await this.access.authored(publicId);
    if (!this.takesFiles(run)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    const sources = await this.view.sources(run.id);
    if (replacesSourceId !== undefined && !sources.some((s) => s.id === replacesSourceId)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
    }
    if (sources.length >= IMPORT_LIMITS.maxFilesPerRun) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        `Una importación admite hasta ${IMPORT_LIMITS.maxFilesPerRun} archivos.`,
      );
    }
    return run;
  }

  /**
   * Adds the file only while the import still takes files. Saving it and
   * working out its fingerprint takes a while, and «Analizar» may be pressed
   * meanwhile in another tab: the run is read again and moved (compare and
   * set) in the same transaction that creates the source. If the analysis got
   * there first the file is refused; if the file did, the analysis waits for
   * the row and reads it. It is never left where nobody looks at it.
   *
   * A file added to (or correcting) a preview changes what would load: the
   * revision goes up (an open preview sees it) and the source waits for
   * «Analizar»; until then the run cannot be confirmed (§3.1 etapa 0). A run
   * still `uploaded` has no preview yet: it is only held.
   */
  private async addSource(loaded: StagingRunRecord, input: Parameters<ImportRunLifecycleService['createSource']>[2]): Promise<number> {
    let run = loaded;
    for (let attempt = 0; attempt < 3; attempt++) {
      run = await this.access.reload(run);
      if (!this.takesFiles(run)) break;
      const current = run;
      const preview = current.status !== 'uploaded';
      const source = await this.prisma.$transaction(async (tx) => {
        const db = tx as unknown as StorePrismaService;
        const held = await db.import_runs.updateMany({
          where: { id: current.id, store_id: current.store_id, revision: current.revision, status: current.status },
          data: preview
            ? { revision: current.revision + 1 }
            : {
                updated_at: new Date(),
                ...(input.replaces_source_id !== undefined ? { context: withoutLargeMode(current.context) as Prisma.InputJsonValue } : {}),
              },
        });
        if ((held?.count ?? 0) === 0) return null;
        await this.assertRunBytes(db, current, input);
        const id = await this.createSource(db, current, input);
        if (preview) {
          const pending = [...new Set([...importPendingAnalysis(current), id])];
          await db.import_runs.updateMany({
            where: { id: current.id, store_id: current.store_id, revision: current.revision + 1 },
            data: { context: { ...record(current.context), [IMPORT_PENDING_ANALYSIS_KEY]: pending } as Prisma.InputJsonValue },
          });
        }
        return id;
      });
      if (source !== null) return source;
    }
    throw await this.conflict(loaded);
  }

  /** What the files of an import weigh together, as the screen already says (§12.1). One corrected does not count. */
  private async assertRunBytes(
    db: Pick<StorePrismaService, 'import_sources'>,
    run: StagingRunRecord,
    input: { size_bytes: number; replaces_source_id?: number },
  ): Promise<void> {
    const max = importLargeOn() ? IMPORT_ARCHIVE_MAX_BYTES : IMPORT_LIMITS.maxBytesPerRun;
    const sources = (await db.import_sources.findMany({
      where: { run_id: run.id, store_id: run.store_id, storage_status: { in: ['pending_upload', 'stored'] } },
      select: { id: true, size_bytes: true, origin_ref: true },
    })) as { id: number; size_bytes: bigint; origin_ref: string | null }[];
    const replaced = new Set([
      ...(input.replaces_source_id !== undefined ? [input.replaces_source_id] : []),
      ...sources.flatMap((s) => (s.origin_ref?.startsWith('replaces_source:') ? [Number(s.origin_ref.slice('replaces_source:'.length))] : [])),
    ]);
    const bytes = sources.reduce((sum, s) => sum + (replaced.has(s.id) ? 0 : Number(s.size_bytes)), input.size_bytes);
    if (bytes <= max) return;
    throw new VendixHttpException(
      ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
      `Entre todos tus archivos pasarías de ${max / (1024 * 1024)} MB por importación. Sube este en otra importación.`,
    );
  }

  private storedFields(stored: ImportStoredObject) {
    return {
      s3_key: stored.s3_key,
      s3_version_id: stored.s3_version_id,
      sha256: stored.sha256,
      size_bytes: stored.size_bytes,
    };
  }

  private async createSource(
    db: Pick<StorePrismaService, 'import_sources'>,
    run: StagingRunRecord,
    input: {
      s3_key: string;
      s3_version_id?: string | null;
      sha256: string;
      content_fingerprint?: string | null;
      row_count_estimate?: number | null;
      size_bytes: number;
      mime: string;
      file_name: string;
      storage_status: 'pending_upload' | 'stored';
      replaces_source_id?: number;
      origin_ref?: string;
    },
  ): Promise<number> {
    const created = (await db.import_sources.create({
      data: {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        s3_key: input.s3_key,
        s3_version_id: input.s3_version_id ?? null,
        sha256: input.sha256,
        content_fingerprint: input.content_fingerprint ?? null,
        row_count_estimate: input.row_count_estimate ?? null,
        size_bytes: BigInt(input.size_bytes),
        mime: input.mime,
        file_name: importSourceFileName(input.file_name),
        storage_status: input.storage_status,
        origin_ref:
          input.replaces_source_id !== undefined ? `replaces_source:${input.replaces_source_id}` : (input.origin_ref ?? null),
      } as Prisma.import_sourcesUncheckedCreateInput,
      select: { id: true },
    })) as { id: number };
    return created.id;
  }

  private async enqueue(
    run: StagingRunRecord,
    revision: number,
    restore: { status: string; needs_input_reason: string | null; context: Prisma.InputJsonValue },
  ): Promise<void> {
    const ctx = this.access.context();
    const data: ImportAnalyzeJobData = {
      run_id: run.id,
      public_id: run.public_id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: ctx.user_id,
      roles: ctx.roles ?? [],
      permissions: ctx.permissions ?? [],
      request_id: importRunRequestId(run.public_id),
      revision,
      enqueued_at: new Date().toISOString(),
    };
    try {
      await this.queue.add(IMPORT_ANALYZE_JOB_NAME, withJobOrigin(data, 'http:importador/ui'), {
        jobId: importAnalyzeJobId(run.public_id, revision),
        attempts: 1,
        removeOnComplete: { age: IMPORT_ANALYZE_JOB_RETENTION_SECONDS },
        removeOnFail: { age: IMPORT_ANALYZE_JOB_RETENTION_SECONDS },
      });
    } catch (error) {
      this.logger.error(`Import run ${run.public_id} could not be re-enqueued: ${(error as Error)?.message ?? error}`);
      // Back where it was, with a new revision (an open preview reloads).
      await this.prisma.import_runs.updateMany({
        where: { id: run.id, status: 'analyzing', revision },
        data: { ...restore, revision: revision + 1 },
      });
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    }
  }
}
