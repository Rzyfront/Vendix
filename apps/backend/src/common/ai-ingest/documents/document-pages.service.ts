import { BadRequestException, Injectable } from '@nestjs/common';
import { createCanvas, type Canvas } from '@napi-rs/canvas';
import * as path from 'node:path';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import {
  AI_IMAGE_MAX_EDGE,
  ImagePrepError,
  prepareImageForAi,
} from '../images/image-prep';
import { classifyPageText, PageReadMode } from './page-content';
// Pure constants (no runtime imports): the importer's single source of limits.
import {
  IMPORT_LIMITS,
  IMPORT_PDF_MAX_BYTES,
} from '../../../domains/store/imports/contracts/import-decisions';

export interface DocumentSourceFile {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname: string;
}

export interface PreparedDocumentPage {
  page_number: number;
  data_uri: string;
  mime_type: 'image/jpeg';
  text: string;
  /** PDF sources only: page size in PDF points (scale 1). */
  width_pt?: number;
  height_pt?: number;
}

export interface PreparedDocumentPages {
  pages: PreparedDocumentPage[];
  page_count: number;
}

export interface DocumentPagesOptions {
  /** PDF page cap. Default 10 (Documentos recibidos, "Leer con IA"). */
  maxPages?: number;
}

export interface AiDocumentPagesOptions extends DocumentPagesOptions {
  /** Longest edge of image uploads. Default {@link AI_IMAGE_MAX_EDGE}. */
  imageMaxEdge?: number;
  /** Read very tall photos in overlapping strips (long photographed lists). Default true. */
  splitTallImages?: boolean;
  /**
   * Upload size cap in bytes. Default 10 MiB; never above 25 MiB. Purchase
   * invoices keep the 15 MB their endpoint always accepted.
   */
  maxBytes?: number;
  /** Real progress while pages are read (done of total pages). */
  onPage?: (done: number, total: number) => Promise<void> | void;
  /**
   * Fiscal forms (RUT, DIAN resolution, habilitación): a page with enough
   * native text is ALSO rendered and goes as text + image, so the model keeps
   * the boxes of the form (which number belongs to which casilla) while the
   * text gives it the exact digits. Default false: native text alone.
   */
  renderTextPages?: boolean;
  /**
   * Importer only (u4-00): read just these PDF pages (1-based, inclusive). The
   * range may not be longer than `maxPages` (default 10, never above 50: render
   * time and memory per call); the DOCUMENT may have up to `maxPagesTotal`
   * pages. With a range, a range with nothing readable returns `pages: []` and
   * its `unreadable_pages` instead of failing with `AI_INGEST_NO_PAGES`.
   */
  pageRange?: PdfPageRange;
  /**
   * Importer only: pages the whole PDF may have. Default `maxPages` (today's
   * behavior), or the cap already validated by `openPdf` when `pdf` is passed;
   * never above `IMPORT_LIMITS.maxPagesTotal` (500). It never reads a long
   * document in one call: without `pageRange` the whole document is the range
   * and must still fit in `maxPages`.
   */
  maxPagesTotal?: number;
  /**
   * Importer only: own PDF size ceiling, capped at `IMPORT_PDF_MAX_BYTES`
   * (50 MiB). Replaces `maxBytes` for PDFs; photos keep `maxBytes` and its
   * 25 MiB ceiling. The scanners never pass it.
   */
  importMaxBytes?: number;
  /**
   * Importer only: document already opened by {@link DocumentPagesService.openPdf}
   * for this job, so every range reuses ONE `getDocument` without revalidating
   * `file.buffer` against the 10 MiB default. Requires a PDF `file.mimetype`;
   * the caller closes it.
   */
  pdf?: OpenedPdf;
}

/** 1-based, inclusive PDF page range. */
export interface PdfPageRange {
  from: number;
  to: number;
}

export interface PdfRangeOptions {
  /** Pages to read (1-based, inclusive). Default: the whole document. */
  pageRange?: PdfPageRange;
  /** Pages the whole PDF may have. Default and ceiling `IMPORT_LIMITS.maxPagesTotal`. */
  maxPagesTotal?: number;
  /** Size ceiling when the source is a buffer. Default and ceiling `IMPORT_PDF_MAX_BYTES`. */
  importMaxBytes?: number;
}

export interface ReadPdfTextItemsOptions extends PdfRangeOptions {
  /**
   * Pages read per call (default 10, never above 50): text items are always
   * read by ranges; without `pageRange` the whole document must fit.
   */
  maxPages?: number;
}

export interface OpenPdfOptions {
  /** Size ceiling. Default and ceiling `IMPORT_PDF_MAX_BYTES`. */
  importMaxBytes?: number;
  /** Pages the PDF may have. Default and ceiling `IMPORT_LIMITS.maxPagesTotal`. */
  maxPagesTotal?: number;
}

/**
 * One native text run of a PDF page with its box, in PDF points (scale 1) and
 * with the origin at the TOP-LEFT corner of the page: `x` is the left edge,
 * `y` the distance from the top of the page to the text baseline (the glyphs
 * go from `y - height` to `y`). Whitespace-only runs (pdf.js gaps) are not items.
 */
export interface PdfTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfTextPage {
  page_number: number;
  width_pt: number;
  height_pt: number;
  /** Same text `prepareForAi` reads (items joined by a space, capped). */
  text: string;
  items: PdfTextItem[];
  /** True when the page had more text than the per-page caps and items were cut. */
  truncated: boolean;
}

export interface PdfTextItems {
  /** Pages of the whole document. */
  page_count: number;
  page_range: PdfPageRange;
  pages: PdfTextPage[];
}

/** How one page should be read, decided from its native text alone (no render). */
export interface PdfPageClassification {
  page_number: number;
  mode: PageReadMode;
  /** Native text (trimmed); '' for a scan. */
  text: string;
  text_chars: number;
  width_pt: number;
  height_pt: number;
}

export interface PdfPagesClassification {
  page_count: number;
  page_range: PdfPageRange;
  pages: PdfPageClassification[];
}

export interface RenderPdfPagesOptions {
  pageRange?: PdfPageRange;
  /** Size ceiling when the source is a buffer. Default and ceiling `IMPORT_PDF_MAX_BYTES`. */
  importMaxBytes?: number;
  /** Pages rendered per call. Default 10, never above 50. */
  maxPages?: number;
  /** Largest drawing scale, for a person who zooms in. Default 1.5; the canvas limits still apply. */
  maxScale?: number;
}

export interface RenderedPdfPages extends PreparedDocumentPages {
  page_range: PdfPageRange;
}

interface PdfHandle {
  document: PdfDocument;
  loadingTask: PdfLoadingTask;
  canvases: PdfCanvasBudget;
  maxPagesTotal: number;
  closed: boolean;
}

const OPENED_PDF_HANDLES = new WeakMap<OpenedPdf, PdfHandle>();
const OPENED_PDF_TOKEN = Symbol('OpenedPdf');

/**
 * A PDF opened once per import job ({@link DocumentPagesService.openPdf}): every
 * range of `readPdfTextItems`, `classifyPdfPages`, `renderPdfPages` and
 * `prepareForAi({ pdf })` reuses its single `getDocument`. Opaque; whoever
 * opens it closes it (`close()` is idempotent).
 */
export class OpenedPdf {
  /** @internal Built only by `DocumentPagesService.openPdf`; the handle stays private. */
  constructor(
    token: symbol,
    readonly page_count: number,
    handle: unknown,
    private readonly release: () => Promise<void>,
  ) {
    if (token !== OPENED_PDF_TOKEN) {
      throw new Error('OpenedPdf solo puede crearse mediante DocumentPagesService.openPdf().');
    }
    OPENED_PDF_HANDLES.set(this, handle as PdfHandle);
  }

  get closed(): boolean {
    return OPENED_PDF_HANDLES.get(this)?.closed ?? true;
  }

  async close(): Promise<void> {
    const handle = OPENED_PDF_HANDLES.get(this);
    if (!handle || handle.closed) return;
    await this.release();
  }
}

/**
 * One page as the model should read it ("native text first"):
 * - `text`: the PDF has enough native text; no image is rendered or sent.
 * - `text+image`: some text but too little or too noisy; both go.
 * - `image`: scanned page or photo; only the image goes.
 * Never a raw PDF.
 */
export interface AiDocumentPage {
  page_number: number;
  mode: PageReadMode;
  /** Native PDF text (trimmed); '' for photos. */
  text: string;
  /** `data:image/jpeg;base64,…` when `mode` is not `text`. */
  image?: string;
  /** Photos read in strips: "strip 2 of 5". */
  strip?: { index: number; count: number };
  /**
   * Several files read together (one sale, one habilitación): which file this
   * page belongs to (1-based). Absent when only one file is read.
   */
  document?: { index: number; count: number };
}

export interface AiDocumentPages {
  source: 'pdf' | 'image';
  pages: AiDocumentPage[];
  /** PDF pages in the file (strips for a split photo). */
  page_count: number;
  /** PDF pages with neither usable text nor a renderable image (1-based). */
  unreadable_pages: number[];
  /** Only when `pageRange` was asked: the pages this call read. */
  page_range?: PdfPageRange;
}

/** Kept for the old import path (`received-documents/services/…`). */
export type ReceivedDocumentSourceFile = DocumentSourceFile;
export type PreparedReceivedDocumentPage = PreparedDocumentPage;
export type PreparedReceivedDocumentPages = PreparedDocumentPages;

/** Page cap exceeded; still a 400 for the legacy `prepare()` callers. */
class PdfPageLimitError extends BadRequestException {}

interface PdfPageResult {
  page_number: number;
  text: string;
  /** Absent when the page was not rendered (enough text) or its render failed. */
  data_uri?: string;
  render_failed?: boolean;
  width_pt: number;
  height_pt: number;
}

interface PdfTextPageResult {
  page_number: number;
  text: string;
  items?: PdfTextItem[];
  truncated?: boolean;
  width_pt: number;
  height_pt: number;
}

interface PdfReadConfig {
  /** Pages read in this call (length of the range). */
  maxPages: number;
  /** Pages the whole document may have. Default `maxPages`. */
  maxPagesTotal?: number;
  /** Default: the whole document. */
  pageRange?: PdfPageRange;
  /** Default: render every page. */
  shouldRender?: (text: string) => boolean;
  /** A page whose render throws is kept with its text instead of failing the PDF. */
  tolerateRenderFailure?: boolean;
  /** Default `DEFAULT_RENDER_SCALE`. */
  maxScale?: number;
  onPage?: (done: number, total: number) => Promise<void> | void;
}

interface PdfViewport {
  width: number;
  height: number;
  /** PDF user space → viewport (top-left origin). Absent in old/mocked builds. */
  transform?: number[];
}

interface PdfTextContent {
  items?: Array<{ str?: unknown; transform?: unknown; width?: unknown; height?: unknown }>;
}

interface PdfCanvasBudget {
  Factory: new (options?: unknown) => {
    create(width: number, height: number): PdfCanvasEntry;
    reset(entry: PdfCanvasEntry, width: number, height: number): void;
    destroy(entry: PdfCanvasEntry): void;
  };
  releaseAll(): void;
}

interface PdfPage {
  getViewport(options: { scale: number }): PdfViewport;
  getTextContent(): Promise<PdfTextContent>;
  render(options: { canvasContext: unknown; viewport: PdfViewport }): { promise: Promise<void> };
  cleanup(): void;
}

interface PdfDocument {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
  destroy(): Promise<void>;
}

interface PdfLoadingTask {
  promise: Promise<PdfDocument>;
  destroy(): Promise<void>;
}

interface PdfJsModule {
  getDocument(options: Record<string, unknown>): PdfLoadingTask;
}

interface PdfCanvasEntry {
  canvas: Canvas | null;
  context: ReturnType<Canvas['getContext']> | null;
  pixelCount: number;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Ceiling of `AiDocumentPagesOptions.maxBytes` (render time and memory per job). */
const ABSOLUTE_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_OUTPUT_BYTES = 20 * 1024 * 1024;
export const DEFAULT_MAX_PDF_PAGES = 10;
/** Hard ceiling for any profile (render time and memory per job). */
const ABSOLUTE_MAX_PDF_PAGES = 50;
const DEFAULT_RENDER_SCALE = 1.5;
const MAX_CANVAS_EDGE = 2048;
const MAX_CANVAS_PIXELS = 8_000_000;
const MAX_PDF_INTERNAL_CANVAS_EDGE = 8192;
const MAX_PDF_INTERNAL_CANVAS_PIXELS = 40_000_000;
const MAX_PDF_ACTIVE_CANVAS_PIXELS = 64_000_000;
const MAX_IMAGE_PIXELS = 40_000_000;
const MAX_TEXT_CHARS_PER_PAGE = 50_000;
const MAX_TEXT_ITEMS_PER_PAGE = 100_000;
const PDF_MIME = 'application/pdf';
const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const HEIC_MIME = 'image/heic';

/**
 * Prepares bounded page images/text for downstream OCR without fetching remote
 * resources. Shared core of ai-ingest (plan ia-cargas F2); the old
 * `ReceivedDocumentPagesService` name re-exports this class.
 *
 * - `prepare()`: every page rendered + its native text (Documentos recibidos,
 *   "Leer con IA" of workflows, data-collection drafts). Unchanged contract.
 * - `prepareForAi()`: "native text first" for ai-ingest loads; pages with
 *   enough PDF text are not rendered, scanned pages go as images and a PDF
 *   with nothing readable fails with `AI_INGEST_NO_PAGES`.
 */
@Injectable()
export class DocumentPagesService {
  async prepare(
    file: DocumentSourceFile,
    options: DocumentPagesOptions = {},
  ): Promise<PreparedDocumentPages> {
    const mimeType = this.validateFile(file);
    if (mimeType === PDF_MIME) {
      const read = await this.readPdf(file.buffer, {
        maxPages: this.pageCap(options.maxPages),
      });
      return {
        // `readPdf` already holds the full data URI of every rendered page.
        pages: read.pages.map((p) => ({
          page_number: p.page_number,
          data_uri: p.data_uri ?? '',
          mime_type: 'image/jpeg' as const,
          text: p.text,
          width_pt: p.width_pt,
          height_pt: p.height_pt,
        })),
        page_count: read.page_count,
      };
    }
    return this.prepareImage(file.buffer);
  }

  /**
   * ai-ingest reading of a PDF or photo (see {@link AiDocumentPage}). The file
   * type must already be the REAL one (ai-ingest detector). Errors are
   * `VendixHttpException`s with an `AI_INGEST_*` code and a Spanish message.
   */
  async prepareForAi(
    file: DocumentSourceFile,
    options: AiDocumentPagesOptions = {},
  ): Promise<AiDocumentPages> {
    let mimeType: string;
    if (options.pdf) {
      if (file?.mimetype?.trim().toLowerCase() !== PDF_MIME) {
        throw this.toIngestError(
          this.badRequest('El documento abierto solo puede usarse con un archivo PDF.'),
        );
      }
      mimeType = PDF_MIME;
    } else {
      try {
        mimeType = this.validateFile(file, {
          allowHeic: true,
          maxBytes: options.maxBytes,
          importMaxBytes: options.importMaxBytes,
        });
      } catch (error) {
        throw this.toIngestError(error);
      }
    }

    if (mimeType !== PDF_MIME) {
      try {
        const images = await prepareImageForAi(file.buffer, {
          maxEdge: options.imageMaxEdge ?? AI_IMAGE_MAX_EDGE,
          splitTall: options.splitTallImages ?? true,
        });
        const pages: AiDocumentPage[] = images.map((img) => ({
          page_number: img.strip,
          mode: 'image',
          text: '',
          image: `data:image/jpeg;base64,${img.buffer.toString('base64')}`,
          ...(img.strips > 1 ? { strip: { index: img.strip, count: img.strips } } : {}),
        }));
        this.assertAiOutputSize(pages);
        await options.onPage?.(pages.length, pages.length);
        return { source: 'image', pages, page_count: pages.length, unreadable_pages: [] };
      } catch (error) {
        throw this.toIngestError(error);
      }
    }

    let read: { pages: PdfPageResult[]; page_count: number; page_range: PdfPageRange };
    const ranged = options.pageRange != null;
    try {
      const openedHandle = options.pdf ? this.handleOf(options.pdf) : undefined;
      const maxPagesTotal =
        options.maxPagesTotal != null
          ? this.totalPageCap(options.maxPagesTotal)
          : openedHandle?.maxPagesTotal;
      const config: PdfReadConfig = {
        maxPages: this.pageCap(options.maxPages),
        ...(maxPagesTotal != null ? { maxPagesTotal } : {}),
        ...(ranged ? { pageRange: options.pageRange } : {}),
        shouldRender: (text) =>
          !!options.renderTextPages || classifyPageText(text) !== 'text',
        tolerateRenderFailure: true,
        onPage: options.onPage,
      };
      read = openedHandle
        ? await this.withPdfErrors(() => this.readPages(openedHandle, config))
        : await this.readPdf(file.buffer, config);
    } catch (error) {
      throw this.toIngestError(error);
    }

    const pages: AiDocumentPage[] = [];
    const unreadable: number[] = [];
    for (const p of read.pages) {
      const textMode = classifyPageText(p.text);
      const text = p.text.trim();
      if (textMode === 'text' && options.renderTextPages && p.data_uri) {
        pages.push({ page_number: p.page_number, mode: 'text+image', text, image: p.data_uri });
      } else if (textMode === 'text') {
        pages.push({ page_number: p.page_number, mode: 'text', text });
      } else if (p.data_uri) {
        pages.push({
          page_number: p.page_number,
          mode: textMode === 'text+image' ? 'text+image' : 'image',
          text: textMode === 'text+image' ? text : '',
          image: p.data_uri,
        });
      } else if (textMode === 'text+image') {
        // The image could not be drawn; the little text there is still helps.
        pages.push({ page_number: p.page_number, mode: 'text', text });
      } else {
        unreadable.push(p.page_number);
      }
    }
    if (ranged) {
      // A range of a long job: the caller decides what an empty range means.
      return {
        source: 'pdf',
        pages,
        page_count: read.page_count,
        unreadable_pages: unreadable,
        page_range: read.page_range,
      };
    }
    if (!pages.length) {
      throw new VendixHttpException(
        ErrorCodes.AI_INGEST_NO_PAGES,
        'El PDF no tiene texto ni páginas que se puedan leer. Si es un escaneo, vuelve a escanearlo o sube fotos de las páginas.',
      );
    }
    return { source: 'pdf', pages, page_count: read.page_count, unreadable_pages: unreadable };
  }

  /**
   * Importer (u4-00): opens a PDF ONCE for a whole job. Every range read later
   * (`readPdfTextItems`, `classifyPdfPages`, `renderPdfPages`,
   * `prepareForAi({ pdf })`) reuses this single `getDocument`. Size ceiling
   * `IMPORT_PDF_MAX_BYTES`, page ceiling `IMPORT_LIMITS.maxPagesTotal`. The
   * caller must `close()` it (in a `finally`).
   */
  async openPdf(buffer: Buffer, options: OpenPdfOptions = {}): Promise<OpenedPdf> {
    try {
      this.validatePdfBuffer(buffer, options.importMaxBytes ?? IMPORT_PDF_MAX_BYTES);
      const totalCap = this.totalPageCap(options.maxPagesTotal);
      const handle = await this.withPdfErrors(() => this.openHandle(buffer, totalCap));
      if (handle.document.numPages > totalCap) {
        await this.closeHandle(handle);
        throw this.pageLimitError(totalCap);
      }
      return new OpenedPdf(OPENED_PDF_TOKEN, handle.document.numPages, handle, () => this.closeHandle(handle));
    } catch (error) {
      throw this.toIngestError(error);
    }
  }

  /**
   * Importer (u4-00): native text items of a page range with their position
   * (see {@link PdfTextItem}). Never renders. Accepts the job's opened PDF or a
   * buffer (opened and closed in this call).
   */
  async readPdfTextItems(
    source: Buffer | OpenedPdf,
    options: ReadPdfTextItemsOptions = {},
  ): Promise<PdfTextItems> {
    const perCall = { ...options, maxPages: this.pageCap(options.maxPages) };
    return this.withTextPages(source, perCall, true, (page_count, page_range, pages) => ({
      page_count,
      page_range,
      pages: pages.map((p) => ({
        page_number: p.page_number,
        width_pt: p.width_pt,
        height_pt: p.height_pt,
        text: p.text,
        items: p.items ?? [],
        truncated: p.truncated ?? false,
      })),
    }));
  }

  /**
   * Importer (u4-00, E1): read mode of every page of a range from its native
   * text alone (`classifyPageText`), WITHOUT rendering any page: a 500-page
   * scan produces no image. Rendering happens later, only for what is accepted.
   */
  async classifyPdfPages(
    source: Buffer | OpenedPdf,
    options: PdfRangeOptions = {},
  ): Promise<PdfPagesClassification> {
    return this.withTextPages(source, options, false, (page_count, page_range, pages) => ({
      page_count,
      page_range,
      pages: pages.map((p) => {
        const text = p.text.trim();
        return {
          page_number: p.page_number,
          mode: classifyPageText(p.text),
          text,
          text_chars: text.length,
          width_pt: p.width_pt,
          height_pt: p.height_pt,
        };
      }),
    }));
  }

  /**
   * Importer (u4-00): on-demand render of a few pages (page viewer, accepted
   * ranges). Every page of the range is drawn, with the `prepare()` bounds;
   * at most `maxPages` (default 10, never above 50) per call.
   */
  async renderPdfPages(
    source: Buffer | OpenedPdf,
    options: RenderPdfPagesOptions = {},
  ): Promise<RenderedPdfPages> {
    try {
      const maxPages = this.pageCap(options.maxPages);
      const config: PdfReadConfig = {
        maxPages,
        maxPagesTotal: this.totalPageCap(),
        ...(options.pageRange ? { pageRange: options.pageRange } : {}),
        ...(options.maxScale ? { maxScale: options.maxScale } : {}),
      };
      let read: { pages: PdfPageResult[]; page_count: number; page_range: PdfPageRange };
      if (Buffer.isBuffer(source)) {
        this.validatePdfBuffer(source, options.importMaxBytes);
        read = await this.readOwnedPdf(source, (handle) => this.readPages(handle, config));
      } else {
        read = await this.withPdfErrors(() => this.readPages(this.handleOf(source), config));
      }
      return {
        pages: read.pages.map((p) => ({
          page_number: p.page_number,
          data_uri: p.data_uri ?? '',
          mime_type: 'image/jpeg' as const,
          text: p.text,
          width_pt: p.width_pt,
          height_pt: p.height_pt,
        })),
        page_count: read.page_count,
        page_range: read.page_range,
      };
    } catch (error) {
      throw this.toIngestError(error);
    }
  }

  protected async loadPdfJsModule(): Promise<PdfJsModule> {
    // Keep this literal dynamic import native under the backend CommonJS build.
    const nativeImport = new Function('specifier', 'return import(specifier)') as (
      specifier: string,
    ) => Promise<PdfJsModule>;
    return nativeImport('pdfjs-dist/legacy/build/pdf.mjs');
  }

  protected createCanvas(width: number, height: number): Canvas {
    return createCanvas(width, height);
  }

  private pageCap(maxPages?: number): number {
    if (maxPages == null || !Number.isFinite(maxPages)) return DEFAULT_MAX_PDF_PAGES;
    return Math.min(ABSOLUTE_MAX_PDF_PAGES, Math.max(1, Math.floor(maxPages)));
  }

  /** Importer document cap: default and ceiling `IMPORT_LIMITS.maxPagesTotal`. */
  private totalPageCap(maxPagesTotal?: number): number {
    const ceiling = IMPORT_LIMITS.maxPagesTotal;
    if (maxPagesTotal == null || !Number.isFinite(maxPagesTotal)) return ceiling;
    return Math.min(ceiling, Math.max(1, Math.floor(maxPagesTotal)));
  }

  private pageLimitError(cap: number): PdfPageLimitError {
    return new PdfPageLimitError(
      `El PDF excede el máximo de ${cap} páginas.${cap < ABSOLUTE_MAX_PDF_PAGES ? ' Divide el archivo y súbelo por partes.' : ''}`,
    );
  }

  private handleOf(pdf: OpenedPdf): PdfHandle {
    const handle = OPENED_PDF_HANDLES.get(pdf);
    if (!handle || handle.closed) throw this.badRequest('El PDF ya fue cerrado.');
    return handle;
  }

  /** Same error contract as `readPdf`: limits stay 400s, anything else is generic. */
  private async withPdfErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw this.badRequest('No se pudo leer el PDF del documento.', error);
    }
  }

  /** Opens `buffer`, runs `work` and always closes the document. */
  private async readOwnedPdf<T>(buffer: Buffer, work: (handle: PdfHandle) => Promise<T>): Promise<T> {
    let handle: PdfHandle | undefined;
    try {
      return await this.withPdfErrors(async () => {
        handle = await this.openHandle(buffer);
        return work(handle);
      });
    } finally {
      if (handle) await this.closeHandle(handle);
    }
  }

  private async withTextPages<T>(
    source: Buffer | OpenedPdf,
    options: PdfRangeOptions & { maxPages?: number },
    withItems: boolean,
    build: (pageCount: number, range: PdfPageRange, pages: PdfTextPageResult[]) => T,
  ): Promise<T> {
    try {
      const totalCap = this.totalPageCap(options.maxPagesTotal);
      const run = async (handle: PdfHandle) => {
        const range = this.resolveRange(handle.document.numPages, {
          maxPages: options.maxPages ?? totalCap,
          maxPagesTotal: totalCap,
          pageRange: options.pageRange,
        });
        const pages: PdfTextPageResult[] = [];
        for (let pageNumber = range.from; pageNumber <= range.to; pageNumber += 1) {
          const page = await handle.document.getPage(pageNumber);
          try {
            const viewport = page.getViewport({ scale: 1 });
            this.assertFiniteViewport(viewport);
            const extracted = await this.extractPageText(page, withItems ? viewport : undefined);
            pages.push({
              page_number: pageNumber,
              text: extracted.text,
              items: extracted.items,
              truncated: extracted.truncated,
              width_pt: viewport.width,
              height_pt: viewport.height,
            });
          } finally {
            page.cleanup();
          }
        }
        return build(handle.document.numPages, range, pages);
      };
      if (Buffer.isBuffer(source)) {
        this.validatePdfBuffer(source, options.importMaxBytes);
        return await this.readOwnedPdf(source, run);
      }
      return await this.withPdfErrors(() => run(this.handleOf(source)));
    } catch (error) {
      throw this.toIngestError(error);
    }
  }

  /**
   * Document cap first (same message as always), then the asked range: inside
   * the document and no longer than `maxPages`. No range = the whole document.
   */
  private resolveRange(numPages: number, config: Pick<PdfReadConfig, 'maxPages' | 'maxPagesTotal' | 'pageRange'>): PdfPageRange {
    const totalCap = config.maxPagesTotal ?? config.maxPages;
    if (numPages > totalCap) throw this.pageLimitError(totalCap);
    const from = config.pageRange ? config.pageRange.from : 1;
    const to = config.pageRange ? config.pageRange.to : numPages;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > numPages) {
      throw this.badRequest(
        `El rango de páginas ${String(from)}–${String(to)} no existe en el PDF (${numPages} páginas).`,
      );
    }
    if (to - from + 1 > config.maxPages) {
      throw new PdfPageLimitError(
        config.pageRange
          ? `Se pueden leer como máximo ${config.maxPages} páginas por rango.`
          : `El PDF excede el máximo de ${config.maxPages} páginas por lectura. Léelo por rangos.`,
      );
    }
    return { from, to };
  }

  /** 4xx of this service → `AI_INGEST_*` with the same Spanish message. */
  private toIngestError(error: unknown): VendixHttpException {
    if (error instanceof VendixHttpException) return error;
    if (error instanceof PdfPageLimitError) {
      return new VendixHttpException(ErrorCodes.AI_INGEST_TOO_MANY_PAGES, error.message);
    }
    if (error instanceof ImagePrepError) {
      return new VendixHttpException(
        error.reason === 'unsupported'
          ? ErrorCodes.AI_INGEST_UNSUPPORTED_TYPE
          : ErrorCodes.AI_INGEST_INVALID_FILE,
        error.message,
      );
    }
    // The cause stays for the server only (never in the body): whoever asked
    // can tell a broken file from a server without memory.
    const invalid = new VendixHttpException(
      ErrorCodes.AI_INGEST_INVALID_FILE,
      error instanceof BadRequestException ? error.message : 'No se pudo leer el documento.',
    );
    invalid.cause = error instanceof BadRequestException ? error.cause : error;
    return invalid;
  }

  private assertAiOutputSize(pages: AiDocumentPage[]): void {
    const bytes = pages.reduce((sum, page) => sum + Buffer.byteLength(page.image ?? '', 'utf8'), 0);
    if (bytes > MAX_TOTAL_OUTPUT_BYTES) throw this.badRequest('Las páginas preparadas exceden el límite de 20 MiB.');
  }

  private validatePdfBuffer(buffer: Buffer, importMaxBytes = IMPORT_PDF_MAX_BYTES): void {
    this.validateFile(
      { buffer, mimetype: PDF_MIME, size: buffer?.length ?? 0, originalname: 'document.pdf' },
      { importMaxBytes },
    );
  }

  private validateFile(
    file: DocumentSourceFile,
    options: { allowHeic?: boolean; maxBytes?: number; importMaxBytes?: number } = {},
  ): string {
    if (!file?.buffer || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
      throw this.badRequest('Se requiere un archivo de imagen o PDF.');
    }
    const isPdf = file.mimetype?.trim().toLowerCase() === PDF_MIME;
    const importCap =
      isPdf &&
      options.importMaxBytes != null &&
      Number.isFinite(options.importMaxBytes) &&
      options.importMaxBytes > 0
        ? Math.min(IMPORT_PDF_MAX_BYTES, Math.floor(options.importMaxBytes))
        : undefined;
    const maxBytes =
      importCap ??
      (options.maxBytes != null && Number.isFinite(options.maxBytes) && options.maxBytes > 0
        ? Math.min(ABSOLUTE_MAX_UPLOAD_BYTES, Math.floor(options.maxBytes))
        : MAX_UPLOAD_BYTES);
    if (file.buffer.length > maxBytes || file.size !== file.buffer.length) {
      throw this.badRequest(
        `El archivo debe pesar como máximo ${Math.round(maxBytes / (1024 * 1024))} MiB.`,
      );
    }

    const mimeType = file.mimetype?.trim().toLowerCase();
    if (mimeType === PDF_MIME) {
      if (!file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
        throw this.badRequest('El contenido no corresponde a un PDF válido.');
      }
      return mimeType;
    }

    if (options.allowHeic && mimeType === HEIC_MIME) {
      // Decoding (or its clear "not supported" message) is image-prep's job.
      return mimeType;
    }
    if (!IMAGE_MIMES.has(mimeType)) {
      throw this.badRequest('Solo se admiten archivos PDF, PNG, JPEG o WebP.');
    }
    if (!this.hasImageMagic(file.buffer, mimeType)) {
      throw this.badRequest('El contenido no coincide con el tipo de imagen declarado.');
    }
    return mimeType;
  }

  /** Same sharp pipeline as ai-ingest (image-prep), at the 2048 px this flow always used. */
  private async prepareImage(buffer: Buffer): Promise<PreparedDocumentPages> {
    try {
      const [image] = await prepareImageForAi(buffer, { maxEdge: MAX_CANVAS_EDGE });
      const page = this.toPage(1, image.buffer, '');
      this.assertOutputSize([page]);
      return { pages: [page], page_count: 1 };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      if (error instanceof ImagePrepError && (error.reason === 'too_large' || error.reason === 'multipage')) {
        throw this.badRequest('La imagen excede los límites de páginas o dimensiones permitidos.');
      }
      throw this.badRequest('No se pudo preparar la imagen del documento.');
    }
  }

  private async readPdf(
    buffer: Buffer,
    config: PdfReadConfig,
  ): Promise<{ pages: PdfPageResult[]; page_count: number; page_range: PdfPageRange }> {
    return this.readOwnedPdf(buffer, (handle) => this.readPages(handle, config));
  }

  /**
   * Per-document canvas budget. pdf.js allocates internal canvases through this
   * factory (embedded images, patterns) and our output canvas comes from it too,
   * so the aggregate active pixels stay bounded for the life of the document.
   */
  private createCanvasBudget(): PdfCanvasBudget {
    const activeCanvases = new Set<PdfCanvasEntry>();
    let activeCanvasPixels = 0;
    const owner = this;

    class BoundedCanvasFactory {
      constructor(_options?: unknown) {}

      create(width: number, height: number): PdfCanvasEntry {
        const dimensions = owner.validateInternalCanvasDimensions(width, height, activeCanvasPixels);
        const canvas = owner.createCanvas(dimensions.width, dimensions.height);
        const entry: PdfCanvasEntry = { canvas, context: canvas.getContext('2d'), pixelCount: dimensions.pixels };
        activeCanvases.add(entry);
        activeCanvasPixels += dimensions.pixels;
        return entry;
      }

      reset(entry: PdfCanvasEntry, width: number, height: number): void {
        if (!entry.canvas || !entry.context) throw new Error('Canvas factory received a destroyed surface.');
        if (!activeCanvases.has(entry)) throw new Error('Canvas factory received an untracked surface.');
        const budgetWithoutEntry = activeCanvasPixels - entry.pixelCount;
        const dimensions = owner.validateInternalCanvasDimensions(width, height, budgetWithoutEntry);
        // Release the old bitmap first. Setting width and then height directly
        // can transiently allocate old-height × new-width (or vice versa), even
        // when both endpoint surfaces satisfy the cap.
        entry.canvas.width = 0;
        entry.canvas.height = 0;
        entry.canvas.width = dimensions.width;
        entry.canvas.height = dimensions.height;
        entry.context = entry.canvas.getContext('2d');
        activeCanvasPixels = budgetWithoutEntry + dimensions.pixels;
        entry.pixelCount = dimensions.pixels;
      }

      destroy(entry: PdfCanvasEntry): void {
        if (activeCanvases.delete(entry)) activeCanvasPixels = Math.max(0, activeCanvasPixels - entry.pixelCount);
        if (entry.canvas) {
          entry.canvas.width = 0;
          entry.canvas.height = 0;
        }
        entry.canvas = null;
        entry.context = null;
      }
    }

    return {
      Factory: BoundedCanvasFactory,
      releaseAll: () => {
        for (const entry of activeCanvases) {
          if (entry.canvas) {
            entry.canvas.width = 0;
            entry.canvas.height = 0;
          }
          entry.canvas = null;
          entry.context = null;
          entry.pixelCount = 0;
        }
        activeCanvases.clear();
        activeCanvasPixels = 0;
      },
    };
  }

  /** One `getDocument` with the hardened options; cleans up if it fails. */
  private async openHandle(buffer: Buffer, maxPagesTotal = this.totalPageCap()): Promise<PdfHandle> {
    const canvases = this.createCanvasBudget();
    let loadingTask: PdfLoadingTask | undefined;
    let pdfDocument: PdfDocument | undefined;
    try {
      const pdfjs = await this.loadPdfJsModule();
      const pdfjsPackageRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
      loadingTask = pdfjs.getDocument({
        data: new Uint8Array(buffer),
        isEvalSupported: false,
        enableXfa: false,
        useSystemFonts: false,
        disableRange: true,
        disableStream: true,
        disableAutoFetch: true,
        useWorkerFetch: false,
        useWasm: false,
        cMapUrl: `${path.join(pdfjsPackageRoot, 'cmaps')}${path.sep}`,
        cMapPacked: true,
        standardFontDataUrl: `${path.join(pdfjsPackageRoot, 'standard_fonts')}${path.sep}`,
        // Without it a JPEG 2000 scan is drawn as a blank page, with no error.
        wasmUrl: `${path.join(pdfjsPackageRoot, 'wasm')}${path.sep}`,
        maxImageSize: MAX_IMAGE_PIXELS,
        CanvasFactory: canvases.Factory,
      });
      pdfDocument = await loadingTask.promise;
      if (!Number.isInteger(pdfDocument.numPages) || pdfDocument.numPages < 1) {
        throw this.badRequest('El PDF no contiene páginas válidas.');
      }
      return { document: pdfDocument, loadingTask, canvases, maxPagesTotal, closed: false };
    } catch (error) {
      await this.destroyPdf(canvases, pdfDocument, loadingTask);
      throw error;
    }
  }

  private async closeHandle(handle: PdfHandle): Promise<void> {
    if (handle.closed) return;
    handle.closed = true;
    await this.destroyPdf(handle.canvases, handle.document, handle.loadingTask);
  }

  private async destroyPdf(
    canvases: PdfCanvasBudget,
    pdfDocument: PdfDocument | undefined,
    loadingTask: PdfLoadingTask | undefined,
  ): Promise<void> {
    canvases.releaseAll();
    if (pdfDocument) {
      try { await pdfDocument.destroy(); } catch { /* best-effort resource cleanup */ }
    }
    if (loadingTask) {
      try { await loadingTask.destroy(); } catch { /* best-effort resource cleanup */ }
    }
  }

  /** Reads (and renders, per `shouldRender`) the pages of one range, one at a time. */
  private async readPages(
    handle: PdfHandle,
    config: PdfReadConfig,
  ): Promise<{ pages: PdfPageResult[]; page_count: number; page_range: PdfPageRange }> {
    const pdfDocument = handle.document;
    const Factory = handle.canvases.Factory;
    const range = this.resolveRange(pdfDocument.numPages, config);
    const ranged = config.pageRange != null;
    const total = range.to - range.from + 1;

    const pages: PdfPageResult[] = [];
    let totalOutputBytes = 0;
    for (let pageNumber = range.from; pageNumber <= range.to; pageNumber += 1) {
      const page = await pdfDocument.getPage(pageNumber);
      let canvasEntry: PdfCanvasEntry | undefined;
      try {
        const baseViewport = page.getViewport({ scale: 1 });
        this.assertFiniteViewport(baseViewport);
        const scale = Math.min(
          config.maxScale ?? DEFAULT_RENDER_SCALE,
          MAX_CANVAS_EDGE / Math.max(baseViewport.width, baseViewport.height),
        );
        const viewport = page.getViewport({ scale });
        this.assertViewportSize(viewport);

        const { text } = await this.extractPageText(page);

        const prepared: PdfPageResult = {
          page_number: pageNumber,
          text: text.slice(0, MAX_TEXT_CHARS_PER_PAGE),
          width_pt: baseViewport.width,
          height_pt: baseViewport.height,
        };
        if (!config.shouldRender || config.shouldRender(text)) {
          try {
            const dimensions = this.validateCanvasDimensions(viewport.width, viewport.height);
            canvasEntry = new Factory().create(dimensions.width, dimensions.height);
            if (!canvasEntry.context || !canvasEntry.canvas) {
              throw this.badRequest('No se pudo preparar la página del PDF.');
            }
            await page.render({ canvasContext: canvasEntry.context, viewport }).promise;
            const jpeg = canvasEntry.canvas.toBuffer('image/jpeg', 85);
            prepared.data_uri = this.toPage(pageNumber, jpeg, '').data_uri;
          } catch (error) {
            // Limits stay hard errors; only a broken page drawing is tolerated.
            if (!config.tolerateRenderFailure || error instanceof BadRequestException) throw error;
            prepared.render_failed = true;
          }
        }
        totalOutputBytes += Buffer.byteLength(prepared.data_uri ?? '', 'utf8');
        if (totalOutputBytes > MAX_TOTAL_OUTPUT_BYTES) {
          throw this.badRequest('Las páginas preparadas exceden el límite de 20 MiB.');
        }
        pages.push(prepared);
      } finally {
        if (canvasEntry) new Factory().destroy(canvasEntry);
        page.cleanup();
      }
      try {
        // Whole document: (page, pages) as always; a range reports its own progress.
        await config.onPage?.(ranged ? pageNumber - range.from + 1 : pageNumber, ranged ? total : pdfDocument.numPages);
      } catch {
        // Progress is best effort.
      }
    }
    return { pages, page_count: pdfDocument.numPages, page_range: range };
  }

  /**
   * Native text of one page, capped (items and characters). With a viewport,
   * also each text run with its box (see {@link PdfTextItem}). A failing
   * `getTextContent` yields '' (OCR stays possible from the rendered image).
   */
  private async extractPageText(
    page: PdfPage,
    viewport?: PdfViewport,
  ): Promise<{ text: string; items?: PdfTextItem[]; truncated: boolean }> {
    const items: PdfTextItem[] | undefined = viewport ? [] : undefined;
    const pageTransform =
      viewport && Array.isArray(viewport.transform) && viewport.transform.length === 6 && viewport.transform.every(Number.isFinite)
        ? viewport.transform
        : [1, 0, 0, -1, 0, viewport?.height ?? 0];
    let text = '';
    let truncated = false;
    try {
      const content = await page.getTextContent();
      const contentItems = content?.items ?? [];
      const textParts: string[] = [];
      let textLength = 0;
      let index = 0;
      for (; index < contentItems.length && index < MAX_TEXT_ITEMS_PER_PAGE && textLength < MAX_TEXT_CHARS_PER_PAGE; index += 1) {
        const raw = contentItems[index];
        const itemText = raw && typeof raw.str === 'string' ? raw.str : '';
        if (!itemText) continue;
        const full = `${textParts.length ? ' ' : ''}${itemText}`;
        const piece = full.slice(0, MAX_TEXT_CHARS_PER_PAGE - textLength);
        if (piece.length < full.length) truncated = true;
        textParts.push(piece);
        textLength += piece.length;
        if (items) {
          const str = textParts.length > 1 ? piece.slice(1) : piece;
          // pdf.js emits whitespace-only runs for gaps: kept in `text`, not as positioned items.
          if (str.trim()) items.push({ str, ...this.textItemBox(raw, pageTransform) });
        }
      }
      text = textParts.join('');
      if (!truncated) {
        truncated = contentItems
          .slice(index)
          .some((raw) => !!raw && typeof raw.str === 'string' && raw.str.length > 0);
      }
    } catch {
      // OCR remains possible from the rendered image when PDF text extraction fails.
    }
    return items ? { text, items, truncated } : { text, truncated };
  }

  /** pdf.js item transform (user space) × viewport transform → top-left box. */
  private textItemBox(
    raw: { transform?: unknown; width?: unknown; height?: unknown },
    m: number[],
  ): Omit<PdfTextItem, 'str'> {
    const t =
      Array.isArray(raw.transform) && raw.transform.length === 6 && raw.transform.every((v) => Number.isFinite(v))
        ? (raw.transform as number[])
        : [1, 0, 0, 1, 0, 0];
    const x = m[0] * t[4] + m[2] * t[5] + m[4];
    const y = m[1] * t[4] + m[3] * t[5] + m[5];
    const finite = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    const round = (value: number) => Math.round(value * 100) / 100 || 0;
    return {
      x: round(finite(x)),
      y: round(finite(y)),
      width: round(Math.abs(finite(raw.width))),
      height: round(Math.abs(finite(raw.height))),
    };
  }

  private toPage(pageNumber: number, jpeg: Buffer, text: string): PreparedDocumentPage {
    return {
      page_number: pageNumber,
      data_uri: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
      mime_type: 'image/jpeg',
      text: text.slice(0, MAX_TEXT_CHARS_PER_PAGE),
    };
  }

  private assertOutputSize(pages: PreparedDocumentPage[]): void {
    const bytes = pages.reduce((sum, page) => sum + Buffer.byteLength(page.data_uri, 'utf8'), 0);
    if (bytes > MAX_TOTAL_OUTPUT_BYTES) throw this.badRequest('Las páginas preparadas exceden el límite de 20 MiB.');
  }

  private assertFiniteViewport(viewport: PdfViewport): void {
    if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
      throw this.badRequest('El PDF contiene una página con dimensiones inválidas.');
    }
  }

  private assertViewportSize(viewport: PdfViewport): void {
    this.assertFiniteViewport(viewport);
    if (Math.max(Math.ceil(viewport.width), Math.ceil(viewport.height)) > MAX_CANVAS_EDGE || Math.ceil(viewport.width) * Math.ceil(viewport.height) > MAX_CANVAS_PIXELS) {
      throw this.badRequest('El PDF contiene una página que excede los límites de renderizado.');
    }
  }

  private validateCanvasDimensions(width: number, height: number): { width: number; height: number } {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw this.badRequest('El PDF solicitó dimensiones de imagen inválidas.');
    }
    const safeWidth = Math.ceil(width);
    const safeHeight = Math.ceil(height);
    if (safeWidth * safeHeight > MAX_CANVAS_PIXELS || Math.max(safeWidth, safeHeight) > MAX_CANVAS_EDGE) {
      throw this.badRequest('El PDF solicitó una superficie de imagen demasiado grande.');
    }
    return { width: safeWidth, height: safeHeight };
  }

  private validateInternalCanvasDimensions(width: number, height: number, activePixels: number): { width: number; height: number; pixels: number } {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw this.badRequest('El PDF solicitó dimensiones de imagen inválidas.');
    }
    const safeWidth = Math.ceil(width);
    const safeHeight = Math.ceil(height);
    const pixels = safeWidth * safeHeight;
    if (safeWidth > MAX_PDF_INTERNAL_CANVAS_EDGE || safeHeight > MAX_PDF_INTERNAL_CANVAS_EDGE || pixels > MAX_PDF_INTERNAL_CANVAS_PIXELS) {
      throw this.badRequest('El PDF solicitó una superficie de imagen demasiado grande.');
    }
    if (!Number.isSafeInteger(pixels) || activePixels + pixels > MAX_PDF_ACTIVE_CANVAS_PIXELS) {
      throw this.badRequest('El PDF excede el límite de memoria de superficies de imagen activas.');
    }
    return { width: safeWidth, height: safeHeight, pixels };
  }

  private hasImageMagic(buffer: Buffer, mimeType: string): boolean {
    if (mimeType === 'image/png') {
      return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    if (mimeType === 'image/jpeg') {
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    }
    return mimeType === 'image/webp' && buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  }

  private badRequest(message: string, cause?: unknown): BadRequestException {
    return new BadRequestException(message, cause === undefined ? undefined : { cause });
  }
}
