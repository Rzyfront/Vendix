import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DocumentPagesService } from '@common/ai-ingest/documents/document-pages.service';
import { IMPORT_PDF_MAX_BYTES } from '../../contracts/import-decisions';
import type { ExtractorInput } from '../../contracts/import-target-handler.types';
import type { RawTableChunk } from '../../contracts/imports-contract';
import {
  DocumentHeaderDetector,
  PdfTextTableExtractor,
  detectDocumentHeader,
  documentHeaderFields,
  groupPdfTextLines,
  pdfTextLaneOutcome,
  tabulatePdfPage,
  type PdfTextExtraction,
  type PdfTextReader,
  type PdfTextTableMeta,
} from './pdf-text-table.extractor';

/**
 * u4-01 · E2 (plan §7.2, §7.5). The PDFs of the golden set
 * (`test/fixtures/imports/golden`, 30+ synthetic documents) are read by the
 * REAL pdf.js in a Node child (Jest cannot load its ES module, same approach
 * as the u4-00 spec) and replayed into the REAL `DocumentPagesService`, so the
 * extractor sees exactly the items production would give it.
 */

const GOLDEN_DIR = path.resolve(
  __dirname,
  '../../../../../../test/fixtures/imports/golden',
);

interface GoldenPage {
  page: number;
  layout: 'grid' | 'raw' | null;
  mode?: 'text' | 'text+image' | 'image';
  tables: {
    headers: string[] | null;
    /** Raw pages: drawn texts of each line in reading order, padded. */
    rows: string[][];
    /** Raw pages: exact row for lines drawn in a declared column, else null. */
    aligned_rows?: (string[] | null)[];
  }[];
}
interface GoldenDoc {
  id: string;
  file: string;
  pages: GoldenPage[];
  header: Partial<
    Record<'supplier' | 'nit' | 'invoice_number' | 'date' | 'total', string>
  >;
  total_page?: number;
}
interface RealPage {
  viewport: { width: number; height: number; transform: number[] };
  items: Array<{
    str: string;
    transform: number[];
    width: number;
    height: number;
  }>;
}

const manifest: GoldenDoc[] = JSON.parse(
  readFileSync(path.join(GOLDEN_DIR, 'golden.manifest.json'), 'utf8'),
);
const docById = (id: string): GoldenDoc => {
  const doc = manifest.find((d) => d.id.startsWith(id));
  if (!doc) throw new Error(`golden doc ${id} not found`);
  return doc;
};

/** One Node child runs the real pdf.js over every golden PDF. */
function realPdfJsPages(files: string[]): Record<string, RealPage[]> {
  const script = `
    const [modulePath, workerPath, ...files] = process.argv.slice(1);
    globalThis.pdfjsWorker = await import(workerPath);
    const pdfjs = await import(modulePath);
    const fs = await import('node:fs');
    const out = {};
    for (const file of files) {
      const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), isEvalSupported: false, useSystemFonts: false }).promise;
      const pages = [];
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        pages.push({
          viewport: { width: viewport.width, height: viewport.height, transform: viewport.transform },
          items: content.items.filter((i) => 'str' in i).map(({ str, transform, width, height }) => ({ str, transform, width, height })),
        });
      }
      out[file] = pages;
      await doc.destroy();
    }
    process.stdout.write(JSON.stringify(out));`;
  const build = path.dirname(
    require.resolve('pdfjs-dist/legacy/build/pdf.mjs'),
  );
  const modulePath = pathToFileURL(path.join(build, 'pdf.mjs')).href;
  const worker = ['pdf.worker.mjs', 'pdf.worker.min.mjs']
    .map((f) => path.join(build, f))
    .find((f) => existsSync(f));
  if (!worker) throw new Error('pdf.js worker module not found');
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      script,
      modulePath,
      pathToFileURL(worker).href,
      ...files,
    ],
    {
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  return JSON.parse(out) as Record<string, RealPage[]>;
}

/** `DocumentPagesService` whose pdf.js replays the real output of each buffer. */
class ReplayDocumentPagesService extends DocumentPagesService {
  constructor(private readonly byBuffer: Map<string, RealPage[]>) {
    super();
  }
  protected override async loadPdfJsModule() {
    const byBuffer = this.byBuffer;
    return {
      getDocument: (params: { data: Uint8Array }) => {
        const pages = byBuffer.get(Buffer.from(params.data).toString('base64'));
        if (!pages) throw new Error('unknown PDF buffer');
        const document = {
          numPages: pages.length,
          getPage: async (n: number) => ({
            getViewport: () => pages[n - 1].viewport,
            getTextContent: async () => ({ items: pages[n - 1].items }),
            render: () => {
              throw new Error('E2 never renders a page');
            },
            cleanup: () => undefined,
          }),
          destroy: async () => undefined,
        };
        return {
          promise: Promise.resolve(document),
          destroy: async () => undefined,
        };
      },
    } as never;
  }
}

let service: ReplayDocumentPagesService;
const buffers = new Map<string, Buffer>();

beforeAll(() => {
  const files = manifest.map((d) => path.join(GOLDEN_DIR, d.file));
  const real = realPdfJsPages(files);
  const byBuffer = new Map<string, RealPage[]>();
  manifest.forEach((d, i) => {
    const buffer = readFileSync(files[i]);
    buffers.set(d.id, buffer);
    byBuffer.set(buffer.toString('base64'), real[files[i]]);
  });
  service = new ReplayDocumentPagesService(byBuffer);
}, 90_000);

/** Records every method the extractor calls on the u4-00 service. */
function spyReader(target: DocumentPagesService): {
  reader: PdfTextReader;
  calls: string[];
} {
  const calls: string[] = [];
  const reader = new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          calls.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(obj, args);
        };
      }
      return value;
    },
  });
  return { reader, calls };
}

const input = (doc: GoldenDoc): ExtractorInput => ({
  source_id: 7,
  file_name: doc.file,
  mime: 'application/pdf',
  format: 'pdf_text' as never,
  size_bytes: buffers.get(doc.id)!.length,
  buffer: buffers.get(doc.id)!,
});
const ctx = { store_id: 1, locale: 'es-CO' };

async function extractDoc(
  id: string,
): Promise<{ doc: GoldenDoc; result: PdfTextExtraction; calls: string[] }> {
  const doc = docById(id);
  const { reader, calls } = spyReader(service);
  const result = await new PdfTextTableExtractor(reader).analyze(
    input(doc),
    ctx,
  );
  return { doc, result, calls };
}

const header = (result: PdfTextExtraction) =>
  Object.fromEntries(result.document_header.map((p) => [p.key, p.value]));

/** The values of each row in reading order (what a raw row must carry). */
const filled = (rows: readonly (readonly string[])[]) =>
  rows.map((r) => r.filter((c) => c !== ''));

// ─── unit: lines and pages ──────────────────────────────────────────────────

describe('groupPdfTextLines / tabulatePdfPage', () => {
  const item = (str: string, x: number, y: number, width = str.length * 5) => ({
    str,
    x,
    y,
    width,
    height: 10,
  });

  it('joins items of one cell (small gaps) and splits cells at large gaps', () => {
    const lines = groupPdfTextLines([
      item('Arroz', 50, 100, 26),
      item('blanco', 79, 100.4, 30),
      item('12', 300, 100),
      item('Otra', 50, 116),
    ]);
    expect(lines.map((l) => l.segments.map((s) => s.text))).toEqual([
      ['Arroz blanco', '12'],
      ['Otra'],
    ]);
    expect(lines.map((l) => l.number)).toEqual([1, 2]);
  });

  it('a page of running text is a one-column raw table, never dropped', () => {
    const lines = groupPdfTextLines([
      item('Cordial saludo a todos.', 50, 100),
      item('Atentamente, el equipo.', 50, 116),
    ]);
    const page = tabulatePdfPage(lines, 3, 9);
    expect(page.tables).toEqual([
      expect.objectContaining({
        table_key: 'p3',
        layout: 'raw',
        headers: ['Columna 1'],
        rows: [['Cordial saludo a todos.'], ['Atentamente, el equipo.']],
        row_refs: ['9:p3:f1', '9:p3:f2'],
        extracted_by: 'pdf_text',
      }),
    ]);
  });

  it('pads raw rows with blank cells («Columna 1…N»)', () => {
    const lines = groupPdfTextLines([
      item('Uno', 50, 100),
      item('dos', 200, 100),
      item('tres', 300, 100),
      item('Largo texto que cruza todo', 50, 116, 400),
    ]);
    const [table] = tabulatePdfPage(lines, 1, 1).tables;
    expect(table.layout).toBe('raw');
    expect(table.headers).toEqual(['Columna 1', 'Columna 2', 'Columna 3']);
    expect(table.rows).toEqual([
      ['Uno', 'dos', 'tres'],
      ['Largo texto que cruza todo', '', ''],
    ]);
  });

  // Irregular invoice: the long description crosses the quantity column, so
  // the page is raw; its columns come from the X cuts of the 5-cell lines.
  const invoiceLine = (y: number, cells: [string, number, number][]) =>
    cells.map(([t, x, w]) => item(t, x, y, w));
  const irregular = () => [
    ...invoiceLine(100, [
      ['#', 50, 6],
      ['Descripción', 70, 55],
      ['Cant.', 300, 25],
      ['V. unitario', 400, 50],
      ['V. total', 520, 40],
    ]),
    ...invoiceLine(116, [
      ['1', 50, 6],
      ['Arroz presentación institucional caja', 75, 240],
      ['12 und', 360, 30],
      ['3.000', 425, 25],
      ['36.000', 530, 30],
    ]),
    ...invoiceLine(132, [
      ['2', 50, 6],
      ['Azúcar', 75, 30],
      ['4', 300, 6],
      ['2.500', 425, 25],
      ['10.000', 530, 30],
    ]),
  ];

  it('raw rows keep a blank middle cell under its X column instead of sliding left', () => {
    const lines = groupPdfTextLines([
      ...irregular(),
      ...invoiceLine(148, [
        ['3', 50, 6],
        ['Flete', 75, 25],
        ['50.000', 530, 30],
      ]),
      ...invoiceLine(164, [
        ['4', 50, 6],
        ['Instalación', 75, 55],
        ['85.000', 425, 30],
        ['85.000', 530, 30],
      ]),
    ]);
    const [table] = tabulatePdfPage(lines, 1, 1).tables;
    expect(table.layout).toBe('raw');
    expect(table.rows.slice(3)).toEqual([
      ['3', 'Flete', '', '', '50.000'],
      ['4', 'Instalación', '', '85.000', '85.000'],
    ]);
    expect(table.rows[1]).toEqual([
      '1',
      'Arroz presentación institucional caja',
      '12 und',
      '3.000',
      '36.000',
    ]);
  });

  it('a raw line that cannot be placed without doubt keeps its cells in reading order', () => {
    const lines = groupPdfTextLines([
      ...irregular(),
      // «Nota» overlaps no column; one-cell titles stay in Columna 1.
      ...invoiceLine(148, [
        ['3', 50, 6],
        ['Nota', 470, 20],
      ]),
      item('Gracias por su compra', 300, 180, 100),
    ]);
    const [table] = tabulatePdfPage(lines, 1, 1).tables;
    expect(table.rows.slice(3)).toEqual([
      ['3', 'Nota', '', '', ''],
      ['Gracias por su compra', '', '', '', ''],
    ]);
  });

  it('a «label │ value» footer next to a good grid does not turn the page raw; a real irregular block still does', () => {
    const priceRowsFor = (y: number) => [
      ...priceRow(y, 'Código', 'Producto', 'Precio'),
      ...priceRow(y + 16, 'A1', 'Arroz blanco 500 g', '3.500'),
      ...priceRow(y + 32, 'A2', 'Aceite 1 L', '9.900'),
      ...priceRow(y + 48, 'B1', 'Gaseosa 1,5 L', '4.200'),
      ...priceRow(y + 64, 'B2', 'Agua 600 ml', '1.800'),
    ];
    const grid = [
      ...priceRowsFor(100),
      item('Subtotal', 380, 260, 40),
      item('1.000.000', 470, 260, 45),
      item('IVA 19%', 380, 276, 35),
      item('190.000', 475, 276, 40),
    ];
    const page = tabulatePdfPage(groupPdfTextLines(grid), 1, 1);
    expect(page.tables.map((t) => t.layout)).toEqual(['grid']);
    expect(page.outside.map((l) => l.segments[0].text)).toEqual([
      'Subtotal',
      'IVA 19%',
    ]);
    const withTable = [
      ...priceRowsFor(100),
      ...invoiceLine(260, [
        ['A', 50, 6],
        ['B', 200, 6],
        ['C', 380, 6],
      ]),
      ...invoiceLine(276, [
        ['D', 50, 6],
        ['E', 300, 6],
      ]),
    ];
    expect(
      tabulatePdfPage(groupPdfTextLines(withTable), 1, 1).tables.map(
        (t) => t.layout,
      ),
    ).toEqual(['raw']);
  });

  // Price list: Código x=60, Producto x=160, Precio x=480; rows 16 pt apart.
  const priceRow = (y: number, code: string, name: string, price: string) => [
    item(code, 60, y, 30),
    item(name, 160, y, name.length * 5),
    item(price, 480, y, 30),
  ];

  it('a category subtitle inside a grid is a row of its own, never glued to the row above', () => {
    const lines = groupPdfTextLines([
      ...priceRow(100, 'Código', 'Producto', 'Precio'),
      ...priceRow(116, 'A1', 'Arroz blanco 500 g', '3.500'),
      ...priceRow(132, 'A2', 'Aceite 1 L', '9.900'),
      item('BEBIDAS', 160, 148, 40),
      ...priceRow(164, 'B1', 'Gaseosa 1,5 L', '4.200'),
      ...priceRow(180, 'B2', 'Agua 600 ml', '1.800'),
    ]);
    const [table] = tabulatePdfPage(lines, 1, 1).tables;
    expect(table.layout).toBe('grid');
    expect(table.headers).toEqual(['Código', 'Producto', 'Precio']);
    expect(table.rows).toEqual([
      ['A1', 'Arroz blanco 500 g', '3.500'],
      ['A2', 'Aceite 1 L', '9.900'],
      ['', 'BEBIDAS', ''],
      ['B1', 'Gaseosa 1,5 L', '4.200'],
      ['B2', 'Agua 600 ml', '1.800'],
    ]);
    expect(table.row_refs).toEqual([
      '1:p1:f2',
      '1:p1:f3',
      '1:p1:f4',
      '1:p1:f5',
      '1:p1:f6',
    ]);
  });

  it('a subtitle right under the header leaves the header intact', () => {
    const lines = groupPdfTextLines([
      ...priceRow(100, 'Código', 'Producto', 'Precio'),
      item('LÁCTEOS', 160, 116, 40),
      ...priceRow(132, 'L1', 'Leche entera 1 L', '4.300'),
      ...priceRow(148, 'L2', 'Queso campesino', '12.900'),
    ]);
    const [table] = tabulatePdfPage(lines, 1, 1).tables;
    expect(table.headers).toEqual(['Código', 'Producto', 'Precio']);
    expect(table.rows[0]).toEqual(['', 'LÁCTEOS', '']);
  });

  it('a title-case line at row pitch is its own row; a wrap closer than the row pitch still joins', () => {
    const lines = groupPdfTextLines([
      ...priceRow(100, 'Código', 'Producto', 'Precio'),
      ...priceRow(116, 'A1', 'Mesa plegable', '510.000'),
      item('Rectangular 1,8 m', 160, 128, 60),
      ...priceRow(144, 'A2', 'Mantel', '18.000'),
      item('Aseo', 160, 160, 20),
      ...priceRow(176, 'C1', 'Jabón de barra', '3.900'),
      item('blanco x 3', 160, 188, 50),
    ]);
    const [table] = tabulatePdfPage(lines, 1, 1).tables;
    expect(table.layout).toBe('grid');
    expect(table.rows).toEqual([
      ['A1', 'Mesa plegable Rectangular 1,8 m', '510.000'],
      ['A2', 'Mantel', '18.000'],
      ['', 'Aseo', ''],
      ['C1', 'Jabón de barra blanco x 3', '3.900'],
    ]);
  });

  it('a one-cell line at row pitch after the last row (a footer) stays outside the grid', () => {
    const lines = groupPdfTextLines([
      ...priceRow(100, 'Código', 'Producto', 'Precio'),
      ...priceRow(116, 'A1', 'Arroz blanco 500 g', '3.500'),
      ...priceRow(132, 'A2', 'Aceite 1 L', '9.900'),
      item('Precios con IVA', 160, 148, 75),
    ]);
    const page = tabulatePdfPage(lines, 1, 1);
    expect(page.tables.map((t) => [t.layout, t.rows])).toEqual([
      [
        'grid',
        [
          ['A1', 'Arroz blanco 500 g', '3.500'],
          ['A2', 'Aceite 1 L', '9.900'],
        ],
      ],
    ]);
    expect(page.outside.map((l) => l.segments[0].text)).toEqual([
      'Precios con IVA',
    ]);
  });

  // Customer list: Nombre x=50, Ciudad x=180, Dirección x=290, Correo x=430.
  const customerRow = (y: number, cells: string[]) =>
    cells.map((t, c) => item(t, [50, 180, 290, 430][c], y, t.length * 5));

  it('a grid of only text without header keeps its first record: the page is raw, never a swallowed row', () => {
    const records = [
      ['Laura Gómez', 'Bogotá', 'Calle 10 # 5-20', 'laura@x.co'],
      ['Andrés Ríos', 'Cali', 'Calle 11 # 6-21', 'andres@x.co'],
      ['Camila Rojas', 'Pasto', 'Calle 12 # 7-22', 'camila@x.co'],
      ['Julián Parra', 'Cali', 'Calle 13 # 8-23', 'julian@x.co'],
      ['Sofía Ortiz', 'Medellín', 'Calle 14 # 9-24', 'sofia@x.co'],
    ];
    const lines = groupPdfTextLines(
      records.flatMap((r, i) => customerRow(100 + i * 16, r)),
    );
    const page = tabulatePdfPage(lines, 1, 1);
    expect(page.tables.map((t) => [t.layout, t.headers, t.rows])).toEqual([
      ['raw', ['Columna 1', 'Columna 2', 'Columna 3', 'Columna 4'], records],
    ]);
  });

  it('a text header over columns of only text stays a raw row Revisar can turn into the header', () => {
    const rows = [
      ['Nombre', 'Ciudad', 'Dirección', 'Correo'],
      ['Laura Gómez', 'Bogotá', 'Calle 10 # 5-20', 'laura@x.co'],
      ['Andrés Ríos', 'Cali', 'Calle 11 # 6-21', 'andres@x.co'],
    ];
    const [table] = tabulatePdfPage(
      groupPdfTextLines(rows.flatMap((r, i) => customerRow(100 + i * 16, r))),
      1,
      1,
    ).tables;
    expect([table.layout, table.rows]).toEqual(['raw', rows]);
  });

  it('a text first row over a column of numbers is the header; a first row with a number is data', () => {
    const withHeader = tabulatePdfPage(
      groupPdfTextLines([
        ...customerRow(100, ['Nombre', 'Ciudad', 'Teléfono', 'Correo']),
        ...customerRow(116, ['Laura Gómez', 'Bogotá', '310 1234567', 'l@x.co']),
        ...customerRow(132, ['Andrés Ríos', 'Cali', '311 7654321', 'a@x.co']),
      ]),
      1,
      1,
    ).tables[0];
    expect([
      withHeader.layout,
      withHeader.headers,
      withHeader.rows.length,
    ]).toEqual(['grid', ['Nombre', 'Ciudad', 'Teléfono', 'Correo'], 2]);
    const records = [
      ['Laura Gómez', 'Bogotá', '310 1234567', 'l@x.co'],
      ['Andrés Ríos', 'Cali', '311 7654321', 'a@x.co'],
      ['Camila Rojas', 'Pasto', '312 1111111', 'c@x.co'],
      ['Julián Parra', 'Cali', '313 2222222', 'j@x.co'],
    ];
    const headerless = tabulatePdfPage(
      groupPdfTextLines(
        records.flatMap((r, i) => customerRow(100 + i * 16, r)),
      ),
      1,
      1,
    ).tables[0];
    expect([headerless.layout, headerless.headers, headerless.rows]).toEqual([
      'grid',
      ['Columna 1', 'Columna 2', 'Columna 3', 'Columna 4'],
      records,
    ]);
  });
});

// ─── five PDF fixtures, exact tables ────────────────────────────────────────

describe('PdfTextTableExtractor · five PDF fixtures (exact table, no AI)', () => {
  it('3-column price list → grid with its headers, exact cells, title and footer outside', async () => {
    const { doc, result, calls } = await extractDoc('01');
    expect(result.tables).toHaveLength(1);
    const [table] = result.tables;
    expect(table).toMatchObject({
      table_key: 'p1',
      locator: 'pág. 1',
      layout: 'grid',
      extracted_by: 'pdf_text',
      has_image: false,
    });
    expect(table.headers).toEqual(['Código', 'Producto', 'Precio']);
    expect(table.rows).toEqual(doc.pages[0].tables[0].rows);
    expect(result.ai_pages).toEqual([]);
    expect(result.ai_usage.total).toBe(0);
    expect(calls).toEqual(['openPdf', 'readPdfTextItems']);
  });

  it('bank statement grid keeps the empty debit/credit cells in their column', async () => {
    const { doc, result } = await extractDoc('07');
    const [table] = result.tables;
    expect(table.layout).toBe('grid');
    expect(table.headers).toEqual(doc.pages[0].tables[0].headers);
    expect(table.rows).toEqual(doc.pages[0].tables[0].rows);
    expect(table.rows.some((r) => r[3] === '' && r[4] !== '')).toBe(true);
  });

  it('invoice with a clean item grid → grid + document header read outside it', async () => {
    const { doc, result } = await extractDoc('22');
    expect(result.tables.map((t) => t.layout)).toEqual(['grid']);
    expect(result.tables[0].rows).toEqual(doc.pages[0].tables[0].rows);
    expect(header(result)).toEqual(doc.header);
  });

  it('not rectangular (irregular invoice lines) → raw table pdf_text, one row per line, no AI call', async () => {
    const { doc, result, calls } = await extractDoc('13');
    expect(result.tables).toHaveLength(1);
    const [table] = result.tables;
    expect(table).toMatchObject({
      layout: 'raw',
      extracted_by: 'pdf_text',
      table_key: 'p1',
    });
    expect(table.headers).toEqual(
      table.headers.map((_, i) => `Columna ${i + 1}`),
    );
    expect(filled(table.rows)).toEqual(filled(doc.pages[0].tables[0].rows));
    expect(table.row_refs[0]).toBe('7:p1:f1');
    // Each header pair names its raw row, so Revisar can drop it from the items.
    expect(result.document_header.length).toBeGreaterThan(0);
    for (const pair of result.document_header)
      expect(table.row_refs).toContain(pair.row_ref);
    expect(calls).not.toContain('renderPdfPages');
    expect(calls).not.toContain('prepareForAi');
    expect(result.ai_usage).toEqual({
      total: 0,
      since_consent: 0,
      entries: [],
    });
  });

  it('letter of running text → one-column raw table', async () => {
    const { doc, result } = await extractDoc('25');
    expect(result.tables[0]).toMatchObject({
      layout: 'raw',
      headers: ['Columna 1'],
    });
    expect(result.tables[0].rows).toEqual(doc.pages[0].tables[0].rows);
  });

  it('PDF lists of only text (with or without a text header) → raw with every drawn line, first record kept', async () => {
    for (const id of ['33', '34']) {
      const { doc, result } = await extractDoc(id);
      expect(result.tables.map((t) => [t.layout, t.rows])).toEqual([
        ['raw', doc.pages[0].tables[0].rows],
      ]);
      expect(result.document_header).toEqual([]);
    }
  });

  it('PDF invoice with the buyer block above, a spaced prefix and a count «Total: 3» → issuer header, real total', async () => {
    const { doc, result } = await extractDoc('35');
    expect(header(result)).toEqual(doc.header);
  });

  it('irregular invoice with blank middle cells → raw keeps each value under its X column; «Vendedor» on the customer line keeps the issuer NIT', async () => {
    const { doc, result } = await extractDoc('36');
    const [table] = result.tables;
    expect(table.layout).toBe('raw');
    const expected = doc.pages[0].tables[0].aligned_rows ?? [];
    const placed = expected.flatMap((row, r) =>
      row ? [[row, table.rows[r]]] : [],
    );
    expect(placed.length).toBeGreaterThanOrEqual(11);
    placed.forEach(([want, have]) => expect(have).toEqual(want));
    // «Flete» prints no quantity nor unit price: its total stays in Columna 5.
    expect(table.rows.find((r) => r[1] === 'Flete')).toEqual([
      '10',
      'Flete',
      '',
      '',
      '50.000',
    ]);
    expect(header(result)).toEqual(doc.header);
  });

  it('clean item grid with a «Subtotal │ IVA» footer of two cells stays grid; the footer feeds the header', async () => {
    const { doc, result } = await extractDoc('37');
    expect(result.tables.map((t) => t.layout)).toEqual(['grid']);
    expect(result.tables[0].headers).toEqual(doc.pages[0].tables[0].headers);
    expect(result.tables[0].rows).toEqual(doc.pages[0].tables[0].rows);
    expect(header(result)).toEqual(doc.header);
  });
});

// ─── document header detector ───────────────────────────────────────────────

describe('DocumentHeaderDetector (clave: valor)', () => {
  it.each([
    ['NIT: 900.123.456-7', 'nit', '900.123.456-7'],
    ['N.I.T. 805.333.444-2', 'nit', '805.333.444-2'],
    ['Nit No. 800.200.300-1', 'nit', '800.200.300-1'],
    ['NIT 1.020.345.678-9', 'nit', '1.020.345.678-9'],
    ['Fecha: 05/12/2026', 'date', '05/12/2026'],
    ['Fecha de emisión: 2026-12-01', 'date', '2026-12-01'],
    ['FECHA DE EMISIÓN 2026/12/02', 'date', '2026/12/02'],
    ['Fecha 7 de diciembre de 2026', 'date', '7 de diciembre de 2026'],
    ['Fecha factura 10-dic-2026', 'date', '10-dic-2026'],
    ['Total: 845.300', 'total', '845.300'],
    ['Total a pagar: $ 1.190.000', 'total', '$ 1.190.000'],
    ['Valor total $ 2.345.678,50', 'total', '$ 2.345.678,50'],
    ['Factura N.º FE-10234', 'invoice_number', 'FE-10234'],
    [
      'Factura electrónica de venta N.º SETP990000123',
      'invoice_number',
      'SETP990000123',
    ],
    ['No. Factura: A-998', 'invoice_number', 'A-998'],
    ['Factura No. 4567', 'invoice_number', '4567'],
    ['Proveedor: Ferretería El Tornillo', 'supplier', 'Ferretería El Tornillo'],
    [
      'Razón social: Lácteos del Valle Ltda',
      'supplier',
      'Lácteos del Valle Ltda',
    ],
  ])('%s → %s = %s', (line, key, value) => {
    expect(detectDocumentHeader([line])).toEqual([
      expect.objectContaining({
        key,
        value,
        extracted_by: 'pdf_text',
        row_ref: '0:p1:f1',
      }),
    ]);
  });

  it('reads the value from the next cell when the label stands alone', () => {
    expect(
      header({
        document_header: detectDocumentHeader([
          'Total a pagar\t$ 3.456.000',
          'NIT\t900.888.111-4',
        ]),
      } as PdfTextExtraction),
    ).toEqual({ total: '$ 3.456.000', nit: '900.888.111-4' });
  });

  it('several pairs on one line, each cut where the next key starts', () => {
    expect(
      header({
        document_header: detectDocumentHeader([
          'NIT: 900.111.222-3 Fecha: 01/12/2026 Factura N.º X-1',
        ]),
      } as PdfTextExtraction),
    ).toEqual({
      nit: '900.111.222-3',
      date: '01/12/2026',
      invoice_number: 'X-1',
    });
  });

  it('ignores Fecha de vencimiento, Subtotal and Total IVA; the most specific total wins, then the last', () => {
    const pairs = detectDocumentHeader([
      'Fecha de vencimiento: 30/12/2026',
      'Fecha de emisión: 01/12/2026',
      'Subtotal\t500.000',
      'Total IVA\t95.000',
      'Total\t595.000',
      'Total a pagar\t$ 560.000',
      'Total\t1',
    ]);
    expect(header({ document_header: pairs } as PdfTextExtraction)).toEqual({
      date: '01/12/2026',
      total: '$ 560.000',
    });
    expect(pairs.find((p) => p.key === 'total')?.row_ref).toBe('0:p1:f6');
  });

  it('the first NIT (the issuer) wins; a key whose value does not look like its kind is not a pair', () => {
    expect(
      header({
        document_header: detectDocumentHeader([
          'NIT: 890.300.400-6',
          'NIT: 901.444.555-0',
          'Fecha: pendiente',
          'Total\tunidades',
        ]),
      } as PdfTextExtraction),
    ).toEqual({ nit: '890.300.400-6' });
  });

  it('with the buyer above, the NIT of the supplier line wins over the customer one', () => {
    const pairs = detectDocumentHeader([
      'Cliente: Tienda X NIT: 900.111.222-3',
      'Proveedor: Dist ABC NIT: 800.999.888-1',
      'Total: 50.000',
    ]);
    expect(
      header({ document_header: pairs } as PdfTextExtraction),
    ).toMatchObject({
      supplier: 'Dist ABC',
      nit: '800.999.888-1',
    });
    expect(
      header({
        document_header: detectDocumentHeader([
          'Adquiriente: Minimercado NIT: 901.444.555-0',
          'NIT: 890.300.400-6',
        ]),
      } as PdfTextExtraction),
    ).toEqual({ nit: '890.300.400-6' });
  });

  it('«Vendedor» on the customer line is the salesperson: that NIT stays the buyer one', () => {
    expect(
      header({
        document_header: detectDocumentHeader([
          'Distribuidora X S.A.S.\tNIT: 900.444.555-6',
          'Señores: Mi Tienda\tNIT: 800.111.222-3\tVendedor: 01',
        ]),
      } as PdfTextExtraction),
    ).toEqual({ nit: '900.444.555-6' });
    expect(
      header({
        document_header: detectDocumentHeader([
          'Cliente: Mi Tienda NIT: 800.111.222-3',
          'Vendedor: Distribuidora X NIT: 900.444.555-6',
        ]),
      } as PdfTextExtraction),
    ).toEqual({ nit: '900.444.555-6' });
  });

  it('a supplier name in a buyer block (ADQUIRIENTE / Razón social / NIT) loses to the issuer one', () => {
    expect(
      header({
        document_header: detectDocumentHeader([
          'ADQUIRIENTE',
          'Razón social: Minimercado La Esquina',
          'NIT: 900.111.222-3',
          'EMISOR',
          'Razón social: Café de la Sierra S.A.S.',
          'NIT: 811.222.333-4',
        ]),
      } as PdfTextExtraction),
    ).toEqual({ supplier: 'Café de la Sierra S.A.S.', nit: '811.222.333-4' });
    expect(
      header({
        document_header: detectDocumentHeader([
          'Razón social: Café de la Sierra S.A.S.',
          'NIT: 811.222.333-4',
          'Cliente: Minimercado La Esquina',
          'Razón social: Minimercado La Esquina SAS',
          'NIT: 900.111.222-3',
        ]),
      } as PdfTextExtraction),
    ).toEqual({ supplier: 'Café de la Sierra S.A.S.', nit: '811.222.333-4' });
  });

  it('invoice number with a prefix after a space and «Factura de venta electrónica» in either order', () => {
    const number = (line: string) =>
      header({
        document_header: detectDocumentHeader([line]),
      } as PdfTextExtraction).invoice_number;
    expect(number('Factura No. FE 10234')).toBe('FE 10234');
    expect(number('Factura electrónica de venta N.º SETP 990000001')).toBe(
      'SETP 990000001',
    );
    expect(number('Factura de venta electrónica No. FV-1')).toBe('FV-1');
    expect(number('Factura N.º 4567 Fecha: 01/12/2026')).toBe('4567');
    expect(number('Factura N.º pendiente')).toBeUndefined();
  });

  it('a bare «Total: 3» is a count, not the total of the invoice', () => {
    expect(
      header({
        document_header: detectDocumentHeader(['Total: 3']),
      } as PdfTextExtraction),
    ).toEqual({});
    expect(
      header({
        document_header: detectDocumentHeader(['Total\t$ 512.000', 'Total: 3']),
      } as PdfTextExtraction),
    ).toEqual({ total: '$ 512.000' });
  });

  it('an amount keeps one thousands separator: «1.000 200» is not one total', () => {
    expect(
      header({
        document_header: detectDocumentHeader(['Total: 1.000 200']),
      } as PdfTextExtraction),
    ).toEqual({ total: '1.000' });
    expect(
      header({
        document_header: detectDocumentHeader(['Total: $ 1 250 000']),
      } as PdfTextExtraction),
    ).toEqual({ total: '$ 1 250 000' });
  });

  it('fields of the run view keep extracted_by pdf_text and are editable (not required by E2)', () => {
    expect(
      documentHeaderFields(detectDocumentHeader(['Total: 10.000'])),
    ).toEqual([
      {
        key: 'total',
        label: 'Total',
        value: '10.000',
        extracted_by: 'pdf_text',
        required: false,
        row_ref: '0:p1:f1',
      },
    ]);
  });

  it('a NIT keeps its 3-digit groups and check digit, never a loose number after a space', () => {
    const nit = (line: string) =>
      header({
        document_header: detectDocumentHeader([line]),
      } as PdfTextExtraction).nit;
    expect(nit('NIT 900123456 12')).toBe('900123456');
    expect(nit('NIT 900.123.456 12')).toBe('900.123.456');
    expect(nit('NIT: 900 123 456-7')).toBe('900 123 456-7');
    expect(nit('NIT 900123456-7')).toBe('900123456-7');
    expect(nit('NIT: 12.345.678 - 9')).toBe('12.345.678 - 9');
  });

  it('item descriptions with «Total», «Fecha» or «NIT» are not header pairs', () => {
    const items = [
      '1\tLimpiador Total Pro\t2\t1.250',
      '2\tKit Total\t1.250\t2',
      '3\tAmbientador Total 12.500\t1',
      '4\tCalendario Fecha 2027\t1\t9.000',
      '5\tCertificado NIT empresa\t1\t5.000',
    ];
    expect(
      header({
        document_header: detectDocumentHeader(items),
      } as PdfTextExtraction),
    ).toEqual({});
    expect(
      header({
        document_header: detectDocumentHeader([
          'Total a pagar: $ 26.250',
          ...items,
        ]),
      } as PdfTextExtraction),
    ).toEqual({ total: '$ 26.250' });
  });

  it('DocumentHeaderDetector keeps the page in the row_ref', () => {
    const detector = new DocumentHeaderDetector(4);
    detector.addLines(
      2,
      groupPdfTextLines([
        { str: 'Total: 99.000', x: 50, y: 60, width: 60, height: 10 },
      ]),
    );
    expect(detector.result()).toEqual([
      expect.objectContaining({ key: 'total', page: 2, row_ref: '4:p2:f1' }),
    ]);
  });
});

// ─── cap 0 (D20, S24) ───────────────────────────────────────────────────────

// The run status itself is set by the analysis lane, not wired to E2 yet
// (BLOQUEO in the u4-01 report): these specs pin the E2 side of that rule
// through `pdfTextLaneOutcome`, the contract the lane must call.
describe('AI cap 0: PDFs with native text never need AI (D20, S24) · E2 lane-outcome contract', () => {
  it('cap 0 + supplier invoice with irregular lines → raw table + document_header (NIT, date, number, total), ready, ai_usage = 0', async () => {
    const { result, calls } = await extractDoc('13');
    expect(result.tables.map((t) => [t.layout, t.extracted_by])).toEqual([
      ['raw', 'pdf_text'],
    ]);
    expect(header(result)).toMatchObject({
      nit: '900.123.456-7',
      date: '03/12/2026',
      invoice_number: 'FE-10234',
      total: '$ 1.190.000',
    });
    const outcome = pdfTextLaneOutcome(result, { aiPlanEnabled: false });
    expect(outcome).toEqual({ status: 'ready', ai_tokens: 0 });
    expect(result.ai_usage.total).toBe(0);
    expect(
      calls.every((c) => c === 'openPdf' || c === 'readPdfTextItems'),
    ).toBe(true);
  });

  it('cap 0: no PDF with native text goes through ai_unavailable; each one reaches ready with ai_usage = 0', async () => {
    const textOnly = manifest.filter((d) =>
      d.pages.every((p) => p.layout !== null),
    );
    expect(textOnly.length).toBeGreaterThanOrEqual(29);
    for (const doc of textOnly) {
      const { result } = await extractDoc(doc.id);
      const outcome = pdfTextLaneOutcome(result, { aiPlanEnabled: false });
      expect({
        id: doc.id,
        outcome,
        ai: result.ai_usage.total,
        ai_pages: result.ai_pages,
      }).toEqual({
        id: doc.id,
        outcome: { status: 'ready', ai_tokens: 0 },
        ai: 0,
        ai_pages: [],
      });
    }
    // Contrast: only a scanned (image) page is mandatory AI work.
    const { result: mixed } = await extractDoc('27');
    expect(mixed.ai_pages).toEqual([2]);
    expect(mixed.tables.map((t) => [t.page, t.layout])).toEqual([[1, 'grid']]);
    expect(pdfTextLaneOutcome(mixed, { aiPlanEnabled: false })).toMatchObject({
      status: 'needs_input',
      reason: 'ai_unavailable',
      ai_pages: [2],
    });
    expect(pdfTextLaneOutcome(mixed, { aiPlanEnabled: true })).toMatchObject({
      status: 'needs_input',
      reason: 'ai_consent',
    });
  });

  it('cap 0 + native 2-page invoice whose 2nd page has 80 characters → ready, document_header.Total from page 2, has_image, ai_usage = 0', async () => {
    const { result } = await extractDoc('16');
    expect(result.pages.map((p) => [p.page, p.mode, p.has_image])).toEqual([
      [1, 'text', false],
      [2, 'text+image', true],
    ]);
    expect(result.pages[1].text_chars).toBeGreaterThanOrEqual(70);
    expect(result.pages[1].text_chars).toBeLessThanOrEqual(90);
    const total = result.document_header.find((p) => p.label === 'Total');
    expect(total).toMatchObject({
      value: '$ 3.456.000',
      page: 2,
      extracted_by: 'pdf_text',
    });
    expect(total?.row_ref).toMatch(/^7:p2:f\d+$/);
    expect(result.tables.find((t) => t.page === 2)).toMatchObject({
      layout: 'raw',
      has_image: true,
    });
    expect(result.improvable_pages).toEqual([2]);
    expect(result.ai_pages).toEqual([]);
    expect(pdfTextLaneOutcome(result, { aiPlanEnabled: false })).toEqual({
      status: 'ready',
      ai_tokens: 0,
    });
    expect(result.ai_usage.total).toBe(0);
  });
});

// ─── golden set: per-cell metric (§7.5) ─────────────────────────────────────

describe('golden set (30+ synthetic PDFs): per-cell metric', () => {
  it('has at least the 30 documents of §7.5', () => {
    expect(manifest.length).toBeGreaterThanOrEqual(30);
  });

  it('meets §7.5: grid ≥ 99 % per cell, raw values = PDF text, layout per page, header recall ≥ 90 % (NIT, date, total, number, supplier), no invented values', async () => {
    let gridCells = 0;
    let gridOk = 0;
    let rawCells = 0;
    let rawOk = 0;
    let pagesOk = 0;
    let pagesTotal = 0;
    const recall: Record<
      'nit' | 'date' | 'total' | 'invoice_number' | 'supplier',
      { expected: number; found: number }
    > = {
      nit: { expected: 0, found: 0 },
      date: { expected: 0, found: 0 },
      total: { expected: 0, found: 0 },
      invoice_number: { expected: 0, found: 0 },
      supplier: { expected: 0, found: 0 },
    };
    const misses: string[] = [];
    let wrongHeaderValues = 0;

    for (const doc of manifest) {
      const { result } = await extractDoc(doc.id);
      for (const page of doc.pages) {
        pagesTotal += 1;
        const got = result.tables.filter((t) => t.page === page.page);
        const layoutOk =
          page.layout === null
            ? got.length === 0
            : got.length === page.tables.length &&
              got.every((t) => t.layout === page.layout);
        if (layoutOk) pagesOk += 1;
        else
          misses.push(
            `${doc.id} p${page.page}: layout ${got.map((t) => t.layout).join(',') || 'none'} ≠ ${page.layout}`,
          );
        page.tables.forEach((expected, k) => {
          const table = got[k];
          const cells: [string, string | undefined][] = [];
          if (expected.headers)
            expected.headers.forEach((h, c) =>
              cells.push([h, table?.headers[c]]),
            );
          if (page.layout === 'grid') {
            expected.rows.forEach((row, r) =>
              row.forEach((v, c) => cells.push([v, table?.rows[r]?.[c]])),
            );
          } else {
            // Raw: every drawn value, in reading order, on its line; and, for
            // the lines drawn in a declared column, the exact X-cut position.
            const have = filled(table?.rows ?? []);
            filled(expected.rows).forEach((row, r) =>
              row.forEach((v, c) => cells.push([v, have[r]?.[c]])),
            );
            expected.aligned_rows?.forEach((row, r) =>
              row?.forEach((v, c) =>
                cells.push([`@${c}:${v}`, `@${c}:${table?.rows[r]?.[c]}`]),
              ),
            );
          }
          const ok = cells.filter(([want, have]) => want === have).length;
          if (page.layout === 'grid') {
            gridCells += cells.length;
            gridOk += ok;
          } else {
            rawCells += cells.length;
            rawOk += ok;
          }
          if (ok !== cells.length)
            misses.push(
              `${doc.id} p${page.page} t${k + 1}: ${cells.length - ok} cells`,
            );
        });
      }
      const found = header(result);
      for (const key of [
        'nit',
        'date',
        'total',
        'invoice_number',
        'supplier',
      ] as const) {
        if (!doc.header[key]) continue;
        recall[key].expected += 1;
        if (found[key] === doc.header[key]) recall[key].found += 1;
        else
          misses.push(`${doc.id} ${key}: ${found[key]} ≠ ${doc.header[key]}`);
      }
      // A wrong value counts, and so does a value the document does not have
      // (an invented NIT, date or total on a list, a letter or a statement).
      for (const [key, value] of Object.entries(found)) {
        const want = doc.header[key as keyof GoldenDoc['header']];
        if (want !== value) {
          wrongHeaderValues += 1;
          misses.push(`${doc.id} ${key}: ${value} invented/wrong (≠ ${want})`);
        }
      }
    }

    const metric = {
      grid_cell_accuracy: gridOk / gridCells,
      raw_cell_accuracy: rawOk / rawCells,
      layout_accuracy: pagesOk / pagesTotal,
      nit_recall: recall.nit.found / recall.nit.expected,
      date_recall: recall.date.found / recall.date.expected,
      total_recall: recall.total.found / recall.total.expected,
      invoice_number_recall:
        recall.invoice_number.found / recall.invoice_number.expected,
      supplier_recall: recall.supplier.found / recall.supplier.expected,
    };
    const report = `${JSON.stringify(metric)}\n${misses.join('\n')}`;
    expect({ ok: metric.grid_cell_accuracy >= 0.99, report }).toEqual({
      ok: true,
      report,
    });
    expect({ ok: metric.raw_cell_accuracy === 1, report }).toEqual({
      ok: true,
      report,
    });
    expect({ ok: metric.layout_accuracy === 1, report }).toEqual({
      ok: true,
      report,
    });
    expect({
      ok:
        metric.nit_recall >= 0.9 &&
        metric.date_recall >= 0.9 &&
        metric.total_recall >= 0.9 &&
        metric.invoice_number_recall >= 0.9 &&
        metric.supplier_recall >= 0.9,
      report,
    }).toEqual({ ok: true, report });
    expect({ wrongHeaderValues, report }).toEqual({
      wrongHeaderValues: 0,
      report,
    });
    expect(gridCells).toBeGreaterThan(1000);
  });
});

// ─── streaming contract ─────────────────────────────────────────────────────

describe('PdfTextTableExtractor · Extractor contract', () => {
  it('handles pdf_text and pdf_scan sources only', () => {
    const extractor = new PdfTextTableExtractor(service);
    const meta = {
      source_id: 1,
      file_name: 'a',
      mime: 'application/pdf',
      size_bytes: 1,
    };
    expect(extractor.canHandle({ ...meta, format: 'pdf_text' as never })).toBe(true);
    expect(extractor.canHandle({ ...meta, format: 'pdf_scan' as never })).toBe(true);
    expect(extractor.canHandle({ ...meta, format: 'sheet' })).toBe(false);
    expect(extractor.canHandle({ ...meta, format: 'image' })).toBe(false);
  });

  it('streams chunks per table with layout/extracted_by metadata and the document summary', async () => {
    const doc = docById('08');
    const metas: PdfTextTableMeta[] = [];
    let summary: Omit<PdfTextExtraction, 'tables'> | undefined;
    const chunks: RawTableChunk[] = [];
    for await (const chunk of new PdfTextTableExtractor(service).extract(
      input(doc),
      {
        ...ctx,
        onTable: (t) => metas.push(t),
        onDocument: (d) => (summary = d),
      },
    )) {
      chunks.push(chunk);
    }
    expect(metas).toEqual([
      {
        table_key: 'p1',
        locator: 'pág. 1',
        page: 1,
        layout: 'grid',
        extracted_by: 'pdf_text',
        has_image: false,
        truncated: false,
      },
      {
        table_key: 'p2',
        locator: 'pág. 2',
        page: 2,
        layout: 'grid',
        extracted_by: 'pdf_text',
        has_image: false,
        truncated: false,
      },
    ]);
    expect(
      chunks.map((c) => [
        c.table_key,
        c.rows.length,
        c.first_row_number,
        c.done,
      ]),
    ).toEqual([
      ['p1', 30, 1, true],
      ['p2', 15, 1, true],
    ]);
    expect(chunks[1].rows).toEqual(doc.pages[1].tables[0].rows);
    expect(summary).toMatchObject({
      page_count: 2,
      ai_pages: [],
      improvable_pages: [],
      document_header: [],
    });
  });

  it('marks the tables of a page u4-00 cut at its caps as truncated', async () => {
    const text = 'Código Producto Precio A1 Arroz blanco 3.500 A2 Aceite 9.900';
    const reader = {
      openPdf: async () => ({ page_count: 1, close: async () => undefined }),
      readPdfTextItems: async () => ({
        pages: [
          {
            page_number: 1,
            text,
            truncated: true,
            items: [
              { str: 'Código', x: 60, y: 100, width: 30, height: 10 },
              { str: 'Producto', x: 160, y: 100, width: 40, height: 10 },
              { str: 'A1', x: 60, y: 116, width: 10, height: 10 },
              { str: 'Arroz blanco', x: 160, y: 116, width: 60, height: 10 },
              { str: 'A2', x: 60, y: 132, width: 10, height: 10 },
              { str: 'Aceite', x: 160, y: 132, width: 30, height: 10 },
            ],
          },
        ],
      }),
    } as unknown as PdfTextReader;
    const result = await new PdfTextTableExtractor(reader).analyze(
      {
        source_id: 3,
        file_name: 'x.pdf',
        mime: 'application/pdf',
        format: 'pdf_text' as never,
        size_bytes: 4,
        buffer: Buffer.from('%PDF'),
      },
      ctx,
    );
    expect(result.pages[0]).toMatchObject({ truncated: true });
    expect(result.tables.map((t) => t.truncated)).toEqual([true]);
  });

  it('stops with the run row limit when the PDF has more rows than allowed', async () => {
    await expect(
      new PdfTextTableExtractor(service).analyze(input(docById('02')), {
        ...ctx,
        maxRows: 10,
      }),
    ).rejects.toMatchObject({
      name: 'ImportRowLimitError',
      code: 'IMPORT_RUN_ROW_LIMIT',
    });
  });

  it('rejects a given buffer above the PDF cap before pdf.js opens it', async () => {
    const calls: string[] = [];
    const reader = {
      openPdf: async () => {
        calls.push('openPdf');
        return { page_count: 0, close: async () => undefined };
      },
      readPdfTextItems: async () => ({ pages: [] }),
    } as unknown as PdfTextReader;
    await expect(
      new PdfTextTableExtractor(reader).analyze(
        {
          source_id: 3,
          file_name: 'big.pdf',
          mime: 'application/pdf',
          format: 'pdf_text' as never,
          size_bytes: IMPORT_PDF_MAX_BYTES + 1,
          buffer: Buffer.allocUnsafe(IMPORT_PDF_MAX_BYTES + 1),
        },
        ctx,
      ),
    ).rejects.toMatchObject({ reason: 'file_too_large' });
    expect(calls).toEqual([]);
  });

  it('honours cancellation before reading', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      new PdfTextTableExtractor(service).analyze(input(docById('01')), {
        ...ctx,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ reason: 'cancelled' });
  });
});
