import { Injectable, Logger } from '@nestjs/common';
import { S3Service } from '@common/services/s3.service';
import { planStrips } from '@common/ai-ingest/images/image-prep';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import type {
  ImportAiBatch,
  ImportAiEstimate,
  ImportAiEstimatePage,
} from '../contracts/imports-contract';
import {
  AiEstimatePort,
  type ImportAiEstimateRequest,
  type ImportAiWork,
} from '../analysis/ai-estimate.port';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment -- sharp 0.35 types are ESM-only (export default) but CJS runtime exports the function

/**
 * Fallback cost of §7.3 while a mode has fewer than
 * {@link IMPORT_AI_CALIBRATION_MIN_BATCHES} batches of history: an `image`
 * page (scan) and each strip of a photo ≈ 4,5 k tokens; free text costs
 * `2,2 × caracteres/4 + 0,6 k` per batch of ≤ `freeTextBatchChars`.
 */
export const IMPORT_AI_FALLBACK_TOKENS = {
  image: 4_500,
  strip: 4_500,
  free_text_overhead: 600,
  free_text_factor: 2.2,
} as const;

/** `tokens_with_margin = ⌈tokens × 1,2⌉` (§8.3): shown, and the spend cap of what is accepted. */
export const IMPORT_AI_ESTIMATE_MARGIN = 1.2;
/** History of the store used to calibrate (§8.3). */
export const IMPORT_AI_CALIBRATION_DAYS = 30;
/** Below this many saved batches of one mode, §7.3 is used for that mode. */
export const IMPORT_AI_CALIBRATION_MIN_BATCHES = 5;
/** Most recent sources read to calibrate (bounds the query). */
export const IMPORT_AI_CALIBRATION_MAX_SOURCES = 2_000;

/** Modes of `import_sources.ai_batches` that calibrate the mandatory L work. */
type CalibratedMode = 'image' | 'strip' | 'free_text';

/**
 * Average tokens per unit: per page (`image`), per PHOTO (`strip`: one batch
 * per photo, all its strips in one call, `pages: [1]`; the batch does not
 * record how many strips it had) and per batch (`free_text`).
 */
type ModeAverages = Partial<Record<CalibratedMode, number>>;

export function withAiMargin(tokens: number): number {
  return Math.ceil(Math.max(0, tokens) * IMPORT_AI_ESTIMATE_MARGIN);
}

/** §7.3 for free text: batches of `freeTextBatchChars`, each `⌈2,2 × c/4 + 600⌉`. */
export function freeTextFallbackTokens(chars: number): number {
  const total = Math.max(0, Math.floor(chars));
  const size = IMPORT_LIMITS.freeTextBatchChars;
  let tokens = 0;
  for (let start = 0; start < total; start += size) {
    const c = Math.min(size, total - start);
    tokens += Math.ceil(
      (IMPORT_AI_FALLBACK_TOKENS.free_text_factor * c) / 4 + IMPORT_AI_FALLBACK_TOKENS.free_text_overhead,
    );
  }
  return tokens;
}

/** Batches of free text the reader will send (at least one). */
export function freeTextBatchCount(chars: number): number {
  return Math.max(1, Math.ceil(Math.max(0, chars) / IMPORT_LIMITS.freeTextBatchChars));
}

/**
 * Strips a photo is read in, WITHOUT rendering it (§8.3): width, height and
 * EXIF orientation from `sharp(buffer).metadata()` (orientations 5–8 swap
 * width and height) and `max(1, planStrips(w, h).length)` of `image-prep.ts`,
 * which already applies its aspect, overlap and `MAX_IMAGE_STRIPS` rules.
 * An unreadable image counts as one strip (the reader decides later).
 */
export async function photoStripCount(buffer: Buffer): Promise<number> {
  try {
    const meta = await sharp(buffer, { failOn: 'none' }).metadata();
    let width = meta.width ?? 0;
    let height = meta.height ?? 0;
    if ((meta.orientation ?? 1) >= 5) [width, height] = [height, width];
    return Math.max(1, planStrips(width, height).length);
  } catch {
    return 1;
  }
}

/**
 * Estimate of a selection of pages of the stored breakdown (no recalculation,
 * §8.3): `accepted_estimate` of a range, or of the pages still pending.
 */
export function estimateOfSelection(
  estimate: ImportAiEstimate,
  selection: ReadonlyMap<number, ReadonlySet<number>>,
): { tokens: number; tokens_with_margin: number } {
  let tokens = 0;
  for (const source of estimate.by_source) {
    const pages = selection.get(source.source_id);
    if (!pages) continue;
    for (const page of source.pages) if (pages.has(page.n)) tokens += page.tokens;
  }
  return { tokens, tokens_with_margin: withAiMargin(tokens) };
}

/**
 * N of `read_range` (§8.4): how many of the first pending pages, in source
 * and page order, fit in `available` with the margin. It also stops at the
 * per-run limits of 7.4 (`maxAiPagesPerRun` scanned pages, `maxAiImagesPerRun`
 * photos), so the range it suggests is never one `ai-read` rejects.
 */
export function pagesThatFit(estimate: ImportAiEstimate, available: number): number {
  let tokens = 0;
  let count = 0;
  let scanned = 0;
  let photos = 0;
  for (const source of estimate.by_source) {
    for (const page of source.pages) {
      if (withAiMargin(tokens + page.tokens) > available) return count;
      if (page.mode === 'image' && scanned >= IMPORT_LIMITS.maxAiPagesPerRun) return count;
      if (page.mode === 'strip' && photos >= IMPORT_LIMITS.maxAiImagesPerRun) return count;
      if (page.mode === 'image') scanned += 1;
      if (page.mode === 'strip') photos += 1;
      tokens += page.tokens;
      count += 1;
    }
  }
  return count;
}

interface EstimatorSourceRow {
  id: number;
  s3_key: string | null;
  size_bytes: bigint | number;
  format_class: string | null;
  page_modes: unknown;
}

/** `import_sources.page_modes` as `page → mode` (shared with `AiConsentService`). */
export function pageModesOf(value: unknown): Map<number, string> {
  const out = new Map<number, string>();
  if (!Array.isArray(value)) return out;
  for (const entry of value as { n?: unknown; mode?: unknown }[]) {
    if (typeof entry?.n === 'number' && typeof entry.mode === 'string') out.set(entry.n, entry.mode);
  }
  return out;
}

function batchesOf(value: unknown): ImportAiBatch[] {
  return Array.isArray(value) ? (value as ImportAiBatch[]) : [];
}

/**
 * `ImportAiCostEstimator` (u4-04, §7.2 E2e, §8.3): the estimate of the
 * MANDATORY L work only (`image` pages, photos by strips, free text). Asked
 * ONCE by the fast lane when the run enters `needs_input/ai_consent`; the
 * answer is stored as `ai_consent.estimate` and never recalculated on read.
 *
 * - Pages with native text (`text`, `text+image`) NEVER add: E2 already read
 *   them for free; their improvement is the reread's own mini-estimate (§7.6).
 * - Calibration: the store's own `import_sources.ai_batches` of the last 30
 *   days, averaged per mode (saved batches); a mode with < 5 batches uses
 *   §7.3. It never reads `ai_engine_logs` (no page mode there).
 * - `plan_month_percent`: `tokens_with_margin` over the monthly cap of the
 *   plan, fixed now; `null` with cap 0 or an unreadable pool.
 *
 * Read-only: it never calls the AI nor charges the pool (contract of
 * `AiEstimatePort`).
 */
@Injectable()
export class ImportAiCostEstimator extends AiEstimatePort {
  private readonly logger = new Logger(ImportAiCostEstimator.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly pool: AiPoolService,
  ) {
    super();
  }

  async estimate(request: ImportAiEstimateRequest): Promise<ImportAiEstimate | null> {
    const work = request.work.filter((w) => w.pages.length > 0);
    if (work.length === 0) return null;
    const sources = (await this.prisma.import_sources.findMany({
      where: { id: { in: work.map((w) => w.source_id) }, run_id: request.run_id },
      select: { id: true, s3_key: true, size_bytes: true, format_class: true, page_modes: true },
    })) as EstimatorSourceRow[];
    const byId = new Map(sources.map((s) => [s.id, s]));
    const averages = await this.calibration(request.store_id);

    const bySource: ImportAiEstimate['by_source'] = [];
    for (const item of work) {
      const source = byId.get(item.source_id);
      if (!source) continue;
      const pages = await this.pagesOf(item, source, averages);
      if (pages.length) bySource.push({ source_id: item.source_id, pages });
    }
    if (bySource.length === 0) return null;

    const tokens = bySource.reduce((sum, s) => sum + s.pages.reduce((n, p) => n + p.tokens, 0), 0);
    const tokensWithMargin = withAiMargin(tokens);
    return {
      tokens,
      tokens_with_margin: tokensWithMargin,
      plan_month_percent: await this.planMonthPercent(request.store_id, tokensWithMargin),
      by_source: bySource,
    };
  }

  private async pagesOf(
    item: ImportAiWork,
    source: EstimatorSourceRow,
    averages: ModeAverages,
  ): Promise<ImportAiEstimatePage[]> {
    if (item.kind === 'pdf_image_pages') {
      const modes = pageModesOf(source.page_modes);
      const perPage = averages.image ?? IMPORT_AI_FALLBACK_TOKENS.image;
      // Only `image` pages: a page with native text never enters (§7.2 E2).
      return [...new Set(item.pages)]
        .sort((a, b) => a - b)
        .filter((n) => modes.get(n) === 'image')
        .map((n) => ({ n, mode: 'image', tokens: perPage }));
    }
    if (item.kind === 'photo') {
      // With history the store's own mean PER PHOTO is used as is: a saved
      // `strip` batch is a whole photo (`pages: [1]`) and does not record its
      // strips, so multiplying it by strips would count them twice. Without
      // history, §7.3: strips × 4,5 k.
      if (averages.strip !== undefined) return [{ n: 1, mode: 'strip', tokens: averages.strip }];
      const strips = await this.stripsOf(source);
      return [{ n: 1, mode: 'strip', tokens: strips * IMPORT_AI_FALLBACK_TOKENS.strip }];
    }
    // Free text: `size_bytes` bounds the characters from above (UTF-8).
    const chars = Number(source.size_bytes);
    const tokens =
      averages.free_text !== undefined
        ? freeTextBatchCount(chars) * averages.free_text
        : freeTextFallbackTokens(chars);
    return [{ n: 1, mode: 'free_text', tokens: Math.max(1, tokens) }];
  }

  private async stripsOf(source: EstimatorSourceRow): Promise<number> {
    if (!source.s3_key) return 1;
    try {
      return await photoStripCount(await this.s3.downloadFile(source.s3_key));
    } catch (error) {
      this.logger.warn(
        `[ImportAiCostEstimator] source=${source.id} photo not measured: ${(error as Error)?.message ?? error}`,
      );
      return 1;
    }
  }

  /** Averages per mode of the store's saved batches of the last 30 days. */
  private async calibration(storeId: number): Promise<ModeAverages> {
    const since = new Date(Date.now() - IMPORT_AI_CALIBRATION_DAYS * 86_400_000);
    let rows: { ai_batches: unknown }[] = [];
    try {
      rows = (await this.prisma.import_sources.findMany({
        where: { store_id: storeId, created_at: { gte: since } },
        select: { ai_batches: true },
        orderBy: { id: 'desc' },
        take: IMPORT_AI_CALIBRATION_MAX_SOURCES,
      })) as { ai_batches: unknown }[];
    } catch (error) {
      this.logger.warn(
        `[ImportAiCostEstimator] store=${storeId} history unreadable, §7.3 fallback: ${(error as Error)?.message ?? error}`,
      );
      return {};
    }
    const sums: Record<CalibratedMode, { tokens: number; units: number; batches: number }> = {
      image: { tokens: 0, units: 0, batches: 0 },
      strip: { tokens: 0, units: 0, batches: 0 },
      free_text: { tokens: 0, units: 0, batches: 0 },
    };
    for (const row of rows) {
      for (const b of batchesOf(row.ai_batches)) {
        if (b?.status !== 'saved' || !(b.mode in sums)) continue;
        const tokens = Number(b.tokens_in) + Number(b.tokens_out);
        if (!Number.isFinite(tokens) || tokens <= 0) continue;
        const acc = sums[b.mode as CalibratedMode];
        acc.tokens += tokens;
        // `image`: per page; `strip` (a whole photo) and `free_text`: per batch.
        acc.units += b.mode === 'image' ? Math.max(1, Array.isArray(b.pages) ? b.pages.length : 1) : 1;
        acc.batches += 1;
      }
    }
    const out: ModeAverages = {};
    for (const mode of Object.keys(sums) as CalibratedMode[]) {
      const acc = sums[mode];
      if (acc.batches >= IMPORT_AI_CALIBRATION_MIN_BATCHES && acc.units > 0) {
        out[mode] = Math.ceil(acc.tokens / acc.units);
      }
    }
    return out;
  }

  /** Fixed when estimating (§8.3); never follows later pool changes. */
  private async planMonthPercent(storeId: number, tokensWithMargin: number): Promise<number | null> {
    try {
      const status = await this.pool.getStatus(storeId);
      const cap = status?.windows.find((w) => w.key === 'month')?.tokens_cap ?? 0;
      if (!(cap > 0)) return null;
      return Math.round((tokensWithMargin / cap) * 10_000) / 100;
    } catch {
      return null;
    }
  }
}
