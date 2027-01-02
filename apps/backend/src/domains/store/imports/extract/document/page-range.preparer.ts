import { types } from 'node:util';
import {
  DocumentPagesService,
  type AiDocumentPage,
  type OpenedPdf,
} from '../../../../../common/ai-ingest/documents/document-pages.service';
import {
  canDecodeHeic,
  isHeicBuffer,
  prepareImageForAi,
} from '../../../../../common/ai-ingest/images/image-prep';
import type { S3Service } from '../../../../../common/services/s3.service';
import { importRunS3Prefix } from '../../contracts/imports-contract';

/**
 * E1r of the generic reader (§7.2): pages are rendered ONLY after the
 * acceptance, by ranges of at most {@link IMPORT_RENDER_RANGE_PAGES} pages of
 * the accepted (pending) pages, through u4-00's `openPdf`/`pageRange` (this
 * file never touches `document-pages.service.ts`). For every rendered page it
 * stores the page viewer objects of u4-06 under
 * `imports/<org>/<store>/<public_id>/pages/<source_id>-<n>.{jpg,txt}`; none of
 * it goes to `import_*`, and u2-06 deletes the prefix with the original.
 */

/** Pages rendered per call (u4-00 cap and the 20 MiB output bound). */
export const IMPORT_RENDER_RANGE_PAGES = 10;

/** Longest edge of the stored thumbnail of a photo. */
const PHOTO_THUMBNAIL_EDGE = 1536;

/** `imports/<org>/<store>/<public_id>/pages/` */
export const importPagesS3Prefix = (
  organizationId: number,
  storeId: number,
  publicId: string,
): string => `${importRunS3Prefix(organizationId, storeId, publicId)}pages/`;

/** `…/pages/<source_id>-<n>.<ext>` */
export const importPageS3Key = (
  organizationId: number,
  storeId: number,
  publicId: string,
  sourceId: number,
  page: number,
  ext: 'jpg' | 'txt',
): string =>
  `${importPagesS3Prefix(organizationId, storeId, publicId)}${sourceId}-${page}.${ext}`;

/** Where the objects of one source go. */
export interface PageObjectsTarget {
  organization_id: number;
  store_id: number;
  public_id: string;
  source_id: number;
}

/** One page ready for the model. */
export interface PreparedReadPage {
  page: number;
  /** JPEG data URIs: one for a PDF page, one per strip for a tall photo. */
  images: string[];
  /** Native text of the page ('' for a scan or a photo). */
  text: string;
}

/** HEIC photo this server cannot decode (§7.2 E1r): source `failed`, no charge. */
export class HeicUnsupportedError extends Error {
  constructor() {
    super('IMPORT_HEIC_UNSUPPORTED');
    this.name = 'HeicUnsupportedError';
  }
}

/** The S3 calls the preparer needs (encrypted, like the original, §11.2). */
export type PageObjectStore = Pick<S3Service, 'putObjectEncrypted'>;

/**
 * Splits sorted unique pages into contiguous runs of at most `max` pages: a
 * range never covers a page that was not asked for (an unaccepted `image`
 * page between two accepted ones is never rendered).
 */
export function contiguousPageRanges(
  pages: readonly number[],
  max = IMPORT_RENDER_RANGE_PAGES,
): { from: number; to: number }[] {
  const sorted = [...new Set(pages.filter((p) => Number.isInteger(p) && p > 0))].sort(
    (a, b) => a - b,
  );
  const ranges: { from: number; to: number }[] = [];
  for (const page of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && page === last.to + 1 && last.to - last.from + 1 < max) last.to = page;
    else ranges.push({ from: page, to: page });
  }
  return ranges;
}

const dataUriBytes = (uri: string): Buffer | null => {
  const comma = uri.indexOf(',');
  return uri.startsWith('data:') && comma > 0
    ? Buffer.from(uri.slice(comma + 1), 'base64')
    : null;
};

/**
 * Gives back the memory of a downloaded file as soon as its reader took its
 * own copy. Dropping the variable is not enough: `openPdf` copies the bytes for
 * pdf.js, and its `OpenedPdf` keeps the original reachable until the whole
 * document is dropped (50 MiB per reading job, u5-48). The buffer is empty
 * afterwards. A small file shares Node's buffer pool with others: left alone.
 */
export function releaseDownload(buffer: Buffer): void {
  const memory = buffer.buffer;
  if (!types.isArrayBuffer(memory) || memory.byteLength === 0) return;
  if (memory.byteLength !== buffer.byteLength) return;
  structuredClone(memory, { transfer: [memory] });
}

/**
 * Renders the accepted pages of ONE PDF source lazily, one range of ≤ 10
 * pages at a time, and stores each page's thumbnail and text once. In memory:
 * the current range, the pages of the last batch and, only while a range is
 * left to render, the open PDF.
 */
export class PdfPageRangePreparer {
  private readonly ranges: { from: number; to: number }[];
  private current: { from: number; to: number; pages: Map<number, PreparedReadPage> } | null =
    null;
  /**
   * Pages of the last batch. A batch can cross two ranges and be asked again
   * page by page (cut answer): it is not rendered twice.
   */
  private lastBatch = new Map<number, PreparedReadPage>();
  private readonly rendered = new Set<number>();
  private readonly stored = new Set<number>();
  private pdf: OpenedPdf | null = null;

  constructor(
    private readonly documents: Pick<DocumentPagesService, 'prepareForAi'>,
    private readonly store: PageObjectStore,
    /**
     * Downloads and opens the PDF, on the first range. A normal reading asks
     * for each range once and in order, so it is called once: the PDF is let go
     * with the last range. Asking again for one already drawn would open it
     * again, and download it with it.
     */
    private readonly open: () => Promise<OpenedPdf>,
    private readonly target: PageObjectsTarget,
    pages: readonly number[],
  ) {
    this.ranges = contiguousPageRanges(pages);
  }

  /** The pages, rendered (and their viewer objects written) on first use. */
  async get(pages: readonly number[]): Promise<PreparedReadPage[]> {
    if (pages.every((page) => this.lastBatch.has(page))) {
      return pages.map((page) => this.lastBatch.get(page) as PreparedReadPage);
    }
    const out: PreparedReadPage[] = [];
    for (const page of pages) {
      const range = this.ranges.find((r) => page >= r.from && page <= r.to);
      if (!range) throw new Error(`IMPORT_PAGE_NOT_ACCEPTED:${page}`);
      if (!this.current || this.current.from !== range.from) await this.render(range);
      const prepared = this.current?.pages.get(page);
      // A page with nothing readable (u4-00 `unreadable_pages`) goes empty:
      // the model answers «sin tabla» and the person sees it in the viewer.
      out.push(prepared ?? { page, images: [], text: '' });
    }
    this.lastBatch = new Map(out.map((page) => [page.page, page]));
    return out;
  }

  /** Drops the PDF and every page (idempotent). */
  async close(): Promise<void> {
    this.current = null;
    this.lastBatch.clear();
    await this.closePdf();
  }

  private async closePdf(): Promise<void> {
    const pdf = this.pdf;
    this.pdf = null;
    await pdf?.close().catch(() => undefined);
  }

  private async render(range: { from: number; to: number }): Promise<void> {
    // Drop the previous range before rendering the next (bounded memory).
    this.current = null;
    this.pdf ??= await this.open();
    const result = await this.documents.prepareForAi(
      {
        buffer: Buffer.alloc(0),
        mimetype: 'application/pdf',
        size: 0,
        originalname: 'document.pdf',
      },
      { pdf: this.pdf, pageRange: range, maxPages: IMPORT_RENDER_RANGE_PAGES },
    );
    const pages = new Map<number, PreparedReadPage>();
    for (const page of result.pages as AiDocumentPage[]) {
      pages.set(page.page_number, {
        page: page.page_number,
        images: page.image ? [page.image] : [],
        text: page.text ?? '',
      });
    }
    for (let n = range.from; n <= range.to; n++) {
      const page = pages.get(n) ?? { page: n, images: [], text: '' };
      await this.storeObjects(page);
    }
    this.current = { ...range, pages };
    this.rendered.add(range.from);
    // Every page is drawn: the answers still to come do not need the file.
    if (this.rendered.size === this.ranges.length) await this.closePdf();
  }

  private async storeObjects(page: PreparedReadPage): Promise<void> {
    if (this.stored.has(page.page)) return;
    await writePageObjects(this.store, this.target, page.page, page.images[0] ?? null, page.text);
    this.stored.add(page.page);
  }
}

/**
 * A photo: one page, upright, ≤ 1536 px per edge and cut into strips when it
 * is very tall (`planStrips`, up to 10). HEIC without a decoder →
 * {@link HeicUnsupportedError} before anything is stored or charged.
 */
export async function preparePhotoPage(
  buffer: Buffer,
  store: PageObjectStore,
  target: PageObjectsTarget,
): Promise<PreparedReadPage> {
  if (isHeicBuffer(buffer) && !canDecodeHeic()) throw new HeicUnsupportedError();
  const strips = await prepareImageForAi(buffer, { splitTall: true });
  const images = strips.map((s) => `data:image/jpeg;base64,${s.buffer.toString('base64')}`);
  const thumbnail =
    strips.length > 1
      ? (await prepareImageForAi(buffer, { maxEdge: PHOTO_THUMBNAIL_EDGE }))[0].buffer
      : strips[0].buffer;
  await writePageObjects(store, target, 1, thumbnail, '');
  return { page: 1, images, text: '' };
}

/** `<source_id>-<n>.jpg` (when there is an image) and `<source_id>-<n>.txt`. */
export async function writePageObjects(
  store: PageObjectStore,
  target: PageObjectsTarget,
  page: number,
  image: string | Buffer | null,
  text: string,
): Promise<void> {
  const key = (ext: 'jpg' | 'txt') =>
    importPageS3Key(
      target.organization_id,
      target.store_id,
      target.public_id,
      target.source_id,
      page,
      ext,
    );
  const jpeg = typeof image === 'string' ? dataUriBytes(image) : image;
  if (jpeg && jpeg.length > 0) {
    await store.putObjectEncrypted(key('jpg'), jpeg, 'image/jpeg');
  }
  await store.putObjectEncrypted(key('txt'), Buffer.from(text ?? '', 'utf8'), 'text/plain; charset=utf-8');
}

/**
 * E1 (§7.2): the native text of every classified page goes to
 * `…/pages/<source_id>-<n>.txt` for the viewer (u4-06), WITHOUT rendering:
 * no `.jpg` before the acceptance. Pages without native text (`image`) get
 * no object; their `.txt` is written when they are rendered for the AI.
 */
export async function writeNativePageTexts(
  store: PageObjectStore,
  target: PageObjectsTarget,
  pages: readonly { page_number: number; text: string }[],
): Promise<number> {
  let written = 0;
  for (const page of pages) {
    if (!page.text?.trim()) continue;
    await writePageObjects(store, target, page.page_number, null, page.text);
    written += 1;
  }
  return written;
}
