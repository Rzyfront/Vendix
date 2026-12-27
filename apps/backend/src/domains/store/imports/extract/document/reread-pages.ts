import { isSplitAiBatch, type ImportAiBatch, type ImportAiBatchReason } from '../../contracts/imports-contract';
import { pageModesOf } from '../../ai/import-ai-cost-estimator';
import { STAGING_IGNORED_TABLE_STATUSES } from '../../staging/staging.types';
import { documentTablePage } from './document-check.types';

/**
 * Which pages of a document can be read again (u4-06, §7.6). Shared by the
 * reread and by the actions of the run view, so «Mejorar con IA» is offered
 * exactly when `selector: 'improvable'` has something to read.
 */

export type RereadPageMode = 'image' | 'text' | 'text+image' | 'free_text';

/** What these rules need of a row of `import_sources`. */
export interface RereadSource {
  id: number;
  format_class: string | null;
  storage_status: string;
  pages_total: number | null;
  page_modes?: unknown;
  pages_pending?: number[] | null;
  pages_failed_ai: unknown;
  ai_batches: unknown;
  /** Pages the person already wrote by hand ({@link handwrittenPages}). */
  handwritten?: ReadonlySet<number>;
}

export interface HandwrittenTable {
  source_id: number;
  table_key: string;
  locator: string | null;
  status: string;
  is_manual: boolean;
}

/**
 * Pages of a source with a table «Escribir a mano» that loads. A reread never
 * touches that table, so reading the page again would load its lines twice.
 */
export function handwrittenPages(sourceId: number, tables: readonly HandwrittenTable[]): Set<number> {
  return new Set(
    tables
      .filter((t) => t.is_manual && t.source_id === sourceId && !STAGING_IGNORED_TABLE_STATUSES.includes(t.status))
      .map((t) => documentTablePage(t))
      .filter((page): page is number => page !== null),
  );
}

const batchesOf = (source: RereadSource): ImportAiBatch[] =>
  Array.isArray(source.ai_batches) ? (source.ai_batches as ImportAiBatch[]) : [];

/** What says which pages of a file nobody finished reading. */
export type UnsolvedPagesSource = Pick<RereadSource, 'pages_failed_ai' | 'pages_pending' | 'handwritten'> & { ai_batches?: unknown };

/**
 * A long photo or text is read in parts, and its page is pending until the
 * last one: with a part saved, only some of its rows are in the preview.
 */
function halfReadPages(source: UnsolvedPagesSource): number[] {
  const saved = (Array.isArray(source.ai_batches) ? (source.ai_batches as (ImportAiBatch | null)[]) : []).filter((b) => b?.status === 'saved');
  return (source.pages_pending ?? []).filter((page) => saved.some((b) => b?.pages?.includes(page)));
}

/**
 * Pages the AI could not read, or left half read (u6-23), and nobody solved
 * yet, in order: with any, the tables of the file do not load. One written by
 * hand is solved while its table loads: leaving that table out brings it back.
 * Only once the reading ended: during one, a half read page is just waiting.
 */
export function failedAiPages(source: UnsolvedPagesSource): number[] {
  const failed = Array.isArray(source.pages_failed_ai) ? (source.pages_failed_ai as { page?: unknown }[]).map((p) => p?.page) : [];
  const pages = [...failed, ...halfReadPages(source)];
  return [...new Set(pages.filter((p): p is number => typeof p === 'number' && !source.handwritten?.has(p)))].sort((a, b) => a - b);
}

/** Pages of the document: a photo or a text is one page. */
export function documentPageCount(source: Pick<RereadSource, 'format_class' | 'pages_total' | 'page_modes'>): number {
  if (source.format_class !== 'pdf') return 1;
  return Math.max(source.pages_total ?? 0, ...pageModesOf(source.page_modes).keys());
}

/** How page `n` travels to the AI. A PDF page nobody classified goes as an image. */
export function rereadPageMode(source: RereadSource, n: number): RereadPageMode {
  if (source.format_class === 'image') return 'image';
  if (source.format_class !== 'pdf') return 'free_text';
  const mode = pageModesOf(source.page_modes).get(n);
  return mode === 'text' || mode === 'text+image' ? mode : 'image';
}

/** The last word on the page was to leave it out (by the person, or its kind is not imported). */
export function isExcludedPage(source: RereadSource, n: number): boolean {
  if (failedAiPages(source).includes(n)) return false;
  const last = batchesOf(source)
    .filter((b) => Array.isArray(b?.pages) && b.pages.includes(n) && !isSplitAiBatch(b))
    .pop();
  return last?.status === 'excluded';
}

/**
 * Can the AI read page `n` again? Sheets never; a text only if the AI was its
 * reader. One written by hand never: its lines would load twice.
 */
export function isRereadablePage(source: RereadSource, n: number): boolean {
  if (isExcludedPage(source, n)) return false;
  if (source.handwritten?.has(n)) return false;
  if (source.format_class === 'pdf' || source.format_class === 'image') return true;
  if (source.format_class !== 'text' && source.format_class !== 'json') return false;
  return batchesOf(source).length > 0 || failedAiPages(source).length > 0 || (source.pages_pending ?? []).length > 0;
}

/** Pages left out or written by hand: «Mejorar con IA» of a whole table skips them. */
export function fixedPages(source: RereadSource): number[] {
  const marked = batchesOf(source).filter((b) => b?.status === 'excluded' && Array.isArray(b.pages)).flatMap((b) => b.pages);
  return [...new Set([...marked, ...(source.handwritten ?? [])])]
    .filter((n) => source.handwritten?.has(n) || isExcludedPage(source, n))
    .sort((a, b) => a - b);
}

/** Pages with native text nobody has read with AI yet (`selector: 'improvable'`). */
export function improvablePages(source: RereadSource): number[] {
  if (source.format_class !== 'pdf') return [];
  const batches = batchesOf(source);
  return [...pageModesOf(source.page_modes)]
    .filter(
      ([n, mode]) =>
        (mode === 'text' || mode === 'text+image') &&
        !batches.some((b) => b?.status === 'saved' && b.pages?.includes(n)) &&
        !source.handwritten?.has(n) &&
        !isExcludedPage(source, n),
    )
    .map(([n]) => n)
    .sort((a, b) => a - b);
}

/**
 * Pages whose last reread did not work and that keep what they had. The ones
 * nobody ever read are in `pages_failed_ai` and are not repeated here.
 */
export function rereadFailedPages(
  source: Pick<RereadSource, 'ai_batches' | 'pages_failed_ai'>,
): { page: number; code: ImportAiBatchReason }[] {
  const last = new Map<number, ImportAiBatch>();
  for (const batch of Array.isArray(source.ai_batches) ? (source.ai_batches as ImportAiBatch[]) : []) {
    if (!Array.isArray(batch?.pages) || isSplitAiBatch(batch)) continue;
    for (const page of batch.pages) last.set(page, batch);
  }
  const failed = new Set(failedAiPages(source));
  return [...last]
    .filter(([page, batch]) => batch.mode === 'reread' && batch.status === 'failed' && !failed.has(page))
    .map(([page, batch]) => ({ page, code: batch.reason ?? 'skipped' }))
    .sort((a, b) => a.page - b.page);
}
