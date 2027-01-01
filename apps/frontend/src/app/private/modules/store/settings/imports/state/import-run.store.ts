import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { type Observable, Subscription, firstValueFrom, tap } from 'rxjs';

import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  IMPORT_ARCHIVE_MAX_BYTES,
  IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES,
  IMPORT_ENABLED_SCOPE,
  IMPORT_LIMITS,
  IMPORT_SCOPE_REJECTIONS,
  importFormatEnabled,
  importFormatOffMessage,
  importMovementEnabled,
} from '../../../../../../shared/constants/import-decisions';
import {
  type ImportAiRange,
  type ImportFormatClass,
  type ImportLargeMode,
  type ImportProgressEvent,
  type ImportRunView,
  type ImportSourceView,
  type ImportTargetKey,
  type MovementKind,
  isImportMovementKind,
  importTargetEnabled,
  isImportTargetKey,
} from '../../../../../../shared/constants/imports-contract';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { IMPORT_FILE_ERROR_COPY, IMPORT_UPLOAD_COPY, IMPORT_COMMON_COPY } from '../constants/copy/common';
import { IMPORT_AI_COPY } from '../constants/copy/analyze';
import { IMPORT_LARGE_COPY } from '../constants/copy/large-files';
import { IMPORT_REVIEW_COPY } from '../constants/copy/review';
import { IMPORTS_BASE_ROUTE, isValidImportReturn } from '../constants/import-return';
import { AnalyzeApi, type ImportAiAnswerResult, type ImportAiReadAnswer } from '../services/analyze.api';
import { ImportRunApi, type ImportPagesOfSource, importFileExtension } from '../services/import-run.api';
import { ImportProgressSse } from '../services/import-progress.sse';
import { IMPORT_IN_FLIGHT_STATUSES } from './import-run-screen';

/** A file the person added in this tab (the server view knows only stored ones). */
export interface ImportLocalFile {
  id: number;
  name: string;
  size: number;
  format: ImportFormatClass | null;
  status: 'uploading' | 'uploaded' | 'failed' | 'rejected';
  percent: number;
  /** What happened and what to do, for `rejected` and `failed`. */
  error: string | null;
  source_id: number | null;
  /** The file is already in another import this person can open. */
  open_import?: { public_id: string; number: number | null } | null;
}

/** A table written by hand and the row the person is about to write. */
export interface ImportManualTable {
  table_id: string;
  row_ref: string | null;
}

/** Query params the importer reads on entry (§14.2, §10.4). */
export interface ImportEntryParams {
  context?: unknown;
  movement?: unknown;
  return?: unknown;
  from?: unknown;
  conversation?: unknown;
}

export type ImportLoadState = 'idle' | 'loading' | 'ready' | 'not_found' | 'error';

const FORMAT_BY_EXTENSION: Readonly<Record<string, ImportFormatClass>> = {
  xlsx: 'sheet',
  xls: 'sheet',
  ods: 'sheet',
  csv: 'sheet',
  tsv: 'sheet',
  txt: 'text',
  docx: 'text',
  json: 'json',
  xml: 'xml',
  ofx: 'bank',
  qfx: 'bank',
  mt940: 'bank',
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  heic: 'image',
  zip: 'zip',
};

export const importFormatOf = (name: string): ImportFormatClass | null =>
  FORMAT_BY_EXTENSION[importFileExtension(name)] ?? null;

/** With the big migrations on, a table can be far bigger: the server says what can be done with it (u6-12). */
const LARGE_EXTENSIONS: readonly string[] = ['csv', 'tsv', 'txt', 'xlsx'];

const maxBytesOf = (format: ImportFormatClass, extension: string): number => {
  if (IMPORT_ENABLED_SCOPE.large_files && LARGE_EXTENSIONS.includes(extension)) {
    return extension === 'xlsx' ? IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES : IMPORT_ARCHIVE_MAX_BYTES;
  }
  const table = IMPORT_LIMITS.maxBytesByFormat as Readonly<Record<string, number>>;
  return table[format] ?? IMPORT_LIMITS.maxBytesByFormat.sheet;
};

const megabytes = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`;

/**
 * Why the server refused a file, when it says something the person can act on:
 * the scope (format off, text without columns) or the same file in another
 * open import, with that import when this person can open it. Else the generic text.
 */
const uploadFailure = (error: unknown): Pick<ImportLocalFile, 'error' | 'open_import'> => {
  const { details, devMessage } = parseApiError(error);
  const reason: unknown = details?.reason;
  const duplicate = reason === 'duplicate_active';
  const refused = duplicate || IMPORT_SCOPE_REJECTIONS.some((rejection) => rejection === reason);
  if (!refused || !devMessage) return { error: IMPORT_UPLOAD_COPY.uploadFailed, open_import: null };
  const publicId: unknown = duplicate ? details.run_public_id : null;
  const number: unknown = details.run_number;
  return {
    error: devMessage,
    open_import:
      typeof publicId === 'string' && publicId
        ? { public_id: publicId, number: typeof number === 'number' ? number : null }
        : null,
  };
};

/** The import waits for the person about AI: permission or pause (§13.2). */
export const importWaitsForAi = (view: Pick<ImportRunView, 'status' | 'needs_input_reason'>): boolean =>
  view.status === 'needs_input' && (view.needs_input_reason === 'ai_consent' || view.needs_input_reason === 'ai_quota');

/** The files with only the chosen pages still waiting for AI, like the server leaves them. */
const sourcesInRanges = (sources: readonly ImportSourceView[], ranges: readonly ImportAiRange[]): ImportSourceView[] =>
  sources.map((source) => ({
    ...source,
    pages_unread: source.pages_unread.filter((page) =>
      ranges.some(({ source_id, from, to }) => source_id === source.source_id && page >= from && page <= to),
    ),
  }));

/** Why the answer about AI was not saved, in words the person can act on. */
const aiAnswerErrorText = (error: unknown): string => {
  const { errorCode, devMessage } = parseApiError(error);
  switch (errorCode) {
    case 'IMPORT_RUN_REVISION_CONFLICT':
      return IMPORT_AI_COPY.answerChanged;
    case 'IMPORT_AI_RANGE_INVALID':
      return IMPORT_AI_COPY.answerPages;
    case 'IMPORT_AI_QUOTA_STILL_PAUSED':
      return IMPORT_AI_COPY.answerNoBalance;
    case 'IMPORT_RUN_STATE_CONFLICT':
      return devMessage || IMPORT_AI_COPY.answerChanged;
    default:
      return IMPORT_AI_COPY.answerError;
  }
};

/** A source with something the person must see before analyzing (§14.4). */
export const importSourceHasNotice = (source: ImportSourceView): boolean =>
  !!source.error || !!source.duplicate_of || !!source.row_limit;

/** Files over one of the row caps; an import already divided in 2 has nothing left to solve (u2-10). */
export const importRowLimited = (view: Pick<ImportRunView, 'sources' | 'split'> | null): ImportSourceView[] =>
  !view || view.split ? [] : view.sources.filter((source) => !!source.row_limit);

/** Polling delays while the stream is down or for other readers (backoff, §13.1). */
export const IMPORT_POLL_MS: readonly number[] = [2_000, 4_000, 8_000, 15_000, 30_000];

/** Consecutive stream drops before «Perdimos la conexión» (§14.6). */
export const IMPORT_SSE_FAILURES_BEFORE_NOTICE = 3;

/**
 * State of the import open in this tab (ODD §14.11): the server view, the
 * files being uploaded, progress over SSE with polling as backup and the
 * shared actions (analyze, discard, remove the hint). Provided by the
 * imports shell, so it survives the `new` → `:public_id` replace and the
 * screens only read signals.
 */
@Injectable()
export class ImportRunStore {
  private readonly api = inject(ImportRunApi);
  private readonly analyzeApi = inject(AnalyzeApi);
  private readonly sse = inject(ImportProgressSse);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  private readonly viewSig = signal<ImportRunView | null>(null);
  private readonly loadStateSig = signal<ImportLoadState>('idle');
  private readonly filesSig = signal<ImportLocalFile[]>([]);
  private readonly progressSig = signal<ImportProgressEvent | null>(null);
  private readonly connectionLostSig = signal(false);
  private readonly autoStartingSig = signal(false);
  private readonly busySig = signal<'create' | 'analyze' | 'split' | ImportLargeMode | 'resume' | 'ai' | 'discard' | 'hint' | null>(null);
  private readonly entrySig = signal<{
    context: ImportTargetKey | null;
    movement: MovementKind | null;
    returnTo: string | null;
    from: string | null;
    conversation: string | null;
  }>({
    context: null,
    movement: null,
    returnTo: null,
    from: null,
    conversation: null,
  });

  readonly view = this.viewSig.asReadonly();
  readonly loadState = this.loadStateSig.asReadonly();
  readonly files = this.filesSig.asReadonly();
  readonly progress = this.progressSig.asReadonly();
  readonly connectionLost = this.connectionLostSig.asReadonly();
  readonly busy = this.busySig.asReadonly();
  /** The batch just stored and is about to start the analysis on its own (no primary meanwhile). */
  readonly autoStarting = this.autoStartingSig.asReadonly();
  /** «¿Descartar esta importación?», asked from the shell or by whoever leaves it without files. */
  readonly discardOpen = signal(false);
  /** Written by hand from «Analizando»: «Revisar» opens it to go on writing. */
  readonly manualTable = signal<ImportManualTable | null>(null);
  /** Table of «Revisar» the person is in; it outlives the screen while another file is analyzed. */
  readonly tableOnScreen = signal<string | null>(null);
  /** Valid `return` of this visit (survives the replace to `:public_id`). */
  readonly returnTo = computed(() => this.entrySig().returnTo);

  /** «Desde: <módulo>»: from the URL before the import exists, then from the server. */
  readonly contextHint = computed<ImportTargetKey | null>(() => {
    const view = this.viewSig();
    if (view) return view.context_hint ?? null;
    return this.entrySig().context;
  });

  readonly uploading = computed(() => this.filesSig().some((file) => file.status === 'uploading'));
  readonly sourcesWithNotice = computed(() => {
    const view = this.viewSig();
    // Already divided: its row cap is no longer something to see.
    return (view?.sources ?? []).filter((source) =>
      importSourceHasNotice(view?.split ? { ...source, row_limit: undefined } : source),
    );
  });
  /** A source over one of the row caps: the UI never analyzes it (D6). */
  readonly rowLimitPending = computed(() => importRowLimited(this.viewSig()).length > 0);

  /** Changes when the import on screen is another one: what was asked before no longer applies. */
  private visit = 0;
  private headingFocus = false;
  private readonly removing = new Set<number>();
  private creating: Promise<ImportRunView | null> | null = null;
  private nextFileId = 1;
  private pastedCount = 0;
  private watcher: Subscription | null = null;
  private watchedKey: string | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollStep = 0;
  private streamOpen = false;
  /** Consecutive stream drops and whether the last backup poll answered (§14.6 «SSE caído»). */
  private streamFailures = 0;
  private pollAnswered = true;
  private readonly uploads = new Map<number, Subscription>();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.stopWatching();
      this.uploads.forEach((upload) => upload.unsubscribe());
      this.uploads.clear();
    });
  }

  /** Reads the entry query params; invalid values and modules or movements still off are ignored. */
  setEntry(params: ImportEntryParams): void {
    this.entrySig.set({
      context: isImportTargetKey(params.context) && importTargetEnabled(params.context) ? params.context : null,
      movement: isImportMovementKind(params.movement) && importMovementEnabled(params.movement) ? params.movement : null,
      returnTo: isValidImportReturn(params.return) ? params.return : null,
      from: typeof params.from === 'string' && params.from.length <= 40 ? params.from : null,
      conversation:
        typeof params.conversation === 'string' && /^[\w-]{1,64}$/.test(params.conversation)
          ? params.conversation
          : null,
    });
  }

  /** Back to an empty «Subir» (route `new`). */
  reset(): void {
    this.tableOnScreen.set(null);
    this.visit += 1;
    this.discardOpen.set(false);
    this.manualTable.set(null);
    this.stopWatching();
    this.uploads.forEach((upload) => upload.unsubscribe());
    this.uploads.clear();
    this.viewSig.set(null);
    this.filesSig.set([]);
    this.progressSig.set(null);
    this.connectionLostSig.set(false);
    this.autoStartingSig.set(false);
    this.loadStateSig.set('idle');
  }

  /** Opens an import by `public_id` (reload, bell, Vex link, history). */
  async load(publicId: string): Promise<void> {
    const current = this.viewSig();
    if (current?.public_id === publicId) {
      // Just created here (`new` → `:public_id`): the upload batch refreshes on its own.
      if (this.creating || this.uploading()) return;
      await this.refresh();
      return;
    }
    this.reset();
    this.loadStateSig.set('loading');
    const visit = this.visit;
    try {
      const view = await firstValueFrom(this.api.get(publicId));
      if (visit !== this.visit) return;
      this.setView(view);
      this.loadStateSig.set('ready');
    } catch (error) {
      if (visit !== this.visit) return;
      const status = (error as { status?: number })?.status;
      this.loadStateSig.set(status === 404 || status === 403 ? 'not_found' : 'error');
    }
  }

  /**
   * Re-reads the server view; a failure keeps the last one on screen. `true`
   * when the server answered. An answer of an import that is no longer open
   * (discarded or left meanwhile), or older than what is on screen, is ignored.
   */
  async refresh(): Promise<boolean> {
    const current = this.viewSig();
    if (!current) return false;
    const visit = this.visit;
    try {
      const view = await firstValueFrom(this.api.get(current.public_id));
      const open = this.viewSig();
      if (visit !== this.visit || !open || view.revision < open.revision) return true;
      this.setView(view);
      this.loadStateSig.set('ready');
      return true;
    } catch {
      // The next poll or the stream tries again.
      return false;
    }
  }

  /**
   * Drop, picker, paste or «Pegar texto». The import is created with the
   * first file; when the whole batch is stored and no file brings a notice
   * (`error`, `duplicate_of`, `row_limit`) the analysis starts on its own;
   * the same when they join an import that waits for the person about AI.
   * `replaces`: the file they correct («Subir versión corregida»).
   */
  async addFiles(files: readonly File[], replaces?: number): Promise<void> {
    if (files.length === 0) return;
    const accepted = this.screenFiles(files, replaces);
    if (accepted.length === 0) return;
    const batchHasReject = accepted.length < files.length;

    // Files dropped while the import is being created join that same import.
    this.creating ??= this.viewSig() ? null : this.createImport();
    const view = this.viewSig() ?? (await this.creating);
    this.creating = null;
    if (!view) {
      this.filesSig.update((list) => list.filter((entry) => !accepted.some((a) => a.entry.id === entry.id)));
      return;
    }

    const results = await Promise.all(
      accepted.map(({ file, entry }) => this.uploadOne(view.public_id, file, entry.id, replaces)),
    );
    const batchClean = !batchHasReject && results.every(Boolean);
    // A clean batch hides «Analizar N archivos» until it knows whether it starts alone.
    if (batchClean) this.autoStartingSig.set(true);
    try {
      await this.refresh();
      const current = this.viewSig();
      // Another batch still uploading decides when it finishes (§14.4: the whole batch stored).
      if (!current || this.uploading()) return;
      const added = importWaitsForAi(current)
        ? current.sources.filter((source) => source.status === 'pending_analysis')
        : current.status === 'uploaded'
          ? current.sources
          : [];
      if (batchClean && added.length > 0 && !added.some(importSourceHasNotice)) await this.analyze();
    } finally {
      this.autoStartingSig.set(false);
    }
  }

  /** «Pegar texto» → a `.txt` file of the import. */
  addText(text: string): Promise<void> {
    if (text.trim().length === 0) return Promise.resolve();
    this.pastedCount += 1;
    const file = new File([text], IMPORT_UPLOAD_COPY.pastedFileName(this.pastedCount), {
      type: 'text/plain',
    });
    return this.addFiles([file]);
  }

  /** «x» of a local line: aborts an upload in flight or forgets a rejected file. */
  async removeFile(fileId: number): Promise<void> {
    const entry = this.filesSig().find((file) => file.id === fileId);
    if (!entry) return;
    this.uploads.get(fileId)?.unsubscribe();
    this.uploads.delete(fileId);
    if (entry.source_id !== null) {
      await this.removeSource(entry.source_id);
      return;
    }
    this.filesSig.update((list) => list.filter((file) => file.id !== fileId));
  }

  /** Revision an edit of the preview left: the next one is sent with it, before the view is read again. */
  adoptRevision(publicId: string, revision: number): void {
    const view = this.viewSig();
    if (view?.public_id === publicId && revision > view.revision) this.viewSig.set({ ...view, revision });
  }

  /**
   * «Quitar» / «Quitar archivo» of a stored file, with the revision on
   * screen. When it is the only file of a draft nobody analyzed, the draft is
   * discarded and «Subir» starts empty again, keeping the «Desde: <módulo>»
   * hint and the `return`; already analyzed, it asks to discard the import.
   */
  async removeSource(sourceId: number): Promise<void> {
    const view = this.viewSig();
    if (!view) return;
    const others = view.sources.filter((source) => source.source_id !== sourceId);
    if (others.length === 0 && view.status !== 'uploaded') {
      this.discardOpen.set(true);
      return;
    }
    if (this.removing.has(sourceId)) return;
    this.removing.add(sourceId);
    try {
      if (others.length === 0 && view.status === 'uploaded') {
        // Read before `goToNew` resets the view: on `:public_id` the hint lives only there.
        const context = this.contextHint();
        await firstValueFrom(this.api.cancel(view.public_id));
        await this.goToNew(context);
        return;
      }
      await firstValueFrom(this.api.removeSource(view.public_id, sourceId, view.revision));
      this.filesSig.update((list) => list.filter((file) => file.source_id !== sourceId));
      await this.refresh();
    } catch (error) {
      const { errorCode, devMessage } = parseApiError(error);
      if (errorCode === 'IMPORT_RUN_REVISION_CONFLICT') {
        await this.refresh();
        this.toast.info(IMPORT_REVIEW_COPY.removeAfterChanges);
      } else {
        // A 409 says why this file cannot leave now; the rest is a failure.
        const refused = (error as { status?: number })?.status === 409 && !!devMessage;
        this.toast.error(refused ? devMessage : IMPORT_UPLOAD_COPY.removeError);
      }
    } finally {
      this.removing.delete(sourceId);
    }
  }

  /**
   * «Analizar N archivos» (also «Analizar igual»). A 409
   * `IMPORT_RUN_ROW_LIMIT` re-reads the import so its banner comes back.
   */
  async analyze(): Promise<void> {
    const view = this.viewSig();
    // The UI never analyzes with `row_limit` unresolved (§14.4); the server answers 409 anyway.
    if (!view || this.busySig() || this.rowLimitPending()) return;
    this.busySig.set('analyze');
    try {
      const started = await firstValueFrom(this.api.analyze(view.public_id, view.revision));
      this.patchView({
        status: started.status,
        revision: started.revision,
        needs_input_reason: null,
      });
      // The last stage of the previous analysis says nothing about this one.
      this.progressSig.set(null);
      this.filesSig.set([]);
      void this.refresh();
    } catch (error) {
      const code = parseApiError(error).errorCode;
      if (code === 'IMPORT_RUN_ROW_LIMIT' || code === 'IMPORT_RUN_REVISION_CONFLICT') {
        await this.refresh();
      } else {
        this.toast.error(IMPORT_UPLOAD_COPY.analyzeError);
      }
    } finally {
      this.busySig.set(null);
    }
  }

  /**
   * «Dividir en 2 importaciones»: this import keeps part 1 and its analysis
   * starts at once; the server never divides it twice.
   */
  async split(): Promise<boolean> {
    const view = this.viewSig();
    if (!view || view.split || this.busySig()) return false;
    const visit = this.visit;
    this.busySig.set('split');
    try {
      await firstValueFrom(this.api.split(view.public_id));
      if (visit !== this.visit) return false;
      this.progressSig.set(null);
      this.filesSig.set([]);
      await this.refresh();
      return true;
    } catch (error) {
      if (visit !== this.visit) return false;
      await this.refresh();
      const { devMessage } = parseApiError(error);
      const refused = (error as { status?: number })?.status === 409 && !!devMessage;
      this.toast.error(refused ? devMessage : IMPORT_REVIEW_COPY.splitError);
      return false;
    } finally {
      this.busySig.set(null);
    }
  }

  /** «Guardar todo para consulta» or «Cargar los asientos por periodos», for a file over the reading cap (u6-12). */
  async chooseLarge(mode: ImportLargeMode): Promise<void> {
    const view = this.viewSig();
    if (!view || view.split) return;
    await this.sendLarge(mode, this.api.chooseLarge(view.public_id, mode, view.revision), IMPORT_LARGE_COPY.chooseError);
  }

  /** «Continuar» with the parts that are left (u6-12). */
  async resumePeriods(): Promise<void> {
    const view = this.viewSig();
    if (!view?.split?.periods) return;
    const visit = this.visit;
    let part: { public_id: string; part: number } | undefined;
    await this.sendLarge('resume', this.api.resumePeriods(view.public_id).pipe(tap((made) => (part = made))), IMPORT_LARGE_COPY.resumeError);
    // The first part made again is reviewed and confirmed again: it opens there.
    if (visit === this.visit && part?.part === 1 && part.public_id !== view.public_id) await this.router.navigate([IMPORTS_BASE_ROUTE, part.public_id]);
  }

  private async sendLarge(busy: ImportLargeMode | 'resume', request: Observable<unknown>, failed: string): Promise<void> {
    if (this.busySig()) return;
    const visit = this.visit;
    this.busySig.set(busy);
    try {
      await firstValueFrom(request);
      if (visit !== this.visit) return;
      this.progressSig.set(null);
      this.filesSig.set([]);
      await this.refresh();
    } catch (error) {
      if (visit !== this.visit) return;
      await this.refresh();
      const { devMessage } = parseApiError(error);
      this.toast.error((error as { status?: number })?.status === 409 && devMessage ? devMessage : failed);
    } finally {
      this.busySig.set(null);
    }
  }

  /** «Descartar» another open import that keeps this one from being analyzed. */
  async discardOther(publicId: string): Promise<boolean> {
    try {
      await firstValueFrom(this.api.cancel(publicId));
      await this.refresh();
      return true;
    } catch {
      this.toast.error(IMPORT_COMMON_COPY.discardError);
      return false;
    }
  }

  /** The whole view as an edit answered it. */
  adoptView(view: ImportRunView): void {
    const open = this.viewSig();
    if (open?.public_id === view.public_id && view.revision >= open.revision) this.setView(view);
  }

  /**
   * Corrections of the person that leaving out those pages would take (without
   * `asked`: that «Seguir sin IA» would). `null` when they could not be known,
   * and it says so: they are never taken in silence.
   */
  async editsLost(asked?: readonly ImportPagesOfSource[]): Promise<number | null> {
    const id = this.viewSig()?.public_id;
    if (!id) return null;
    const visit = this.visit;
    try {
      let lost = 0;
      for (const pages of asked ?? [undefined]) lost += await firstValueFrom(this.api.editsLost(id, pages));
      return visit === this.visit ? lost : null;
    } catch {
      if (visit === this.visit) this.toast.error(IMPORT_REVIEW_COPY.editsLost.error);
      return null;
    }
  }

  /** Permission to read with AI: read (all or some pages), later or without AI. `null` when it was not saved. */
  readWithAi(answer: ImportAiReadAnswer): Promise<ImportAiAnswerResult | null> {
    return this.answerAi(
      (view) => this.analyzeApi.read(view.public_id, view.revision, answer),
      // The pages left out of the ranges will not be read: the progress counts without them from the start.
      ({ sources }) => (answer.mode === 'range' ? sourcesInRanges(sources, answer.ranges ?? []) : sources),
    );
  }

  /** «Reanudar ahora» / «Reanudar a las 15:40». Only ever called from a click of the person (SP8). */
  resumeAi(atReset: boolean): Promise<ImportAiAnswerResult | null> {
    return this.answerAi((view) => this.analyzeApi.resume(view.public_id, view.revision, atReset));
  }

  private async answerAi(
    send: (view: ImportRunView) => Observable<ImportAiAnswerResult>,
    sourcesAfter: (view: ImportRunView) => ImportSourceView[] = ({ sources }) => sources,
  ): Promise<ImportAiAnswerResult | null> {
    const view = this.viewSig();
    if (!view || this.busySig()) return null;
    const visit = this.visit;
    this.busySig.set('ai');
    try {
      const result = await firstValueFrom(send(view));
      if (visit !== this.visit) return null;
      const { status, revision, needs_input_reason } = result;
      this.progressSig.set(null);
      this.patchView({
        status,
        revision,
        needs_input_reason,
        sources: sourcesAfter(view),
        ...(status === 'analyzing' ? { eta_range: null, message_key: 'imports.progress.reading_ai' } : {}),
      });
      void this.refresh();
      return result;
    } catch (error) {
      if (visit !== this.visit) return null;
      await this.refresh();
      this.toast.error(aiAnswerErrorText(error));
      return null;
    } finally {
      this.busySig.set(null);
    }
  }

  /** «Descartar» confirmed: `cancel` and the closure «Descartaste esta importación». */
  async discard(): Promise<boolean> {
    const view = this.viewSig();
    if (!view || this.busySig()) return false;
    this.busySig.set('discard');
    try {
      const cancelled = await firstValueFrom(this.api.cancel(view.public_id));
      // Whatever was being read still says it is alive.
      this.visit += 1;
      this.setView(cancelled);
      this.uploads.forEach((upload) => upload.unsubscribe());
      this.uploads.clear();
      this.filesSig.set([]);
      return true;
    } catch {
      this.toast.error(IMPORT_COMMON_COPY.discardError);
      await this.refresh();
      return false;
    } finally {
      this.busySig.set(null);
    }
  }

  /** «x» of «Desde: <módulo>»: drops `context` from the URL or `PATCH context_hint: null`. */
  async removeContextHint(): Promise<void> {
    const view = this.viewSig();
    if (!view) {
      this.entrySig.update((entry) => ({
        ...entry,
        context: null,
        movement: null,
      }));
      await this.router.navigate([], {
        queryParams: { context: null, movement: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
      return;
    }
    this.busySig.set('hint');
    try {
      this.setView(await firstValueFrom(this.api.patch(view.public_id, { context_hint: null })));
    } catch {
      this.toast.error(IMPORT_UPLOAD_COPY.hintError);
    } finally {
      this.busySig.set(null);
    }
  }

  /** `new?context=…&return=…` again («Subir de nuevo»). */
  async goToNew(context: ImportTargetKey | null = this.contextHint()): Promise<void> {
    const entry = this.entrySig();
    this.reset();
    // «Subir» is painted by another component: it takes the focus this one loses.
    this.headingFocus = true;
    await this.router.navigate([IMPORTS_BASE_ROUTE, 'new'], {
      queryParams: {
        context: context ?? undefined,
        return: entry.returnTo ?? undefined,
      },
    });
  }

  /** `true` once, for the screen that opens after `goToNew`. */
  takeHeadingFocus(): boolean {
    const wanted = this.headingFocus;
    this.headingFocus = false;
    return wanted;
  }

  // ─── Internals ───────────────────────────────────────────────────────────

  private setView(view: ImportRunView): void {
    this.viewSig.set(view);
    this.syncWatcher(view);
  }

  private patchView(patch: Partial<ImportRunView>): void {
    const current = this.viewSig();
    if (current) this.setView({ ...current, ...patch });
  }

  /** Local checks before uploading: format, size and counts (§12.1). */
  private screenFiles(files: readonly File[], replaces?: number): { file: File; entry: ImportLocalFile }[] {
    const accepted: { file: File; entry: ImportLocalFile }[] = [];
    // The corrected file takes the place of the one it replaces.
    const stored = (this.viewSig()?.sources ?? []).filter((source) => source.source_id !== replaces);
    const liveLocal = this.filesSig().filter((file) => file.status === 'uploading');
    let count = stored.length + liveLocal.length;
    let bytes =
      stored.reduce((sum, source) => sum + (source.size ?? 0), 0) +
      liveLocal.reduce((sum, file) => sum + file.size, 0);
    const added: ImportLocalFile[] = [];
    // One big file goes alone in its import, whatever it weighs.
    const maxBytesPerRun = IMPORT_ENABLED_SCOPE.large_files ? IMPORT_ARCHIVE_MAX_BYTES : IMPORT_LIMITS.maxBytesPerRun;

    for (const file of files) {
      const format = importFormatOf(file.name);
      const extension = importFileExtension(file.name);
      let error: string | null = null;
      if (!format || !importFormatEnabled(extension)) error = importFormatOffMessage(extension);
      else if (file.size === 0) error = IMPORT_FILE_ERROR_COPY.empty;
      else if (file.size > maxBytesOf(format, extension)) error = IMPORT_FILE_ERROR_COPY.tooBig(megabytes(maxBytesOf(format, extension)));
      else if (count >= IMPORT_LIMITS.maxFilesPerRun)
        error = IMPORT_FILE_ERROR_COPY.tooMany(IMPORT_LIMITS.maxFilesPerRun);
      else if (bytes + file.size > maxBytesPerRun)
        error = IMPORT_FILE_ERROR_COPY.runTooBig(megabytes(maxBytesPerRun));

      const entry: ImportLocalFile = {
        id: this.nextFileId++,
        name: file.name,
        size: file.size,
        format,
        status: error ? 'rejected' : 'uploading',
        percent: 0,
        error,
        source_id: null,
      };
      added.push(entry);
      if (!error) {
        count += 1;
        bytes += file.size;
        accepted.push({ file, entry });
      }
    }
    this.filesSig.update((list) => [...list, ...added]);
    return accepted;
  }

  /** `POST store/imports` and the URL moves to `:public_id` keeping `return`. */
  private async createImport(): Promise<ImportRunView | null> {
    const entry = this.entrySig();
    this.busySig.set('create');
    try {
      const view = await firstValueFrom(
        this.api.create(
          entry.context
            ? {
                module: entry.context,
                ...(entry.movement ? { movement: entry.movement } : {}),
                ...(entry.context === 'org_inventory_adjustments' ? { scope: 'organization' as const } : {}),
              }
            : null,
        ),
      );
      this.setView(view);
      this.loadStateSig.set('ready');
      await this.router.navigate([IMPORTS_BASE_ROUTE, view.public_id], {
        replaceUrl: true,
        queryParams: {
          return: entry.returnTo ?? undefined,
          from: entry.from ?? undefined,
          conversation: entry.conversation ?? undefined,
        },
      });
      return view;
    } catch {
      this.toast.error(IMPORT_UPLOAD_COPY.createError);
      return null;
    } finally {
      this.busySig.set(null);
    }
  }

  private uploadOne(publicId: string, file: File, fileId: number, replaces?: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const update = (patch: Partial<ImportLocalFile>): void =>
        this.filesSig.update((list) => list.map((entry) => (entry.id === fileId ? { ...entry, ...patch } : entry)));
      const subscription = this.api.upload(publicId, file, replaces).subscribe({
        next: (progress) => {
          if (progress.kind === 'progress') update({ percent: progress.percent });
          else
            update({
              status: 'uploaded',
              percent: 100,
              source_id: progress.source_id,
            });
        },
        error: (error: unknown) => {
          this.uploads.delete(fileId);
          update({ status: 'failed', ...uploadFailure(error) });
          resolve(false);
        },
        complete: () => {
          this.uploads.delete(fileId);
          resolve(true);
        },
      });
      // Removing the line aborts the upload; the batch then goes on without it.
      subscription.add(() => {
        if (this.uploads.has(fileId)) {
          this.uploads.delete(fileId);
          resolve(false);
        }
      });
      if (!subscription.closed) this.uploads.set(fileId, subscription);
    });
  }

  /** Follows an import while the server works on it: SSE for its author, polling for the rest. */
  private syncWatcher(view: ImportRunView): void {
    const inFlight = IMPORT_IN_FLIGHT_STATUSES.includes(view.status);
    const key = inFlight ? `${view.public_id}:${view.actor?.is_me === false ? 'poll' : 'sse'}` : null;
    if (key === this.watchedKey) return;
    this.stopWatching();
    if (!key) return;
    this.watchedKey = key;
    this.pollStep = 0;
    if (view.actor?.is_me === false) {
      this.schedulePoll();
      return;
    }
    this.watcher = this.sse.watch(view.public_id).subscribe((signal) => {
      if (signal.kind === 'open') {
        this.streamOpen = true;
        this.streamFailures = 0;
        this.pollAnswered = true;
        this.connectionLostSig.set(false);
        this.clearPoll();
        // Whatever happened while disconnected.
        void this.refresh();
      } else if (signal.kind === 'error') {
        this.streamOpen = false;
        this.streamFailures = signal.failures;
        this.updateConnectionLost();
        if (!this.pollTimer) this.schedulePoll();
      } else {
        this.onProgress(signal.event);
      }
    });
    // Until the stream opens, polling covers the screen.
    if (!this.streamOpen) this.schedulePoll();
  }

  private onProgress(event: ImportProgressEvent): void {
    const view = this.viewSig();
    if (!view || event.public_id !== view.public_id) return;
    this.progressSig.set(event);
    if (event.status !== view.status || event.needs_input_reason !== view.needs_input_reason) {
      void this.refresh();
      return;
    }
    this.viewSig.set({
      ...view,
      counters: event.counters ?? view.counters,
      ...(event.load_modules ? { load_modules: event.load_modules } : {}),
      eta_range: event.eta_range,
      message_key: event.message_key || view.message_key,
    });
  }

  private schedulePoll(): void {
    this.clearPoll();
    const delay = IMPORT_POLL_MS[Math.min(this.pollStep, IMPORT_POLL_MS.length - 1)];
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.poll();
    }, delay);
  }

  private async poll(): Promise<void> {
    const before = this.viewSig();
    this.pollAnswered = await this.refresh();
    this.updateConnectionLost();
    const after = this.viewSig();
    if (!after || !this.watchedKey || this.streamOpen) return;
    const changed =
      before?.status !== after.status ||
      before?.revision !== after.revision ||
      before?.message_key !== after.message_key;
    this.pollStep = changed ? 0 : this.pollStep + 1;
    if (IMPORT_IN_FLIGHT_STATUSES.includes(after.status)) this.schedulePoll();
  }

  /**
   * «Perdimos la conexión; seguimos intentando» only when the stream dropped
   * 3 times AND the backup polling does not answer either (§14.6 «SSE caído»).
   */
  private updateConnectionLost(): void {
    this.connectionLostSig.set(
      !this.streamOpen && this.streamFailures >= IMPORT_SSE_FAILURES_BEFORE_NOTICE && !this.pollAnswered,
    );
  }

  private clearPoll(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  private stopWatching(): void {
    this.watcher?.unsubscribe();
    this.watcher = null;
    this.watchedKey = null;
    this.streamOpen = false;
    this.streamFailures = 0;
    this.pollAnswered = true;
    this.clearPoll();
    this.connectionLostSig.set(false);
  }
}
