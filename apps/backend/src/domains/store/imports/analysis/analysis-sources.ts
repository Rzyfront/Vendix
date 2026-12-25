import type { ImportFormatClass } from '../contracts/imports-contract';
import { IMPORT_ANALYSIS_SOURCES_KEY } from '../staging/staging.types';
import type { ImportAiWork } from './ai-estimate.port';

/** Row of `import_sources` the fast lane reads. */
export interface FastLaneSourceRow {
  id: number;
  s3_key: string | null;
  file_name: string;
  mime: string | null;
  size_bytes: bigint | number;
  sha256?: string;
  /** `stored`, or `pending_upload` while nobody checked what the browser sent to S3. */
  storage_status?: string;
  origin_ref?: string | null;
  format_class?: string | null;
  lane?: string | null;
  row_count_estimate?: number | null;
  pages_pending?: number[] | null;
}

const REPLACES = /^replaces_source:(\d+)$/;

/** The source a corrected file replaces (`origin_ref`), or `null`. */
export function replacedSourceId(source: Pick<FastLaneSourceRow, 'origin_ref'>): number | null {
  const match = REPLACES.exec(source.origin_ref ?? '');
  return match ? Number(match[1]) : null;
}

/** Every source `source` replaces, the nearest first (a file corrected twice). */
export function replacedChain(
  source: FastLaneSourceRow,
  sources: readonly FastLaneSourceRow[],
): number[] {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const chain: number[] = [];
  let next = replacedSourceId(source);
  while (next !== null && next !== source.id && !chain.includes(next)) {
    chain.push(next);
    const row = byId.get(next);
    next = row ? replacedSourceId(row) : null;
  }
  return chain;
}

/** `context.analysis_sources`: the files this «Analizar» covers (empty = all). */
export function analysisSourcesOf(context: unknown): number[] {
  const list =
    context && typeof context === 'object' && !Array.isArray(context)
      ? (context as Record<string, unknown>)[IMPORT_ANALYSIS_SOURCES_KEY]
      : null;
  return Array.isArray(list) ? list.filter((v): v is number => typeof v === 'number') : [];
}

export interface SourceSelection {
  /** Files to read now. */
  selected: FastLaneSourceRow[];
  /** Live files an earlier analysis already covered: not read again. */
  kept: FastLaneSourceRow[];
}

/**
 * Which files an analysis reads: the added or corrected ones when the run
 * says so, every file otherwise, and never one a corrected file replaced.
 * `unfinished` are files of an earlier analysis that never reached the
 * staging (it stopped at a cap): they are read too. `unreadable` are the ones
 * an earlier analysis could not read: a corrected file that failed replaces
 * nothing, the file it was meant for is still the good one.
 */
export function selectAnalysisSources(
  sources: readonly FastLaneSourceRow[],
  only: readonly number[],
  unfinished: ReadonlySet<number>,
  unreadable: ReadonlySet<number> = new Set(),
): SourceSelection {
  // A full analysis reads every file again, the failed ones included.
  const failed = (s: FastLaneSourceRow) => only.length > 0 && unreadable.has(s.id) && !only.includes(s.id);
  const replaced = new Set(sources.filter((s) => !failed(s)).flatMap((s) => replacedChain(s, sources)));
  // A failed correction of a file corrected again since then is history too.
  const live = sources.filter((s) => !replaced.has(s.id) && !(failed(s) && replaced.has(replacedSourceId(s) ?? -1)));
  if (!only.length) return { selected: live, kept: [] };
  const wanted = (s: FastLaneSourceRow) => only.includes(s.id) || unfinished.has(s.id);
  return { selected: live.filter(wanted), kept: live.filter((s) => !wanted(s)) };
}

/**
 * The file that counts when the corrected `source` cannot be read: the
 * nearest one it replaces that could be, unless another corrected file
 * already took its place. `null` when there is none.
 */
export function stillGoodSource(
  source: FastLaneSourceRow,
  sources: readonly FastLaneSourceRow[],
  unreadable: ReadonlySet<number>,
): FastLaneSourceRow | null {
  const chain = replacedChain(source, sources);
  const old = sources.find((s) => s.id === chain.find((id) => !unreadable.has(id)));
  if (!old) return null;
  const corrected = sources.some(
    (s) => s.id !== source.id && !unreadable.has(s.id) && replacedChain(s, sources).includes(old.id),
  );
  return corrected ? null : old;
}

const AI_KIND: Partial<Record<ImportFormatClass, ImportAiWork['kind']>> = {
  pdf: 'pdf_image_pages',
  image: 'photo',
  text: 'free_text',
};

/** Pages of files not read again that still wait for the AI reading. */
export function pendingAiWork(sources: readonly FastLaneSourceRow[]): ImportAiWork[] {
  return sources.flatMap((s) => {
    const kind = AI_KIND[s.format_class as ImportFormatClass];
    const pages = s.pages_pending ?? [];
    return kind && pages.length ? [{ source_id: s.id, kind, pages: [...pages] }] : [];
  });
}
