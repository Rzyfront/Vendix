import { isSplitAiBatch, type ImportAiBatch } from '../../contracts/imports-contract';
import { pageModesOf } from '../../ai/import-ai-cost-estimator';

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
}

const batchesOf = (source: RereadSource): ImportAiBatch[] =>
  Array.isArray(source.ai_batches) ? (source.ai_batches as ImportAiBatch[]) : [];

/** Pages the AI could not read, in order. */
export function failedAiPages(source: Pick<RereadSource, 'pages_failed_ai'>): number[] {
  if (!Array.isArray(source.pages_failed_ai)) return [];
  const pages = (source.pages_failed_ai as { page?: unknown }[]).map((p) => p?.page);
  return [...new Set(pages.filter((p): p is number => typeof p === 'number'))].sort((a, b) => a - b);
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

/** Can the AI read page `n` again? Sheets never; a text only if the AI was its reader. */
export function isRereadablePage(source: RereadSource, n: number): boolean {
  if (isExcludedPage(source, n)) return false;
  if (source.format_class === 'pdf' || source.format_class === 'image') return true;
  if (source.format_class !== 'text' && source.format_class !== 'json') return false;
  return batchesOf(source).length > 0 || failedAiPages(source).length > 0 || (source.pages_pending ?? []).length > 0;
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
        !isExcludedPage(source, n),
    )
    .map(([n]) => n)
    .sort((a, b) => a - b);
}
