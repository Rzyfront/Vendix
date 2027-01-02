// The real module pulls the email stack; the reader only needs `capture`.
jest.mock('../../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports -- sharp types are ESM-only, the CJS runtime exports the function
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as AdmZip from 'adm-zip';
import { rawColumnHeaders } from './pdf-text-table.extractor';
import { AiExtractionError } from '../../../../../common/ai-ingest/extraction/ai-extraction.service';
import { AIEngineService } from '../../../../../ai-engine/ai-engine.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  IMPORT_DOCUMENT_EXTRACT_APPLICATION,
  IMPORT_DOCUMENT_EXTRACT_F0_PROMPT,
  linkImportDocumentExtractVisionConfig,
} from '../../../../../../prisma/seeds/import-ai.application';
import { isSplitAiBatch, type FieldSpec, type ImportAiConsent, type ImportAiBatch, type StageProgress } from '../../contracts/imports-contract';
import { BULK_ENTITY_PROFILES } from '../../../bulk-import/services/bulk-column-mapper.service';
import { fieldsFromBulkProfile } from '../../classify/cascade/target-catalog';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { ImportAnalysisRunWriter } from '../../analysis/import-analysis-run.writer';
import type { ImportAiLaneReadContext } from '../../analysis/import-ai-lane-reader';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import { ImportStagingWriterService } from '../../staging/import-staging-writer.service';
import { ImportRunViewService, sourceFailuresOf } from '../../staging/import-run-view.service';
import {
  MemoryDb,
  MemoryStagingRepository,
  memoryPrisma,
} from '../../staging/testing/staging-memory.double';
import {
  GenericDocumentExtractor,
  IMPORT_DOCUMENT_KIND_TO_IMPORT_KIND,
  IMPORT_AI_CONFIG_ERROR_ALERT,
  IMPORT_AI_LOW_ROW_CONFIDENCE,
  IMPORT_AI_PROVIDER_DOWN_ALERT,
  IMPORT_AI_TRUNCATED_PAGE_REASON,
  IMPORT_AI_UNRECOVERED_VALUE_REASON,
  StateImportAiReadPause,
  chunkFreeText,
  lostLayoutOps,
  matchRereadTables,
  salvageTruncatedJson,
  type GenericExtractResult,
} from './generic-document.extractor';
import { importReadBatchKey } from '../../archive/import-rows-archive';
import { contiguousPageRanges, PdfPageRangePreparer, releaseDownload } from './page-range.preparer';
import { rereadFailedPages } from './reread-pages';

/** The exports themselves, to watch what `preparePhotoPage` hands over. */
const preparerModule = jest.requireActual<{ -readonly [K in keyof typeof import('./page-range.preparer')]: (typeof import('./page-range.preparer'))[K] }>('./page-range.preparer');

// ─── Harness ────────────────────────────────────────────────────────────────

const PUBLIC_ID = '0b9a6f4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const STORE = 7;
const ORG = 3;
const RUN_ID = 1;
const PAGES_PREFIX = `imports/${ORG}/${STORE}/${PUBLIC_ID}/pages/`;
const MARKER = /\[(DOC|NUM|EMAIL|TEL|NOM)#\d+\]/;

type Extract = (opts: {
  messages: { content: unknown }[];
  variables?: Record<string, string>;
  planGate?: string;
  providerPreferences?: Record<string, unknown>;
}) => Promise<{ data: GenericExtractResult; usage: Usage }>;

interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  calls: number;
}

const usage = (total = 150, calls = 1): Usage => ({
  promptTokens: Math.round(total * 0.6),
  completionTokens: total - Math.round(total * 0.6),
  totalTokens: total,
  calls,
});

/** Text and images the model received in one call. */
function payloadOf(opts: Parameters<Extract>[0]): { texts: string[]; images: number; pages: number[] } {
  const parts = (opts.messages[0].content as { type: string; text?: string }[]) ?? [];
  const texts = parts.filter((p) => p.type === 'text').map((p) => p.text ?? '');
  const images = parts.filter((p) => p.type === 'image_url').length;
  const m = /Páginas de este lote: ([\d, ]+)/.exec(texts[0] ?? '');
  const pages = m ? m[1].split(',').map((x) => Number(x.trim())) : [1];
  return { texts, images, pages };
}

/** A scanned price list: one table per page, one row each. */
function priceListAnswer(opts: Parameters<Extract>[0]): GenericExtractResult {
  const { pages } = payloadOf(opts);
  return {
    document_kind: 'list',
    document_header: [{ key: 'NIT', value: '900123456-1' }],
    tables: pages.map((page) => ({
      page,
      headers: ['Producto', 'Precio'],
      rows: [[`Producto pág ${page}`, '12.500']],
    })),
    warnings: [],
  };
}

const ok =
  (total = 150, answer: (o: Parameters<Extract>[0]) => GenericExtractResult = priceListAnswer): Extract =>
  async (opts) => ({ data: answer(opts), usage: usage(total) });

const timeout = () => {
  const error = new AiExtractionError('ai_failed', 'Request timed out', {
    success: false,
    error: 'Request timed out',
  });
  error.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 1 };
  return error;
};

interface SourceSeed {
  id: number;
  format: 'pdf' | 'image' | 'text' | 'zip';
  pending: number[];
  body?: Buffer;
  ai_batches?: unknown;
}

function consentFor(sources: SourceSeed[], over: Partial<ImportAiConsent> = {}): ImportAiConsent {
  const bySource = sources.map((s) => ({
    source_id: s.id,
    pages: s.pending.map((n) => ({ n, mode: s.format === 'text' ? 'free_text' : 'image', tokens: 4500 })),
  }));
  const tokens = bySource.reduce((sum, s) => sum + s.pages.length * 4500, 0);
  return {
    mode: 'all',
    accepted_by: 5,
    accepted_at: '2026-12-14T10:00:00.000Z',
    estimate: { tokens, tokens_with_margin: Math.ceil(tokens * 1.2), plan_month_percent: 1, by_source: bySource },
    accepted_estimate: { tokens_with_margin: Math.ceil(tokens * 1.2) },
    provider_note: null,
    ...over,
  };
}

/** The names the product columns are really recognized by. */
const PRODUCT_FIELDS = fieldsFromBulkProfile(BULK_ENTITY_PROFILES.products);

function setup(
  sources: SourceSeed[],
  script: Extract | Extract[],
  opts: { poolAllowed?: boolean; consent?: ImportAiConsent; context?: unknown; validateDocuments?: jest.Mock; productFields?: readonly FieldSpec[]; classify?: jest.Mock } = {},
) {
  const db = new MemoryDb();
  const prisma = memoryPrisma(db);
  db.insert('import_runs', {
    id: RUN_ID,
    public_id: PUBLIC_ID,
    store_id: STORE,
    organization_id: ORG,
    user_id: 5,
    number: 1,
    origin: 'ui',
    context: opts.context ?? null,
    status: 'analyzing',
    revision: 1,
    stage_progress: [],
    ai_usage: { classifier_calls: 0 },
    error_detail: null,
    ai_consent: null,
  });
  const objects = new Map<string, Buffer>();
  for (const s of sources) {
    const key = `imports/${ORG}/${STORE}/${PUBLIC_ID}/sha${s.id}`;
    objects.set(key, s.body ?? Buffer.from('%PDF-1.7'));
    db.insert('import_sources', {
      id: s.id,
      run_id: RUN_ID,
      store_id: STORE,
      organization_id: ORG,
      sha256: `sha${s.id}`,
      file_name: `archivo-${s.id}`,
      size_bytes: 10,
      storage_status: 'stored',
      s3_key: key,
      format_class: s.format,
      mime: null,
      pages_total: Math.max(0, ...s.pending),
      pages_done: 0,
      pages_pending: [...s.pending],
      pages_failed_ai: null,
      ai_batches: s.ai_batches ?? null,
    });
  }
  const written: string[] = [];
  const s3 = {
    downloadFile: jest.fn(async (key: string) => objects.get(key) as Buffer),
    putObjectEncrypted: jest.fn(async (key: string, body: Buffer) => {
      objects.set(key, body);
      written.push(key);
      return { versionId: null };
    }),
  };
  const documents = {
    openPdf: jest.fn(async () => ({ close: jest.fn(async () => undefined), page_count: 500 })),
    prepareForAi: jest.fn(async (_file: unknown, o: { pageRange: { from: number; to: number } }) => {
      const pages: Record<string, unknown>[] = [];
      for (let n = o.pageRange.from; n <= o.pageRange.to; n++) {
        pages.push({
          page_number: n,
          mode: 'image',
          text: '',
          image: `data:image/jpeg;base64,${Buffer.from(`jpeg-${n}`).toString('base64')}`,
        });
      }
      return { source: 'pdf', pages, page_count: 500, unreadable_pages: [], page_range: o.pageRange };
    }),
  };
  const scripts = Array.isArray(script) ? [...script] : null;
  let inFlight = 0;
  let maxInFlight = 0;
  const calls: Parameters<Extract>[0][] = [];
  const extraction = {
    extractWithUsage: jest.fn(async (o: Parameters<Extract>[0]) => {
      calls.push(o);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setImmediate(r));
        const fn = scripts ? (scripts.shift() ?? ok()) : (script as Extract);
        return await fn(o);
      } finally {
        inFlight -= 1;
      }
    }),
    extract: jest.fn(async () => {
      throw new Error('extract must not be called');
    }),
    extractBatches: jest.fn(async () => {
      throw new Error('extractBatches must not be called');
    }),
  };
  const aiEngine = { assertVisionModelLinked: jest.fn(async () => undefined) };
  const pool = {
    check: jest.fn(async () =>
      opts.poolAllowed === false
        ? { allowed: false, blockedBy: { resets_at: '2026-12-14T15:00:00.000Z' } }
        : { allowed: true },
    ),
  };
  const repo = new MemoryStagingRepository(db);
  const revalidateTable = jest.fn(async () => undefined);
  const documentTables = jest.fn(async (_run: unknown, _table: { id: bigint; status: string }): Promise<bigint[]> => []);
  const staging = new ImportStagingWriterService(
    prisma,
    repo as never,
    { tenantOf: (r: { store_id: number; organization_id: number }) => ({ store_id: r.store_id, organization_id: r.organization_id }) } as never,
    { revalidateTable, documentTables, validateDocuments: opts.validateDocuments ?? jest.fn(async () => undefined) } as never,
    new ImportStagingDecisionsService(prisma),
  );
  const runWriter = new ImportAnalysisRunWriter(prisma);
  const pauser = new StateImportAiReadPause(prisma);
  const alerts = { capture: jest.fn() };
  const sleep = jest.fn(async () => undefined);
  const reader = new GenericDocumentExtractor(
    prisma,
    s3 as never,
    documents as never,
    extraction as never,
    aiEngine as never,
    pool as never,
    staging,
    runWriter,
    pauser,
    alerts as never,
    {
      list: () => [{ key: 'products', fields: opts.productFields ?? [] }],
      get: () => (opts.productFields ? { key: 'products', fields: opts.productFields } : undefined),
    } as never,
    { sleep },
    opts.classify ? ({ classify: opts.classify } as never) : undefined,
  );
  const consent = opts.consent ?? consentFor(sources);
  const run = () => db.rows('import_runs', { id: RUN_ID })[0];
  const ctx = (c: ImportAiConsent = consent): ImportAiLaneReadContext => ({
    run: run() as never,
    consent: c,
    signal: new AbortController().signal,
    isCancelled: async () => false,
    report: async () => true,
  });
  const source = (id: number) => db.rows('import_sources', { id })[0];
  const batches = (id: number) => (source(id).ai_batches ?? []) as ImportAiBatch[];
  const rows = (sourceId?: number) =>
    db.rows('import_staging_rows').filter((r) =>
      sourceId === undefined ? true : String(r.row_ref).startsWith(`${sourceId}:`),
    );
  const tables = () => db.rows('import_tables');
  return {
    db,
    prisma,
    revalidateTable,
    documentTables,
    reader,
    ctx,
    run,
    source,
    batches,
    rows,
    tables,
    s3,
    written,
    documents,
    extraction,
    calls,
    alerts,
    pool,
    repo,
    sleep,
    aiEngine,
    inFlight: () => maxInFlight,
  };
}

/** The real preview (u2-04) over the harness rows: actions and row issues. */
function previewOf(h: ReturnType<typeof setup>) {
  const view = new ImportRunViewService(
    {} as never,
    {} as never,
    { get: () => null } as never,
    {} as never,
    { isEditable: () => true } as never,
    {} as never,
  ) as unknown as {
    actionsOf: (...a: unknown[]) => string[];
    rowView: (...a: unknown[]) => { issues: { code: string; message: string; severity: string }[] };
    sourceView: (...a: unknown[]) => { status: string; error?: { code: string }; pages_unread: number[]; pages_failed_ai: { page: number; code: string }[] };
  };
  const run = { ...h.run(), status: 'ready', context: {} };
  return {
    actions: (sourceIds: number[]) => view.actionsOf(run, sourceIds.map((id) => h.source(id)), true, null),
    source: (id: number, ended = true) => view.sourceView(h.source(id), sourceFailuresOf(h.run().error_detail), false, undefined, undefined, [], ended),
    issues: (row: Record<string, unknown>) =>
      view.rowView(row, { layout_ops: null }, [], { labels: new Map(), before: new Map(), existing: new Map() }).issues,
  };
}

/** A Word file whose body is these paragraphs. */
function wordFile(paragraphs: string[]): Buffer {
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = paragraphs.map((t) => `<w:p><w:r><w:t>${esc(t)}</w:t></w:r></w:p>`).join('');
  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
  zip.addFile(
    'word/document.xml',
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    ),
  );
  return zip.toBuffer();
}

const tableRows = (h: { db: MemoryDb }, tableKey: string) => {
  const table = h.db.rows('import_tables').find((t) => t.table_key === tableKey);
  return table ? h.db.rows('import_staging_rows').filter((r) => r.table_id === table.id) : [];
};

/**
 * Un PDF real de dos hojas dibujadas, por el camino de la lectura: se abre, se
 * vacía el original y se pide la segunda hoja. En otro proceso de Node: Jest no
 * puede cargar el módulo ES de pdf.js.
 */
function drawAfterRelease(): { original_bytes: number; opened: number; jpeg: Buffer } {
  const script = `
    const [reader, pages, pdfkit, worker] = process.argv.slice(1);
    const { DocumentPagesService } = require(pages);
    const { PdfPageRangePreparer, releaseDownload } = require(reader);
    const { PDFDocument } = require(pdfkit);
    const doc = new PDFDocument({ autoFirstPage: false });
    const parts = [];
    doc.on('data', (part) => parts.push(part));
    doc.on('end', async () => {
      const whole = Buffer.concat(parts);
      // With memory of its own, like a download of S3.
      const original = Buffer.from(new Uint8Array(whole).buffer);
      globalThis.pdfjsWorker = await import(worker);
      const documents = new DocumentPagesService();
      let opened = 0;
      const open = async () => {
        opened += 1;
        const pdf = await documents.openPdf(original);
        releaseDownload(original);
        return pdf;
      };
      const target = { organization_id: 1, store_id: 1, public_id: 'x', source_id: 1 };
      const preparer = new PdfPageRangePreparer(documents, { putObjectEncrypted: async () => ({}) }, open, target, [2]);
      const [page] = await preparer.get([2]);
      await preparer.close();
      process.stdout.write(JSON.stringify({ original_bytes: original.byteLength, opened, jpeg: page.images[0].split(',')[1] }));
    });
    for (const at of [100, 200]) doc.addPage({ size: 'A4' }).rect(at, at, 300, 300).fill('black');
    doc.end();`;
  const file = (name: string) => path.resolve(__dirname, name);
  // As the other specs with the real pdf.js: some installs only bring the minified worker.
  const build = path.dirname(require.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
  const worker = ['pdf.worker.mjs', 'pdf.worker.min.mjs'].map((f) => path.join(build, f)).find((f) => existsSync(f));
  if (!worker) throw new Error('pdf.js worker module not found');
  const root = file('../../../../../..');
  const out = execFileSync(
    process.execPath,
    [
      '-r', 'ts-node/register/transpile-only', '-r', 'tsconfig-paths/register', '-e', script,
      file('page-range.preparer.ts'),
      file('../../../../../common/ai-ingest/documents/document-pages.service.ts'),
      file('../../../../../common/pdf/pdfkit.ts'),
      pathToFileURL(worker).href,
    ],
    { cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TS_NODE_PROJECT: path.join(root, 'tsconfig.json') } },
  );
  const result = JSON.parse(out) as { original_bytes: number; opened: number; jpeg: string };
  return { ...result, jpeg: Buffer.from(result.jpeg, 'base64') };
}

const pages = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

async function photo(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } } })
    .jpeg()
    .toBuffer();
}

// ─── Specs ──────────────────────────────────────────────────────────────────

describe('GenericDocumentExtractor (u4-02 · lector genérico E1r–E3u)', () => {
  describe('lectura de un PDF escaneado de cualquier módulo', () => {
    it('una lista de precios escaneada queda como tabla con la página de origen en cada fila y su encabezado de documento', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: [1, 2, 3, 4] }], ok());
      const result = await h.reader.read(h.ctx());

      expect(result).toEqual({ outcome: 'read' });
      const keys = h.tables().map((t) => t.table_key).sort();
      expect(keys).toEqual(['ai-p1', 'ai-p2', 'ai-p3', 'ai-p4']);
      const p3 = h.tables().find((t) => t.table_key === 'ai-p3')!;
      expect(p3.column_map.map((c: { header: string }) => c.header)).toEqual(['Producto', 'Precio']);
      expect(h.rows(11).map((r) => r.row_ref).sort()).toEqual(['11:p1:f1', '11:p2:f1', '11:p3:f1', '11:p4:f1']);
      expect(h.rows(11).find((r) => r.row_ref === '11:p3:f1')!.raw.cells).toEqual(['Producto pág 3', '12.500']);
      const header = h.tables().find((t) => t.table_key === 'ai-p1')!.document_header;
      expect(header).toEqual([{ key: 'NIT', value: '900123456-1', row_ref: '11:p1:f1' }]);
      expect(h.batches(11).map((b) => [b.pages, b.status])).toEqual([
        [[1, 2], 'saved'],
        [[3, 4], 'saved'],
      ]);
      expect(h.source(11).pages_pending).toEqual([]);
      expect(h.source(11).pages_done).toBe(4);
    });

    it('u2-09: cada reporte de la etapa reading lleva el source_id de la fuente en curso, las páginas leídas del run y la página N de M de la fuente', async () => {
      const h = setup(
        [
          { id: 11, format: 'pdf', pending: [1, 2] },
          { id: 12, format: 'pdf', pending: [1, 2] },
        ],
        ok(),
      );
      const reports: Pick<StageProgress, 'source_id' | 'done' | 'total' | 'pages_done' | 'pages_total'>[] = [];
      await h.reader.read({
        ...h.ctx(),
        report: async (progress) => {
          const reading = progress.find((p) => p.stage === 'reading');
          if (reading) {
            const { source_id, done, total, pages_done, pages_total } = reading;
            reports.push({ source_id, done, total, pages_done, pages_total });
          }
          return true;
        },
      });

      // done/total = páginas del carril (porcentaje); pages_done/pages_total = «página N de M» de la fuente.
      expect(reports).toEqual([
        { source_id: 11, done: 0, total: 4, pages_done: 0, pages_total: 2 },
        { source_id: 11, done: 2, total: 4, pages_done: 2, pages_total: 2 },
        { source_id: 12, done: 4, total: 4, pages_done: 2, pages_total: 2 },
      ]);
      // «Página N de M» por fuente (§14, u5-02) sale de la fuente, escrita antes de cada reporte.
      expect([h.source(11).pages_done, h.source(12).pages_done]).toEqual([2, 2]);
    });

    it('dos tablas en una misma página: cada fila tiene su propio row_ref (y group_key), también al leerse por partes', async () => {
      const twoTables = (): GenericExtractResult => ({
        document_kind: 'invoice',
        tables: [
          { page: 1, headers: ['Producto', 'Precio'], rows: [['Arroz', '1.000'], ['Azúcar', '2.000']] },
          { page: 1, headers: ['Impuesto', 'Valor'], rows: [['IVA', '190']] },
        ],
      });
      const h = setup([{ id: 11, format: 'pdf', pending: [1] }], ok(150, twoTables));
      await h.reader.read(h.ctx());

      expect(h.tables().map((t) => t.table_key).sort()).toEqual(['ai-p1', 'ai-p1-t2']);
      const refs = h.rows(11).map((r) => r.row_ref);
      expect(new Set(refs).size).toBe(3);
      expect(refs.sort()).toEqual(['11:p1:f1', '11:p1:f2', '11:p1:f3']);
      expect(h.rows(11).every((r) => r.group_key === r.row_ref)).toBe(true);
    });

    it('nunca hay dos lotes en vuelo; solo extractWithUsage, con state_only, data_collection deny y variables sin datos', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 6) }], ok());
      await h.reader.read(h.ctx());

      expect(h.extraction.extractWithUsage).toHaveBeenCalledTimes(3);
      expect(h.inFlight()).toBe(1);
      expect(h.extraction.extract).not.toHaveBeenCalled();
      expect(h.extraction.extractBatches).not.toHaveBeenCalled();
      for (const call of h.calls) {
        expect(call.planGate).toBe('state_only');
        expect(call.providerPreferences).toEqual({ data_collection: 'deny' });
        expect(Object.keys(call.variables ?? {}).sort()).toEqual(['batch_index', 'page_range', 'run_public_id']);
      }
      expect(h.calls.map((c) => c.variables?.page_range)).toEqual(['1-2', '3-4', '5-6']);
      expect(h.aiEngine.assertVisionModelLinked).toHaveBeenCalledTimes(1);
    });

    it('antes de leer no hay .jpg; tras leer 3 páginas hay 3 .jpg y 3 .txt bajo …/pages/', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: [1, 2, 3] }], ok());
      expect(h.written).toEqual([]);
      await h.reader.read(h.ctx());

      const jpg = h.written.filter((k) => k.endsWith('.jpg'));
      const txt = h.written.filter((k) => k.endsWith('.txt'));
      expect(jpg.sort()).toEqual([1, 2, 3].map((n) => `${PAGES_PREFIX}11-${n}.jpg`));
      expect(txt.sort()).toEqual([1, 2, 3].map((n) => `${PAGES_PREFIX}11-${n}.txt`));
    });

    it('rangos: solo se renderizan y leen las páginas aceptadas, en rangos contiguos de ≤ 10', async () => {
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 5) }];
      const consent = consentFor(sources, { mode: 'range', ranges: [{ source_id: 11, from: 2, to: 3 }] });
      const h = setup(sources, ok(), { consent });
      await h.reader.read(h.ctx());

      expect(h.calls.map((c) => c.variables?.page_range)).toEqual(['2-3']);
      expect(h.documents.prepareForAi).toHaveBeenCalledTimes(1);
      expect(h.documents.prepareForAi.mock.calls[0][1]).toMatchObject({ pageRange: { from: 2, to: 3 }, maxPages: 10 });
      expect(h.source(11).pages_pending).toEqual([1, 4, 5]);
      expect(contiguousPageRanges([1, 2, 3, 5, ...pages(6, 17)])).toEqual([
        { from: 1, to: 3 },
        { from: 5, to: 14 },
        { from: 15, to: 17 },
      ]);
    });

    it('topes: como máximo 50 páginas de PDF y 20 fotos por run; nada se renderiza pasado el tope', async () => {
      const img = await photo(40, 40);
      const sources: SourceSeed[] = [
        { id: 10, format: 'pdf', pending: pages(1, 5) },
        { id: 11, format: 'pdf', pending: pages(1, 60) },
        ...Array.from({ length: 21 }, (_, i) => ({ id: 100 + i, format: 'image' as const, pending: [1], body: img })),
      ];
      const consent = consentFor(sources);
      consent.accepted_estimate = { tokens_with_margin: 10_000_000 };
      const h = setup(sources, ok(10), { consent });
      await h.reader.read(h.ctx());

      const pdfCalls = h.calls.filter((c) => /Páginas de este lote/.test(payloadOf(c).texts[0]));
      // 5 pages of the first PDF + 45 of the second = 50.
      expect(pdfCalls).toHaveLength(3 + 23);
      expect(h.source(10).pages_pending).toEqual([]);
      expect(h.source(11).pages_pending).toEqual(pages(46, 60));
      // The cap falls inside the range 41–50: pages 46–60 are never rendered
      // nor stored for the viewer.
      expect(h.documents.prepareForAi.mock.calls.slice(1).map((c) => c[1].pageRange).pop()).toEqual({ from: 41, to: 45 });
      expect(h.written.filter((k) => /\/11-(4[6-9]|5\d|60)\.(jpg|txt)$/.test(k))).toEqual([]);
      expect(h.calls.length - pdfCalls.length).toBe(20);
      expect(h.source(120).pages_pending).toEqual([1]);
    });
  });

  describe('privacidad (D8 · E2m / E3u)', () => {
    const FIXTURE = [
      'Producto, Cliente, Documento, Correo, Teléfono',
      'Arroz Diana 500 g, Juan Pérez, NIT 900123456-1, juan.perez@correo.com, 3001234567',
      'Frijol Cargamanto 1 kg, María Gómez, C.C. 1020304050, maria.gomez@empresa.co, 3109876543',
    ].join('\n');

    /** The model copies the masked text back as a table (markers included). */
    const echo = (opts: Parameters<Extract>[0]): GenericExtractResult => {
      const text = payloadOf(opts).texts.slice(1).join('\n');
      const lines = text.split('\n').filter((l) => l.trim());
      return {
        document_kind: 'list',
        tables: [{ page: 1, headers: lines[0].split(', '), rows: lines.slice(1).map((l) => l.split(', ')) }],
      };
    };

    it('ningún documento, correo, teléfono ni nombre sale en la carga útil y la fila vuelve idéntica', async () => {
      const h = setup([{ id: 21, format: 'text', pending: [1], body: Buffer.from(FIXTURE) }], ok(300, echo));
      await h.reader.read(h.ctx());

      const payload = JSON.stringify(h.calls.map((c) => c.messages));
      for (const secret of [
        'Juan Pérez',
        'María Gómez',
        '900123456',
        '1020304050',
        'juan.perez@correo.com',
        'maria.gomez@empresa.co',
        '3001234567',
        '3109876543',
      ]) {
        expect({ secret, inPayload: payload.includes(secret) }).toEqual({ secret, inPayload: false });
      }
      // «Juan Pérez» travels as a marker and comes back as written.
      expect(payload).toMatch(/\[NOM#\d+\]/);
      const cells = h.rows(21).map((r) => r.raw.cells);
      expect(cells).toEqual([
        ['Arroz Diana 500 g', 'Juan Pérez', 'NIT 900123456-1', 'juan.perez@correo.com', '3001234567'],
        ['Frijol Cargamanto 1 kg', 'María Gómez', 'C.C. 1020304050', 'maria.gomez@empresa.co', '3109876543'],
      ]);
      expect(h.rows(21).every((r) => r.extraction_confidence === null)).toBe(true);
    });

    it('un Word de párrafos se lee por su texto (nunca sus bytes ZIP), enmascarado, y la fila vuelve idéntica', async () => {
      const h = setup(
        [{ id: 22, format: 'text', pending: [1], body: wordFile(FIXTURE.split('\n')) }],
        ok(300, echo),
      );
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(1);
      const sent = JSON.stringify(h.calls[0].messages);
      expect(sent).not.toContain('PK\\u0003');
      expect(sent).not.toContain('word/document.xml');
      expect(sent).toContain('Arroz Diana 500 g');
      for (const secret of ['Juan Pérez', '900123456-1', 'juan.perez@correo.com', '3001234567']) {
        expect(sent).not.toContain(secret);
      }
      expect(h.rows(22).map((r) => r.raw.cells)).toEqual([
        ['Arroz Diana 500 g', 'Juan Pérez', 'NIT 900123456-1', 'juan.perez@correo.com', '3001234567'],
        ['Frijol Cargamanto 1 kg', 'María Gómez', 'C.C. 1020304050', 'maria.gomez@empresa.co', '3109876543'],
      ]);
    }, 60_000);

    it('ninguna columna de import_tables / import_sources / import_decisions / import_runs guarda marcadores ni el diccionario', async () => {
      const h = setup([{ id: 21, format: 'text', pending: [1], body: Buffer.from(FIXTURE) }], ok(300, echo));
      await h.reader.read(h.ctx());

      const persisted = JSON.stringify(
        ['import_tables', 'import_sources', 'import_decisions', 'import_runs', 'import_staging_rows'].map((m) =>
          h.db.rows(m),
        ),
        (_k, v) => (typeof v === 'bigint' ? String(v) : v),
      );
      expect(persisted).not.toMatch(MARKER);
      expect(persisted).not.toMatch(/"markers"|byMarker|byValue/);
      // The page objects of free text: none (no image); nothing else in S3.
      expect(h.written.filter((k) => k.endsWith('.jpg'))).toEqual([]);
    });

    it('un marcador inventado por el modelo no llega al staging: la celda queda vacía y la fila dudosa con su motivo', async () => {
      const invented = (): GenericExtractResult => ({
        document_kind: 'list',
        tables: [{ page: 1, headers: ['Producto', 'Cliente'], rows: [['Arroz Diana 500 g', '[NOM#99]'], ['Panela', 'Ana']] }],
      });
      const h = setup([{ id: 21, format: 'text', pending: [1], body: Buffer.from('Arroz Diana 500 g, Juan Pérez') }], ok(100, invented));
      await h.reader.read(h.ctx());

      const [first, second] = h.rows(21).sort((a, b) => a.row_number - b.row_number);
      expect(first.raw.cells).toEqual(['Arroz Diana 500 g', '']);
      expect(first.extraction_confidence).toBe(IMPORT_AI_LOW_ROW_CONFIDENCE);
      expect(first.raw.doubt).toEqual({ code: 'ai_unrecovered_value', message: IMPORT_AI_UNRECOVERED_VALUE_REASON });
      expect(second.raw.doubt).toBeUndefined();
      expect([first.raw.unrecovered, second.raw.unrecovered]).toEqual([[1], undefined]);
      expect(JSON.stringify(h.db.rows('import_staging_rows'), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toMatch(MARKER);
      expect(previewOf(h).issues(first)).toEqual([
        { code: 'ai_unrecovered_value', message: IMPORT_AI_UNRECOVERED_VALUE_REASON, severity: 'warning' },
      ]);
    });

    it('un mismo NIT en dos lotes de texto se restaura bien en ambos', async () => {
      const filler = Array.from({ length: 400 }, (_, i) => `Producto ${i}, Bodega central, 1.000`).join('\n');
      const text = `Producto, Proveedor NIT, Precio\nAzúcar, NIT 900765432-1, 4.000\n${filler}\nPanela, NIT 900765432-1, 3.500\n`;
      expect(chunkFreeText(text).length).toBeGreaterThan(1);
      const h = setup([{ id: 21, format: 'text', pending: [1], body: Buffer.from(text) }], ok(100, (opts) => {
        const body = payloadOf(opts).texts.slice(1).join('\n');
        const nit = body.split('\n').filter((l) => /\[DOC#\d+\]/.test(l));
        return {
          document_kind: 'list',
          tables: [{ page: 1, headers: ['Producto', 'Proveedor NIT', 'Precio'], rows: nit.map((l) => l.split(', ')) }],
        };
      }));
      await h.reader.read(h.ctx());

      expect(h.calls.length).toBeGreaterThan(1);
      expect(JSON.stringify(h.calls.map((c) => c.messages))).not.toContain('900765432');
      const cells = h.rows(21).map((r) => r.raw.cells[1]);
      expect(cells).toEqual(['NIT 900765432-1', 'NIT 900765432-1']);
    });
  });

  describe('guardado y cobro (§8.2)', () => {
    it('falla la escritura en el lote 3: los lotes 1–2 quedan en staging y el 3 en vuelo', async () => {
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 6) }];
      const h = setup(sources, ok());
      h.extraction.extractWithUsage.mockImplementation(async (o: Parameters<Extract>[0]) => {
        h.calls.push(o);
        if (h.calls.length === 3) h.repo.failAfterRows = 0;
        return { data: priceListAnswer(o), usage: usage(150) };
      });
      await expect(h.reader.read(h.ctx())).rejects.toThrow('worker killed');

      expect(h.rows(11).map((r) => r.row_ref).sort()).toEqual(['11:p1:f1', '11:p2:f1', '11:p3:f1', '11:p4:f1']);
      expect(h.batches(11).map((b) => b.status)).toEqual(['saved', 'saved', 'in_flight']);
      expect(h.source(11).pages_pending).toEqual([5, 6]);
    });

    it('reintento del lote 3 tras caer el job después de la respuesta: 1 lote guardado y 2 entradas en ai_usage y since_consent', async () => {
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 6) }];
      const h = setup(sources, ok());
      h.extraction.extractWithUsage.mockImplementation(async (o: Parameters<Extract>[0]) => {
        h.calls.push(o);
        if (h.calls.length === 3) h.repo.failAfterRows = 0;
        return { data: priceListAnswer(o), usage: usage(150) };
      });
      await expect(h.reader.read(h.ctx())).rejects.toThrow();
      // The job is retried by BullMQ with the same run state.
      await h.reader.read(h.ctx());

      const batch3 = h.batches(11).filter((b) => b.pages.includes(5));
      expect(batch3.map((b) => b.status)).toEqual(['saved']);
      const usageRow = h.run().ai_usage;
      const entries = usageRow.entries.filter((e: { dedup_id: string }) =>
        e.dedup_id.startsWith(`import:${PUBLIC_ID}:s11:5:`),
      );
      expect(entries.map((e: { dedup_id: string }) => e.dedup_id)).toEqual([
        `import:${PUBLIC_ID}:s11:5:1`,
        `import:${PUBLIC_ID}:s11:5:2`,
      ]);
      expect(usageRow.since_consent).toBe(4 * 150);
      expect(usageRow.llm_tokens).toBe(4 * 150);
      expect(h.rows(11).filter((r) => /:p[56]:/.test(r.row_ref))).toHaveLength(2);
    });

    it('el job cae tras escribir la página 5 de un lote 5–6: el reintento borra esas filas y no hay filas repetidas', async () => {
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 6) }];
      const h = setup(sources, ok());
      const insert = h.repo.insertChunk.bind(h.repo);
      let writesOfBatch3 = 0;
      jest.spyOn(h.repo, 'insertChunk').mockImplementation(async (...args: Parameters<typeof insert>) => {
        // Page 5 is written, the job dies on page 6.
        if (h.calls.length === 3 && ++writesOfBatch3 === 2) throw new Error('worker killed');
        return insert(...args);
      });
      await expect(h.reader.read(h.ctx())).rejects.toThrow('worker killed');
      expect(h.rows(11).filter((r) => /:p5:/.test(r.row_ref))).toHaveLength(1);
      expect(h.batches(11).map((b) => b.status)).toEqual(['saved', 'saved', 'in_flight']);

      await h.reader.read(h.ctx());
      expect(h.calls).toHaveLength(4);
      expect(h.rows(11).map((r) => r.row_ref).sort()).toEqual([
        '11:p1:f1',
        '11:p2:f1',
        '11:p3:f1',
        '11:p4:f1',
        '11:p5:f1',
        '11:p6:f1',
      ]);
      expect(h.batches(11).map((b) => b.status)).toEqual(['saved', 'saved', 'saved']);
      expect(h.batches(11).some((b) => 'staged_from' in b)).toBe(false);
    });

    it('un lote huérfano sin respuesta registrada suma su estimado a since_consent antes de volver a pedirse', async () => {
      const orphan: ImportAiBatch = {
        pages: [1, 2],
        mode: 'image',
        estimate: 9000,
        tokens_in: 0,
        tokens_out: 0,
        calls: 0,
        dedup_id: `import:${PUBLIC_ID}:s11:1:1`,
        status: 'in_flight',
      };
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: [1, 2], ai_batches: [orphan] }];
      const consent = consentFor(sources);
      consent.accepted_estimate = { tokens_with_margin: 100_000 };
      const h = setup(sources, ok(150), { consent });
      await h.reader.read(h.ctx());

      const u = h.run().ai_usage;
      expect(u.since_consent).toBe(9000 + 150);
      expect(u.llm_tokens).toBe(150);
      expect(u.entries.map((e: { dedup_id: string; estimated?: boolean }) => [e.dedup_id, !!e.estimated])).toEqual([
        [`import:${PUBLIC_ID}:s11:1:1`, true],
        [`import:${PUBLIC_ID}:s11:1:2`, false],
      ]);
      expect(h.batches(11).map((b) => [b.dedup_id, b.status])).toEqual([[`import:${PUBLIC_ID}:s11:1:2`, 'saved']]);
    });

    it('dos lotes con usage (uno con reparación) → ai_usage.llm_tokens = suma exacta', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 4) }], [
        async (o) => ({ data: priceListAnswer(o), usage: { promptTokens: 1000, completionTokens: 234, totalTokens: 1234, calls: 1 } }),
        async (o) => ({ data: priceListAnswer(o), usage: { promptTokens: 3000, completionTokens: 1321, totalTokens: 4321, calls: 2 } }),
      ]);
      await h.reader.read(h.ctx());

      expect(h.run().ai_usage.llm_tokens).toBe(1234 + 4321);
      expect(h.run().ai_usage.since_consent).toBe(1234 + 4321);
      expect(h.run().ai_usage.classifier_calls).toBe(0);
      expect(h.batches(11).map((b) => b.calls)).toEqual([1, 2]);
    });
  });

  describe('fallos de un lote (§7.2)', () => {
    useImportScope({ formats: ['csv', 'xlsx', 'pdf'] });

    it('timeout en el lote 2 de 3: lotes 1 y 3 guardados, páginas 3–4 failed_ai, can_confirm = false con retry_pages y exclude_pages; cobra solo 1 y 3', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 6) }], [ok(), async () => { throw timeout(); }, ok()]);
      const result = await h.reader.read(h.ctx());

      expect(result).toEqual({ outcome: 'read' });
      expect(h.batches(11).map((b) => [b.pages, b.status, b.reason ?? null])).toEqual([
        [[1, 2], 'saved', null],
        [[3, 4], 'failed', 'provider_error'],
        [[5, 6], 'saved', null],
      ]);
      expect(h.source(11).pages_failed_ai).toEqual([
        { page: 3, code: 'provider_error' },
        { page: 4, code: 'provider_error' },
      ]);
      const u = h.run().ai_usage;
      expect(u.entries.map((e: { dedup_id: string }) => e.dedup_id)).toEqual([
        `import:${PUBLIC_ID}:s11:1:1`,
        `import:${PUBLIC_ID}:s11:5:1`,
      ]);
      expect(u.llm_tokens).toBe(300);

      // The preview (u2-04) blocks «Cargar» and offers the two actions.
      const view = new ImportRunViewService(
        {} as never,
        {} as never,
        { get: () => null } as never,
        {} as never,
        { isEditable: () => true } as never,
        {} as never,
      );
      const run = { ...h.run(), status: 'ready', context: {} };
      const src = h.source(11);
      const tables = h.tables().map((t) => ({ ...t, target_key: 'products', movement: 'create', status: 'ready' }));
      expect(view.canConfirm(run as never, tables as never, [src] as never, [], new Map())).toBe(false);
      const actions = (view as unknown as { actionsOf: (...a: unknown[]) => string[] }).actionsOf(run, [src], true, null);
      expect(actions).toEqual(expect.arrayContaining(['retry_pages', 'exclude_pages']));
    });

    it('lote 2 de 3 inválido tras la reparación: sigue, cobra sus dos llamadas y llm_tokens = suma de las cuatro', async () => {
      const invalid = new AiExtractionError('invalid', 'schema');
      invalid.usage = { promptTokens: 300, completionTokens: 200, totalTokens: 500, calls: 2 };
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 6) }], [ok(150), async () => { throw invalid; }, ok(150)]);
      await h.reader.read(h.ctx());

      expect(h.batches(11).map((b) => b.reason ?? b.status)).toEqual(['saved', 'invalid_output', 'saved']);
      expect(h.run().ai_usage.llm_tokens).toBe(150 + 500 + 150);
      expect(h.run().ai_usage.since_consent).toBe(800);
      expect(h.alerts.capture).not.toHaveBeenCalled();
    });

    it('AI_APP_001 simulado: la fuente queda failed con alerta de plataforma, sin pausa, y el resto del run sigue', async () => {
      const h = setup(
        [
          { id: 11, format: 'pdf', pending: [1, 2] },
          { id: 12, format: 'pdf', pending: [1, 2] },
        ],
        [async () => { throw new VendixHttpException(ErrorCodes.AI_APP_001); }, ok()],
      );
      const result = await h.reader.read(h.ctx());

      expect(result).toEqual({ outcome: 'read' });
      expect(h.run().status).toBe('analyzing');
      expect(h.run().error_detail.sources).toEqual([
        expect.objectContaining({ source_id: 11, code: 'ai_config_error' }),
      ]);
      expect(h.alerts.capture).toHaveBeenCalledTimes(1);
      expect(h.alerts.capture.mock.calls[0][0]).toMatchObject({
        errorType: IMPORT_AI_CONFIG_ERROR_ALERT,
        storeId: STORE,
        details: { public_id: PUBLIC_ID },
      });
      expect(h.batches(12).map((b) => b.status)).toEqual(['saved']);
    });

    it('rechazo por la política de datos: error de configuración (no provider_error) y no dispara el cortacircuitos', async () => {
      const policy = () =>
        new AiExtractionError('ai_failed', 'No endpoints found matching your data policy', {
          success: false,
          error: 'No endpoints found matching your data policy (Free model training)',
        });
      const h = setup(
        [
          { id: 11, format: 'pdf', pending: [1, 2] },
          { id: 12, format: 'pdf', pending: [1, 2] },
          { id: 13, format: 'pdf', pending: [1, 2] },
        ],
        [async () => { throw policy(); }, async () => { throw policy(); }, ok()],
      );
      await h.reader.read(h.ctx());

      expect(h.run().error_detail.sources.map((s: { code: string }) => s.code)).toEqual([
        'ai_config_error',
        'ai_config_error',
      ]);
      expect(h.source(11).pages_failed_ai ?? []).toEqual([]);
      expect(h.alerts.capture.mock.calls.map((c) => c[0].errorType)).toEqual([IMPORT_AI_CONFIG_ERROR_ALERT]);
      expect(h.batches(13).map((b) => b.status)).toEqual(['saved']);
    });

    it.each<[string, () => Error]>([
      ['por configuración (AI_APP_003)', () => new VendixHttpException(ErrorCodes.AI_APP_003)],
      ['por un error inesperado', () => new TypeError('fetch failed')],
    ])('foto en dos partes y la segunda falla %s: la página queda por resolver, y volver a leerla la deja entera (u6-23)', async (_why, failure) => {
      const cut = new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '' });
      const h = setup([{ id: 31, format: 'image', pending: [1], body: await photo(100, 1600) }], [
        async () => { throw cut; },
        ok(),
        async () => { throw failure(); },
        ok(150, () => ({ document_kind: 'list', tables: [{ page: 1, headers: ['Producto', 'Precio'], rows: [['Arroz', '1'], ['Sal', '2'], ['Panela', '3']] }] })),
      ]);
      expect(await h.reader.read(h.ctx())).toEqual({ outcome: 'read' });
      // The part that was read, and paid, is still there for a later reading.
      expect(h.rows(31)).toHaveLength(1);
      expect(h.batches(31).filter((b) => b.status === 'saved')).toHaveLength(1);
      expect(previewOf(h).source(31)).toMatchObject({ status: 'failed', pages_unread: [], pages_failed_ai: [{ page: 1, code: 'skipped' }] });
      expect(previewOf(h).actions([31])).toEqual(expect.arrayContaining(['exclude_pages', 'manual_entry', 'retry_pages']));
      // While the reading can go on, it is only waiting.
      expect(previewOf(h).source(31, false)).toMatchObject({ pages_unread: [1], pages_failed_ai: [] });

      const accepted_at = '2026-12-20T09:00:00.000Z';
      h.source(31).ai_batches = [
        ...h.batches(31),
        { pages: [1], mode: 'reread', estimate: 4_500, tokens_in: 0, tokens_out: 0, calls: 0, dedup_id: `import:${PUBLIC_ID}:s31:1:9`, status: 'in_flight', accepted_by: 5, accepted_at },
      ];
      await h.reader.read({ ...h.ctx(), consent: null, reread: { accepted_at } });
      expect(h.rows(31).map((r) => r.raw.cells[0])).toEqual(['Arroz', 'Sal', 'Panela']);
      expect(previewOf(h).source(31)).toMatchObject({ pages_unread: [], pages_failed_ai: [] });
      expect(previewOf(h).source(31).status).not.toBe('failed');
      expect(previewOf(h).actions([31])).not.toContain('retry_pages');
    });

    it('una excepción desconocida deja la fuente failed + import_ai_config_error (fila por defecto del ODD) y el run sigue', async () => {
      const h = setup(
        [
          { id: 11, format: 'pdf', pending: [1, 2] },
          { id: 12, format: 'pdf', pending: [1, 2] },
        ],
        [async () => { throw new TypeError('fetch failed: Juan Pérez'); }, ok()],
      );
      await h.reader.read(h.ctx());
      expect(h.run().error_detail.sources[0]).toMatchObject({ source_id: 11, code: 'ai_config_error' });
      expect(h.batches(12).map((b) => b.status)).toEqual(['saved']);
      // §7.2 «Cualquier otra excepción → fuente failed + import_ai_config_error»,
      // told apart by `cause: 'unexpected'` (warning) and only the error's
      // class name (its message may carry page data).
      expect(h.alerts.capture.mock.calls.map((c) => c[0].errorType)).toEqual([IMPORT_AI_CONFIG_ERROR_ALERT]);
      expect(h.alerts.capture.mock.calls[0][0]).toMatchObject({
        severity: 'warning',
        details: { public_id: PUBLIC_ID, error_name: 'TypeError', cause: 'unexpected' },
      });
      expect(JSON.stringify(h.alerts.capture.mock.calls)).not.toContain('Juan');
    });

    it('una fuente fallida por un error relanzable que luego se lee bien deja de verse failed', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: [1, 2] }], ok());
      h.s3.downloadFile.mockRejectedValueOnce(new Error('S3 SlowDown'));
      await h.reader.read(h.ctx());
      expect(h.run().error_detail.sources).toEqual([
        expect.objectContaining({ source_id: 11, code: 'file_unreadable' }),
      ]);

      // A later job (resume, new acceptance) reads it well.
      await h.reader.read(h.ctx());
      expect(h.batches(11).map((b) => b.status)).toEqual(['saved']);
      expect(h.run().error_detail.sources).toEqual([]);
      const preview = previewOf(h);
      expect(preview.source(11).status).not.toBe('failed');
      expect(preview.actions([11])).not.toContain('manual_entry');
    });

    it('límite de llamadas: un reintento a los 30 s y, si vuelve a fallar, failed rate_limited', async () => {
      const limited = () => new VendixHttpException(ErrorCodes.AI_APP_004);
      const h = setup(
        [{ id: 11, format: 'pdf', pending: pages(1, 4) }],
        [async () => { throw limited(); }, ok(), async () => { throw limited(); }, async () => { throw limited(); }],
      );
      await h.reader.read(h.ctx());
      expect(h.sleep).toHaveBeenCalledWith(30_000);
      expect(h.batches(11).map((b) => b.reason ?? b.status)).toEqual(['saved', 'rate_limited']);
    });

    it('límite de llamadas: un run detenido (plazo o cancelación) durante la espera de 30 s no hace la llamada extra', async () => {
      const limited = () => new VendixHttpException(ErrorCodes.AI_APP_004);
      // Deadline of the job: the abort cuts the wait at once.
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 4) }], [async () => { throw limited(); }, ok()]);
      const controller = new AbortController();
      h.sleep.mockImplementationOnce(() => {
        controller.abort();
        return new Promise<undefined>(() => undefined);
      });
      expect(await h.reader.read({ ...h.ctx(), signal: controller.signal })).toEqual({ outcome: 'paused' });
      expect(h.calls).toHaveLength(1);
      expect(h.source(11).pages_pending).toEqual([1, 2, 3, 4]);

      // Cancelled by the person while waiting: no call either.
      const c = setup([{ id: 11, format: 'pdf', pending: pages(1, 4) }], [async () => { throw limited(); }, ok()]);
      let cancelled = false;
      c.sleep.mockImplementationOnce(async () => {
        cancelled = true;
      });
      expect(await c.reader.read({ ...c.ctx(), isCancelled: async () => cancelled })).toEqual({ outcome: 'read' });
      expect(c.calls).toHaveLength(1);
    });

    it('una fuente que la vía rápida dejó ilegible (file_unreadable en error_detail.sources) se ve failed con «Escribir a mano»', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: [] }], ok());
      h.run().error_detail = {
        sources: [{ source_id: 11, code: 'file_unreadable', message: 'No pudimos leer este archivo.' }],
      };
      const view = previewOf(h);
      expect(view.source(11)).toMatchObject({ status: 'failed', error: { code: 'file_unreadable' } });
      expect(view.actions([11])).toContain('manual_entry');
      // A code outside the source contract is not shown as a source failure.
      h.run().error_detail = { sources: [{ source_id: 11, code: 'page_limit', message: 'x' }] };
      expect(previewOf(h).source(11).status).not.toBe('failed');
    });

    it('HEIC sin decodificador: fuente failed con heic_unsupported, sin llamada ni cobro', async () => {
      const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(32)]);
      const h = setup([{ id: 31, format: 'image', pending: [1], body: heic }], ok());
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(0);
      expect(h.run().error_detail.sources).toEqual([
        expect.objectContaining({ source_id: 31, code: 'heic_unsupported' }),
      ]);
      expect(h.alerts.capture).not.toHaveBeenCalled();
      // The preview shows the source failed with its reason and offers
      // «Escribir a mano».
      const preview = previewOf(h);
      expect(preview.source(31)).toMatchObject({ status: 'failed', error: { code: 'heic_unsupported' } });
      expect(preview.actions([31])).toContain('manual_entry');

      // A later job (new acceptance, resume) does not plan it again.
      h.s3.downloadFile.mockClear();
      await h.reader.read(h.ctx());
      expect(h.s3.downloadFile).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
    });

    it('HEIC con la app sin modelo de visión: sigue siendo heic_unsupported, no un error de configuración', async () => {
      const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(32)]);
      const h = setup([{ id: 31, format: 'image', pending: [1], body: heic }], ok());
      h.aiEngine.assertVisionModelLinked.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_VISION_001));
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(0);
      expect(h.run().error_detail.sources).toEqual([
        expect.objectContaining({ source_id: 31, code: 'heic_unsupported' }),
      ]);
      expect(h.alerts.capture).not.toHaveBeenCalled();
    });

    it('el original no se puede descargar: fuente failed con file_unreadable, sin alerta de configuración, y el run sigue', async () => {
      const h = setup(
        [
          { id: 11, format: 'pdf', pending: [1, 2] },
          { id: 12, format: 'pdf', pending: [1, 2] },
        ],
        ok(),
      );
      h.s3.downloadFile.mockRejectedValueOnce(new Error('S3 SlowDown'));
      await h.reader.read(h.ctx());

      expect(h.run().error_detail.sources).toEqual([
        expect.objectContaining({ source_id: 11, code: 'file_unreadable' }),
      ]);
      expect(h.alerts.capture).not.toHaveBeenCalled();
      expect(h.batches(12).map((b) => b.status)).toEqual(['saved']);
      expect(h.source(11).pages_pending).toEqual([1, 2]);
    });

    it('texto libre que no se puede descargar: fuente failed con file_unreadable, no un fallo del run', async () => {
      const h = setup([{ id: 21, format: 'text', pending: [1] }], ok());
      h.s3.downloadFile.mockRejectedValueOnce(new Error('S3 timeout'));
      const result = await h.reader.read(h.ctx());

      expect(result).toEqual({ outcome: 'read' });
      expect(h.run().error_detail.sources[0]).toMatchObject({ source_id: 21, code: 'file_unreadable' });
      expect(h.calls).toHaveLength(0);
    });

    it('una clase que no es texto (zip, DOCX) nunca se lee como texto libre: format_unsupported, sin descarga ni llamada', async () => {
      const h = setup([{ id: 41, format: 'zip', pending: [1], body: Buffer.from('PK\u0003\u0004') }], ok());
      await h.reader.read(h.ctx());

      expect(h.s3.downloadFile).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
      expect(h.run().error_detail.sources).toEqual([
        expect.objectContaining({ source_id: 41, code: 'format_unsupported' }),
      ]);
    });

    it('bytes que no son texto en una fuente de texto: format_unsupported, nunca salen al proveedor', async () => {
      const h = setup([{ id: 42, format: 'text', pending: [1], body: Buffer.from([0x41, 0x00, 0x42, 0x00]) }], ok());
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(0);
      expect(h.run().error_detail.sources).toEqual([
        expect.objectContaining({ source_id: 42, code: 'format_unsupported' }),
      ]);
    });

    it('sin modelo de visión (assertVisionModelLinked) la fuente queda failed por configuración antes de pedir nada', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: [1, 2] }], ok());
      h.aiEngine.assertVisionModelLinked.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.AI_VISION_001));
      await h.reader.read(h.ctx());
      expect(h.calls).toHaveLength(0);
      expect(h.run().error_detail.sources[0]).toMatchObject({ source_id: 11, code: 'ai_config_error' });
    });
  });

  describe('reanudar sin volver a pedir lo ya leído', () => {
    const firstLine = (opts: Parameters<Extract>[0]): GenericExtractResult => ({
      document_kind: 'list',
      tables: [{ page: 1, headers: ['Producto'], rows: [[payloadOf(opts).texts[1].split('\n')[0]]] }],
    });

    it('texto libre de 3 lotes pausado tras el 1: al reanudar se piden solo el 2 y el 3, sin filas repetidas', async () => {
      const text = Array.from({ length: 600 }, (_, i) => `Producto ${i}, Bodega central, 1.000`).join('\n');
      expect(chunkFreeText(text)).toHaveLength(3);
      const h = setup([{ id: 21, format: 'text', pending: [1], body: Buffer.from(text) }], ok(100, firstLine));
      h.pool.check
        .mockResolvedValueOnce({ allowed: true })
        .mockResolvedValueOnce({ allowed: false, blockedBy: { resets_at: '2026-12-14T15:00:00.000Z' } } as never);
      expect(await h.reader.read(h.ctx())).toEqual({ outcome: 'paused' });
      expect(h.calls).toHaveLength(1);
      expect(h.source(21).pages_pending).toEqual([1]);

      h.run().status = 'analyzing';
      expect(await h.reader.read(h.ctx())).toEqual({ outcome: 'read' });
      expect(h.calls).toHaveLength(3);
      expect(h.rows(21).map((r) => r.raw.cells[0])).toEqual([
        'Producto 0, Bodega central, 1.000',
        expect.stringMatching(/^Producto \d+, Bodega central, 1\.000$/),
        expect.stringMatching(/^Producto \d+, Bodega central, 1\.000$/),
      ]);
      expect(new Set(h.rows(21).map((r) => r.raw.cells[0])).size).toBe(3);
      expect(h.run().ai_usage.llm_tokens).toBe(300);
      expect(h.source(21).pages_pending).toEqual([]);
    });

    it('trozos de texto con columnas en otro orden se alinean por nombre; con otras columnas van a una tabla aparte', async () => {
      const text = Array.from({ length: 600 }, (_, i) => `Producto ${i}, Bodega central, 1.000`).join('\n');
      expect(chunkFreeText(text)).toHaveLength(3);
      const answers: GenericExtractResult['tables'] = [
        { page: 1, headers: ['Producto', 'Precio'], rows: [['Arroz', '1.000']] },
        { page: 1, headers: ['precio', 'PRODUCTO'], rows: [['2.000', 'Frijol']] },
        { page: 1, headers: ['Bodega', 'Cantidad'], rows: [['Central', '4']] },
      ];
      const h = setup([{ id: 21, format: 'text', pending: [1], body: Buffer.from(text) }], [
        async () => ({ data: { document_kind: 'list', tables: [answers[0]] }, usage: usage(100) }),
        async () => ({ data: { document_kind: 'list', tables: [answers[1]] }, usage: usage(100) }),
        async () => ({ data: { document_kind: 'list', tables: [answers[2]] }, usage: usage(100) }),
      ]);
      await h.reader.read(h.ctx());

      expect(tableRows(h, 'ai-p1').map((r) => r.raw.cells)).toEqual([
        ['Arroz', '1.000'],
        ['Frijol', '2.000'],
      ]);
      expect(tableRows(h, 'ai-p1-t2').map((r) => r.raw.cells)).toEqual([['Central', '4']]);
      const t2 = h.tables().find((t) => t.table_key === 'ai-p1-t2')!;
      expect(t2.column_map.map((c: { header: string }) => c.header)).toEqual(['Bodega', 'Cantidad']);
      // Every row_ref of the page stays unique across its tables.
      expect(new Set(h.rows(21).map((r) => r.row_ref)).size).toBe(3);
      // The next chunks are asked to keep the columns already read.
      expect(payloadOf(h.calls[0]).texts[0]).not.toContain('Continuación');
      expect(payloadOf(h.calls[1]).texts[0]).toContain('Continuación de una tabla ya leída con estos encabezados: "Producto", "Precio"');
    });

    it('foto partida 5 + 5 pausada antes de la segunda mitad: al reanudar se pide solo esa mitad', async () => {
      const img = await photo(100, 1600);
      const cut = new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '' });
      cut.usage = usage(500, 1);
      const h = setup([{ id: 31, format: 'image', pending: [1], body: img }], [async () => { throw cut; }, ok(), ok()]);
      h.pool.check
        .mockResolvedValueOnce({ allowed: true })
        .mockResolvedValueOnce({ allowed: true })
        .mockResolvedValueOnce({ allowed: false, blockedBy: { resets_at: null } } as never);
      expect(await h.reader.read(h.ctx())).toEqual({ outcome: 'paused' });
      expect(h.calls.map((c) => payloadOf(c).images)).toEqual([10, 5]);

      h.run().status = 'analyzing';
      await h.reader.read(h.ctx());
      expect(h.calls.map((c) => payloadOf(c).images)).toEqual([10, 5, 5]);
      expect(h.rows(31)).toHaveLength(2);
      expect(h.source(31).pages_pending).toEqual([]);
      expect(h.run().ai_usage.llm_tokens).toBe(800);
    });

    it('foto en dos partes, la segunda muere escribiendo: al reanudar se pide solo esa y no queda nada de la mitad (u6-23)', async () => {
      const img = await photo(100, 1600);
      const cut = new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '' });
      const answer = (tables: GenericExtractResult['tables']): Extract => ok(100, () => ({ document_kind: 'list', tables }));
      const lines = { page: 1, headers: ['Producto', 'Precio'], rows: [['Arroz', '1'], ['Sal', '2']] };
      const taxes = { page: 1, headers: ['Impuesto'], rows: [['IVA']] };
      const h = setup([{ id: 31, format: 'image', pending: [1], body: img }], [
        async () => { throw cut; },
        answer([lines]),
        answer([{ ...lines, rows: [['Panela', '3']] }, taxes]),
        answer([{ ...lines, rows: [['Panela', '3']] }]),
      ]);
      const insert = h.repo.insertChunk.bind(h.repo);
      let writes = 0;
      jest.spyOn(h.repo, 'insertChunk').mockImplementation(async (...args: Parameters<typeof insert>) => {
        if (++writes === 3) throw new Error('worker killed');
        return insert(...args);
      });
      await expect(h.reader.read(h.ctx())).rejects.toThrow('worker killed');
      expect(h.tables().map((t) => t.table_key)).toEqual(['ai-p1', 'ai-p1-t2']);
      expect(h.batches(31).at(-1)).toMatchObject({
        status: 'in_flight',
        staged_from: [{ table_key: 'ai-p1', after: 2, opened: false }, { table_key: 'ai-p1-t2', after: 0, opened: true }],
      });

      await h.reader.read(h.ctx());
      expect(h.calls).toHaveLength(4);
      expect(h.tables().map((t) => t.table_key)).toEqual(['ai-p1']);
      expect(h.rows(31).map((r) => r.raw.cells[0])).toEqual(['Arroz', 'Sal', 'Panela']);
      expect(h.tables()[0].row_ledger).toMatchObject({ received: 3, last_row: 3 });
    });

    it('texto libre con la app sin modelo enlazado: no sale a ningún proveedor y la fuente queda failed', async () => {
      const h = setup([{ id: 21, format: 'text', pending: [1], body: Buffer.from('Arroz, 1.000') }], ok());
      h.aiEngine.assertVisionModelLinked.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.AI_VISION_001));
      await h.reader.read(h.ctx());
      expect(h.calls).toHaveLength(0);
      expect(h.run().error_detail.sources[0]).toMatchObject({ source_id: 21, code: 'ai_config_error' });
    });
  });

  describe('plazo del job: a los 15 min guarda lo leído y el siguiente job sigue (§3.2, §13)', () => {
    afterEach(() => jest.useRealTimers());

    it('con reloj falso: el aviso de los 15 min llega en el lote 2 de 3; se guarda ese lote, el job termina paused y el siguiente lee solo el 3, sin volver a cobrar', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
      const FIFTEEN_MIN = 15 * 60 * 1000;
      const controller = new AbortController();
      // The processor's deadline (u4-05 chains the next job on `paused`).
      setTimeout(() => controller.abort(), FIFTEEN_MIN);
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 6) }], [
        ok(),
        async (o) => {
          jest.advanceTimersByTime(FIFTEEN_MIN);
          return ok()(o);
        },
        ok(),
      ]);

      expect(await h.reader.read({ ...h.ctx(), signal: controller.signal })).toEqual({ outcome: 'paused' });
      expect(h.calls).toHaveLength(2);
      expect(h.batches(11).map((b) => b.status)).toEqual(['saved', 'saved']);
      expect(h.source(11).pages_pending).toEqual([5, 6]);
      // Never `failed` by the deadline.
      expect(h.run().status).toBe('analyzing');

      // The chained job (same acceptance, fresh deadline).
      expect(await h.reader.read(h.ctx())).toEqual({ outcome: 'read' });
      expect(h.calls.map((c) => c.variables?.page_range)).toEqual(['1-2', '3-4', '5-6']);
      expect(h.source(11).pages_pending).toEqual([]);
      expect(h.run().ai_usage.entries).toHaveLength(3);
      expect(h.run().ai_usage.llm_tokens).toBe(450);
    });
  });

  describe('cortacircuitos del proveedor', () => {
    it('2 lotes seguidos con provider_error: el resto queda failed_ai, una alerta y no se llama más', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 40) }], async () => {
        throw timeout();
      });
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(2);
      expect(h.source(11).pages_failed_ai).toHaveLength(40);
      expect(h.source(11).pages_pending).toEqual([]);
      const down = h.alerts.capture.mock.calls.filter((c) => c[0].errorType === IMPORT_AI_PROVIDER_DOWN_ALERT);
      expect(down).toHaveLength(1);
      expect(down[0][0]).toMatchObject({ storeId: STORE, details: { public_id: PUBLIC_ID } });
      expect(JSON.stringify(down[0][0])).not.toMatch(/Producto|jpeg/);
    });

    it('lotes 2 y 3 de 6 con provider_error: 4–6 sin llamada, sus páginas failed_ai, una sola alerta', async () => {
      const fail = async () => {
        throw timeout();
      };
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 12) }], [ok(), fail, fail, ok(), ok(), ok()]);
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(3);
      expect(h.source(11).pages_failed_ai.map((p: { page: number }) => p.page)).toEqual(pages(3, 12));
      expect(h.alerts.capture.mock.calls.filter((c) => c[0].errorType === IMPORT_AI_PROVIDER_DOWN_ALERT)).toHaveLength(1);
      // retry_pages stays available afterwards (the view derives it from failed pages).
      expect(h.batches(11).filter((b) => b.status === 'failed').length).toBeGreaterThanOrEqual(5);
    });

    it('una respuesta cortada entre dos provider_error reinicia la cuenta', async () => {
      const fail = async () => {
        throw timeout();
      };
      const cut = async () => {
        throw new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '' });
      };
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 6) }], [fail, cut, fail, ok(), ok(), ok()]);
      await h.reader.read(h.ctx());
      expect(h.alerts.capture).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(5);
    });

    it('un provider_error aislado entre lotes buenos no lo dispara', async () => {
      const fail = async () => {
        throw timeout();
      };
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 12) }], [ok(), fail, ok(), fail, ok(), ok()]);
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(6);
      expect(h.alerts.capture).not.toHaveBeenCalled();
      expect(h.source(11).pages_failed_ai.map((p: { page: number }) => p.page)).toEqual([3, 4, 7, 8]);
    });
  });

  describe('respuesta cortada (truncated)', () => {
    it('foto de 10 tiras → 5 + 5', async () => {
      const img = await photo(100, 1600);
      const cut = () => new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '{"tables":[' });
      const h = setup([{ id: 31, format: 'image', pending: [1], body: img }], [async () => { throw cut(); }, ok(), ok()]);
      await h.reader.read(h.ctx());

      expect(h.calls.map((c) => payloadOf(c).images)).toEqual([10, 5, 5]);
      expect(h.source(31).pages_pending).toEqual([]);
      expect(h.batches(31).map((b) => b.status)).toEqual(['excluded', 'saved', 'saved']);
      // The cut batch is a documented split (contract), not an exclusion of the page.
      expect(h.batches(31)[0]).toMatchObject({ split: true, reason: 'skipped', calls: expect.any(Number) });
      expect(h.batches(31).filter((b) => b.status === 'excluded' && !isSplitAiBatch(b))).toEqual([]);
      expect(h.written.filter((k) => k.endsWith('.jpg'))).toEqual([`${PAGES_PREFIX}31-1.jpg`]);
    });

    it('un lote de 2 páginas cortado se parte en dos de 1', async () => {
      const cut = () => new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '' });
      const h = setup([{ id: 11, format: 'pdf', pending: [1, 2] }], [async () => { throw cut(); }, ok(), ok()]);
      await h.reader.read(h.ctx());
      expect(h.calls.map((c) => c.variables?.page_range)).toEqual(['1-2', '1', '2']);
      expect(h.source(11).pages_done).toBe(2);
      // Halves read whole: no doubt and no extra «Escribir a mano».
      expect(h.rows(11).every((r) => r.raw.doubt === undefined)).toBe(true);
      expect(previewOf(h).actions([11])).not.toContain('manual_entry');
    });

    it('una página única que sigue cortada guarda las filas leídas como dudosas', async () => {
      const content =
        '{"document_kind":"list","tables":[{"page":1,"headers":["Producto","Precio"],"rows":[["Arroz","1.000"],["Azúcar","2.000"],["Pan';
      const cut = new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content });
      cut.usage = usage(900, 1);
      const h = setup([{ id: 11, format: 'pdf', pending: [1] }], [async () => { throw cut; }]);
      await h.reader.read(h.ctx());

      expect(h.rows(11).map((r) => [r.raw.cells, r.extraction_confidence])).toEqual([
        [['Arroz', '1.000'], IMPORT_AI_LOW_ROW_CONFIDENCE],
        [['Azúcar', '2.000'], IMPORT_AI_LOW_ROW_CONFIDENCE],
      ]);
      expect(h.batches(11)[0]).toMatchObject({ status: 'saved', truncated: true });
      expect(h.run().ai_usage.llm_tokens).toBe(900);
      // The reason travels with every row (kept in raw: revalidation rebuilds
      // `errors`) and the preview offers «Escribir a mano».
      for (const row of h.rows(11)) {
        expect(row.raw.doubt).toEqual({ code: 'ai_truncated_page', message: IMPORT_AI_TRUNCATED_PAGE_REASON });
        expect(previewOf(h).issues(row)).toEqual([
          { code: 'ai_truncated_page', message: 'La página tiene más filas de las que se pudieron leer', severity: 'warning' },
        ]);
      }
      expect(previewOf(h).actions([11])).toContain('manual_entry');
      expect(salvageTruncatedJson('{"tables":')).toBeNull();
    });

    describe('con PDF encendido', () => {
      useImportScope({ formats: ['csv', 'xlsx', 'pdf'] });

      it.each([
        ['nada', ''],
        ['una tabla sin filas', '{"document_kind":"list","tables":[{"page":1,"headers":["Producto","Precio"],"rows":[["Arr'],
      ])('primera lectura cortada de la que se rescata %s: es una página sin leer, no una leída con 0 filas (u5-31)', async (_what, content) => {
        const cut = new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content });
        cut.usage = usage(900, 1);
        const h = setup([{ id: 11, format: 'pdf', pending: [1] }], [async () => { throw cut; }]);
        await h.reader.read(h.ctx());
        expect(h.rows(11)).toEqual([]);
        expect(h.batches(11)).toEqual([expect.objectContaining({ status: 'failed', reason: 'truncated' })]);
        expect(h.source(11).pages_pending).toEqual([]);
        expect(previewOf(h).source(11)).toMatchObject({ pages_unread: [], pages_failed_ai: [{ page: 1, code: 'truncated' }] });
        expect(previewOf(h).actions([11])).toEqual(expect.arrayContaining(['exclude_pages', 'manual_entry', 'retry_pages']));
        // What it cost is counted, once.
        expect(h.run().ai_usage.llm_tokens).toBe(900);
        expect(h.calls).toHaveLength(1);
      });
    });
  });

  describe('tope de gasto (§7.2 regla 2)', () => {
    it('superar accepted_estimate × 1,2 detiene sin pedir el lote y vuelve a needs_input/ai_consent con un estimado observado', async () => {
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 4) }];
      const consent = consentFor(sources);
      consent.accepted_estimate = { tokens_with_margin: 10_800 };
      const h = setup(sources, ok(6000), { consent });
      const result = await h.reader.read(h.ctx());

      expect(result).toEqual({ outcome: 'paused' });
      expect(h.calls).toHaveLength(1);
      const run = h.run();
      expect(run.status).toBe('needs_input');
      expect(run.needs_input_reason).toBe('ai_consent');
      expect(run.ai_consent.accepted_by).toBeUndefined();
      expect(run.ai_consent.estimate.by_source).toEqual([
        { source_id: 11, pages: [{ n: 3, mode: 'image', tokens: 3000 }, { n: 4, mode: 'image', tokens: 3000 }] },
      ]);
      expect(run.ai_consent.estimate.tokens).toBe(6000);
      expect(run.ai_consent.estimate.tokens_with_margin).toBe(7200);
      expect(h.source(11).pages_pending).toEqual([3, 4]);
    });

    it('sin un tope válido (0 o ausente) no lee sin límite: detiene antes del primer lote y pide una nueva aceptación', async () => {
      for (const broken of [{ tokens_with_margin: 0 }, undefined]) {
        const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 4) }];
        const consent = consentFor(sources);
        consent.accepted_estimate = broken as never;
        if (!broken) consent.estimate = { ...consent.estimate!, tokens_with_margin: undefined as never };
        const h = setup(sources, ok(), { consent });

        expect(await h.reader.read(h.ctx())).toEqual({ outcome: 'paused' });
        expect(h.calls).toHaveLength(0);
        expect(h.run()).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
        expect(h.source(11).pages_pending).toEqual([1, 2, 3, 4]);
      }
    });

    it('una foto de 10 tiras se compara con el tope por sus 10 tiras, no por una', async () => {
      const img = await photo(100, 1600);
      const sources: SourceSeed[] = [{ id: 31, format: 'image', pending: [1], body: img }];
      const consent = consentFor(sources);
      consent.estimate = { ...consent.estimate!, by_source: [] };
      consent.accepted_estimate = { tokens_with_margin: 5_400 };
      const h = setup(sources, ok(), { consent });
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(0);
      expect(h.run()).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
    });

    it('tras reaceptar, since_consent vuelve a 0 y la lectura sigue', async () => {
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 4) }];
      const consent = consentFor(sources);
      consent.accepted_estimate = { tokens_with_margin: 10_800 };
      const h = setup(sources, ok(6000), { consent });
      await h.reader.read(h.ctx());
      expect(h.run().ai_usage.since_consent).toBe(6000);

      h.run().status = 'analyzing';
      // The person accepts the new (observed) estimate the reader left.
      const again: ImportAiConsent = {
        ...consent,
        estimate: h.run().ai_consent.estimate,
        accepted_at: '2026-12-14T11:00:00.000Z',
        accepted_estimate: { tokens_with_margin: 7200 },
      };
      await h.reader.read(h.ctx(again));
      expect(h.calls).toHaveLength(2);
      expect(h.run().ai_usage.since_consent).toBe(6000);
      expect(h.run().ai_usage.llm_tokens).toBe(12000);
      expect(h.source(11).pages_pending).toEqual([]);
    });

    it('rango 1–10 de 40: el corte ocurre en el accepted × 1,2 de esas 10 páginas; las llamadas K no lo adelantan', async () => {
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 40) }];
      const consent = consentFor(sources, { mode: 'range', ranges: [{ source_id: 11, from: 1, to: 10 }] });
      consent.accepted_estimate = { tokens_with_margin: 10 * 4500 * 1.2 };
      const h = setup(sources, ok(15_000), { consent });
      // The classifier (K) writes its own keys while L reads.
      h.extraction.extractWithUsage.mockImplementation(async (o: Parameters<Extract>[0]) => {
        h.calls.push(o);
        const u = h.run().ai_usage;
        h.run().ai_usage = { ...u, classifier_calls: (u.classifier_calls ?? 0) + 3, classifier_batches: [{ tables: 1, tokens: 99_999 }] };
        return { data: priceListAnswer(o), usage: usage(15_000) };
      });
      await h.reader.read(h.ctx());

      // 3 × 15.000 = 45.000; the 4th (est. 9.000) fits 54.000; the 5th does not.
      expect(h.calls).toHaveLength(4);
      expect(h.run().ai_usage.since_consent).toBe(60_000);
      expect(h.run().ai_usage.classifier_calls).toBe(12);
      expect(h.run().needs_input_reason).toBe('ai_consent');
    });
  });

  describe('corte por tipo (§7.2 regla 1)', () => {
    it('foto de un recibo de un tipo diferido: un lote, tabla deferred, 0 lotes más', async () => {
      const img = await photo(400, 300);
      const receipt = ok(300, () => ({
        document_kind: 'expense_receipt',
        tables: [{ page: 1, headers: ['Concepto', 'Valor'], rows: [['Taxi', '25.000']] }],
      }));
      const h = setup([{ id: 31, format: 'image', pending: [1], body: img }], [receipt]);
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(1);
      const table = h.tables()[0];
      expect(table).toMatchObject({ status: 'deferred', deferred_kind: 'expenses' });
      expect(h.rows(31)).toEqual([]);
      expect(h.source(31).pages_pending).toEqual([]);
    });

    it('PDF de 40 páginas cuyo primer lote es un extracto bancario: 38 páginas excluded sin llamada', async () => {
      const statement = ok(300, () => ({
        document_kind: 'bank_statement',
        tables: [{ page: 1, headers: ['Fecha', 'Descripción', 'Valor'], rows: [['01/12', 'Abono', '1.000']] }],
      }));
      const sources: SourceSeed[] = [{ id: 11, format: 'pdf', pending: pages(1, 40) }];
      const consent = consentFor(sources);
      const h = setup(sources, [statement], { consent });
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(1);
      const excluded = h.batches(11).find((b) => b.status === 'excluded');
      expect(excluded).toMatchObject({ reason: 'deferred', calls: 0 });
      expect(excluded!.pages).toEqual(pages(3, 40));
      expect(h.source(11).pages_pending).toEqual([]);
      expect(h.tables()[0]).toMatchObject({ status: 'deferred', deferred_kind: 'bank_statement' });
    });

    it('un tipo de IMPORT_ARCHIVE_KINDS en el primer lote: tabla unsupported, resto excluded, sin más llamadas', async () => {
      // No document_kind maps to an unsupported kind today (§7.2: the cut is a
      // mechanism for a future kind); the mapping is widened only in this test.
      const mapping = IMPORT_DOCUMENT_KIND_TO_IMPORT_KIND as Record<string, string>;
      mapping.statement = 'quotes';
      try {
        const quote = ok(300, () => ({
          document_kind: 'statement',
          tables: [{ page: 1, headers: ['Ítem', 'Valor'], rows: [['Servicio', '1.000']] }],
        }));
        const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 6) }], [quote, ok(), ok()]);
        await h.reader.read(h.ctx());

        expect(h.calls).toHaveLength(1);
        expect(h.tables()[0]).toMatchObject({ status: 'unsupported', unsupported_kind: 'quotes' });
        expect(h.rows(11)).toEqual([]);
        expect(h.batches(11).find((b) => b.status === 'excluded')!.pages).toEqual(pages(3, 6));
        expect(h.source(11).pages_pending).toEqual([]);
      } finally {
        delete mapping.statement;
      }
    });
  });

  describe('las filas quedan guardadas como se leyeron (u6-23)', () => {
    const kept = (h: ReturnType<typeof setup>, batch: ImportAiBatch) =>
      ((h.s3.putObjectEncrypted.mock.calls.find(([key]) => key === importReadBatchKey({ organization_id: ORG, store_id: STORE }, batch.dedup_id))?.[1] as Buffer) ?? Buffer.from(''))
        .toString('utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));

    it('cada lote deja las suyas con tabla, número, página y encabezados, antes de llegar a Revisar, y el recuento dice las leídas', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 4) }], ok());
      const insert = h.repo.insertChunk.bind(h.repo);
      const keptBefore: number[] = [];
      jest.spyOn(h.repo, 'insertChunk').mockImplementation(async (...args: Parameters<typeof insert>) => {
        keptBefore.push(h.written.filter((k) => k.endsWith('.rows.ndjson')).length);
        return insert(...args);
      });
      await h.reader.read(h.ctx());

      expect(keptBefore).toEqual([1, 1, 2, 2]);
      const [first, second] = h.batches(11);
      expect(kept(h, first)).toEqual([1, 2].map((page) => ({
        table_key: `ai-p${page}`, row_number: 1, page, headers: ['Producto', 'Precio'], cells: [`Producto pág ${page}`, '12.500'],
      })));
      expect(kept(h, second).map((r) => r.page)).toEqual([3, 4]);
      for (const table of h.tables()) expect(table.row_ledger).toEqual({ received: 1, first_row: 1, last_row: 1, discarded: [] });
      expect(h.written.every((k) => k.startsWith(PAGES_PREFIX))).toBe(true);
    });

    it('un texto leído por partes numera seguido y guarda las columnas en el orden de la tabla', async () => {
      const h = setup([{ id: 21, format: 'text', pending: [1], body: Buffer.from(`${'línea de texto\n'.repeat(3000)}`) }], [
        ok(100, () => ({ document_kind: 'list', tables: [{ page: 1, headers: ['Producto', 'Precio'], rows: [['Arroz', '1'], ['Sal', '2']] }] })),
        ok(100, () => ({ document_kind: 'list', tables: [{ page: 1, headers: ['Precio', 'Producto'], rows: [['3', 'Panela']] }] })),
        // The text is cut in as many parts as it needs: the rest of them bring nothing.
        ...Array.from({ length: 10 }, () => ok(100, () => ({ document_kind: 'list', tables: [] }))),
      ]);
      await h.reader.read(h.ctx());
      const all = h.batches(21).flatMap((b) => kept(h, b));
      expect(all.map((r) => [r.row_number, ...r.cells])).toEqual([[1, 'Arroz', '1'], [2, 'Sal', '2'], [3, 'Panela', '3']]);
      expect(h.tables()[0].row_ledger).toMatchObject({ received: 3, last_row: 3 });
    });

    it('S3 falla una vez al guardarlas: se reintenta y la lectura ya pagada no se pide ni se cobra otra vez (u5-34)', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: [1, 2] }], ok());
      const put = h.s3.putObjectEncrypted.getMockImplementation()!;
      let failed = false;
      h.s3.putObjectEncrypted.mockImplementation(async (key: string, body: Buffer) => {
        if (key.endsWith('.rows.ndjson') && !failed) {
          failed = true;
          throw new Error('S3 blinked');
        }
        return put(key, body);
      });
      expect(await h.reader.read(h.ctx())).toEqual({ outcome: 'read' });
      expect(failed).toBe(true);
      expect(h.calls).toHaveLength(1);
      expect(h.batches(11).map((b) => b.status)).toEqual(['saved']);
      expect(h.rows(11)).toHaveLength(2);
      expect(h.run().ai_usage.entries).toHaveLength(1);
    });

    it('si no se pudieron guardar, el lote no se da por leído', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: [1, 2] }], ok());
      const put = h.s3.putObjectEncrypted.getMockImplementation()!;
      h.s3.putObjectEncrypted.mockImplementation(async (key: string, body: Buffer) => {
        if (key.endsWith('.rows.ndjson')) throw new Error('S3 down');
        return put(key, body);
      });
      await expect(h.reader.read(h.ctx())).rejects.toThrow('S3 down');
      expect(h.rows(11)).toEqual([]);
      expect(h.batches(11).map((b) => b.status)).toEqual(['in_flight']);
    });

    it('un documento de un tipo sin módulo no se lee entero: quedan las filas de su único lote, contadas y sin cargarse', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 40) }], [
        ok(300, () => ({
          document_kind: 'bank_statement',
          tables: [
            { page: 1, headers: ['Fecha', 'Valor'], rows: [['01/12', '1.000'], ['02/12', '2.000']] },
            { page: 2, headers: ['Fecha', 'Valor'], rows: [['03/12', '3.000']] },
          ],
        })),
      ]);
      await h.reader.read(h.ctx());
      expect(h.calls).toHaveLength(1);
      expect(kept(h, h.batches(11)[0]).map((r) => [r.table_key, r.row_number, r.cells[1]])).toEqual([
        ['ai-p1', 1, '1.000'], ['ai-p1', 2, '2.000'], ['ai-p2', 1, '3.000'],
      ]);
      expect(h.tables().map((t) => [t.table_key, t.status, t.row_ledger.received])).toEqual([['ai-p1', 'deferred', 2], ['ai-p2', 'deferred', 1]]);
      expect(h.rows(11)).toEqual([]);
    });
  });

  describe('control de lo leído (u4-03)', () => {
    it('guarda qué celdas no vio bien el modelo, no solo la fila', async () => {
      const unsure = (): GenericExtractResult => ({
        document_kind: 'list',
        tables: [{ page: 1, headers: ['Producto', 'Precio'], rows: [['Arroz', '1.000'], ['Sal', '900']], uncertain_cells: [[1, 1], [1, 0]] }],
      });
      const h = setup([{ id: 11, format: 'pdf', pending: [1] }], ok(100, unsure));
      await h.reader.read(h.ctx());
      expect(h.rows(11).sort((a, b) => a.row_number - b.row_number).map((r) => r.raw.uncertain)).toEqual([undefined, [0, 1]]);
    });

    describe('datos del documento repartidos en varias partes', () => {
      const pairs = (o: Record<string, string>, page?: number) => Object.entries(o).map(([key, value]) => ({ key, value, ...(page ? { page } : {}) }));
      const answer = (document_header: GenericExtractResult['document_header'], pagesWithTable: number[]): Extract =>
        ok(100, () => ({
          document_kind: 'invoice',
          document_header,
          tables: pagesWithTable.map((page) => ({ page, headers: ['Producto', 'Valor total'], rows: [[`Línea ${page}`, '1.000']] })),
        }));
      const stored = (h: ReturnType<typeof setup>, key: string) =>
        ((h.tables().find((t) => t.table_key === key)?.document_header ?? []) as { key: string; value: string }[]).map((p) => `${p.key}=${p.value}`);

      it('el total que llega en la segunda mitad de una foto cortada se suma a los datos ya guardados', async () => {
        const img = await photo(100, 1600);
        const cut: Extract = async () => {
          throw new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '' });
        };
        const h = setup([{ id: 31, format: 'image', pending: [1], body: img }], [
          cut,
          answer(pairs({ NIT: '900123456-1', Total: '' }), [1]),
          answer(pairs({ NIT: '900123456-1', Total: '2.000' }), [1]),
        ]);
        await h.reader.read(h.ctx());
        expect(stored(h, 'ai-p1')).toEqual(['NIT=900123456-1', 'Total=2.000']);
      });

      it('una última página solo con totales los deja en la última tabla leída', async () => {
        const h = setup([{ id: 11, format: 'pdf', pending: [1, 2, 3] }], [
          answer(pairs({ 'Factura No.': 'FE-1' }, 1), [1, 2]),
          answer(pairs({ Total: '2.000' }), []),
        ]);
        await h.reader.read(h.ctx());
        expect([stored(h, 'ai-p1'), stored(h, 'ai-p2')]).toEqual([['Factura No.=FE-1'], ['Total=2.000']]);
      });

      it('una portada sin tabla deja sus datos en la primera que sigue', async () => {
        const h = setup([{ id: 11, format: 'pdf', pending: [1, 2, 3] }], [
          answer(pairs({ 'Factura No.': 'FE-1', Total: '1.000' }), []),
          answer([], [3]),
        ]);
        await h.reader.read(h.ctx());
        expect(stored(h, 'ai-p3')).toEqual(['Factura No.=FE-1', 'Total=1.000']);
      });

      it('dos facturas en un mismo lote: cada una guarda sus datos en la tabla de su página', async () => {
        const h = setup([{ id: 11, format: 'pdf', pending: [1, 2] }], [
          answer([...pairs({ 'Factura No.': 'FE-1', Total: '1.000' }, 1), ...pairs({ 'Factura No.': 'FE-2', Total: '1.000' }, 2)], [1, 2]),
        ]);
        await h.reader.read(h.ctx());
        expect([stored(h, 'ai-p1'), stored(h, 'ai-p2')]).toEqual([['Factura No.=FE-1', 'Total=1.000'], ['Factura No.=FE-2', 'Total=1.000']]);
        expect(payloadOf(h.calls[0]).texts[0]).toContain('agrega "page"');
      });
    });

    it('revisa lo leído al terminar y también al detenerse por cuota, con el run todavía en análisis', async () => {
      for (const poolAllowed of [true, false]) {
        const seen: string[] = [];
        const validateDocuments = jest.fn(async () => void seen.push(h.run().status));
        const h = setup([{ id: 11, format: 'pdf', pending: [1, 2] }], ok(), { poolAllowed, validateDocuments });
        await h.reader.read(h.ctx());
        expect(seen).toEqual(['analyzing']);
      }
    });
  });

  describe('pausa por cuota (el pool se lee antes de cada lote)', () => {
    it('pool cerrado: no se pide el lote y el run pasa a needs_input/ai_quota', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: [1, 2] }], ok(), { poolAllowed: false });
      const result = await h.reader.read(h.ctx());
      expect(result).toEqual({ outcome: 'paused' });
      expect(h.calls).toHaveLength(0);
      expect(h.run()).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_quota' });
      expect(h.source(11).pages_pending).toEqual([1, 2]);
    });

    it('AI_POOL_001 en la llamada: lo leído se conserva y el lote se pide al reanudar', async () => {
      const h = setup([{ id: 11, format: 'pdf', pending: pages(1, 4) }], [
        ok(),
        async () => {
          throw new VendixHttpException(ErrorCodes.AI_POOL_001);
        },
      ]);
      await h.reader.read(h.ctx());
      expect(h.run().needs_input_reason).toBe('ai_quota');
      expect(h.batches(11).map((b) => b.status)).toEqual(['saved']);
      expect(h.source(11).pages_pending).toEqual([3, 4]);
    });
  });

  describe('seed de import_document_extract', () => {
    it('rate_limit null: dos tiendas leyendo a la vez no reciben AI_APP_004', async () => {
      expect(IMPORT_DOCUMENT_EXTRACT_APPLICATION.rate_limit).toBeNull();
      const pipeline = jest.fn(() => {
        throw new Error('the global per-app counter must not run');
      });
      const checkRateLimit = (AIEngineService.prototype as unknown as {
        checkRateLimit: (app: unknown) => Promise<void>;
      }).checkRateLimit;
      const engine = { redis: { pipeline } };
      const app = { key: IMPORT_DOCUMENT_EXTRACT_APPLICATION.key, rate_limit: IMPORT_DOCUMENT_EXTRACT_APPLICATION.rate_limit };
      await expect(
        Promise.all([checkRateLimit.call(engine, app), checkRateLimit.call(engine, app)]),
      ).resolves.toEqual([undefined, undefined]);
      expect(pipeline).not.toHaveBeenCalled();
    });

    it('el prompt pide el esquema genérico y copiar los marcadores tal cual', () => {
      const prompt = IMPORT_DOCUMENT_EXTRACT_APPLICATION.system_prompt;
      for (const key of ['"document_kind"', '"document_header"', '"tables"', '"page"', '"uncertain_cells"', '"warnings"']) {
        expect(prompt).toContain(key);
      }
      expect(prompt).toMatch(/\[DOC#1\]/);
      expect(IMPORT_DOCUMENT_EXTRACT_APPLICATION.is_active).toBe(false);
    });

    it('una fila inactiva con el prompt exacto de la F0 pasa al prompt actual; una editada o activa no se toca', async () => {
      const update = jest.fn();
      const client = (row: { is_active: boolean; system_prompt: string }) => ({
        ai_engine_applications: {
          findUnique: jest.fn(async () => ({ config_id: 9, ...row })),
          update,
        },
        ai_engine_configs: { findMany: jest.fn(async () => []) },
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        await linkImportDocumentExtractVisionConfig(
          client({ is_active: false, system_prompt: IMPORT_DOCUMENT_EXTRACT_F0_PROMPT }),
        );
        expect(update).toHaveBeenCalledWith({
          where: { key: 'import_document_extract' },
          data: {
            system_prompt: IMPORT_DOCUMENT_EXTRACT_APPLICATION.system_prompt,
            description: IMPORT_DOCUMENT_EXTRACT_APPLICATION.description,
          },
        });
        expect(IMPORT_DOCUMENT_EXTRACT_F0_PROMPT).toContain('"locator"');

        update.mockClear();
        await linkImportDocumentExtractVisionConfig(
          client({ is_active: false, system_prompt: `${IMPORT_DOCUMENT_EXTRACT_F0_PROMPT}\nRegla propia.` }),
        );
        await linkImportDocumentExtractVisionConfig(
          client({ is_active: true, system_prompt: IMPORT_DOCUMENT_EXTRACT_F0_PROMPT }),
        );
        expect(update).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });

    it('se liga solo a una configuración OpenRouter de visión activa y nunca pisa la elegida', async () => {
      const update = jest.fn();
      const client = (configId: number | null, configs: unknown[]) => ({
        ai_engine_applications: {
          findUnique: jest.fn(async () => ({ config_id: configId })),
          update,
        },
        ai_engine_configs: { findMany: jest.fn(async () => configs) },
      });
      const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        const configs = [
          { id: 3, provider: 'OpenRouter', sdk_type: 'anthropic_compatible', base_url: 'https://openrouter.ai/api/v1', settings: { supports_vision: true } },
          { id: 4, provider: 'MiniMax', sdk_type: 'openai_compatible', base_url: 'https://api.minimax.io/v1', settings: { supports_vision: true } },
          { id: 5, provider: 'OpenRouter', sdk_type: 'openai_compatible', base_url: 'https://openrouter.ai/api/v1', settings: {} },
          { id: 6, provider: 'Gateway', sdk_type: 'openai_compatible', base_url: 'https://openrouter.ai/api/v1', settings: { supports_vision: true } },
        ];
        await expect(linkImportDocumentExtractVisionConfig(client(null, configs))).resolves.toBe(6);
        expect(update).toHaveBeenCalledWith({ where: { key: 'import_document_extract' }, data: { config_id: 6 } });

        update.mockClear();
        await expect(linkImportDocumentExtractVisionConfig(client(9, configs))).resolves.toBeNull();
        // anthropic_compatible drops provider.data_collection: never linked.
        await expect(linkImportDocumentExtractVisionConfig(client(null, configs.slice(0, 3)))).resolves.toBeNull();
        expect(update).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });
  });

  // ─── u4-06 ────────────────────────────────────────────────────────────────

  /** `import_tables.updateMany` with the `run: { is }` predicate Postgres applies. */
  function honourRunState(h: ReturnType<typeof setup>): void {
    const delegate = h.prisma.import_tables as unknown as { updateMany: (a: any) => Promise<{ count: number }> };
    const real = delegate.updateMany.bind(delegate);
    delegate.updateMany = async (args) => {
      const is = args.where?.run?.is;
      if (is && Object.entries(is).some(([k, v]) => h.run()[k] !== v)) return { count: 0 };
      return real(args);
    };
  }

  it('u2-11: importación cancelada y purgada con una lectura en vuelo → document_header y column_map siguen sin datos', async () => {
    const h = setup([{ id: 11, format: 'pdf', pending: [1] }], ok());
    honourRunState(h);
    const delegate = h.prisma.import_tables as unknown as { findFirst: (a: any) => Promise<unknown> };
    const real = delegate.findFirst.bind(delegate);
    delegate.findFirst = async (args) => {
      const row = await real(args);
      if (args.select?.document_header && h.run().status === 'analyzing') {
        // The person cancels and the cleanup purges right before the write.
        h.run().status = 'cancelled';
        for (const t of h.tables()) Object.assign(t, { document_header: null, column_map: [] });
      }
      return row;
    };
    await h.reader.read(h.ctx());

    expect(h.run().status).toBe('cancelled');
    expect(h.tables()).toHaveLength(1);
    expect(h.tables()[0]).toMatchObject({ document_header: null, column_map: [] });
    expect(h.rows(11)).toEqual([]);
  });

  describe('memoria: cada lectura suelta lo suyo (u5-48)', () => {
    /** Limpieza real de memoria: lo que siga vivo después está retenido, no pendiente de recoger. */
    const collect = async () => {
      setFlagsFromString('--expose_gc');
      const gc = runInNewContext('gc') as () => void;
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setImmediate(r));
        gc();
      }
    };
    const bigPdf = () => Buffer.alloc(200_000, '%PDF-1.7 ');

    // `WeakRef` existe en Node, pero no en la `lib` ES2020 del proyecto.
    const Weak = (globalThis as unknown as { WeakRef: new (o: object) => { deref(): object | undefined } }).WeakRef;

    /** Lo que hay en memoria cada vez que el modelo recibe un lote. */
    function watched(sources: SourceSeed[], answer: Extract | Extract[] = ok(), opts: Parameters<typeof setup>[2] = {}) {
      const scripts = Array.isArray(answer) ? [...answer] : null;
      const open = new Set<object>();
      const downloads: Buffer[] = [];
      const seen: { pages: number[]; open: number; original_bytes: number; live_pages: number }[] = [];
      const handed: { deref(): object | undefined }[] = [];
      const h = setup(sources, async (o) => {
        await collect();
        seen.push({
          pages: payloadOf(o).pages,
          open: open.size,
          original_bytes: downloads.reduce((sum, b) => sum + b.byteLength, 0),
          live_pages: handed.filter((ref) => ref.deref()).length,
        });
        return (scripts ? (scripts.shift() ?? ok()) : (answer as Extract))(o);
      }, opts);
      const download = h.s3.downloadFile.getMockImplementation()!;
      h.s3.downloadFile.mockImplementation(async (key) => {
        const copy = Buffer.from(await download(key));
        downloads.push(copy);
        return copy;
      });
      h.documents.openPdf.mockImplementation(async () => {
        const pdf = { page_count: 500, close: jest.fn(async () => void open.delete(pdf)) };
        open.add(pdf);
        return pdf;
      });
      // Without jest.fn: its record of results would keep every page alive.
      const get = PdfPageRangePreparer.prototype.get;
      PdfPageRangePreparer.prototype.get = async function (this: PdfPageRangePreparer, asked) {
        const given = await get.call(this, asked);
        for (const page of given) handed.push(new Weak(page));
        return given;
      };
      const { preparePhotoPage } = preparerModule;
      preparerModule.preparePhotoPage = async (...args) => {
        const given = await preparePhotoPage(...args);
        handed.push(new Weak(given));
        return given;
      };
      restore = () => {
        PdfPageRangePreparer.prototype.get = get;
        preparerModule.preparePhotoPage = preparePhotoPage;
      };
      return { h, open, downloads, seen, handed };
    }
    let restore = () => undefined as void;
    afterEach(() => restore());

    it('un PDF de varias tandas da las mismas filas, páginas, imágenes y llamadas, con una sola descarga', async () => {
      const { h } = watched([{ id: 11, format: 'pdf', pending: pages(1, 24), body: bigPdf() }]);
      expect(await h.reader.read(h.ctx())).toEqual({ outcome: 'read' });

      expect(h.s3.downloadFile).toHaveBeenCalledTimes(1);
      expect(h.documents.openPdf).toHaveBeenCalledTimes(1);
      expect(h.documents.prepareForAi.mock.calls.map(([, o]) => o.pageRange)).toEqual([
        { from: 1, to: 10 },
        { from: 11, to: 20 },
        { from: 21, to: 24 },
      ]);
      expect(h.calls).toHaveLength(12);
      const images = h.calls.map((o) =>
        (o.messages[0].content as { type: string; image_url?: { url: string; detail: string } }[])
          .filter((part) => part.type === 'image_url')
          .map((part) => part.image_url),
      );
      expect(images).toEqual(
        Array.from({ length: 12 }, (_, i) =>
          [2 * i + 1, 2 * i + 2].map((n) => ({
            url: `data:image/jpeg;base64,${Buffer.from(`jpeg-${n}`).toString('base64')}`,
            detail: 'high',
          })),
        ),
      );
      expect(h.rows(11).map((r) => r.raw.cells[0])).toEqual(pages(1, 24).map((n) => `Producto pág ${n}`));
      expect(h.source(11)).toMatchObject({ pages_done: 24, pages_pending: [] });
      expect(h.written.filter((key) => key.endsWith('.jpg'))).toHaveLength(24);
    });

    it('el original se suelta al abrir el PDF, y el PDF al dibujar la última página', async () => {
      const { h, open, seen } = watched([{ id: 11, format: 'pdf', pending: pages(1, 24), body: bigPdf() }]);
      await h.reader.read(h.ctx());

      expect(seen.map((x) => x.original_bytes)).toEqual(Array(12).fill(0));
      // Lotes 1 a 10: quedan páginas por dibujar. Lotes 11 y 12: ya no hace falta el archivo.
      expect(seen.map((x) => x.open)).toEqual([...Array(10).fill(1), 0, 0]);
      expect(open.size).toBe(0);
    });

    it('las páginas vivas no crecen con las tandas ni con los archivos (contadas tras limpiar la memoria)', async () => {
      const { h, seen, handed } = watched([
        { id: 11, format: 'pdf', pending: pages(1, 30), body: bigPdf() },
        { id: 12, format: 'pdf', pending: pages(1, 10), body: bigPdf() },
        { id: 13, format: 'pdf', pending: pages(1, 10), body: bigPdf() },
      ]);
      await h.reader.read(h.ctx());

      expect(handed).toHaveLength(50);
      const live = seen.map((x) => x.live_pages);
      // Lo entregado del rango en curso: 2, 4, … 10, y vuelve a empezar en cada rango y en cada archivo.
      expect(live).toEqual(Array.from({ length: 25 }, (_, i) => 2 * (i % 5) + 2));
      expect(Math.max(...seen.map((x) => x.open))).toBe(1);
      await collect();
      expect(handed.filter((ref) => ref.deref())).toHaveLength(0);
    }, 30_000);

    it('las fotos ya leídas no se guardan hasta el final del trabajo', async () => {
      const body = await photo(400, 300);
      const { h, seen } = watched(pages(21, 24).map((id) => ({ id, format: 'image' as const, pending: [1], body })));
      await h.reader.read(h.ctx());
      expect(seen.map((x) => x.live_pages)).toEqual([1, 1, 1, 1]);
    });

    it('un lote que cruza dos rangos y llega cortado se parte sin volver a dibujar ni a descargar', async () => {
      const cut = () => {
        const error = new AiExtractionError('truncated', 'cortada', { success: true, content: '' });
        error.usage = usage(80);
        return error;
      };
      const { h } = watched([{ id: 11, format: 'pdf', pending: [3, 7], body: bigPdf() }], [
        async () => { throw cut(); },
        ok(),
        ok(),
      ]);
      await h.reader.read(h.ctx());

      expect(h.calls.map((o) => payloadOf(o).pages)).toEqual([[3, 7], [3], [7]]);
      expect(h.calls.map((o) => payloadOf(o).images)).toEqual([2, 1, 1]);
      expect(h.documents.prepareForAi).toHaveBeenCalledTimes(2);
      expect(h.s3.downloadFile).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['una tanda que falla', async () => { throw new TypeError('inesperado'); }],
      ['una pausa por cuota', async () => { throw Object.assign(new Error('AI_POOL_001'), { errorCode: 'AI_POOL_001' }); }],
    ] as [string, Extract][])('%s también suelta el archivo, el PDF y sus páginas', async (_name, fail) => {
      const { h, open, downloads, handed } = watched([{ id: 11, format: 'pdf', pending: pages(1, 24), body: bigPdf() }], [ok(), fail]);
      await h.reader.read(h.ctx()).catch(() => undefined);

      expect(h.calls).toHaveLength(2);
      expect(downloads.map((b) => b.byteLength)).toEqual([0]);
      expect(open.size).toBe(0);
      await collect();
      expect(handed.filter((ref) => ref.deref())).toHaveLength(0);
    });

    it('al cancelar a mitad de la lectura se suelta todo', async () => {
      const { h, open, downloads, handed } = watched([{ id: 11, format: 'pdf', pending: pages(1, 24), body: bigPdf() }]);
      await h.reader.read({ ...h.ctx(), isCancelled: async () => h.calls.length >= 2 });

      expect(h.calls).toHaveLength(2);
      expect(downloads.map((b) => b.byteLength)).toEqual([0]);
      expect(open.size).toBe(0);
      await collect();
      expect(handed.filter((ref) => ref.deref())).toHaveLength(0);
    });

    it('un PDF que no abre también suelta el original', async () => {
      const { h, downloads } = watched([{ id: 11, format: 'pdf', pending: [1, 2], body: bigPdf() }]);
      h.documents.openPdf.mockRejectedValueOnce(new Error('roto'));
      await h.reader.read(h.ctx());

      expect(h.calls).toHaveLength(0);
      expect(downloads.map((b) => b.byteLength)).toEqual([0]);
    });

    it('al volver a leer páginas de dos archivos, el primero ya está suelto cuando empieza el segundo (u5-43)', async () => {
      const accepted_at = '2026-12-20T09:00:00.000Z';
      const asked = (id: number): SourceSeed => ({
        id,
        format: 'pdf',
        pending: [],
        body: bigPdf(),
        ai_batches: [{ pages: [1], mode: 'reread', estimate: 4_500, tokens_in: 0, tokens_out: 0, calls: 0, dedup_id: `import:${PUBLIC_ID}:s${id}:1:2`, status: 'in_flight', accepted_by: 5, accepted_at }],
      });
      const { h, open, seen, handed } = watched([asked(11), asked(12)]);
      for (const id of [11, 12]) h.source(id).pages_total = 6;
      honourRunState(h);
      expect(await h.reader.read({ ...h.ctx(), consent: null, reread: { accepted_at } })).toEqual({ outcome: 'read' });

      expect(h.calls).toHaveLength(2);
      // Solo la página del archivo que se está leyendo.
      expect(seen.map((x) => x.live_pages)).toEqual([1, 1]);
      expect(seen.map((x) => x.original_bytes)).toEqual([0, 0]);
      expect(open.size).toBe(0);
      expect(handed).toHaveLength(2);
      expect([11, 12].map((id) => h.batches(id).map((b) => b.status))).toEqual([['saved'], ['saved']]);
    });

    it('con el proveedor caído, los PDF se sueltan antes de clasificar y quedan fallidas las mismas páginas (u5-43)', async () => {
      const at: { open: number; live_pages: number }[] = [];
      const classify = jest.fn(async () => {
        await collect();
        at.push({ open: w.open.size, live_pages: w.handed.filter((ref) => ref.deref()).length });
      });
      const w = watched(
        [11, 12].map((id) => ({ id, format: 'pdf' as const, pending: pages(1, 24), body: bigPdf() })),
        [ok(), async () => { throw timeout(); }, async () => { throw timeout(); }],
        { classify },
      );
      await w.h.reader.read(w.h.ctx());

      expect(w.h.calls).toHaveLength(3);
      // Se cayó con el primero abierto: le quedaban páginas por dibujar.
      expect(w.seen.map((x) => x.open)).toEqual([1, 1, 1]);
      expect(at).toEqual([{ open: 0, live_pages: 0 }]);
      const failedPages = (id: number) => w.h.source(id).pages_failed_ai.map((p: { page: number; code: string }) => [p.page, p.code]);
      expect(failedPages(11)).toEqual(pages(3, 24).map((n) => [n, 'provider_error']));
      expect(failedPages(12)).toEqual(pages(1, 24).map((n) => [n, 'provider_error']));
    });

    it('un PDF real se dibuja igual después de vaciar el original (u5-43)', async () => {
      const { original_bytes, opened, jpeg } = drawAfterRelease();
      expect(original_bytes).toBe(0);
      expect(opened).toBe(1);
      const { width, height } = await sharp(jpeg).metadata();
      expect(Math.min(width ?? 0, height ?? 0)).toBeGreaterThan(300);
      // Se dibujó lo que trae la hoja, no una en blanco.
      const { channels } = await sharp(jpeg).stats();
      expect([channels[0].min < 60, channels[0].max > 200]).toEqual([true, true]);
    }, 90_000);

    it('un archivo pequeño comparte memoria con otros en Node: no se toca', () => {
      const neighbor = Buffer.from('vecino');
      const small = Buffer.from('%PDF-1.7');
      releaseDownload(small);
      expect(small.toString()).toBe('%PDF-1.7');
      expect(neighbor.toString()).toBe('vecino');
    });
  });

  describe('volver a leer páginas (u4-06, §7.6)', () => {
    const AT = '2026-12-20T09:00:00.000Z';
    const batch = (pagesOf: number[], over: Partial<ImportAiBatch> = {}): ImportAiBatch => ({
      pages: pagesOf,
      mode: 'reread',
      estimate: 4_500 * pagesOf.length,
      tokens_in: 0,
      tokens_out: 0,
      calls: 0,
      dedup_id: `import:${PUBLIC_ID}:s11:${pagesOf[0]}:2`,
      status: 'in_flight',
      accepted_by: 5,
      accepted_at: AT,
      ...over,
    });
    const saved = (pagesOf: number[]) => batch(pagesOf, { mode: 'image', status: 'saved', tokens_in: 90, tokens_out: 60, calls: 1, accepted_at: '2026-12-14T10:00:00.000Z' });

    function rereading(batches: ImportAiBatch[], script: Extract | Extract[], opts: Parameters<typeof setup>[2] = {}) {
      const h = setup([{ id: 11, format: 'pdf', pending: [], ai_batches: batches }], script, opts);
      Object.assign(h.source(11), { pages_total: 6 });
      honourRunState(h);
      const table = (key: string, page: number, cells: string[][], over: Record<string, unknown> = {}) => {
        const t = h.db.insert('import_tables', {
          run_id: RUN_ID,
          store_id: STORE,
          organization_id: ORG,
          source_id: 11,
          table_key: key,
          layout: 'raw',
          status: 'rereading',
          target_key: 'products',
          movement: 'create',
          row_count: cells.length,
          column_map: [
            { column_index: 0, header: 'Producto', field: 'name', decided_by: 'user' },
            { column_index: 1, header: 'Precio', field: 'base_price', decided_by: 'rules' },
          ],
          ...over,
        });
        cells.forEach((c, i) =>
          h.db.insert('import_staging_rows', {
            run_id: RUN_ID,
            store_id: STORE,
            organization_id: ORG,
            table_id: t.id,
            row_number: i + 1,
            row_ref: `11:p${page}:f${i + 1}`,
            raw: { cells: c },
          }),
        );
        return t;
      };
      const read = () => h.reader.read({ ...h.ctx(), consent: null, reread: { accepted_at: AT } });
      return { h, table, read };
    }
    const live = (h: ReturnType<typeof setup>) => h.tables().filter((t) => t.status !== 'skipped');

    it('retry de la página 3 de la tabla con 3–4 failed_ai: la lee, sale de las fallidas y suma al gasto, no a since_consent', async () => {
      const { h, read } = rereading([saved([1, 2]), batch([3, 4], { mode: 'image', status: 'failed', reason: 'provider_error', accepted_at: 'x' }), batch([3])], ok(200));
      h.source(11).pages_failed_ai = [{ page: 3, code: 'provider_error' }, { page: 4, code: 'provider_error' }];
      h.run().ai_usage = { total: 150, llm_tokens: 150, since_consent: 150, entries: [] };

      expect(await read()).toEqual({ outcome: 'read' });
      expect(h.calls.map((c) => c.variables?.page_range)).toEqual(['3']);
      expect(h.source(11).pages_failed_ai).toEqual([{ page: 4, code: 'provider_error' }]);
      expect(tableRows(h, 'ai-p3').map((r) => r.raw.cells[0])).toEqual(['Producto pág 3']);
      expect(h.run().ai_usage).toMatchObject({ total: 350, llm_tokens: 350, since_consent: 150 });
      expect(h.run().ai_consent).toBeNull();
      expect(h.batches(11).at(-1)).toMatchObject({ mode: 'reread', status: 'saved', pages: [3], calls: 1 });
      expect(h.revalidateTable).toHaveBeenCalledTimes(1);
    });

    /** As the native reader leaves a table without a header row, with the columns the person assigned. */
    const unnamed = (...fields: (string | null)[]) =>
      rawColumnHeaders(fields.length).map((header, i) => ({ column_index: i, header, field: fields[i], decided_by: fields[i] ? 'user' : 'rule' }));
    const byPerson = (key: string) => ({ target: { key, decided_by: 'user' }, movement: { kind: 'create', decided_by: 'user' } });

    it('«Mejorar con IA» sobre una página raw: reemplaza solo sus filas, conserva el destino y la tabla pasa a origen L', async () => {
      const { h, table, read } = rereading([batch([2])], ok(), { productFields: PRODUCT_FIELDS });
      const other = table('p1', 1, [['Arroz', '1.000']], { status: 'pending' });
      const old = table('p2', 2, [['Azu car', '2.0'], ['00', '']], { column_map: unnamed(null, null), decided_by: byPerson('products') });
      const [column, target] = ['column', 'target'].map((kind) =>
        h.db.insert('import_decisions', { run_id: RUN_ID, store_id: STORE, organization_id: ORG, table_id: old.id, kind }),
      );
      await read();

      const now = h.tables().find((t) => t.table_key === 'ai-p2')!;
      expect(now).toMatchObject({ status: 'pending', target_key: 'products', movement: 'create', layout: 'grid' });
      expect(now.column_map.map((c: { field: string }) => c.field)).toEqual(['name', 'base_price']);
      expect(tableRows(h, 'ai-p2').map((r) => r.raw.cells)).toEqual([['Producto pág 2', '12.500']]);
      expect(old).toMatchObject({ status: 'skipped', row_count: 0, decided_by: { replaced_by: String(now.id) } });
      expect(tableRows(h, 'p2')).toEqual([]);
      expect(h.db.rows('import_staging_rows', { table_id: other.id }).map((r) => r.raw.cells[0])).toEqual(['Arroz']);
      expect(column.status).toBe('obsolete');
      expect(target).toMatchObject({ status: 'open', table_id: now.id });
    });

    it.each(['raw', 'grid'])('tabla %s sin encabezado: conserva el módulo, pero no asigna las columnas por su posición', async (layout) => {
      // The AI brings the columns in another order, and one more.
      const { h, table, read } = rereading([batch([2])], ok(150, () => ({
        document_kind: 'list',
        tables: [{ page: 2, headers: ['Ref. interna', 'Precio', 'Producto'], rows: [['A-1', '2.000', 'Azúcar']] }],
      })), { productFields: PRODUCT_FIELDS });
      const old = table('p2', 2, [['Azúcar', '2.000']], {
        layout,
        movement: 'update',
        column_map: unnamed('name', 'base_price'),
        decided_by: byPerson('products'),
      });
      const column = h.db.insert('import_decisions', {
        run_id: RUN_ID, store_id: STORE, organization_id: ORG, table_id: old.id, kind: 'column', suggested: { value: null, column: '0' },
      });
      await read();

      const now = h.tables().find((t) => t.table_key === 'ai-p2')!;
      expect(now).toMatchObject({ status: 'pending', target_key: 'products', movement: 'update', decided_by: { target: { decided_by: 'user' } } });
      expect(now.column_map.map((c: { field: string | null }) => c.field)).toEqual([null, 'base_price', 'name']);
      expect(now.column_map.map((c: { decided_by: string }) => c.decided_by)).not.toContain('user');
      expect(column.status).toBe('obsolete');
      expect(h.db.rows('import_decisions', { table_id: now.id, kind: 'target', status: 'open' })).toEqual([]);
    });

    it('la tabla vieja aún no tenía módulo y su tarjeta sigue abierta → una sola «¿A qué módulo va?»', async () => {
      const { h, table, read } = rereading([batch([2])], ok());
      const old = table('p2', 2, [['Arroz', '1.000']], { target_key: null, movement: null, column_map: unnamed(null, null) });
      const card = h.db.insert('import_decisions', {
        run_id: RUN_ID, store_id: STORE, organization_id: ORG, table_id: old.id, kind: 'target', status: 'open', suggested: { value: 'products' },
      });
      await read();

      const now = h.tables().find((t) => t.table_key === 'ai-p2')!;
      expect(now.target_key ?? null).toBeNull();
      const open = h.db.rows('import_decisions', { kind: 'target', status: 'open' });
      // The one that was there, with its suggestion.
      expect(open.map((d) => [d.id, d.table_id, d.suggested])).toEqual([[card.id, now.id, { value: 'products' }]]);
    });

    it('un archivo que había fallado entero deja de verse fallido al releerlo bien, y sigue fallido si no se pudo', async () => {
      for (const [script, left] of [[ok(), 0], [async () => { throw timeout(); }, 1]] as [Extract, number][]) {
        const { h, read } = rereading([batch([1])], script);
        h.source(11).pages_pending = [1];
        h.run().error_detail = { sources: [{ source_id: 11, code: 'ai_config_error', message: 'x' }, { source_id: 99, code: 'ai_config_error', message: 'y' }] };
        await read();
        const sources = h.run().error_detail.sources as { source_id: number }[];
        expect(sources.filter((s) => s.source_id === 11)).toHaveLength(left);
        expect(sources.filter((s) => s.source_id === 99)).toHaveLength(1);
        expect(previewOf(h).source(11).status === 'failed').toBe(left === 1);
      }
    });

    it('una página que al releerla sale cortada y sin nada que rescatar lo dice con su propio motivo (u5-03)', async () => {
      const { h, read } = rereading([batch([2])], async () => {
        throw new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: '' });
      });
      await read();
      expect(rereadFailedPages({ pages_failed_ai: h.source(11).pages_failed_ai, ai_batches: h.source(11).ai_batches })).toEqual([{ page: 2, code: 'truncated' }]);
    });

    it('«Mejorar con IA» sobre una página con filas y la respuesta cortada en la segunda: conserva las filas y dice que se cortó (u5-03)', async () => {
      const cut = '{"document_kind":"list","tables":[{"page":2,"headers":["Producto","Precio"],"rows":[["Azúcar","2.000"],["Pan';
      const { h, table, read } = rereading([batch([2])], async () => {
        throw new AiExtractionError('truncated', 'cut', { success: true, finish_reason: 'length', content: cut });
      });
      const old = table('p2', 2, [['Arroz', '1.000'], ['Sal', '900']]);
      await read();
      expect(rereadFailedPages({ pages_failed_ai: h.source(11).pages_failed_ai, ai_batches: h.source(11).ai_batches })).toEqual([{ page: 2, code: 'truncated' }]);
      expect(live(h).map((t) => t.id)).toEqual([old.id]);
      expect(tableRows(h, 'p2').map((r) => r.raw.cells[0])).toEqual(['Arroz', 'Sal']);
    });

    it('dos tablas viejas sin encabezado en la página → no hereda y pregunta a dónde va', async () => {
      const { h, table, read } = rereading([batch([2])], ok());
      for (const key of ['p2t1', 'p2t2']) table(key, 2, [['Arroz', '1.000']], { layout: 'grid', column_map: unnamed('name', null) });
      await read();
      const now = h.tables().find((t) => t.table_key === 'ai-p2')!;
      expect(now.target_key ?? null).toBeNull();
      expect(h.db.rows('import_decisions', { table_id: now.id, kind: 'target', status: 'open' })).toHaveLength(1);
    });

    it('la tabla que no se releyó vuelve al estado que tenía, no siempre a «pendiente»', async () => {
      const { h, table, read } = rereading([batch([1]), batch([2])], async () => { throw timeout(); });
      const [waiting, plain] = [table('p1', 1, [['Arroz', '1.000']]), table('p2', 2, [['Sal', '2.000']])];
      h.run().ai_usage = {
        reread: { accepted_at: AT, revision: h.run().revision, pause_seq: h.run().ai_pause_seq ?? 0, tables: { [String(waiting.id)]: 'pending_ai', [String(plain.id)]: 'pending' } },
      };
      await read();
      expect([waiting.status, plain.status]).toEqual(['pending_ai', 'pending']);
    });

    it('un tipo sin módulo con dos tablas: antes de escribirlas quedan anotadas las dos, para que el rescate las encuentre (u6-23)', async () => {
      const { h, read } = rereading(
        [batch([1, 2])],
        ok(150, () => ({
          document_kind: 'bank_statement',
          tables: [1, 2].map((page) => ({ page, headers: ['Fecha', 'Valor'], rows: [['01/12', '1.000']] })),
        })),
      );
      const noted: string[][] = [];
      const ensure = h.repo.ensureTable.bind(h.repo);
      jest.spyOn(h.repo, 'ensureTable').mockImplementation((...args: Parameters<typeof ensure>) => {
        noted.push(h.batches(11).flatMap((b) => ((b as { staged_from?: { table_key: string }[] }).staged_from ?? []).map((s) => s.table_key)));
        return ensure(...args);
      });
      await read();
      expect(noted).toEqual([['ai-p1', 'ai-p2'], ['ai-p1', 'ai-p2']]);
      expect(h.tables().map((t) => [t.table_key, t.status])).toEqual([['ai-p1', 'deferred'], ['ai-p2', 'deferred']]);
    });

    it('tabla de varias páginas: solo pierde las filas de la página releída y se valida otra vez', async () => {
      const { h, table, read } = rereading([batch([2])], ok());
      const shared = table('p1', 1, [['Arroz', '1.000']], { row_ledger: { received: 2, first_row: 1, last_row: 2, discarded: [] } });
      h.db.insert('import_staging_rows', { run_id: RUN_ID, store_id: STORE, organization_id: ORG, table_id: shared.id, row_number: 2, row_ref: '11:p2:f1', raw: { cells: ['x', 'y'] } });
      await read();

      expect(h.db.rows('import_staging_rows', { table_id: shared.id }).map((r) => r.row_ref)).toEqual(['11:p1:f1']);
      expect(shared.status).toBe('pending');
      // The row that left is counted in the new table, only there.
      expect(shared.row_ledger).toEqual({ received: 1, first_row: 1, last_row: 2, discarded: [], other_part: [{ from: 2, to: 2 }] });
      expect(h.revalidateTable.mock.calls.map((c: unknown[]) => String(c[1]))).toEqual(
        expect.arrayContaining([String(shared.id), String(h.tables().find((t) => t.table_key === 'ai-p2')!.id)]),
      );
    });

    it.each([
      ['el proveedor falla', async () => { throw timeout(); }, 'provider_error'],
      ['la respuesta viene sin filas', ok(150, () => ({ document_kind: 'list', tables: [] })), 'invalid_output'],
    ] as [string, Extract, string][])('si %s la página conserva sus filas y el run vuelve a revisión', async (_name, script, reason) => {
      const { h, table, read } = rereading([batch([2])], script);
      const old = table('ai-p2', 2, [['Arroz', '1.000']]);

      expect(await read()).toEqual({ outcome: 'read' });
      expect(old.status).toBe('pending');
      expect(tableRows(h, 'ai-p2')).toHaveLength(1);
      expect(h.source(11).pages_failed_ai).toEqual([]);
      expect(h.batches(11).at(-1)).toMatchObject({ status: 'failed' });
      expect(rereadFailedPages({ pages_failed_ai: h.source(11).pages_failed_ai, ai_batches: h.source(11).ai_batches })).toEqual([{ page: 2, code: reason }]);
      expect(h.run().error_detail).toBeNull();
    });

    it('sin saldo a mitad de camino: no pausa ni falla el run, y el lote sin pedir queda como no leído, sin gasto', async () => {
      const { h, table, read } = rereading([batch([1, 2]), batch([3])], ok());
      const third = table('p3', 3, [['Arroz', '1.000']]);
      h.pool.check.mockResolvedValueOnce({ allowed: true } as never).mockResolvedValue({ allowed: false } as never);

      expect(await read()).toEqual({ outcome: 'read' });
      expect(h.calls).toHaveLength(1);
      expect(h.batches(11).map((b) => [b.pages, b.status])).toEqual([[[1, 2], 'saved'], [[3], 'failed']]);
      expect(h.batches(11)[1]).toMatchObject({ calls: 0, tokens_in: 0, reason: 'skipped' });
      expect(rereadFailedPages({ pages_failed_ai: h.source(11).pages_failed_ai, ai_batches: h.source(11).ai_batches })).toEqual([{ page: 3, code: 'skipped' }]);
      expect(third.status).toBe('pending');
      expect(h.run().status).toBe('analyzing');
    });

    it('tope = mini-estimado × 1,2: el lote que lo pasa no se pide', async () => {
      const { h, read } = rereading([batch([1, 2], { estimate: 100 }), batch([3], { estimate: 100 })], ok(230));
      await read();
      expect(h.calls).toHaveLength(1);
    });

    it('al releer una página ya leída con IA queda una sola tabla viva de esa página', async () => {
      const { h, table, read } = rereading([saved([1, 2]), batch([2])], ok());
      table('ai-p2', 2, [['Viejo', '1']]);
      await read();
      expect(live(h).map((t) => t.table_key)).toEqual(['ai-p2-t2']);
      expect(h.rows(11).map((r) => r.raw.cells[0])).toEqual(['Producto pág 2']);
    });

    it('cancelada durante la llamada: no toca las filas que había', async () => {
      const { h, table, read } = rereading([batch([2])], async (o) => {
        h2.run().status = 'cancelled';
        return ok()(o);
      });
      const h2 = h;
      table('p2', 2, [['Arroz', '1.000']]);
      expect(await read()).toEqual({ outcome: 'read' });
      expect(h.tables().map((t) => t.table_key)).toEqual(['p2']);
      expect(tableRows(h, 'p2')).toHaveLength(1);
    });

    describe('una página con varias tablas: se emparejan por sus columnas, no por su posición', () => {
      const PRODUCTS = ['Producto', 'Precio'];
      const STOCK = ['Bodega', 'Existencias'];
      const mapOf = (headers: string[]) => headers.map((header, i) => ({ column_index: i, header, field: null, decided_by: 'rules' }));
      const answer = (...headers: string[][]) =>
        ok(150, () => ({ document_kind: 'list', tables: headers.map((h, i) => ({ page: 1, headers: h, rows: [[`fila ${i}`, '1']] })) }));
      const card = (h: ReturnType<typeof setup>, table: { id: unknown }, kind: string, over: Record<string, unknown> = {}) =>
        h.db.insert('import_decisions', { run_id: RUN_ID, store_id: STORE, organization_id: ORG, table_id: table.id, kind, ...over });
      const byHeader = (h: ReturnType<typeof setup>, header: string) =>
        h.tables().find((t) => t.table_key.startsWith('ai-') && t.column_map[0]?.header === header)!;
      const targetCards = (h: ReturnType<typeof setup>, table: { id: unknown }) =>
        h.db.rows('import_decisions', { table_id: table.id, kind: 'target' }).filter((d) => d.status !== 'obsolete');

      it('[«No importar», Productos] → una sola tabla nueva de productos queda viva y con su destino', async () => {
        const { h, table, read } = rereading([batch([1])], answer(PRODUCTS));
        const out = table('p1t1', 1, [['Norte', '3']], { status: 'skipped', target_key: 'inventory_adjustments', column_map: mapOf(STOCK) });
        const products = table('p1t2', 1, [['Arroz', '1.000']]);
        const outCard = card(h, out, 'movement');
        const productsCard = card(h, products, 'movement');
        await read();

        const now = byHeader(h, 'Producto');
        expect(live(h)).toEqual([now]);
        expect(now).toMatchObject({ status: 'pending', target_key: 'products', movement: 'create' });
        expect(products.decided_by).toMatchObject({ replaced_by: String(now.id) });
        expect(out.decided_by).toMatchObject({ replaced_by: 'none' });
        expect(productsCard).toMatchObject({ status: 'open', table_id: now.id });
        expect(outCard.status).toBe('obsolete');
        expect(targetCards(h, now)).toEqual([]);
      });

      it('las dos tablas en otro orden → cada una conserva su destino y sus tarjetas', async () => {
        const { h, table, read } = rereading([batch([1])], answer(STOCK, PRODUCTS));
        const products = table('p1t1', 1, [['Arroz', '1.000']]);
        const stock = table('p1t2', 1, [['Norte', '3']], { target_key: 'inventory_adjustments', movement: 'initial_stock', column_map: mapOf(STOCK) });
        const cards = [card(h, products, 'movement'), card(h, stock, 'movement')];
        await read();

        const [newProducts, newStock] = [byHeader(h, 'Producto'), byHeader(h, 'Bodega')];
        expect(newProducts).toMatchObject({ target_key: 'products', movement: 'create' });
        expect(newStock).toMatchObject({ target_key: 'inventory_adjustments', movement: 'initial_stock' });
        expect(cards.map((c) => c.table_id)).toEqual([newProducts.id, newStock.id]);
      });

      it('una sola tabla marcada «No importar» sigue fuera si sus columnas coinciden', async () => {
        const { h, table, read } = rereading([batch([1])], answer(['PRECIO', 'producto']));
        table('p1', 1, [['Arroz', '1.000']], { status: 'skipped' });
        await read();
        expect(live(h)).toEqual([]);
        expect(byHeader(h, 'PRECIO').status).toBe('skipped');
      });

      it('sin coincidencia clara no hereda nada: la tabla queda viva y se pregunta a dónde va', async () => {
        const { h, table, read } = rereading([batch([1])], answer(['Cliente', 'Teléfono']));
        table('p1', 1, [['Arroz', '1.000']], { status: 'skipped', is_payroll: true });
        await read();

        const now = byHeader(h, 'Cliente');
        expect(now).toMatchObject({ status: 'pending', is_payroll: true });
        expect(now.target_key ?? null).toBeNull();
        const [asked, ...more] = targetCards(h, now);
        expect(more).toEqual([]);
        expect(asked).toMatchObject({ status: 'open', impact: 'high' });
        expect(asked.options.map((o: { value: string }) => o.value)).toEqual(['products', 'skip']);
      });

      it('la tarjeta abierta de una columna la sigue a su nueva posición; la respondida ya está en el mapeo', async () => {
        const { h, table, read } = rereading([batch([1])], answer(['Precio', 'Producto']));
        const old = table('p1', 1, [['Arroz', '1.000']]);
        const open = card(h, old, 'column_movement', { suggested: { value: null, column: '1' }, impact: 'high' });
        const byIndex = card(h, old, 'column', { suggested: { value: null, column_index: 0 } });
        const answered = card(h, old, 'column', { suggested: { value: 'base_price', column: '1' }, status: 'resolved' });
        await read();

        const now = byHeader(h, 'Precio');
        expect(open).toMatchObject({ status: 'open', table_id: now.id, suggested: { column: '0' } });
        expect(byIndex).toMatchObject({ status: 'open', table_id: now.id, suggested: { column_index: 1 } });
        expect(answered.status).toBe('obsolete');
        expect(now.column_map.map((c: { field: string }) => c.field)).toEqual(['base_price', 'name']);
      });

      it.each([
        ['iguales con destinos distintos', [['a', 'b'], ['a', 'b']], ['x', 'y'], [['b', 'a']], [null]],
        ['iguales con el mismo destino', [['a', 'b'], ['a', 'b']], ['x', 'x'], [['a', 'b'], ['a', 'b']], [0, 1]],
        ['una columna más', [['a', 'b']], ['x'], [['a', 'b', 'c']], [0]],
        ['comparten solo una columna', [['a', 'b', 'c']], ['x'], [['a', 'd', 'e']], [null]],
        ['dos nuevas para una vieja', [['a', 'b']], ['x'], [['a', 'b'], ['b', 'a']], [null, null]],
        ['sin encabezados', [['', '']], ['x'], [['', '']], [null]],
        ['una sin nombres y una nueva', [['Columna 1', 'Columna 2']], ['x'], [['a', 'b', 'c']], [0]],
        ['una sin nombres y dos nuevas', [['Columna 1', 'Columna 2']], ['x'], [['a', 'b'], ['c', 'd']], [null, null]],
        ['dos sin nombres con el mismo destino', [['Columna 1'], ['Columna 1', 'Columna 2']], ['x', 'x'], [['a', 'b']], [null]],
        ['solo una columna con nombre', [['Columna 1', 'Precio']], ['x'], [['a', 'b']], [null]],
      ] as [string, string[][], string[], string[][], (number | null)[]][])('%s', (_name, old, choices, fresh, expected) => {
        const before = old.map((headers, i) => ({ headers, ignored: false, choice: choices[i] }));
        expect(matchRereadTables(before, fresh)).toEqual(expected);
      });

      it('una tabla que no carga solo se hereda con sus mismas columnas', () => {
        const old = [{ headers: ['a', 'b'], ignored: true, choice: 'skipped' }];
        expect(matchRereadTables(old, [['a', 'b', 'c']])).toEqual([null]);
        expect(matchRereadTables(old, [['B', 'Á']])).toEqual([0]);
        expect(matchRereadTables([{ headers: ['Columna 1'], ignored: true, choice: 'skipped' }], [['a']])).toEqual([null]);
      });
    });

    it('conserva lo que la persona escribió en los datos del documento', async () => {
      const { h, table, read } = rereading([batch([2])], ok());
      table('p2', 2, [['Arroz', '1.000']], {
        document_header: { detected: [], assigned: { date: { value: '2026-12-01' }, total: { header_key: 'Ya no está' } } },
      });
      await read();
      expect(h.tables().find((t) => t.table_key === 'ai-p2')!.document_header).toMatchObject({
        detected: [{ key: 'NIT', value: '900123456-1' }],
        assigned: { date: { value: '2026-12-01' } },
      });
    });

    describe('un fallo al cerrar nunca termina el run en failed', () => {
      it('la tabla que no se pudo validar vuelve a preguntar su destino; las demás se validan', async () => {
        const { h, table, read } = rereading([batch([1, 2])], ok());
        table('p1', 1, [['Arroz', '1.000']]);
        table('p2', 2, [['Sal', '2.000']]);
        h.revalidateTable.mockImplementation((async (_run: unknown, id: bigint) => {
          if (String(id) === String(h.tables().find((t) => t.table_key === 'ai-p1')!.id)) throw new Error('validator down');
        }) as never);

        expect(await read()).toEqual({ outcome: 'read' });
        const [one, two] = ['ai-p1', 'ai-p2'].map((key) => h.tables().find((t) => t.table_key === key)!);
        expect([one.status, two.status]).toEqual(['pending', 'pending']);
        expect(h.db.rows('import_decisions', { kind: 'target' })).toMatchObject([
          { table_id: one.id, status: 'open', impact: 'high', suggested: { value: 'products' } },
        ]);
        expect(h.batches(11)).toMatchObject([{ status: 'saved', pages: [1, 2] }]);
        expect(h.run()).toMatchObject({ status: 'analyzing', error_detail: null });
      });

      it('u5-29: sin poder validar ni preguntar, no se da por cerrada: la tabla sigue sin confirmar y pasa al rescate', async () => {
        const { h, table, read } = rereading([batch([1])], ok());
        table('p1', 1, [['Arroz', '1.000']]);
        h.revalidateTable.mockRejectedValue(new Error('validator down') as never);
        jest.spyOn(ImportStagingWriterService.prototype, 'askTarget').mockRejectedValue(new Error('db down'));
        try {
          await expect(read()).rejects.toThrow('IMPORT_REREAD_NOT_CLOSED');
        } finally {
          jest.restoreAllMocks();
        }
        expect(h.tables().find((t) => t.table_key === 'ai-p1')!.status).toBe('rereading');
        // The paid answer is not lost.
        expect(h.batches(11)).toMatchObject([{ status: 'saved' }]);
      });

      it('si solo falla el recuento de filas, la relectura termina igual', async () => {
        const { h, table, read } = rereading([batch([1])], ok());
        table('p1', 1, [['Arroz', '1.000']]);
        jest.spyOn(ImportStagingWriterService.prototype, 'closeAiRead').mockRejectedValue(new Error('db down'));
        try {
          expect(await read()).toEqual({ outcome: 'read' });
        } finally {
          jest.restoreAllMocks();
        }
        expect(h.tables().find((t) => t.table_key === 'ai-p1')!.status).toBe('pending');
      });
    });

    it('una página nueva sin clasificar y sin poder cerrar la lectura: pasa al rescate, no queda sin módulo ni pregunta (u5-43)', async () => {
      const { h, read } = rereading([batch([3])], ok());
      h.source(11).pages_failed_ai = [{ page: 3, code: 'provider_error' }];
      (h.reader as any).aiTables = { classify: jest.fn().mockRejectedValue(new Error('db down')) };
      jest.spyOn(ImportStagingWriterService.prototype, 'closeAiRead').mockRejectedValue(new Error('db down'));
      try {
        await expect(read()).rejects.toThrow('IMPORT_REREAD_NOT_CLOSED');
      } finally {
        jest.restoreAllMocks();
      }
      // The paid answer is not lost.
      expect(h.batches(11)).toMatchObject([{ status: 'saved', pages: [3] }]);
      expect(h.db.rows('import_staging_rows').map((r) => r.raw.cells[0])).toEqual(['Producto pág 3']);
    });

    describe('una página que falló y ahora se lee (§7.6)', () => {
      const failedPage = (h: ReturnType<typeof setup>) => {
        h.source(11).pages_failed_ai = [{ page: 3, code: 'provider_error' }];
      };
      const now = (h: ReturnType<typeof setup>) => h.tables().find((t) => t.table_key === 'ai-p3')!;
      const targets = (h: ReturnType<typeof setup>) => h.db.rows('import_decisions', { table_id: now(h).id, kind: 'target', status: 'open' });

      it('toma el módulo y el mapeo de las otras tablas del archivo con sus mismas columnas', async () => {
        const { h, table, read } = rereading([batch([3])], ok());
        failedPage(h);
        table('ai-p1', 1, [['Arroz', '1.000']], { status: 'pending' });
        table('ai-p2', 2, [['Norte', '3']], { status: 'pending', target_key: 'customers', column_map: [{ column_index: 0, header: 'Nombre' }] });
        await read();
        expect(now(h)).toMatchObject({ status: 'pending', target_key: 'products', movement: 'create' });
        expect(now(h).column_map.map((c: { field: string }) => c.field)).toEqual(['name', 'base_price']);
        expect(targets(h)).toEqual([]);
      });

      it.each([
        ['van a módulos distintos', { target_key: 'customers' }, false],
        ['una está en «No importar»', { status: 'skipped' }, false],
        ['de una todavía se pregunta el módulo', {}, true],
        ['ninguna tiene sus columnas', { column_map: [{ column_index: 0, header: 'Bodega' }] }, null],
      ] as [string, Record<string, unknown>, boolean | null][])('si %s, pregunta', async (_name, over, asked) => {
        const { h, table, read } = rereading([batch([3])], ok());
        failedPage(h);
        if (asked !== null) table('ai-p1', 1, [['Arroz', '1.000']], { status: 'pending' });
        const other = table('ai-p2', 2, [['Sal', '2.000']], { status: 'pending', ...over });
        if (asked) h.db.insert('import_decisions', { run_id: RUN_ID, store_id: STORE, organization_id: ORG, table_id: other.id, kind: 'target' });
        await read();
        expect(now(h).target_key).toBeNull();
        expect(targets(h)).toHaveLength(1);
      });
    });

    it('la forma sugerida de leer una columna la sigue por su nombre; los demás ajustes se pierden (y se avisan)', async () => {
      const { h, table, read } = rereading([batch([2])], ok(150, () => ({
        document_kind: 'list',
        tables: [{ page: 2, headers: ['Precio', 'Producto'], rows: [['1,5', 'Arroz']] }],
      })));
      const layout_ops = [
        { op: 'parse', col: 1, decimal: ',', suggested_by: 'rules' },
        { op: 'parse', col: 0, unit: 'kg' },
        { op: 'split', col: 0, separator: '-', suggested_by: 'rules' },
      ];
      table('p2', 2, [['Arroz', '1,5']], { layout_ops });
      await read();
      expect(h.tables().find((t) => t.table_key === 'ai-p2')!.layout_ops).toEqual([
        { op: 'parse', col: 0, decimal: ',', suggested_by: 'rules' },
      ]);
      expect(lostLayoutOps({ layout_ops })).toBe(2);
    });

    it('una página releída que solo trae los totales los deja con las líneas de la página anterior', async () => {
      const { h, table, read } = rereading([batch([2])], ok(150, () => ({
        document_kind: 'list',
        document_header: [{ key: 'Total', value: '5.000', page: 2 }],
        tables: [],
      })));
      const lines = table('ai-p1', 1, [['Arroz', '1.000']], { status: 'pending' });
      await read();
      expect(lines.document_header).toMatchObject([{ key: 'Total', value: '5.000' }]);
      expect(h.batches(11)).toMatchObject([{ status: 'saved' }]);
    });

    it('si la tabla de la página anterior quedó vacía al dejarla por fuera, los datos del documento van a la última que sí se carga (u5-43)', async () => {
      const { h, table, read } = rereading([batch([3])], ok(150, () => ({
        document_kind: 'list',
        document_header: [{ key: 'Total', value: '5.000', page: 3 }],
        tables: [],
      })));
      const lines = table('ai-p1', 1, [['Arroz', '1.000']], { status: 'pending' });
      const emptied = table('ai-p2', 2, [], { status: 'pending', decided_by: { page_emptied: true } });
      await read();
      expect(lines.document_header).toMatchObject([{ key: 'Total', value: '5.000' }]);
      expect(emptied.document_header ?? null).toBeNull();
    });

    it('una página de una factura: las otras páginas se leen antes del cambio y se validan una vez después (u4-07)', async () => {
      const { h, table, read } = rereading([batch([1, 2])], ok());
      const old = [table('p1', 1, [['Arroz', '1.000']]), table('p2', 2, [['Sal', '2.000']])];
      const other = table('p3', 3, [['Azúcar', '3.000']], { status: 'pending' });
      const seen: [bigint, string][] = [];
      h.documentTables.mockImplementation(async (_run, t) => {
        seen.push([t.id, t.status]);
        return [other.id];
      });
      await read();
      expect(seen).toEqual(old.map((t) => [t.id, 'rereading']));
      const [first, second] = ['ai-p1', 'ai-p2'].map((key) => h.tables().find((t) => t.table_key === key)!.id);
      expect((h.revalidateTable.mock.calls as unknown[][]).map(([, id, , o]) => [id, o])).toEqual([
        [first, { documents: false }],
        [second, { documents: false, regrouped: [other.id] }],
      ]);
    });

    describe('el cambio de filas es de todo el lote o de nada', () => {
      const rowsShown = (h: ReturnType<typeof setup>) =>
        live(h).flatMap((t) => tableRows(h, t.table_key).map((r) => r.raw.cells[0]));

      it('deja anotado que se va a pedir antes de llamar a la IA', async () => {
        const seen: unknown[] = [];
        const { h, read } = rereading([batch([1])], async (o) => {
          seen.push(ref.h!.batches(11)[0].staged_from);
          return ok()(o);
        });
        const ref: { h?: typeof h } = { h };
        await read();
        expect(seen).toEqual([[]]);
        expect(h.batches(11)[0]).not.toHaveProperty('staged_from');
      });

      it('una tabla que solo tenía filas de las dos páginas del lote sale de la vista previa', async () => {
        const { h, table, read } = rereading([batch([1, 2])], ok());
        const both = table('p1', 1, [['Arroz', '1.000']]);
        h.db.insert('import_staging_rows', { run_id: RUN_ID, store_id: STORE, organization_id: ORG, table_id: both.id, row_number: 2, row_ref: '11:p2:f1', raw: { cells: ['Sal', '2.000'] } });
        await read();
        expect(both).toMatchObject({ status: 'skipped', decided_by: { replaced_by: expect.any(String) } });
        expect(rowsShown(h)).toEqual(['Producto pág 1', 'Producto pág 2']);
        expect(live(h).map((t) => [t.status, t.target_key])).toEqual([['pending', 'products'], ['pending', 'products']]);
      });

      it('la base falla al cambiar las filas: las dos páginas conservan las suyas y dicen que no se releyeron', async () => {
        const { h, table, read } = rereading([batch([1, 2])], ok());
        const old = [table('p1', 1, [['Arroz', '1.000']]), table('p2', 2, [['Sal', '2.000']])];
        const real = h.prisma.import_decisions.updateMany;
        h.prisma.import_decisions.updateMany = jest.fn(async () => Promise.reject(new Error('db down')));
        try {
          expect(await read()).toEqual({ outcome: 'read' });
        } finally {
          h.prisma.import_decisions.updateMany = real;
        }
        expect(h.tables()).toEqual(old);
        expect(old.map((t) => t.status)).toEqual(['pending', 'pending']);
        expect(rowsShown(h)).toEqual(['Arroz', 'Sal']);
        expect(h.batches(11)).toMatchObject([{ pages: [1, 2], status: 'failed', calls: 1 }]);
        expect(h.run().ai_usage.total).toBe(150);
      });

      it('se guardó pero la respuesta se perdió: quedan las nuevas, no se descartan', async () => {
        const { h, table, read } = rereading([batch([1])], ok());
        table('p1', 1, [['Arroz', '1.000']]);
        const real = h.prisma.$transaction;
        let n = 0;
        h.prisma.$transaction = async (fn: unknown) => {
          n += 1;
          if (n === 1) await real(fn);
          throw new Error('connection lost');
        };
        await read();
        expect(rowsShown(h)).toEqual(['Producto pág 1']);
        expect(h.batches(11)).toMatchObject([{ status: 'saved', pages: [1] }]);
      });

      it('las nuevas no se pudieron descartar: no lo da por leído, lo entrega al rescate', async () => {
        const { h, table, read } = rereading([batch([1])], ok());
        table('p1', 1, [['Arroz', '1.000']]);
        h.prisma.$transaction = async () => Promise.reject(new Error('db down'));
        h.prisma.import_tables.deleteMany = async () => Promise.reject(new Error('db down'));
        await expect(read()).rejects.toThrow('IMPORT_REREAD_NOT_CLOSED');
        expect(h.batches(11)).toMatchObject([{ status: 'in_flight', staged_from: [{ table_key: 'ai-p1', after: 0 }] }]);
      });
    });

    it('foto: reemplaza solo su tabla y suma al gasto', async () => {
      const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#fff' } }).jpeg().toBuffer();
      const h = setup([{ id: 12, format: 'image', pending: [], body: photo, ai_batches: [batch([1])] }], ok());
      honourRunState(h);
      expect(await h.reader.read({ ...h.ctx(), consent: null, reread: { accepted_at: AT } })).toEqual({ outcome: 'read' });
      expect(h.batches(12)).toMatchObject([{ status: 'saved', calls: 1 }]);
      expect(tableRows(h, 'ai-p1')).toHaveLength(1);
    });
  });
});
