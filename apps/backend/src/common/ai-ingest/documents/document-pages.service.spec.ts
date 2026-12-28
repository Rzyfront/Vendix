import { createCanvas } from '@napi-rs/canvas';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BadRequestException } from '@nestjs/common';
import {
  DocumentPagesService,
  OpenedPdf,
  type DocumentSourceFile,
} from './document-pages.service';
import { IMPORT_LIMITS, IMPORT_PDF_MAX_BYTES } from '../../../domains/store/imports/contracts/import-decisions';
import { customersIngestProfile } from '../../../domains/store/customers/ai-import/customer-ingest.profile';
import {
  INVENTORY_COUNT_LIMITS,
  INVENTORY_COUNT_MAX_BYTES,
} from '../../../domains/store/inventory/adjustments/inventory-count-ingest.profile';
import {
  PURCHASE_INVOICE_MAX_BYTES,
  PURCHASE_INVOICE_PROFILE,
} from '../../../domains/store/orders/purchase-orders/purchase-invoice-ingest.profile';

type MockPage = {
  getViewport: jest.Mock;
  getTextContent: jest.Mock;
  render: jest.Mock;
  cleanup: jest.Mock;
};

class TestDocumentPagesService extends DocumentPagesService {
  pdfJsModule: unknown;

  protected override async loadPdfJsModule() {
    return this.pdfJsModule as never;
  }
}

describe('DocumentPagesService', () => {
  let service: TestDocumentPagesService;

  beforeEach(() => {
    service = new TestDocumentPagesService();
  });

  const pdfFile = (sizeBytes = 16): DocumentSourceFile => ({
    buffer: Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(Math.max(0, sizeBytes - 9))]),
    mimetype: 'application/pdf',
    size: sizeBytes,
    originalname: 'supplier.pdf',
  });

  const createPage = (
    pageNumber: number,
    events: string[],
    viewport: (scale: number) => { width: number; height: number } = () => ({ width: 20, height: 30 }),
    renderFailure?: Error,
  ): MockPage => ({
    getViewport: jest.fn(({ scale }: { scale: number }) => viewport(scale)),
    getTextContent: jest.fn(async () => ({ items: [{ str: `texto-${pageNumber}` }] })),
    render: jest.fn(({ canvasContext }: { canvasContext: { canvas: { width: number; height: number } } }) => {
      events.push(`render-${pageNumber}`);
      if (renderFailure) return { promise: Promise.reject(renderFailure) };
      canvasContext.canvas.width = canvasContext.canvas.width;
      return { promise: Promise.resolve() };
    }),
    cleanup: jest.fn(() => events.push(`cleanup-${pageNumber}`)),
  });

  const installPdfMock = (
    pages: MockPage[],
    options?: { numPages?: number; documentFailure?: Error },
    events: string[] = [],
  ) => {
    const document = {
      numPages: options?.numPages ?? pages.length,
      getPage: jest.fn(async (pageNumber: number) => {
        events.push(`get-${pageNumber}`);
        return pages[pageNumber - 1];
      }),
      destroy: jest.fn(async () => events.push('document-destroy')),
    };
    const loadingTask = {
      promise: options?.documentFailure ? Promise.reject(options.documentFailure) : Promise.resolve(document),
      destroy: jest.fn(async () => events.push('task-destroy')),
    };
    const getDocument = jest.fn((params: Record<string, unknown>) => {
      expect(params['isEvalSupported']).toBe(false);
      expect(params['enableXfa']).toBe(false);
      expect(params['useSystemFonts']).toBe(false);
      expect(params['disableRange']).toBe(true);
      expect(params['disableStream']).toBe(true);
      expect(params['disableAutoFetch']).toBe(true);
      expect(String(params['cMapUrl'])).toContain(`${require('node:path').sep}cmaps${require('node:path').sep}`);
      expect(String(params['standardFontDataUrl'])).toContain(`${require('node:path').sep}standard_fonts${require('node:path').sep}`);
      expect(String(params['wasmUrl'])).toContain(`${require('node:path').sep}wasm${require('node:path').sep}`);
      expect(params['data']).toBeInstanceOf(Uint8Array);
      return loadingTask;
    });
    service.pdfJsModule = { getDocument };
    return { events, document, loadingTask, getDocument };
  };

  it('rejects unsupported formats and MIME/magic mismatches before decoding', async () => {
    await expect(service.prepare({ ...pdfFile(), mimetype: 'text/xml' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.prepare({ ...pdfFile(), buffer: Buffer.from('not a pdf') })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.prepare({ ...pdfFile(), mimetype: 'image/png' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('enforces the 10 MiB source limit and exact buffer size', async () => {
    const oversized = { ...pdfFile(), buffer: Buffer.alloc(10 * 1024 * 1024 + 1), size: 10 * 1024 * 1024 + 1 };
    await expect(service.prepare(oversized)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.prepare({ ...pdfFile(), size: 1 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects more than ten PDF pages before opening or rendering any page', async () => {
    const page = createPage(1, []);
    const mock = installPdfMock([page], { numPages: 11 });
    await expect(service.prepare(pdfFile())).rejects.toBeInstanceOf(BadRequestException);
    expect(mock.document.getPage).not.toHaveBeenCalled();
    expect(page.render).not.toHaveBeenCalled();
    expect(mock.document.destroy).toHaveBeenCalledTimes(1);
    expect(mock.loadingTask.destroy).toHaveBeenCalledTimes(1);
  });

  it('renders pages sequentially and caps extracted text per page', async () => {
    const events: string[] = [];
    const first = createPage(1, events);
    const second = createPage(2, events);
    first.getTextContent.mockResolvedValue({ items: [{ str: 'a'.repeat(50_100) }] });
    const mock = installPdfMock([first, second], undefined, events);
    const result = await service.prepare(pdfFile());

    expect(result.page_count).toBe(2);
    expect(result.pages.map((page) => page.page_number)).toEqual([1, 2]);
    expect(result.pages[0].text).toHaveLength(50_000);
    expect(result.pages[0].mime_type).toBe('image/jpeg');
    expect(events.indexOf('render-1')).toBeLessThan(events.indexOf('get-2'));
    expect(events.indexOf('cleanup-1')).toBeLessThan(events.indexOf('get-2'));
    expect(first.cleanup).toHaveBeenCalledTimes(1);
    expect(second.cleanup).toHaveBeenCalledTimes(1);
    expect(mock.document.destroy).toHaveBeenCalledTimes(1);
    expect(mock.loadingTask.destroy).toHaveBeenCalledTimes(1);
  });

  it('prepare(): every PDF page carries ONE valid JPEG data URI (consumers decode it)', async () => {
    installPdfMock([createPage(1, []), createPage(2, [])]);
    const result = await service.prepare(pdfFile());
    for (const page of result.pages) {
      expect(page.data_uri.startsWith('data:image/jpeg;base64,')).toBe(true);
      expect(page.data_uri.indexOf('data:', 1)).toBe(-1);
      // base-pdf-pages decodes what follows the first comma: it must be a JPEG.
      const bytes = Buffer.from(page.data_uri.slice(page.data_uri.indexOf(',') + 1), 'base64');
      expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      expect(page.text).toBe(`texto-${page.page_number}`);
    }
  });

  it('rejects a render viewport beyond bounds before allocating its canvas', async () => {
    const page = createPage(1, [], (scale) => scale === 1 ? { width: 100, height: 100 } : { width: 2500, height: 10 });
    installPdfMock([page]);
    const createCanvasSpy = jest.spyOn(service as unknown as { createCanvas: (width: number, height: number) => unknown }, 'createCanvas');
    await expect(service.prepare(pdfFile())).rejects.toBeInstanceOf(BadRequestException);
    expect(createCanvasSpy).not.toHaveBeenCalled();
    expect(page.render).not.toHaveBeenCalled();
    expect(page.cleanup).toHaveBeenCalledTimes(1);
  });

  it('rejects internal canvases beyond the maximum source edge before allocation', async () => {
    const createCanvasSpy = jest.spyOn(service as unknown as { createCanvas: (width: number, height: number) => unknown }, 'createCanvas');
    service.pdfJsModule = {
      getDocument: (options: Record<string, unknown>) => {
        const Factory = options['CanvasFactory'] as new (options?: unknown) => { create(width: number, height: number): unknown };
        new Factory().create(8193, 1);
        throw new Error('unreachable');
      },
    };
    await expect(service.prepare(pdfFile())).rejects.toBeInstanceOf(BadRequestException);
    expect(createCanvasSpy).not.toHaveBeenCalled();
  });

  it('allows a scanned A4 source bitmap for PDF internals while keeping the output viewport bounded', async () => {
    const events: string[] = [];
    const page = createPage(1, events, () => ({ width: 2048, height: 1200 }));
    const mock = installPdfMock([page]);
    const fakeCanvas = (width: number, height: number) => {
      const surface: { width: number; height: number; toBuffer: jest.Mock; getContext: jest.Mock } = {
        width, height, toBuffer: jest.fn(() => Buffer.from('jpeg')),
        getContext: jest.fn(() => ({ canvas: surface })),
      };
      return surface as never;
    };
    jest.spyOn(service as unknown as { createCanvas: (width: number, height: number) => unknown }, 'createCanvas').mockImplementation(fakeCanvas);
    service.pdfJsModule = {
      getDocument: (options: Record<string, unknown>) => {
        const Factory = options['CanvasFactory'] as new (options?: unknown) => { create(width: number, height: number): { canvas: unknown }; destroy(entry: { canvas: unknown }): void };
        const factory = new Factory();
        const embeddedSource = factory.create(2480, 3508);
        factory.destroy(embeddedSource);
        return mock.loadingTask;
      },
    };

    const result = await service.prepare(pdfFile());
    expect(result.page_count).toBe(1);
    expect(page.render).toHaveBeenCalledTimes(1);
    expect(result.pages[0].page_number).toBe(1);
  });

  it.each([
    ['edge', [[8193, 1]]],
    ['per-surface pixels', [[6400, 6400]]],
    ['aggregate active pixels', [[8000, 5000], [6000, 4001]]],
  ])('rejects oversized internal PDF canvas %s before allocating it', async (_name, surfaces) => {
    const createCanvasSpy = jest.spyOn(service as unknown as { createCanvas: (width: number, height: number) => unknown }, 'createCanvas')
      .mockImplementation(((width: number, height: number) => ({ width, height, getContext: () => ({ canvas: { width, height } }) })) as never);
    service.pdfJsModule = {
      getDocument: (options: Record<string, unknown>) => {
        const Factory = options['CanvasFactory'] as new (options?: unknown) => { create(width: number, height: number): unknown };
        const factory = new Factory();
        for (const [width, height] of surfaces as number[][]) factory.create(width, height);
        throw new Error('unreachable');
      },
    };

    await expect(service.prepare(pdfFile())).rejects.toMatchObject({ response: expect.objectContaining({ message: _name === 'aggregate active pixels' ? 'El PDF excede el límite de memoria de superficies de imagen activas.' : 'El PDF solicitó una superficie de imagen demasiado grande.' }) });
    const rejectedIndex = surfaces[0][0] > 8192 || surfaces[0][0] * surfaces[0][1] > 40_000_000 ? 0 : 1;
    expect(createCanvasSpy).toHaveBeenCalledTimes(rejectedIndex);
  });

  it('releases aggregate pixel budget on reset and destroy', async () => {
    const createCanvasSpy = jest.spyOn(service as unknown as { createCanvas: (width: number, height: number) => unknown }, 'createCanvas')
      .mockImplementation(((width: number, height: number) => ({ width, height, getContext: () => ({ canvas: { width, height } }) })) as never);
    let remaining!: () => void;
    const loadingTask = { promise: new Promise<never>((_resolve, reject) => { remaining = () => reject(new Error('stop after budget checks')); }), destroy: jest.fn(async () => undefined) };
    service.pdfJsModule = {
      getDocument: (options: Record<string, unknown>) => {
        const Factory = options['CanvasFactory'] as new (options?: unknown) => { create(width: number, height: number): { canvas: { width: number; height: number }; context: unknown }; reset(entry: { canvas: { width: number; height: number }; context: unknown }, width: number, height: number): void; destroy(entry: { canvas: { width: number; height: number }; context: unknown }): void };
        const factory = new Factory();
        const first = factory.create(5000, 4000);
        const second = factory.create(5000, 4000);
        factory.reset(first, 8000, 5000); // replaces 20 MP with 40 MP: active total is 60 MP, not 80 MP.
        factory.destroy(second);
        factory.create(4000, 4000); // 56 MP after destroy remains below 64 MP.
        remaining();
        return loadingTask;
      },
    };

    await expect(service.prepare(pdfFile())).rejects.toMatchObject({
      response: expect.objectContaining({ message: 'No se pudo leer el PDF del documento.' }),
    });
    expect(createCanvasSpy).toHaveBeenCalledTimes(3);
  });

  it('zeros an old PDF canvas before reset dimensions to prevent oversized intermediate allocation', async () => {
    let peakPixels = 0;
    let resetShape: { width: number; height: number } | undefined;
    jest.spyOn(service as unknown as { createCanvas: (width: number, height: number) => unknown }, 'createCanvas')
      .mockImplementation(((width: number, height: number) => {
        let currentWidth = width;
        let currentHeight = height;
        const updatePeak = () => { peakPixels = Math.max(peakPixels, currentWidth * currentHeight); };
        const surface = {
          get width() { return currentWidth; },
          set width(value: number) { currentWidth = value; updatePeak(); },
          get height() { return currentHeight; },
          set height(value: number) { currentHeight = value; updatePeak(); },
          getContext: () => ({ canvas: surface }),
        };
        updatePeak();
        return surface;
      }) as never);
    service.pdfJsModule = {
      getDocument: (options: Record<string, unknown>) => {
        const Factory = options['CanvasFactory'] as new (options?: unknown) => { create(width: number, height: number): { canvas: { width: number; height: number }; context: unknown }; reset(entry: { canvas: { width: number; height: number }; context: unknown }, width: number, height: number): void };
        const factory = new Factory();
        const surface = factory.create(1, 8192);
        factory.reset(surface, 8192, 1);
        resetShape = { width: surface.canvas.width, height: surface.canvas.height };
        throw new Error('stop after reset dimensions are verified');
      },
    };

    await expect(service.prepare(pdfFile())).rejects.toMatchObject({
      response: expect.objectContaining({ message: 'No se pudo leer el PDF del documento.' }),
    });
    expect(resetShape).toEqual({ width: 8192, height: 1 });
    expect(peakPixels).toBeLessThanOrEqual(40_000_000);
  });

  it('destroys page, document, and loading resources when rendering fails', async () => {
    const events: string[] = [];
    const page = createPage(1, events, undefined, new Error('private pdf parser detail'));
    const mock = installPdfMock([page]);
    await expect(service.prepare(pdfFile())).rejects.toMatchObject({
      response: expect.objectContaining({ message: 'No se pudo leer el PDF del documento.' }),
    });
    expect(page.cleanup).toHaveBeenCalledTimes(1);
    expect(mock.document.destroy).toHaveBeenCalledTimes(1);
    expect(mock.loadingTask.destroy).toHaveBeenCalledTimes(1);
  });

  it('preprocesses a valid PNG into a single bounded JPEG page', async () => {
    const buffer = createCanvas(4, 3).toBuffer('image/png');
    const result = await service.prepare({
      buffer,
      mimetype: 'image/png',
      size: buffer.length,
      originalname: 'supplier.png',
    });
    expect(result.page_count).toBe(1);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]).toMatchObject({ page_number: 1, mime_type: 'image/jpeg', text: '' });
    expect(result.pages[0].data_uri).toMatch(/^data:image\/jpeg;base64,/);
  });

  describe('prepareForAi (ai-ingest F2: native text first)', () => {
    const NATIVE_TEXT =
      'Cliente Acme SAS NIT 900123456 direccion Calle 10 numero 20 30 Cali Valle telefono 3001234567 '.repeat(4);

    const withText = (page: MockPage, text: string) => {
      page.getTextContent.mockResolvedValue({ items: [{ str: text }] });
      return page;
    };

    it('a digital PDF goes as text and its pages are not even rendered', async () => {
      const page = withText(createPage(1, []), NATIVE_TEXT);
      installPdfMock([page]);
      const onPage = jest.fn();
      const result = await service.prepareForAi(pdfFile(), { onPage });
      expect(result.source).toBe('pdf');
      expect(result.pages).toEqual([
        { page_number: 1, mode: 'text', text: NATIVE_TEXT.trim() },
      ]);
      expect(page.render).not.toHaveBeenCalled();
      expect(onPage).toHaveBeenCalledWith(1, 1);
    });

    it('a scanned PDF goes as page images; a page with a little text goes as text + image', async () => {
      const scanned = withText(createPage(1, []), '');
      const stamped = withText(createPage(2, []), 'Lista de socios gimnasio enero 2026');
      installPdfMock([scanned, stamped]);
      const result = await service.prepareForAi(pdfFile());
      expect(result.pages.map((p) => p.mode)).toEqual(['image', 'text+image']);
      expect(result.pages[0].image).toMatch(/^data:image\/jpeg;base64,/);
      expect(result.pages[0].text).toBe('');
      expect(result.pages[1].text).toBe('Lista de socios gimnasio enero 2026');
      expect(scanned.render).toHaveBeenCalledTimes(1);
    });

    it('renderTextPages (F5b fiscal forms): a page with native text ALSO goes with its image', async () => {
      const page = withText(createPage(1, []), NATIVE_TEXT);
      installPdfMock([page]);
      const result = await service.prepareForAi(pdfFile(), { renderTextPages: true });
      expect(result.pages).toHaveLength(1);
      expect(result.pages[0]).toMatchObject({ page_number: 1, mode: 'text+image', text: NATIVE_TEXT.trim() });
      expect(result.pages[0].image).toMatch(/^data:image\/jpeg;base64,/);
      expect(page.render).toHaveBeenCalledTimes(1);
    });

    it('maxBytes (ia-cargas F3): a 12 MiB invoice passes under a 15 MiB cap; the default stays 10 MiB', async () => {
      const page = withText(createPage(1, []), NATIVE_TEXT);
      installPdfMock([page]);
      const big = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(12 * 1024 * 1024)]);
      const file = { ...pdfFile(), buffer: big, size: big.length };
      await expect(service.prepareForAi(file)).rejects.toMatchObject({
        errorCode: 'AI_INGEST_INVALID_FILE',
        message: 'El archivo debe pesar como máximo 10 MiB.',
      });
      const result = await service.prepareForAi(file, { maxBytes: 15 * 1024 * 1024 });
      expect(result.pages).toHaveLength(1);
      // Never above the 25 MiB ceiling, whatever the profile asks.
      const huge = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(26 * 1024 * 1024)]);
      await expect(
        service.prepareForAi({ ...pdfFile(), buffer: huge, size: huge.length }, { maxBytes: 100 * 1024 * 1024 }),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
    });

    it('a scanned PDF whose pages cannot be drawn fails with AI_INGEST_NO_PAGES', async () => {
      const broken = withText(createPage(1, [], undefined, new Error('bad drawing')), '');
      installPdfMock([broken]);
      await expect(service.prepareForAi(pdfFile())).rejects.toMatchObject({
        errorCode: 'AI_INGEST_NO_PAGES',
      });
    });

    it('a broken page is reported by number while the readable ones are kept', async () => {
      const ok = withText(createPage(1, []), NATIVE_TEXT);
      const broken = withText(createPage(2, [], undefined, new Error('bad drawing')), '');
      installPdfMock([ok, broken]);
      const result = await service.prepareForAi(pdfFile());
      expect(result.pages.map((p) => p.page_number)).toEqual([1]);
      expect(result.unreadable_pages).toEqual([2]);
    });

    it('the page cap is per profile and over it the error is AI_INGEST_TOO_MANY_PAGES', async () => {
      const page = createPage(1, []);
      installPdfMock([page], { numPages: 4 });
      await expect(service.prepareForAi(pdfFile(), { maxPages: 3 })).rejects.toMatchObject({
        errorCode: 'AI_INGEST_TOO_MANY_PAGES',
      });
      // The legacy prepare() keeps its default of 10 and its 400.
      installPdfMock([page], { numPages: 11 });
      await expect(service.prepare(pdfFile())).rejects.toBeInstanceOf(BadRequestException);
    });

    it('a photo goes through image-prep (one implementation) as an image page', async () => {
      const buffer = createCanvas(40, 30).toBuffer('image/png');
      const result = await service.prepareForAi({
        buffer,
        mimetype: 'image/png',
        size: buffer.length,
        originalname: 'lista.png',
      });
      expect(result).toMatchObject({ source: 'image', page_count: 1, unreadable_pages: [] });
      expect(result.pages[0]).toMatchObject({ page_number: 1, mode: 'image', text: '' });
      expect(result.pages[0].image).toMatch(/^data:image\/jpeg;base64,/);
    });

    it('rejects a spoofed type with AI_INGEST_INVALID_FILE', async () => {
      await expect(
        service.prepareForAi({ ...pdfFile(), mimetype: 'image/png' }),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
    });
  });

  describe('importer additions (u4-00: ranges, coordinates, own ceiling)', () => {
    const NATIVE =
      'Producto Camiseta azul talla M referencia 1001 precio 25000 cantidad 3 bodega principal '.repeat(4);

    /** A text item as pdf.js returns it: PDF user space, origin bottom-left. */
    const item = (str: string, x: number, baseline: number, width = 40, height = 10) => ({
      str,
      transform: [height, 0, 0, height, x, baseline],
      width,
      height,
      dir: 'ltr',
      hasEOL: false,
    });

    const pagesOf = (count: number, text: (n: number) => string, events: string[] = []) =>
      Array.from({ length: count }, (_v, index) => {
        const page = createPage(index + 1, events, () => ({ width: 600, height: 800 }));
        page.getTextContent.mockResolvedValue({ items: [{ str: text(index + 1) }] });
        return page;
      });

    const canvasSpy = () =>
      jest.spyOn(service as unknown as { createCanvas: (width: number, height: number) => unknown }, 'createCanvas');

    it('a 120-page PDF is read by ranges 1–10, 11–20… with ONE getDocument and no rejection', async () => {
      const pages = pagesOf(120, (n) => (n % 2 ? `${NATIVE} pagina ${n}` : ''));
      const mock = installPdfMock(pages);
      const pdf = await service.openPdf(pdfFile().buffer);
      expect(pdf.page_count).toBe(120);

      const seen: number[] = [];
      for (let from = 1; from <= 120; from += 10) {
        const result = await service.prepareForAi(pdfFile(), {
          pdf,
          pageRange: { from, to: from + 9 },
          maxPagesTotal: IMPORT_LIMITS.maxPagesTotal,
        });
        expect(result.page_count).toBe(120);
        expect(result.page_range).toEqual({ from, to: from + 9 });
        seen.push(...result.pages.map((p) => p.page_number));
      }
      expect(seen).toEqual(Array.from({ length: 120 }, (_v, i) => i + 1));
      expect(mock.getDocument).toHaveBeenCalledTimes(1);
      // The job owns the document: ranges never destroy it…
      expect(mock.document.destroy).not.toHaveBeenCalled();
      await pdf.close();
      // …close() does, once, and a closed handle is refused.
      expect(mock.document.destroy).toHaveBeenCalledTimes(1);
      expect(mock.loadingTask.destroy).toHaveBeenCalledTimes(1);
      await expect(service.readPdfTextItems(pdf)).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
    });

    it('prepareForAi with a range renders only the scanned pages of that range and reports progress on it', async () => {
      const pages = pagesOf(30, (n) => (n === 12 ? NATIVE : ''));
      installPdfMock(pages);
      const onPage = jest.fn();
      const result = await service.prepareForAi(pdfFile(), {
        pageRange: { from: 11, to: 13 },
        maxPagesTotal: 500,
        onPage,
      });
      expect(result.pages.map((p) => [p.page_number, p.mode])).toEqual([
        [11, 'image'],
        [12, 'text'],
        [13, 'image'],
      ]);
      expect(pages.filter((p) => p.getTextContent.mock.calls.length).length).toBe(3);
      expect(pages[11].render).not.toHaveBeenCalled();
      expect(onPage).toHaveBeenLastCalledWith(3, 3);
    });

    it('a range whose pages are all unreadable returns them by number instead of failing the job', async () => {
      const broken = pagesOf(3, () => '').map((p) => {
        p.render.mockImplementation(() => ({ promise: Promise.reject(new Error('bad drawing')) }));
        return p;
      });
      installPdfMock(broken);
      const result = await service.prepareForAi(pdfFile(), { pageRange: { from: 2, to: 3 }, maxPagesTotal: 500 });
      expect(result.pages).toEqual([]);
      expect(result.unreadable_pages).toEqual([2, 3]);
    });

    it('a range longer than the per-read cap, out of the document or malformed is refused', async () => {
      installPdfMock(pagesOf(120, () => NATIVE));
      await expect(
        service.prepareForAi(pdfFile(), { pageRange: { from: 1, to: 11 }, maxPagesTotal: 500 }),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_TOO_MANY_PAGES' });
      await expect(
        service.prepareForAi(pdfFile(), { pageRange: { from: 115, to: 124 }, maxPagesTotal: 500 }),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
      await expect(
        service.prepareForAi(pdfFile(), { pageRange: { from: 0, to: 2 }, maxPagesTotal: 500 }),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
      await expect(
        service.prepareForAi(pdfFile(), { pageRange: { from: 5, to: 4 }, maxPagesTotal: 500 }),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
      // maxPagesTotal alone never reads a whole long document in one call.
      await expect(service.prepareForAi(pdfFile(), { maxPagesTotal: 500 })).rejects.toMatchObject({
        errorCode: 'AI_INGEST_TOO_MANY_PAGES',
      });
    });

    it('maxPagesTotal never goes above the importer ceiling of 500 pages', async () => {
      installPdfMock([createPage(1, [])], { numPages: 501 });
      await expect(
        service.prepareForAi(pdfFile(), { pageRange: { from: 1, to: 1 }, maxPagesTotal: 10_000 }),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_TOO_MANY_PAGES', message: 'El PDF excede el máximo de 500 páginas.' });
      installPdfMock([createPage(1, [])], { numPages: 501 });
      await expect(service.openPdf(pdfFile().buffer)).rejects.toMatchObject({ errorCode: 'AI_INGEST_TOO_MANY_PAGES' });
    });

    it('readPdfTextItems returns every text with x/y/width/height (top-left origin, PDF points)', async () => {
      const first = createPage(1, [], () => ({ width: 600, height: 800 }));
      first.getTextContent.mockResolvedValue({
        items: [
          item('SKU', 50, 700, 30, 12),
          { type: 'beginMarkedContent' },
          item('Nombre', 150, 700, 60, 12),
          item('', 300, 700),
          item('1001', 50, 680, 28, 12),
        ],
      });
      const second = createPage(2, [], () => ({ width: 600, height: 800 }));
      second.getTextContent.mockResolvedValue({ items: [item('Total', 400, 100, 45.556, 9)] });
      const mock = installPdfMock([first, second]);

      const result = await service.readPdfTextItems(pdfFile().buffer, { pageRange: { from: 1, to: 2 } });
      expect(result.page_count).toBe(2);
      expect(result.page_range).toEqual({ from: 1, to: 2 });
      expect(result.pages[0]).toEqual({
        page_number: 1,
        width_pt: 600,
        height_pt: 800,
        text: 'SKU Nombre 1001',
        items: [
          { str: 'SKU', x: 50, y: 100, width: 30, height: 12 },
          { str: 'Nombre', x: 150, y: 100, width: 60, height: 12 },
          { str: '1001', x: 50, y: 120, width: 28, height: 12 },
        ],
        truncated: false,
      });
      expect(result.pages[1].items).toEqual([{ str: 'Total', x: 400, y: 700, width: 45.56, height: 9 }]);
      expect(first.render).not.toHaveBeenCalled();
      // A Buffer source opens and closes its own document.
      expect(mock.document.destroy).toHaveBeenCalledTimes(1);
    });

    it('readPdfTextItems honours the viewport transform of a page with an offset media box', async () => {
      const page = createPage(1, []);
      page.getViewport.mockImplementation(() => ({ width: 600, height: 800, transform: [1, 0, 0, -1, -10, 820] }));
      page.getTextContent.mockResolvedValue({ items: [item('NIT', 60, 720)] });
      installPdfMock([page]);
      const result = await service.readPdfTextItems(pdfFile().buffer);
      expect(result.pages[0].items[0]).toMatchObject({ x: 50, y: 100 });
    });

    it('readPdfTextItems reads only the requested range of a 120-page PDF', async () => {
      const pages = pagesOf(120, (n) => `linea ${n}`);
      installPdfMock(pages);
      const result = await service.readPdfTextItems(pdfFile().buffer, { pageRange: { from: 111, to: 120 } });
      expect(result.pages.map((p) => p.page_number)).toEqual([111, 112, 113, 114, 115, 116, 117, 118, 119, 120]);
      expect(result.pages[0].text).toBe('linea 111');
      expect(pages[0].getTextContent).not.toHaveBeenCalled();
    });

    it('classifyPdfPages over a 500-page scan produces no image at all', async () => {
      const events: string[] = [];
      const pages = pagesOf(500, (n) => (n === 250 ? NATIVE : n === 251 ? 'Sello de recibido enero 2026' : ''), events);
      const mock = installPdfMock(pages, undefined, events);
      const spy = canvasSpy();
      const result = await service.classifyPdfPages(pdfFile().buffer);
      expect(result.page_count).toBe(500);
      expect(result.pages).toHaveLength(500);
      expect(result.pages.filter((p) => p.mode === 'image')).toHaveLength(498);
      expect(result.pages[249]).toMatchObject({ page_number: 250, mode: 'text', text_chars: NATIVE.trim().length });
      expect(result.pages[250]).toMatchObject({ page_number: 251, mode: 'text+image', text: 'Sello de recibido enero 2026' });
      expect(spy).not.toHaveBeenCalled();
      expect(pages.some((p) => p.render.mock.calls.length > 0)).toBe(false);
      expect(events.filter((e) => e.startsWith('render-'))).toEqual([]);
      expect(mock.document.destroy).toHaveBeenCalledTimes(1);
    });

    it('classifyPdfPages and renderPdfPages reuse an opened document; render on demand draws only the asked page', async () => {
      const pages = pagesOf(40, (n) => (n === 7 ? NATIVE : ''));
      const mock = installPdfMock(pages);
      const pdf = await service.openPdf(pdfFile().buffer);
      const classified = await service.classifyPdfPages(pdf, { pageRange: { from: 1, to: 10 } });
      expect(classified.pages).toHaveLength(10);
      const rendered = await service.renderPdfPages(pdf, { pageRange: { from: 7, to: 7 } });
      expect(rendered.page_count).toBe(40);
      expect(rendered.pages).toHaveLength(1);
      expect(rendered.pages[0]).toMatchObject({ page_number: 7, mime_type: 'image/jpeg', text: NATIVE });
      expect(rendered.pages[0].data_uri).toMatch(/^data:image\/jpeg;base64,/);
      expect(pages.filter((p) => p.render.mock.calls.length).map((p) => pages.indexOf(p) + 1)).toEqual([7]);
      await expect(service.renderPdfPages(pdf, { pageRange: { from: 1, to: 11 } })).rejects.toMatchObject({
        errorCode: 'AI_INGEST_TOO_MANY_PAGES',
      });
      expect(mock.getDocument).toHaveBeenCalledTimes(1);
      await pdf.close();
      await pdf.close();
      expect(mock.document.destroy).toHaveBeenCalledTimes(1);
    });

    it('renderPdfPages: maxScale draws a letter page larger, within the canvas limit; the default stays 1.5x (QUI-1369)', async () => {
      const page = createPage(1, [], (scale) => ({ width: 612 * scale, height: 792 * scale }));
      installPdfMock([page]);
      const spy = canvasSpy();
      await service.renderPdfPages(pdfFile().buffer);
      expect(spy).toHaveBeenLastCalledWith(918, 1188);
      await service.renderPdfPages(pdfFile().buffer, { maxScale: 4 });
      expect(spy).toHaveBeenLastCalledWith(1583, 2048);
    });

    it('importMaxBytes: the importer ceiling (IMPORT_PDF_MAX_BYTES) lets a 40 MiB PDF through; the scanners keep 25 MiB', async () => {
      const page = withTextItems(createPage(1, []), NATIVE);
      installPdfMock([page]);
      const big = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(40 * 1024 * 1024)]);
      const file = { ...pdfFile(), buffer: big, size: big.length };
      // Scanner path: even asking for 100 MiB, the ceiling stays 25 MiB.
      await expect(service.prepareForAi(file, { maxBytes: 100 * 1024 * 1024 })).rejects.toMatchObject({
        errorCode: 'AI_INGEST_INVALID_FILE',
        message: 'El archivo debe pesar como máximo 25 MiB.',
      });
      const result = await service.prepareForAi(file, { importMaxBytes: IMPORT_PDF_MAX_BYTES });
      expect(result.pages).toHaveLength(1);
      // Never above IMPORT_PDF_MAX_BYTES, whatever the caller asks.
      const huge = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(IMPORT_PDF_MAX_BYTES)]);
      await expect(
        service.prepareForAi({ ...file, buffer: huge, size: huge.length }, { importMaxBytes: 500 * 1024 * 1024 }),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE', message: 'El archivo debe pesar como máximo 50 MiB.' });
      await expect(service.openPdf(huge)).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
      installPdfMock([page]);
      await expect(service.openPdf(big)).resolves.toMatchObject({ page_count: 1 });
    });

    it('importMaxBytes is a PDF ceiling only: a photo keeps the ordinary image cap', async () => {
      const png = createCanvas(4, 3).toBuffer('image/png');
      const padded = Buffer.concat([png, Buffer.alloc(11 * 1024 * 1024)]);
      await expect(
        service.prepareForAi(
          { buffer: padded, mimetype: 'image/png', size: padded.length, originalname: 'foto.png' },
          { importMaxBytes: IMPORT_PDF_MAX_BYTES },
        ),
      ).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE', message: 'El archivo debe pesar como máximo 10 MiB.' });
    });

    it('openPdf refuses something that is not a PDF', async () => {
      await expect(service.openPdf(Buffer.from('not a pdf'))).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
      await expect(service.openPdf(Buffer.alloc(0))).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
    });

    it('prepareForAi without the new options is exactly as before (no page_range, same pages, same caps)', async () => {
      const scanned = withTextItems(createPage(1, []), '');
      const digital = withTextItems(createPage(2, []), NATIVE);
      installPdfMock([scanned, digital]);
      const result = await service.prepareForAi(pdfFile());
      expect(Object.keys(result).sort()).toEqual(['page_count', 'pages', 'source', 'unreadable_pages']);
      expect(result.pages.map((p) => [p.page_number, p.mode])).toEqual([[1, 'image'], [2, 'text']]);
      // Scanner defaults keep rejecting what they rejected: 11 pages by default, 51 at most.
      installPdfMock([createPage(1, [])], { numPages: 11 });
      await expect(service.prepareForAi(pdfFile())).rejects.toMatchObject({
        errorCode: 'AI_INGEST_TOO_MANY_PAGES',
        message: 'El PDF excede el máximo de 10 páginas. Divide el archivo y súbelo por partes.',
      });
      installPdfMock([createPage(1, [])], { numPages: 51 });
      await expect(service.prepareForAi(pdfFile(), { maxPages: 1000 })).rejects.toMatchObject({
        errorCode: 'AI_INGEST_TOO_MANY_PAGES',
        message: 'El PDF excede el máximo de 50 páginas.',
      });
    });

    it('prepareForAi({ pdf }) inherits the cap openPdf validated and does not revalidate file.buffer at 10 MiB', async () => {
      const pages = pagesOf(120, (n) => `${NATIVE} pagina ${n}`);
      const mock = installPdfMock(pages);
      const pdf = await service.openPdf(pdfFile().buffer);
      const big = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(40 * 1024 * 1024)]);
      const file = { ...pdfFile(), buffer: big, size: big.length };
      const result = await service.prepareForAi(file, { pdf, pageRange: { from: 111, to: 120 } });
      expect(result.pages.map((p) => p.page_number)).toEqual([111, 112, 113, 114, 115, 116, 117, 118, 119, 120]);
      expect(mock.getDocument).toHaveBeenCalledTimes(1);
      await pdf.close();
    });

    it('prepareForAi({ pdf }) refuses a file that is not a PDF instead of silently reading the photo', async () => {
      installPdfMock(pagesOf(2, () => NATIVE));
      const pdf = await service.openPdf(pdfFile().buffer);
      const png = createCanvas(4, 3).toBuffer('image/png');
      await expect(
        service.prepareForAi({ buffer: png, mimetype: 'image/png', size: png.length, originalname: 'foto.png' }, { pdf }),
      ).rejects.toMatchObject({
        errorCode: 'AI_INGEST_INVALID_FILE',
        message: 'El documento abierto solo puede usarse con un archivo PDF.',
      });
      await pdf.close();
    });

    it('a closed document is refused by every reader', async () => {
      installPdfMock(pagesOf(2, () => NATIVE));
      const pdf = await service.openPdf(pdfFile().buffer);
      await pdf.close();
      expect(pdf.closed).toBe(true);
      for (const read of [
        () => service.readPdfTextItems(pdf),
        () => service.classifyPdfPages(pdf),
        () => service.renderPdfPages(pdf),
        () => service.prepareForAi(pdfFile(), { pdf }),
      ]) {
        await expect(read()).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE', message: 'El PDF ya fue cerrado.' });
      }
    });

    it('renderPdfPages(buffer) validates signature and the importer ceiling before opening the PDF', async () => {
      const mock = installPdfMock(pagesOf(1, () => NATIVE));
      await expect(service.renderPdfPages(Buffer.from('not a pdf'))).rejects.toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
      const huge = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(IMPORT_PDF_MAX_BYTES)]);
      await expect(service.renderPdfPages(huge)).rejects.toMatchObject({
        errorCode: 'AI_INGEST_INVALID_FILE',
        message: 'El archivo debe pesar como máximo 50 MiB.',
      });
      expect(mock.getDocument).not.toHaveBeenCalled();
    });

    it('a page that cannot be drawn keeps the real error as the cause, never in the body (u5-34)', async () => {
      const memory = new Error('Create skia surface failed');
      installPdfMock([createPage(1, [], undefined, memory)]);
      const error: any = await service
        .renderPdfPages(pdfFile().buffer, { pageRange: { from: 1, to: 1 }, maxPages: 1 })
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ errorCode: 'AI_INGEST_INVALID_FILE' });
      expect(error.cause).toBe(memory);
      expect(JSON.stringify(error.getResponse())).not.toContain('skia');
    });

    it('OpenedPdf can only be built by openPdf', () => {
      expect(() => new OpenedPdf(Symbol('OpenedPdf'), 1, {}, async () => undefined)).toThrow(
        'OpenedPdf solo puede crearse mediante DocumentPagesService.openPdf().',
      );
    });

    it('acceptance: all 120 pages read by ranges with readPdfTextItems, each text with its coordinates', async () => {
      const pages = Array.from({ length: 120 }, (_v, index) => {
        const page = createPage(index + 1, [], () => ({ width: 600, height: 800 }));
        page.getTextContent.mockResolvedValue({ items: [item(`ref-${index + 1}`, 50, 700), item('25000', 400, 700)] });
        return page;
      });
      const mock = installPdfMock(pages);
      const pdf = await service.openPdf(pdfFile().buffer);
      const seen: number[] = [];
      for (let from = 1; from <= 120; from += 10) {
        const result = await service.readPdfTextItems(pdf, { pageRange: { from, to: from + 9 } });
        for (const page of result.pages) {
          seen.push(page.page_number);
          expect(page.truncated).toBe(false);
          expect(page.items).toEqual([
            { str: `ref-${page.page_number}`, x: 50, y: 100, width: 40, height: 10 },
            { str: '25000', x: 400, y: 100, width: 40, height: 10 },
          ]);
        }
      }
      expect(seen).toEqual(Array.from({ length: 120 }, (_v, index) => index + 1));
      expect(mock.getDocument).toHaveBeenCalledTimes(1);
      await pdf.close();
    });

    it('readPdfTextItems is always by ranges: at most maxPages per call (default 10, never above 50)', async () => {
      installPdfMock(pagesOf(120, (n) => `linea ${n}`));
      const pdf = await service.openPdf(pdfFile().buffer);
      await expect(service.readPdfTextItems(pdf)).rejects.toMatchObject({
        errorCode: 'AI_INGEST_TOO_MANY_PAGES',
        message: 'El PDF excede el máximo de 10 páginas por lectura. Léelo por rangos.',
      });
      await expect(service.readPdfTextItems(pdf, { pageRange: { from: 1, to: 11 } })).rejects.toMatchObject({
        errorCode: 'AI_INGEST_TOO_MANY_PAGES',
        message: 'Se pueden leer como máximo 10 páginas por rango.',
      });
      await expect(
        service.readPdfTextItems(pdf, { pageRange: { from: 1, to: 51 }, maxPages: 1000 }),
      ).rejects.toMatchObject({ message: 'Se pueden leer como máximo 50 páginas por rango.' });
      const wide = await service.readPdfTextItems(pdf, { pageRange: { from: 1, to: 50 }, maxPages: 1000 });
      expect(wide.pages).toHaveLength(50);
      // classifyPdfPages keeps reading the whole document (text only, no render).
      await expect(service.classifyPdfPages(pdf)).resolves.toMatchObject({ page_count: 120 });
      await pdf.close();
    });

    it('readPdfTextItems flags a page whose text went over the per-page caps', async () => {
      const dense = createPage(1, [], () => ({ width: 600, height: 800 }));
      dense.getTextContent.mockResolvedValue({ items: [item('x'.repeat(49_990), 10, 700), item('fila perdida', 10, 680)] });
      const normal = createPage(2, [], () => ({ width: 600, height: 800 }));
      normal.getTextContent.mockResolvedValue({ items: [item('fila', 10, 700)] });
      installPdfMock([dense, normal]);
      const result = await service.readPdfTextItems(pdfFile().buffer);
      expect(result.pages[0].truncated).toBe(true);
      expect(result.pages[0].text).toHaveLength(50_000);
      expect(result.pages[1].truncated).toBe(false);
    });

    it('buffer sources accept a lower importMaxBytes, never above IMPORT_PDF_MAX_BYTES', async () => {
      const mock = installPdfMock(pagesOf(1, () => NATIVE));
      const big = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(30 * 1024 * 1024)]);
      const twenty = { importMaxBytes: 20 * 1024 * 1024 };
      for (const read of [
        () => service.readPdfTextItems(big, twenty),
        () => service.classifyPdfPages(big, twenty),
        () => service.renderPdfPages(big, twenty),
      ]) {
        await expect(read()).rejects.toMatchObject({
          errorCode: 'AI_INGEST_INVALID_FILE',
          message: 'El archivo debe pesar como máximo 20 MiB.',
        });
      }
      expect(mock.getDocument).not.toHaveBeenCalled();
      const huge = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(IMPORT_PDF_MAX_BYTES)]);
      await expect(service.classifyPdfPages(huge, { importMaxBytes: 500 * 1024 * 1024 })).rejects.toMatchObject({
        message: 'El archivo debe pesar como máximo 50 MiB.',
      });
      await expect(service.readPdfTextItems(big)).resolves.toMatchObject({ page_count: 1 });
    });

    it.each([
      ['clientes', customersIngestProfile.limits.maxPages, customersIngestProfile.limits.maxBytes.pdf],
      ['conteo de inventario', INVENTORY_COUNT_LIMITS.maxPages, INVENTORY_COUNT_MAX_BYTES],
      ['factura de proveedor', PURCHASE_INVOICE_PROFILE.limits.maxPages, PURCHASE_INVOICE_MAX_BYTES],
    ])('scanner profile (%s) keeps rejecting what it rejected: pages and bytes', async (_name, maxPages, maxBytes) => {
      const asScanner = { maxPages, maxBytes };
      installPdfMock(pagesOf(maxPages, () => NATIVE));
      await expect(service.prepareForAi(pdfFile(), asScanner)).resolves.toMatchObject({ page_count: maxPages });
      installPdfMock([createPage(1, [])], { numPages: maxPages + 1 });
      await expect(service.prepareForAi(pdfFile(), asScanner)).rejects.toMatchObject({
        errorCode: 'AI_INGEST_TOO_MANY_PAGES',
        message: `El PDF excede el máximo de ${maxPages} páginas. Divide el archivo y súbelo por partes.`,
      });
      const over = Buffer.concat([Buffer.from('%PDF-1.7 '), Buffer.alloc(maxBytes)]);
      await expect(
        service.prepareForAi({ ...pdfFile(), buffer: over, size: over.length }, asScanner),
      ).rejects.toMatchObject({
        errorCode: 'AI_INGEST_INVALID_FILE',
        message: `El archivo debe pesar como máximo ${Math.round(maxBytes / (1024 * 1024))} MiB.`,
      });
    });

    const withTextItems = (page: MockPage, text: string) => {
      page.getTextContent.mockResolvedValue({ items: [{ str: text }] });
      return page;
    };
  });

  describe('real pdf.js output (coordinates contract)', () => {
    /** Minimal one-page PDF (Letter, 612×792 pt) with two Helvetica 12 runs on the baseline y=700. */
    const realPdf = (): Buffer => {
      const content = 'BT /F1 12 Tf 72 700 Td (Producto) Tj 200 0 Td (25000) Tj ET';
      const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      ];
      let body = '%PDF-1.4\n';
      const offsets: number[] = [];
      objects.forEach((object, index) => {
        offsets.push(body.length);
        body += `${index + 1} 0 obj\n${object}\nendobj\n`;
      });
      const xref = body.length;
      body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
      body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      return Buffer.from(body, 'latin1');
    };

    /**
     * Jest cannot load the pdf.js ES module, so a short Node child runs the REAL
     * pdf.js on the PDF and returns exactly what the service reads from it
     * (viewport at scale 1 and the text content); the service then replays it.
     */
    const realPdfJsOutput = (pdf: Buffer) => {
      const script = `
        const [modulePath, workerPath, data] = process.argv.slice(1);
        globalThis.pdfjsWorker = await import(workerPath);
        const pdfjs = await import(modulePath);
        const doc = await pdfjs.getDocument({ data: new Uint8Array(Buffer.from(data, 'base64')), isEvalSupported: false, useSystemFonts: false }).promise;
        const page = await doc.getPage(1);
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        process.stdout.write(JSON.stringify({
          numPages: doc.numPages,
          viewport: { width: viewport.width, height: viewport.height, transform: viewport.transform },
          items: content.items.filter((i) => 'str' in i).map(({ str, transform, width, height }) => ({ str, transform, width, height })),
        }));
        await doc.destroy();`;
      const build = path.dirname(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
      const modulePath = pathToFileURL(path.join(build, 'pdf.mjs')).href;
      const worker = ['pdf.worker.mjs', 'pdf.worker.min.mjs'].map((f) => path.join(build, f)).find((f) => existsSync(f));
      if (!worker) throw new Error('pdf.js worker module not found');
      const args = ['--input-type=module', '-e', script, modulePath, pathToFileURL(worker).href, pdf.toString('base64')];
      const out = execFileSync(process.execPath, args, {
        encoding: 'utf8',
        timeout: 30_000,
      });
      return JSON.parse(out) as {
        numPages: number;
        viewport: { width: number; height: number; transform: number[] };
        items: Array<{ str: string; transform: number[]; width: number; height: number }>;
      };
    };

    it('readPdfTextItems turns real pdf.js positions into a top-left origin in PDF points', async () => {
      const real = realPdfJsOutput(realPdf());
      expect(real.viewport.transform).toEqual([1, 0, 0, -1, 0, 792]);
      const page = createPage(1, []);
      page.getViewport.mockImplementation(() => real.viewport);
      page.getTextContent.mockResolvedValue({ items: real.items });
      installPdfMock([page], { numPages: real.numPages });
      const result = await service.readPdfTextItems(realPdf());
      const [first] = result.pages;
      expect(first).toMatchObject({ page_number: 1, width_pt: 612, height_pt: 792, truncated: false });
      expect(first.items.map((i) => i.str)).toEqual(['Producto', '25000']);
      expect(first.items[0]).toMatchObject({ x: 72, y: 92, height: 12 });
      expect(first.items[1]).toMatchObject({ x: 272, y: 92, height: 12 });
      expect(first.items[0].width).toBeGreaterThan(40);
      expect(first.items[0].width).toBeLessThan(60);
    });
  });
});
