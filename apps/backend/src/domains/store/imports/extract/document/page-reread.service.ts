import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { DocumentPagesService } from '@common/ai-ingest/documents/document-pages.service';
import { isS3NotFoundError, S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AiPoolService } from '../../../subscriptions/services/ai-pool.service';
import { ImportSourceArchiveService } from '../../archive/import-source-archive.service';
import { AiConsentService, composeProviderNote } from '../../ai/ai-consent.service';
import { freeTextFallbackTokens, IMPORT_AI_FALLBACK_TOKENS, withAiMargin } from '../../ai/import-ai-cost-estimator';
import { AiEstimatePort, type ImportAiWork } from '../../analysis/ai-estimate.port';
import { aiTableKeyOf, halfReadOf } from '../../analysis/import-half-read';
import { ImportAiLaneDispatcher } from '../../analysis/import-ai-lane.dispatcher';
import type { ImportRereadMark } from '../../analysis/import-reread-rescue.service';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import {
  importAiBatchDedupId,
  type ImportAiBatch,
  type ImportAiEstimate,
  type ImportAiEstimatePage,
  type ImportAiRangeInvalidReason,
} from '../../contracts/imports-contract';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { STAGING_IGNORED_TABLE_STATUSES, type StagingRunRecord } from '../../staging/staging.types';
import { isZip, lostChoices, lostLayoutOps, nextAiBatchAttempt, stagedTablesOfPages } from './generic-document.extractor';
import { importPageS3Key, importPagesS3Prefix, preparePhotoPage, writePageObjects, type PageObjectStore } from './page-range.preparer';
import {
  documentPageCount,
  failedAiPages,
  handwrittenPages,
  improvablePages,
  isRereadablePage,
  rereadPageMode,
  type HandwrittenTable,
  type RereadPageMode,
  type RereadSource,
} from './reread-pages';

/** Mini-estimate of a page with native text (§7.3), without calibration. */
export const IMPORT_AI_REREAD_TOKENS = { text: 3_000, 'text+image': 6_000 } as const;
/** Page text in the body of the viewer (§7.6); the rest is cut. */
export const IMPORT_PAGE_TEXT_MAX_CHARS = 20_000;
/** Life of the signed URL of a page image. */
export const IMPORT_PAGE_IMAGE_URL_SECONDS = 5 * 60;

/** Whether the server ran out of memory, however deep in the causes of `error`. */
function isOutOfMemory(error: unknown): boolean {
  for (let at = error, depth = 0; at instanceof Error && depth < 5; at = (at as { cause?: unknown }).cause, depth += 1) {
    if ((at as NodeJS.ErrnoException).code === 'ENOMEM') return true;
    // V8, libvips and the surface of the canvas, in that order. The sizes of a surface
    // are checked before asking for it (`DocumentPagesService`): it only fails for memory.
    if (/out of memory|allocation failed|(?:cannot|unable to|failed to) allocate|create skia surface failed/i.test(at.message)) return true;
  }
  return false;
}

const NO_AI_PLAN_MESSAGE = 'Tu plan no incluye saldo de IA: escribe la página a mano o exclúyela.';
const NOTHING_TO_REREAD_MESSAGE = 'No hay páginas para volver a leer.';
const ORIGINAL_GONE_MESSAGE = 'Ya no tenemos el archivo original de esas páginas, así que no se pueden volver a leer.';

export interface ImportPageRef {
  source_id: number;
  n: number;
}

export type ImportRereadSelector = 'failed_ai' | 'improvable';

/** `POST store/imports/:public_id/pages/reread` (§7.6). */
export interface ImportPageRereadRequest {
  revision: number;
  confirm_replace?: boolean;
  pages?: ImportPageRef[];
  selector?: ImportRereadSelector;
}

export interface ImportPageRereadPreview {
  pages: (ImportPageRef & { mode: RereadPageMode })[];
  estimate: ImportAiEstimate;
  rows_replaced: number;
  /** Pages of the `selector` beyond the limit of one call: they need another one. */
  pages_left: number;
  /**
   * What the person did there: cells changed, rows left out, adjustments of
   * the table, and the columns and module chosen that the new one cannot keep.
   */
  edits_lost: number;
  provider_note: string | null;
}

export type ImportPageRereadResult =
  | ImportPageRereadPreview
  | (ImportPageRereadPreview & { revision: number; status: 'analyzing'; needs_input_reason: null });

/** `GET …/sources/:source_id/pages/:n`. */
export interface ImportPageView {
  image_url?: string;
  text?: string;
  text_truncated?: boolean;
  /** Why there is nothing to show, in words for the person. Only without image and text. */
  message?: string;
}

const WORD_NOT_SHOWN_MESSAGE =
  'Un archivo de Word no se puede ver aquí por páginas. Para revisar lo que dice, ábrelo en tu computador y compáralo con las filas leídas.';
const PAGE_NOT_SHOWN_MESSAGE = 'No pudimos mostrar esta página. Para revisar lo que dice, abre tu archivo y compáralo con las filas leídas.';

/**
 * How long the note of a page that could not be drawn holds. The PDF reader
 * answers the same for a broken page and for a server without memory, so the
 * note is not forever: later on, one visit tries again.
 */
export const IMPORT_PAGE_NOT_DRAWN_MS = 60 * 60 * 1000;
/** Pages drawn at once by one process: each one holds a whole file in memory. */
export const IMPORT_PAGE_DRAW_CONCURRENCY = 2;
/** Bytes that surely hold the text shown: 3 per UTF-16 unit at most, the BOM and one letter more. */
const PAGE_TEXT_BYTES = 3 * IMPORT_PAGE_TEXT_MAX_CHARS + 8;

/** `not_rereadable` is of this route only (§7.6). */
type RereadRangeReason = Extract<ImportAiRangeInvalidReason, 'unknown_source' | 'out_of_bounds' | 'over_limit'> | 'not_rereadable';

type RereadSourceRow = RereadSource & { size_bytes: bigint | number };

interface Selection {
  source: RereadSourceRow;
  pages: number[];
}

interface AffectedTable {
  id: bigint;
  status: string;
}

const json = (value: unknown) => value as Prisma.InputJsonValue;

/**
 * «Volver a leer páginas» and the page viewer (u4-06, §7.6).
 *
 * - `reread` without `confirm_replace` spends nothing: one estimate, how many
 *   rows and manual edits would go, and the privacy note, for one page or for
 *   the whole lot. With it, the lot is registered as `reread` batches of
 *   `import_sources.ai_batches` (their own estimate and acceptance; the
 *   run's `ai_consent` is never touched) and the AI lane reads them.
 * - `page` serves one page of a stored original: a signed image and the text
 *   in the body, always from the prefix of the run. A file with payroll asks
 *   for the same permissions as its download, but for its author in review.
 */
@Injectable()
export class PageRereadService {
  private readonly logger = new Logger(PageRereadService.name);
  /** Pages being drawn now: whoever asks for one of them waits for the same drawing. */
  private readonly drawing = new Map<string, Promise<boolean>>();
  private drawingNow = 0;
  private readonly waitingToDraw: (() => void)[] = [];

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    private readonly consent: AiConsentService,
    private readonly estimator: AiEstimatePort,
    private readonly pool: AiPoolService,
    private readonly dispatcher: ImportAiLaneDispatcher,
    private readonly s3: S3Service,
    private readonly documents: DocumentPagesService,
    private readonly archive: ImportSourceArchiveService,
  ) {}

  // ─── POST …/pages/reread ──────────────────────────────────────────────────

  async reread(publicId: string, body: ImportPageRereadRequest): Promise<ImportPageRereadResult> {
    if ((body.pages !== undefined) === (body.selector !== undefined)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Envía las páginas (`pages`) o un grupo (`selector`), no ambos.',
      );
    }
    const run = await this.access.authored(publicId);
    if (!(run.status === 'ready' || (run.status === 'needs_input' && run.needs_input_reason === 'decisions'))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    if (body.revision !== run.revision) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: run.revision });
    }
    this.access.assertNoEditInFlight(run);

    const sources = await this.sourcesOf(run);
    const { selection, left } = body.selector
      ? this.select(sources, body.selector)
      : { selection: this.explicit(sources, body.pages ?? []), left: 0 };
    await this.assertBalance(run.store_id);

    const preview = await this.preview(run, selection, left);
    if (!body.confirm_replace) return preview.view;
    return this.start(run, body.revision, selection, preview);
  }

  // ─── GET …/edits-lost ─────────────────────────────────────────────────────

  /**
   * What the person corrected in the read rows that «Excluir página» (`asked`)
   * or «Seguir sin IA» (without it: the pages still waiting for the AI, of
   * which only the half read ones have rows) would take away. Counted row by
   * row like {@link ImportPageRereadPreview.edits_lost}; a row added
   * to what the AI read, or a table written by hand, stays: it does not count. It writes nothing, and it does
   * not need balance nor the original, unlike the dry reread.
   */
  async editsLost(publicId: string, asked?: { source_id: number; pages: readonly number[] }): Promise<{ edits_lost: number }> {
    const run = await this.access.authored(publicId);
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, ...(asked ? { id: asked.source_id } : {}) },
      orderBy: { id: 'asc' },
      select: { id: true, pages_pending: true, ai_batches: true },
    })) as { id: number; pages_pending: number[] | null; ai_batches: unknown }[];
    if (asked && !sources.length) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
    let edits = 0;
    for (const source of sources) {
      const pages = asked ? asked.pages : halfReadOf(source, source.pages_pending ?? []);
      if (!pages.length) continue;
      const read = await stagedTablesOfPages(this.prisma, run.id, source.id, new Set(pages), true);
      for (const { table, rows } of read) {
        // The same tables `dropUnfinishedPages` empties.
        if (!asked && !aiTableKeyOf(pages).test(table.table_key)) continue;
        for (const row of rows) if (row.keyed) edits += row.edits;
      }
    }
    return { edits_lost: edits };
  }

  private async sourcesOf(run: StagingRunRecord): Promise<RereadSourceRow[]> {
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        format_class: true,
        size_bytes: true,
        storage_status: true,
        pages_total: true,
        page_modes: true,
        pages_pending: true,
        pages_failed_ai: true,
        ai_batches: true,
      },
    })) as RereadSourceRow[];
    const manual = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, is_manual: true },
      select: { source_id: true, table_key: true, locator: true, status: true, is_manual: true },
    })) as HandwrittenTable[];
    return sources.map((s) => ({ ...s, handwritten: handwrittenPages(s.id, manual) }));
  }

  /** `failed_ai` / `improvable`: the first pages in file order, up to the limit of one call. */
  private select(sources: RereadSourceRow[], selector: ImportRereadSelector): { selection: Selection[]; left: number } {
    const pagesOf = selector === 'failed_ai' ? failedAiPages : improvablePages;
    const found = sources.map((source) => ({ source, pages: pagesOf(source) })).filter((s) => s.pages.length > 0);
    const stored = found.filter((s) => s.source.storage_status === 'stored');
    if (!stored.length) {
      throw new VendixHttpException(
        ErrorCodes.IMPORT_RUN_STATE_CONFLICT,
        found.length ? ORIGINAL_GONE_MESSAGE : NOTHING_TO_REREAD_MESSAGE,
      );
    }
    let room: number = IMPORT_LIMITS.maxAiPagesPerRun;
    const out: Selection[] = [];
    for (const { source, pages } of stored) {
      const take = pages.slice(0, room);
      room -= take.length;
      if (take.length) out.push({ source, pages: take });
    }
    const total = stored.reduce((sum, s) => sum + s.pages.length, 0);
    return { selection: out, left: total - out.reduce((sum, s) => sum + s.pages.length, 0) };
  }

  private explicit(sources: RereadSourceRow[], pages: readonly ImportPageRef[]): Selection[] {
    const fail = (reason: RereadRangeReason, ref?: ImportPageRef): never => {
      throw new VendixHttpException(ErrorCodes.IMPORT_AI_RANGE_INVALID, undefined, {
        reason,
        ...(ref ? { source_id: ref.source_id, n: ref.n } : {}),
      });
    };
    const bySource = new Map<number, Set<number>>();
    for (const ref of pages) bySource.set(ref.source_id, (bySource.get(ref.source_id) ?? new Set()).add(ref.n));
    const total = [...bySource.values()].reduce((sum, set) => sum + set.size, 0);
    if (total === 0) fail('out_of_bounds');
    if (total > IMPORT_LIMITS.maxAiPagesPerRun) fail('over_limit');
    for (const ref of pages) {
      const source = sources.find((s) => s.id === ref.source_id);
      if (!source) return fail('unknown_source', ref);
      if (!Number.isInteger(ref.n) || ref.n < 1 || ref.n > documentPageCount(source)) fail('out_of_bounds', ref);
      if (!isRereadablePage(source, ref.n)) fail('not_rereadable', ref);
    }
    const selection = sources
      .filter((s) => bySource.has(s.id))
      .map((source) => ({ source, pages: [...(bySource.get(source.id) as Set<number>)].sort((a, b) => a - b) }));
    if (selection.some((s) => s.source.storage_status !== 'stored')) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, ORIGINAL_GONE_MESSAGE);
    }
    return selection;
  }

  private async assertBalance(storeId: number): Promise<void> {
    const balance = await this.consent.balance(storeId);
    if (balance.state !== 'exhausted') return;
    if (balance.blocking_cap === 0) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, NO_AI_PLAN_MESSAGE);
    }
    throw new VendixHttpException(ErrorCodes.IMPORT_AI_QUOTA_STILL_PAUSED, undefined, { resets_at: balance.resets_at });
  }

  // ─── Dry run ──────────────────────────────────────────────────────────────

  private async preview(
    run: StagingRunRecord,
    selection: Selection[],
    left: number,
  ): Promise<{ view: ImportPageRereadPreview; tables: AffectedTable[] }> {
    const estimate = await this.estimateOf(run, selection);
    const tables: AffectedTable[] = [];
    let rows = 0;
    let edits = 0;
    for (const { source, pages } of selection) {
      const affected = await stagedTablesOfPages(this.prisma, run.id, source.id, new Set(pages), true);
      edits += lostChoices(affected);
      for (const found of affected) {
        rows += found.rows.length;
        edits += found.rows.reduce((sum, r) => sum + r.edits, 0);
        // Its rows go to a table without them, also when it keeps other pages.
        if (found.rows.length) edits += lostLayoutOps(found.table);
        if (!STAGING_IGNORED_TABLE_STATUSES.includes(found.table.status)) {
          tables.push({ id: found.table.id, status: found.table.status });
        }
      }
    }
    return {
      view: {
        pages: selection.flatMap(({ source, pages }) =>
          pages.map((n) => ({ source_id: source.id, n, mode: rereadPageMode(source, n) })),
        ),
        estimate,
        pages_left: left,
        rows_replaced: rows,
        edits_lost: edits,
        provider_note: await this.providerNote(selection),
      },
      tables,
    };
  }

  /** §3.4 r10 over the asked pages: a note only when one travels as an image. */
  private async providerNote(selection: Selection[]): Promise<string | null> {
    const asImage = selection
      .map(({ source, pages }) => ({ source, modes: pages.map((n) => ({ n, mode: rereadPageMode(source, n) })) }))
      .map(({ source, modes }) => ({
        // The mode the page really travels in: one without classification goes as an image.
        source: { format_class: source.format_class, page_modes: modes },
        pages: modes.filter((p) => p.mode === 'image' || p.mode === 'text+image').map((p) => p.n),
      }))
      .filter((s) => s.pages.length > 0);
    if (!asImage.length) return null;
    return composeProviderNote(asImage, { openRouter: await this.consent.extractUsesOpenRouter() });
  }

  /** One estimate for the whole lot: scans, photos and texts as in §8.3, native text by §7.3. */
  private async estimateOf(run: StagingRunRecord, selection: Selection[]): Promise<ImportAiEstimate> {
    const work: ImportAiWork[] = [];
    for (const { source, pages } of selection) {
      if (source.format_class === 'pdf') {
        const scans = pages.filter((n) => rereadPageMode(source, n) === 'image');
        if (scans.length) work.push({ source_id: source.id, kind: 'pdf_image_pages', pages: scans });
      } else {
        work.push({ source_id: source.id, kind: source.format_class === 'image' ? 'photo' : 'free_text', pages: [1] });
      }
    }
    const scanned = work.length
      ? await this.estimator.estimate({ run_id: run.id, public_id: run.public_id, store_id: run.store_id, work })
      : null;
    const by_source = selection.map(({ source, pages }) => {
      const known = scanned?.by_source.find((s) => s.source_id === source.id)?.pages ?? [];
      return {
        source_id: source.id,
        pages: pages.map((n): ImportAiEstimatePage => {
          const page = known.find((p) => p.n === n);
          if (page) return page;
          const mode = rereadPageMode(source, n);
          const tokens =
            mode === 'text' || mode === 'text+image'
              ? IMPORT_AI_REREAD_TOKENS[mode]
              : mode === 'free_text'
                ? Math.max(1, freeTextFallbackTokens(Number(source.size_bytes)))
                : IMPORT_AI_FALLBACK_TOKENS.image;
          return { n, mode, tokens };
        }),
      };
    });
    const tokens = by_source.reduce((sum, s) => sum + s.pages.reduce((x, p) => x + p.tokens, 0), 0);
    const tokens_with_margin = withAiMargin(tokens);
    return {
      tokens,
      tokens_with_margin,
      plan_month_percent: await this.planMonthPercent(run.store_id, tokens_with_margin),
      by_source,
    };
  }

  private async planMonthPercent(storeId: number, tokens: number): Promise<number | null> {
    try {
      const status = await this.pool.getStatus(storeId);
      const cap = status?.windows.find((w) => w.key === 'month')?.tokens_cap ?? 0;
      return cap > 0 ? Math.round((tokens / cap) * 10_000) / 100 : null;
    } catch {
      return null;
    }
  }

  // ─── confirm_replace ──────────────────────────────────────────────────────

  private async start(
    run: StagingRunRecord,
    revision: number,
    selection: Selection[],
    { view, tables }: { view: ImportPageRereadPreview; tables: AffectedTable[] },
  ): Promise<ImportPageRereadResult> {
    const acceptedAt = new Date().toISOString();
    const undo = (at: number) => this.rollback(run, at, selection, tables);
    const bumped = await this.access.edit(run, revision, async (next) => {
      const current = (await this.prisma.import_runs.findFirst({
        where: { id: run.id },
        select: { ai_usage: true, ai_pause_seq: true },
      })) as { ai_usage: unknown; ai_pause_seq: number | null } | null;
      // From this write on, whoever finds the run without a reader knows what
      // to put back (`ImportRereadRescueService`).
      const reread: ImportRereadMark = {
        accepted_at: acceptedAt,
        revision: next.revision,
        pause_seq: current?.ai_pause_seq ?? 0,
        tables: Object.fromEntries(tables.map((t) => [t.id.toString(), t.status])),
      };
      const usage = (current?.ai_usage ?? {}) as Record<string, unknown>;
      const moved = await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision: next.revision, status: run.status, ai_usage: { equals: json(usage) } },
        data: { status: 'analyzing', needs_input_reason: null, ai_usage: json({ ...usage, reread }) },
      });
      if ((moved?.count ?? 0) === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      try {
        for (const item of selection) {
          await this.prisma.import_sources.updateMany({
            where: { id: item.source.id, run_id: run.id },
            data: {
              ai_batches: json([
                ...(Array.isArray(item.source.ai_batches) ? item.source.ai_batches : []),
                ...this.batchesOf(run, item, view.estimate, acceptedAt),
              ]),
            },
          });
        }
        if (tables.length) {
          await this.prisma.import_tables.updateMany({
            where: { run_id: run.id, id: { in: tables.map((t) => t.id) } },
            data: { status: 'rereading' },
          });
        }
      } catch (error) {
        await undo(next.revision);
        throw error;
      }
      return next;
    });

    try {
      const queued = await this.dispatcher.enqueueReread(run.id, acceptedAt);
      if (!queued.enqueued) {
        // Cancelled meanwhile: there is nothing to read nor to put back.
        if (queued.reason === 'not_analyzing') throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
        throw new Error(`IMPORT_AI_LANE_NOT_ENQUEUED:${queued.reason}`);
      }
    } catch (error) {
      if (error instanceof VendixHttpException) throw error;
      this.logger.error(`[PageReread] run=${run.public_id} not enqueued: ${(error as Error)?.message ?? error}`);
      await undo(bumped.revision);
      // The revision stays taken: with it the person can try again at once.
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED, undefined, { revision: bumped.revision });
    }
    return { ...view, revision: bumped.revision, status: 'analyzing', needs_input_reason: null };
  }

  /** `reread` batches of ≤ 2 pages with their part of the estimate (§7.6). */
  private batchesOf(
    run: StagingRunRecord,
    { source, pages }: Selection,
    estimate: ImportAiEstimate,
    acceptedAt: string,
  ): ImportAiBatch[] {
    const tokens = new Map(
      estimate.by_source.find((s) => s.source_id === source.id)?.pages.map((p) => [p.n, p.tokens] as const),
    );
    const usage = (run as StagingRunRecord & { ai_usage?: unknown }).ai_usage;
    const out: ImportAiBatch[] = [];
    for (const group of groupsOf(source, pages)) {
      const attempt = nextAiBatchAttempt(run.public_id, source.id, group[0], usage, source.ai_batches);
      out.push({
        pages: group,
        mode: 'reread',
        estimate: group.reduce((sum, n) => sum + (tokens.get(n) ?? 0), 0),
        tokens_in: 0,
        tokens_out: 0,
        calls: 0,
        dedup_id: importAiBatchDedupId(run.public_id, source.id, group[0], attempt),
        status: 'in_flight',
        accepted_by: this.access.context().user_id,
        accepted_at: acceptedAt,
      });
    }
    return out;
  }

  /** The run, its batches and its tables as they were (nothing was asked). */
  private async rollback(
    run: StagingRunRecord,
    revision: number,
    selection: Selection[],
    tables: AffectedTable[],
  ): Promise<void> {
    try {
      const mine = { id: run.id, revision, status: 'analyzing' };
      const still = await this.prisma.import_runs.findFirst({ where: mine, select: { id: true } });
      if (!still) return;
      for (const { source } of selection) {
        await this.prisma.import_sources.updateMany({
          where: { id: source.id, run_id: run.id },
          data: { ai_batches: source.ai_batches == null ? Prisma.DbNull : json(source.ai_batches) },
        });
      }
      for (const table of tables) {
        await this.prisma.import_tables.updateMany({
          where: { id: table.id, run_id: run.id, status: 'rereading' },
          data: { status: table.status },
        });
      }
      // The run goes last: it is not editable until everything is back.
      await this.prisma.import_runs.updateMany({
        where: mine,
        data: { status: run.status, needs_input_reason: run.needs_input_reason },
      });
    } catch (error) {
      this.logger.error(`[PageReread] run=${run.public_id} rollback failed: ${(error as Error)?.message ?? error}`);
    }
  }

  // ─── GET …/sources/:source_id/pages/:n ────────────────────────────────────

  async page(publicId: string, sourceId: number, n: number): Promise<ImportPageView> {
    const notFound = () => new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    const run = await this.runOfPage(publicId);
    const source = await this.storedSource(run, sourceId);
    if (!source || !Number.isInteger(n) || n < 1 || n > documentPageCount(source)) throw notFound();
    // Whoever uploaded it is still reviewing what it says.
    const reviewing = run.status === 'uploaded' || run.status === 'analyzing' || this.access.isEditable(run);
    if (!(reviewing && this.access.isAuthor(run))) await this.archive.assertMayShow(run, source.id);

    if (source.format_class === 'text' || source.format_class === 'json') {
      const start = await this.startOf(source.s3_key);
      if (!start) throw notFound();
      // A Word file is stored as `text`: its bytes are not the text.
      if (isZip(start.body)) return { message: WORD_NOT_SHOWN_MESSAGE };
      return cutText(wholeLetters(start.body, start.size), start.size > start.body.length);
    }
    if (source.format_class !== 'pdf' && source.format_class !== 'image') throw notFound();

    const key = (ext: 'jpg' | 'txt') =>
      importPageS3Key(run.organization_id, run.store_id, run.public_id, source.id, n, ext);
    let hasImage = (await this.s3.headObjectMeta(key('jpg'))) !== null;
    if (!hasImage) hasImage = await this.drawOnce(run, source, n);
    const text = (await this.objectOrNull(key('txt')))?.toString('utf8') ?? '';
    if (!hasImage && !text.trim()) return { message: PAGE_NOT_SHOWN_MESSAGE };
    return {
      ...(hasImage ? { image_url: await this.s3.getPresignedUrl(key('jpg'), IMPORT_PAGE_IMAGE_URL_SECONDS) } : {}),
      ...(text.trim() ? cutText(text) : {}),
    };
  }

  /** §4.5 / §11.1: a run of this store, for its author or `store:imports:read`. */
  private async runOfPage(publicId: string): Promise<StagingRunRecord> {
    const ctx = this.access.context();
    const run = UUID_RE.test(publicId)
      ? ((await this.prisma.import_runs.findFirst({
          where: { public_id: publicId.toLowerCase(), store_id: ctx.store_id, organization_id: ctx.organization_id },
        })) as StagingRunRecord | null)
      : null;
    if (!run) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (!this.access.canOpen(run)) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    return run;
  }

  private async storedSource(
    run: StagingRunRecord,
    sourceId: number,
  ): Promise<(RereadSource & { s3_key: string | null }) | null> {
    return (await this.prisma.import_sources.findFirst({
      where: {
        id: sourceId,
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        storage_status: 'stored',
      },
    })) as (RereadSource & { s3_key: string | null }) | null;
  }

  /**
   * One drawing per page however many ask for it at once, and at most
   * {@link IMPORT_PAGE_DRAW_CONCURRENCY} in this process. A page this server
   * could not draw is noted, so the next visit does not bring the whole file
   * again to fail the same way.
   */
  private drawOnce(run: StagingRunRecord, source: RereadSource & { s3_key: string | null }, n: number): Promise<boolean> {
    const id = `${run.id}:${source.id}:${n}`;
    const going = this.drawing.get(id);
    if (going) return going;
    const drawing = (async () => {
      const key = importPageS3Key(run.organization_id, run.store_id, run.public_id, source.id, n, 'jpg');
      if (await this.notedAsNotDrawn(this.notDrawnKey(run, source.id, n))) return false;
      if (this.drawingNow >= IMPORT_PAGE_DRAW_CONCURRENCY) await new Promise<void>((resolve) => this.waitingToDraw.push(resolve));
      else this.drawingNow += 1;
      try {
        // The one before may have finished between the first look and here.
        if ((await this.s3.headObjectMeta(key)) !== null) return true;
        return await this.renderPage(run, source, n);
      } finally {
        // The turn goes to the next one in line, or is free.
        const next = this.waitingToDraw.shift();
        if (next) next();
        else this.drawingNow -= 1;
      }
    })().finally(() => this.drawing.delete(id));
    this.drawing.set(id, drawing);
    return drawing;
  }

  private async notedAsNotDrawn(key: string): Promise<boolean> {
    if ((await this.s3.headObjectMeta(key)) === null) return false;
    const at = Number((await this.objectOrNull(key))?.toString('utf8'));
    return Date.now() - at < IMPORT_PAGE_NOT_DRAWN_MS;
  }

  /** The note of a page that cannot be drawn, with when; it goes with the pages of the import. */
  private notDrawnKey(run: StagingRunRecord, sourceId: number, n: number): string {
    return `${importPagesS3Prefix(run.organization_id, run.store_id, run.public_id)}${sourceId}-${n}.not-drawn`;
  }

  /**
   * A page the AI has not read has no thumbnail: it is drawn now and kept
   * with the others. If the original was deleted meanwhile, what was written
   * goes too: the cleanup of the prefix already passed. `false`: this server
   * cannot draw it (HEIC, a broken page); its text is still served. A failure
   * of S3 is not the page's: it is thrown and the next visit tries again.
   */
  private async renderPage(
    run: StagingRunRecord,
    source: RereadSource & { s3_key: string | null },
    n: number,
  ): Promise<boolean> {
    const original = await this.objectOrNull(source.s3_key);
    if (!original) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    const written: { key: string; versionId: string | null }[] = [];
    let drawn = false;
    /** S3, the clock or the memory of the server failed, not the page: the next visit tries again. */
    let transient = false;
    const store: PageObjectStore = {
      putObjectEncrypted: async (key, body, contentType) => {
        const saved = await this.s3.putObjectEncrypted(key, body, contentType).catch((error: unknown) => {
          transient = true;
          throw error;
        });
        written.push({ key, versionId: saved.versionId });
        if (key.endsWith('.jpg')) drawn = true;
        return saved;
      },
    };
    const target = {
      organization_id: run.organization_id,
      store_id: run.store_id,
      public_id: run.public_id,
      source_id: source.id,
    };
    try {
      if (source.format_class === 'image') await preparePhotoPage(original, store, target);
      else {
        const { pages } = await this.documents.renderPdfPages(original, { pageRange: { from: n, to: n }, maxPages: 1 });
        const page = pages.find((p) => p.page_number === n);
        // Without image, its text is still worth keeping.
        if (page?.data_uri || page?.text) await writePageObjects(store, target, n, page.data_uri ?? null, page.text ?? '');
      }
    } catch (error) {
      const name = (error as Error)?.name ?? 'error';
      if (/timeout|abort/i.test(name) || isOutOfMemory(error)) transient = true;
      this.logger.warn(`[PageReread] run=${run.public_id} source=${source.id} page=${n} not drawn: ${name}`);
    }
    if (!drawn && !transient) {
      await store
        .putObjectEncrypted(this.notDrawnKey(run, source.id, n), Buffer.from(String(Date.now())), 'text/plain')
        .catch(() => this.logger.warn(`[PageReread] run=${run.public_id} source=${source.id} page=${n} not noted`));
    }
    if (written.length && !(await this.storedSource(run, source.id))) {
      for (const object of written) {
        await this.s3
          .deleteFile(object.key, object.versionId ?? undefined)
          .catch(() => this.logger.error(`[PageReread] run=${run.public_id} page object not deleted`));
      }
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    }
    return drawn;
  }

  /** The first bytes of a text and its whole size; `null` when it is not there any more. */
  private async startOf(key: string | null): Promise<{ body: Buffer; size: number } | null> {
    if (!key) return null;
    try {
      return await this.s3.downloadHead(key, PAGE_TEXT_BYTES);
    } catch (error) {
      if (isS3NotFoundError(error)) return null;
      throw error;
    }
  }

  private async objectOrNull(key: string | null): Promise<Buffer | null> {
    if (!key) return null;
    try {
      return await this.s3.downloadFile(key);
    } catch (error) {
      if (isS3NotFoundError(error)) return null;
      throw error;
    }
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Batches of a reread. A page paid in a batch of several that ended without
 * it goes alone: the two together were cut, and would be cut again.
 */
function groupsOf(source: RereadSource, pages: number[]): number[][] {
  const batches = Array.isArray(source.ai_batches) ? (source.ai_batches as ImportAiBatch[]) : [];
  const alone = (n: number) =>
    batches.some((b) => b.pages?.length > 1 && b.pages.includes(n) && b.calls > 0 && (b.split || b.status === 'failed'));
  const out: number[][] = [];
  for (const n of pages) {
    const last = out[out.length - 1];
    if (last && last.length < IMPORT_LIMITS.aiBatchPages && !alone(n) && !alone(last[0])) last.push(n);
    else out.push([n]);
  }
  return out;
}

/** The text of those bytes, without the letter the end of the range cut in half. */
function wholeLetters(body: Buffer, size: number): string {
  if (body.length >= size) return body.toString('utf8');
  let end = body.length;
  // Back to the first byte of the last letter; out if it needs more than there are.
  let start = end - 1;
  while (start > 0 && end - start < 4 && (body[start] & 0xc0) === 0x80) start -= 1;
  const lead = body[start];
  const needs = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  if (needs > end - start) end = start;
  return body.toString('utf8', 0, end);
}

/** `more`: the file goes on after `text`. */
function cutText(text: string, more = false): Pick<ImportPageView, 'text' | 'text_truncated'> {
  const clean = text.replace(/^\uFEFF/, '');
  if (clean.length <= IMPORT_PAGE_TEXT_MAX_CHARS) return { text: clean, ...(more ? { text_truncated: true } : {}) };
  // A letter of two units (an emoji) is not cut in half either.
  const last = clean.charCodeAt(IMPORT_PAGE_TEXT_MAX_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? IMPORT_PAGE_TEXT_MAX_CHARS - 1 : IMPORT_PAGE_TEXT_MAX_CHARS;
  return { text: clean.slice(0, end), text_truncated: true };
}
