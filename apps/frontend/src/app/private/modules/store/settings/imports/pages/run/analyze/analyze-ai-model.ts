import {
  IMPORT_ENABLED_SCOPE,
  IMPORT_LIMITS,
  importFormatEnabled,
} from '../../../../../../../../shared/constants/import-decisions';
import type {
  ImportAiRange,
  ImportRunActionId,
  ImportRunView,
  ImportSourceView,
} from '../../../../../../../../shared/constants/imports-contract';
import { formatStoreDateTime } from '../../../../../../../../shared/utils/date.util';
import { IMPORT_AI_COPY } from '../../../constants/copy/analyze';
import { importShortDate } from '../../../constants/copy/history';

/** What the AI parts of «Analizando» show, from the server view (ODD §8.4, §8.5, §14.4, §14.9). */

/** Same list the server uses to open the reading with AI. */
const AI_EXTENSIONS: readonly string[] = ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'heic'];

/** The importer uses AI in this phase; while it does not, nothing on screen mentions it (D21). */
export const importAiOn = (): boolean =>
  IMPORT_ENABLED_SCOPE.classifier ||
  IMPORT_ENABLED_SCOPE.free_text ||
  AI_EXTENSIONS.some((extension) => importFormatEnabled(extension));

/** «a las 15:40», or «el 4 dic. a las 15:40» when it is not today in the store. */
export function importWhen(iso: string | null | undefined, timezone: string, now: Date = new Date()): string | null {
  if (!iso || Number.isNaN(Date.parse(iso))) return null;
  const [date, time] = formatStoreDateTime(iso, timezone).split(' ');
  const today = formatStoreDateTime(now, timezone).split(' ')[0];
  return IMPORT_AI_COPY.when(time, date === today ? null : importShortDate(date, today));
}

/** Pages of a file that wait for AI, in order. */
export interface ImportAiFile {
  source_id: number;
  name: string;
  kind: 'pdf' | 'image' | 'text';
  pages: number[];
  /** Pages of the document, read without AI included. */
  total: number;
}

const kindOf = (source: ImportSourceView): ImportAiFile['kind'] =>
  source.format === 'pdf' || source.format === 'image' ? source.format : 'text';

/** Files with pages waiting for AI, in the order of the server estimate. */
export function aiFilesOf(view: Pick<ImportRunView, 'sources' | 'ai_consent'>): ImportAiFile[] {
  const order = (view.ai_consent?.estimate.by_source ?? []).map((source) => source.source_id);
  const place = (id: number): number => (order.includes(id) ? order.indexOf(id) : order.length);
  return view.sources
    .filter((source) => source.pages_unread.length > 0)
    .map((source) => {
      const pages = [...new Set(source.pages_unread)].sort((a, b) => a - b);
      return {
        source_id: source.source_id,
        name: source.file_name,
        kind: kindOf(source),
        pages,
        total: Math.max(source.pages_total ?? 0, pages[pages.length - 1]),
      };
    })
    .sort((a, b) => place(a.source_id) - place(b.source_id));
}

export const countPages = (files: readonly { pages: readonly number[] }[]): number =>
  files.reduce((sum, file) => sum + file.pages.length, 0);

/** Which per-import limit a selection goes over (§7.4); `null` when none. */
export function aiLimitOver(files: readonly Pick<ImportAiFile, 'kind' | 'pages'>[]): string | null {
  const count = (kind: ImportAiFile['kind']): number => countPages(files.filter((file) => file.kind === kind));
  if (count('pdf') > IMPORT_LIMITS.maxAiPagesPerRun) return IMPORT_AI_COPY.maxPages(IMPORT_LIMITS.maxAiPagesPerRun);
  if (count('image') > IMPORT_LIMITS.maxAiImagesPerRun) return IMPORT_AI_COPY.maxPhotos(IMPORT_LIMITS.maxAiImagesPerRun);
  return null;
}

/** The first `max` pages in order, stopping at the per-import limits, like the server counts them. */
export function firstPages(files: readonly ImportAiFile[], max: number = Number.POSITIVE_INFINITY): ImportAiFile[] {
  const left = {
    pdf: IMPORT_LIMITS.maxAiPagesPerRun as number,
    image: IMPORT_LIMITS.maxAiImagesPerRun as number,
    text: Number.POSITIVE_INFINITY,
  };
  let total = max;
  const out: ImportAiFile[] = [];
  for (const file of files) {
    const pages = file.pages.slice(0, Math.max(0, Math.min(total, left[file.kind])));
    if (pages.length > 0) out.push({ ...file, pages });
    total -= pages.length;
    left[file.kind] -= pages.length;
    // The server stops at the first page that does not go in.
    if (pages.length < file.pages.length) break;
  }
  return out;
}

/**
 * Pages → ranges of consecutive pages. The server refuses a range with a page
 * it already read without AI, so a mixed PDF travels in several ranges.
 */
export function aiRangesOf(files: readonly Pick<ImportAiFile, 'source_id' | 'pages'>[]): ImportAiRange[] {
  return files.flatMap(({ source_id, pages }) =>
    pages.reduce<ImportAiRange[]>((ranges, page) => {
      const last = ranges[ranges.length - 1];
      if (last && page === last.to + 1) last.to = page;
      else ranges.push({ source_id, from: page, to: page });
      return ranges;
    }, []),
  );
}

/** Share of the live balance a selection would use, with the margin of the server; `null` when unknown. */
export function aiPercentOf(
  consent: ImportRunView['ai_consent'],
  files: readonly Pick<ImportAiFile, 'source_id' | 'pages'>[],
): number | null {
  if (!consent || consent.available_state !== 'ok' || !consent.available) return null;
  const { tokens, tokens_with_margin: withMargin, by_source: bySource } = consent.estimate;
  let selected = 0;
  for (const file of files) {
    const estimated = bySource.find((source) => source.source_id === file.source_id)?.pages ?? [];
    for (const page of estimated) if (file.pages.includes(page.n)) selected += page.tokens;
  }
  const margin = tokens > 0 ? withMargin / tokens : 1;
  return Math.ceil((selected * margin * 100) / consent.available);
}

/** A button of the card or the pause. At most one is `primary` (solid). */
export interface ImportAiButton {
  id: ImportRunActionId;
  label: string;
  icon: string;
  variant: 'ai' | 'primary' | 'outline';
}

/** Pages read with AI so far, over all of them: the ones that could not be read count too, like in «página 21 de 40». */
export function aiReadCount(sources: readonly ImportSourceView[]): { done: number; total: number } {
  const done = sources.reduce((sum, source) => sum + (source.pages_done ?? 0), 0);
  return {
    done,
    total: done + sources.reduce((sum, source) => sum + source.pages_unread.length + source.pages_failed_ai.length, 0),
  };
}
