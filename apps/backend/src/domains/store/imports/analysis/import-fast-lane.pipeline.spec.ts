import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { initialImportStageProgress } from '../runs/import-run-state';
import { ImportIngestService } from '../ingest/import-ingest.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportAnalysisUnreadableError, type ImportAnalysisContext } from './import-analysis-pipeline';
import { ImportFastLanePipeline } from './import-fast-lane.pipeline';

/**
 * u2-03 · §7.2 «Regla de consentimiento» (E0–E2 sin IA ni render), D10, S19.
 *
 * Como dueño que sube un PDF escaneado, una foto o un Excel, quiero que el
 * análisis rápido reconozca qué necesita IA y qué no: el Excel y el PDF con
 * texto pasan sin pedir nada; el escaneado y la foto se detienen a pedirme
 * permiso (o, si mi plan no tiene IA, me lo dicen), sin gastar mi cuota.
 */

type Row = Record<string, any>;
const PUBLIC_ID = '3f2b8c1a-5d4e-4f6a-9b7c-0d1e2f3a4b5c';

const PDF_SCAN = Buffer.from('%PDF-1.4\n1 0 obj << /Type /XObject /Subtype /Image >> endobj\n%%EOF', 'latin1');
const PDF_TEXT = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Font >> endobj\n%%EOF', 'latin1');
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
]);
const CSV = Buffer.from('sku,nombre,precio\nA1,Camisa,10000\nA2,Pantalón,20000\n', 'utf8');
const FREE_TEXT = Buffer.from(
  'Hola, te envío la lista de clientes que me pediste ayer en la reunión de la tarde con el equipo.',
  'utf8',
);
const GARBAGE = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x00, 0x13]);

const source = (id: number, file_name: string, mime: string | null, buffer: Buffer): Row => ({
  id,
  run_id: 1,
  store_id: 7,
  s3_key: `imports/3/7/run/${id}`,
  file_name,
  mime,
  size_bytes: buffer.length,
  storage_status: 'stored',
  buffer,
});

const sha = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');

function harness(
  sources: Row[],
  opts: {
    planEnabled?: boolean;
    pages?: string[];
    classifyError?: Error;
    run?: Row;
    tables?: Row[];
    stagedRows?: number;
    blocking?: number;
    analysed?: Row;
  } = {},
) {
  const store = () => RequestContextService.getContext()?.store_id;
  const updates: Row[] = [];
  const wheres: Row[] = [];
  const run = {
    id: 1,
    public_id: PUBLIC_ID,
    store_id: 7,
    organization_id: 3,
    user_id: 42,
    revision: 2,
    status: 'analyzing',
    context: {},
    error_detail: null,
    created_at: new Date('2027-03-20T12:00:00Z'),
    ...opts.run,
  };
  const prisma = {
    import_runs: { findFirst: jest.fn(async () => (run.status === 'analyzing' ? run : null)) },
    import_tables: {
      findMany: jest.fn(async ({ where }: Row) =>
        (opts.tables ?? []).filter((t) => where.source_id.in.includes(t.source_id)),
      ),
      count: jest.fn(async () => (opts.tables ?? []).length),
    },
    import_staging_rows: { count: jest.fn(async () => opts.stagedRows ?? 0) },
    import_sources: {
      findMany: jest.fn(async ({ where }: Row) =>
        sources
          .filter(
            (s) =>
              s.store_id === store() &&
              s.run_id === where.run_id &&
              where.storage_status.in.includes(s.storage_status),
          )
          .map(({ buffer, ...row }) => row),
      ),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const row = sources.find((s) => s.id === where.id);
        if (where.storage_status && row?.storage_status !== where.storage_status) return { count: 0 };
        updates.push({ id: where.id, ...data });
        wheres.push(where);
        if (row) Object.assign(row, data);
        return { count: 1 };
      }),
      findFirst: jest.fn(async ({ where }: Row) => sources.find((s) => s.id === where.id && s.run_id === where.run_id) ?? null),
    },
  };
  const s3 = {
    downloadFile: jest.fn(async (key: string) => {
      const found = sources.find((s) => s.s3_key === key);
      if (!found) throw new Error('not found');
      return found.buffer;
    }),
    putObjectEncrypted: jest.fn(async () => undefined),
    headObjectMeta: jest.fn(async (key: string): Promise<Row | null> => {
      const found = sources.find((s) => s.s3_key === key);
      return found?.buffer
        ? { contentLength: found.buffer.length, serverSideEncryption: 'AES256', versionId: 'v1', contentType: found.mime }
        : null;
    }),
    hashObject: jest.fn(async (key: string) => {
      const { buffer } = sources.find((s) => s.s3_key === key)!;
      return { sha256: sha(buffer), size: buffer.length };
    }),
  };
  const modes = opts.pages ?? ['image', 'image', 'image'];
  const pages = {
    classifyPdfPages: jest.fn(async () => {
      if (opts.classifyError) throw opts.classifyError;
      return {
      page_count: modes.length,
      page_range: { from: 1, to: modes.length },
      pages: modes.map((mode, i) => ({
        page_number: i + 1,
        mode,
        text: mode === 'image' ? '' : 'texto nativo de la página',
        text_chars: mode === 'image' ? 0 : 30,
        width_pt: 612,
        height_pt: 792,
      })),
      };
    }),
  };
  // The real capabilities service over a fake store pool: whatever the
  // pipeline does with the plan reaches these mocks, so «consume/check no se
  // llaman» is proven by execution.
  const pool = {
    getStatus: jest.fn(async () => ({
      windows: [{ key: 'month', tokens_cap: opts.planEnabled === false ? 0 : 100_000 }],
    })),
    check: jest.fn(),
    consume: jest.fn(),
  };
  const plan = new ImportPlanCapabilitiesService(pool as unknown as AiPoolService);
  jest.spyOn(plan, 'forStore');
  const tables = {
    // Walks its three stages like `ImportTableAnalysisService`.
    analyze: jest.fn(async (_run: unknown, _sources: unknown, stages: any, _signal: unknown) => {
      for (const key of ['classifying', 'relating', 'validating']) {
        await stages.start(key, 0);
        await stages.done();
      }
      return { problems: [], fits: true, ...opts.analysed };
    }),
  };
  const cards = {
    blockingOpen: jest.fn(async () => opts.blocking ?? 0),
    ensure: jest.fn(async () => ({})),
  };
  // The real check of an upload, over the S3 of the test.
  const uploads = new ImportIngestService(s3 as any, {} as any);
  const pipeline = new ImportFastLanePipeline(
    prisma as any,
    s3 as any,
    pages as any,
    plan as any,
    tables as any,
    cards as any,
    uploads,
  );
  const reports: Row[][] = [];
  const ctx = (over: Partial<ImportAnalysisContext> = {}): ImportAnalysisContext => ({
    run: { id: 1, public_id: PUBLIC_ID, store_id: 7, organization_id: 3, user_id: 42, revision: 2 } as any,
    phase: 'initial',
    signal: new AbortController().signal,
    isCancelled: async () => false,
    report: async (progress) => {
      reports.push(progress.map((s) => ({ ...s })));
      return true;
    },
    ...over,
  });
  const analyze = (over?: Partial<ImportAnalysisContext>) =>
    RequestContextService.runIsolated({ store_id: 7, organization_id: 3, user_id: 42 } as never, () =>
      pipeline.analyze(ctx(over)),
    );
  /** Files handed to stages 3–7: `[id, replaced ids]`. */
  const analysed = () =>
    (((tables.analyze.mock.calls as unknown[][])[0]?.[1] ?? []) as Row[]).map((s) => [s.row.id, s.replaces]);
  return { analyze, updates, wheres, prisma, s3, pages, plan, pool, reports, tables, cards, analysed, run };
}

describe('ImportFastLanePipeline (E0–E2 y decisión de carril)', () => {
  // PDF, photos and free text open with O3: their lane is proven with all on.
  useImportScope();
  afterEach(() => jest.restoreAllMocks());

  it('un PDF escaneado termina en needs_input/ai_consent con sus páginas image como trabajo L, sin tocar el pool', async () => {
    const h = harness([source(31, 'escaneo.pdf', 'application/pdf', PDF_SCAN)]);

    const result = await h.analyze();

    expect(result).toMatchObject({
      status: 'needs_input',
      needs_input_reason: 'ai_consent',
      ai_work: [{ source_id: 31, kind: 'pdf_image_pages', pages: [1, 2, 3] }],
    });
    expect(h.updates).toEqual([
      expect.objectContaining({
        id: 31,
        format_class: 'pdf',
        page_count: 3,
        pages_total: 3,
        page_modes: [
          { n: 1, mode: 'image' },
          { n: 2, mode: 'image' },
          { n: 3, mode: 'image' },
        ],
        pages_pending: [1, 2, 3],
        lane: 'ai',
      }),
    ]);
    // The plan WAS read (only `getStatus`), and nothing was checked or charged.
    expect(h.pool.getStatus).toHaveBeenCalledWith(7);
    expect(h.pool.check).not.toHaveBeenCalled();
    expect(h.pool.consume).not.toHaveBeenCalled();
    expect(result.stage_progress.map((s) => s.status)).toEqual([
      'done',
      'done',
      'done',
      'done',
      'done',
    ]);
  });

  it('un PDF con texto nativo (aun con páginas text+image) pasa a ready sin pedir permiso ni consultar el plan', async () => {
    const h = harness([source(32, 'factura.pdf', 'application/pdf', PDF_TEXT)], {
      pages: ['text', 'text+image'],
    });

    const result = await h.analyze();

    expect(result).toMatchObject({ status: 'ready' });
    expect(h.updates[0]).toMatchObject({ pages_pending: [], lane: 'fast' });
    expect(h.plan.forStore).not.toHaveBeenCalled();
  });

  it('E1 guarda el texto nativo de cada página con texto en …/pages/<source_id>-<n>.txt, sin ninguna miniatura antes de aceptar', async () => {
    const h = harness([source(33, 'mixto.pdf', 'application/pdf', PDF_TEXT)], {
      pages: ['text', 'image', 'text+image'],
    });

    await h.analyze();

    const keys = h.s3.putObjectEncrypted.mock.calls.map((c: unknown[]) => c[0]);
    expect(keys).toEqual([
      `imports/3/7/${PUBLIC_ID}/pages/33-1.txt`,
      `imports/3/7/${PUBLIC_ID}/pages/33-3.txt`,
    ]);
    expect(keys.some((k: string) => k.endsWith('.jpg'))).toBe(false);
    const body = (h.s3.putObjectEncrypted.mock.calls as unknown[][])[0][1] as Buffer;
    expect(body.toString('utf8')).toBe('texto nativo de la página');
  });

  it('si guardar el texto de las páginas falla, el PDF sigue clasificado (no queda ilegible)', async () => {
    const h = harness([source(34, 'factura.pdf', 'application/pdf', PDF_TEXT)], {
      pages: ['text', 'image'],
    });
    h.s3.putObjectEncrypted.mockRejectedValueOnce(new Error('S3 down'));

    const result = await h.analyze();

    expect(result.status).toBe('needs_input');
    expect(h.updates[0]).toMatchObject({ format_class: 'pdf', pages_pending: [2], lane: 'ai' });
  });

  it('un CSV va por el carril rápido a ready: sin leer páginas, con conteo y huella guardados', async () => {
    const h = harness([source(33, 'productos.csv', 'text/csv', CSV)]);

    const result = await h.analyze();

    expect(result).toMatchObject({ status: 'ready' });
    expect(h.pages.classifyPdfPages).not.toHaveBeenCalled();
    expect(h.updates[0]).toMatchObject({
      id: 33,
      format_class: 'sheet',
      row_count_estimate: 2,
      content_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      lane: 'fast',
    });
  });

  it('una foto es una fuente de una página con trabajo L; con tope de IA 0 queda en ai_unavailable', async () => {
    const h = harness([source(34, 'factura.png', 'image/png', PNG)], { planEnabled: false });

    const result = await h.analyze();

    expect(result).toMatchObject({
      status: 'needs_input',
      needs_input_reason: 'ai_unavailable',
      ai_work: [{ source_id: 34, kind: 'photo', pages: [1] }],
    });
    expect(h.updates[0]).toMatchObject({ format_class: 'image', pages_pending: [1], lane: 'ai' });
    expect(h.pool.consume).not.toHaveBeenCalled();
  });

  it('texto libre sin delimitadores es trabajo L de un bloque', async () => {
    const h = harness([source(35, 'nota.txt', 'text/plain', FREE_TEXT)]);

    const result = await h.analyze();

    expect(result).toMatchObject({
      status: 'needs_input',
      needs_input_reason: 'ai_consent',
      ai_work: [{ source_id: 35, kind: 'free_text', pages: [1] }],
    });
  });

  it('si ningún archivo se puede leer, falla con un mensaje en español; si alguno sí, sigue y anota el que no', async () => {
    await expect(
      harness([source(36, 'raro.bin', null, GARBAGE)]).analyze(),
    ).rejects.toBeInstanceOf(ImportAnalysisUnreadableError);

    const mixed = await harness([
      source(36, 'raro.bin', null, GARBAGE),
      source(33, 'productos.csv', 'text/csv', CSV),
    ]).analyze();
    expect(mixed).toMatchObject({
      status: 'ready',
      error_detail: {
        sources: [{ source_id: 36, code: 'format_unsupported', message: expect.any(String) }],
      },
    });
  });

  it('el progreso de «Leyendo archivos» avanza por bytes y el regreso del carril IA no relee las fuentes', async () => {
    const h = harness([source(33, 'productos.csv', 'text/csv', CSV)]);
    await h.analyze();
    const reading = h.reports.map((r) => r[0]).filter((s) => s.status === 'running');
    expect(reading.at(0)).toMatchObject({ done: 0, total: CSV.length });
    expect(reading.at(-1)).toMatchObject({ done: CSV.length, total: CSV.length });

    const after = harness([source(33, 'productos.csv', 'text/csv', CSV)]);
    expect(await after.analyze({ phase: 'after_ai' })).toMatchObject({ status: 'ready' });
    expect(after.s3.downloadFile).not.toHaveBeenCalled();
  });

  it('se detiene si el usuario cancela entre fuentes', async () => {
    const h = harness([
      source(33, 'productos.csv', 'text/csv', CSV),
      source(31, 'escaneo.pdf', 'application/pdf', PDF_SCAN),
    ]);
    let calls = 0;
    await expect(
      // 1: al iniciar «Leyendo archivos»; 2: antes de la 1.ª fuente; 3: antes de la 2.ª.
      h.analyze({ isCancelled: async () => ++calls > 2 }),
    ).rejects.toMatchObject({ name: 'ImportAnalysisCancelledError' });
    expect(h.s3.downloadFile).toHaveBeenCalledTimes(1);
  });

  it('solo lee las fuentes de la tienda del contexto: las de otra tienda no existen y el run no queda en un ready vacío', async () => {
    const foreign = { ...source(40, 'ajeno.csv', 'text/csv', CSV), store_id: 8 };
    const h = harness([foreign]);
    await expect(h.analyze()).rejects.toBeInstanceOf(ImportAnalysisUnreadableError);
    expect(h.s3.downloadFile).not.toHaveBeenCalled();
    expect(initialImportStageProgress()).toHaveLength(5);
  });

  it('un run sin fuentes guardadas falla como ilegible con un mensaje en español, nunca ready vacío', async () => {
    await expect(harness([]).analyze()).rejects.toMatchObject({
      name: 'ImportAnalysisUnreadableError',
      userMessage: 'No encontramos archivos guardados para analizar. Vuelve a subirlos.',
    });
  });

  it('un PDF de más páginas que el máximo explica el límite, no «dañado o con contraseña»', async () => {
    const limit = 'El PDF excede el máximo de 500 páginas. Divide el archivo y súbelo por partes.';
    const h = harness([source(31, 'enorme.pdf', 'application/pdf', PDF_SCAN)], {
      classifyError: new BadRequestException(limit),
    });
    await expect(h.analyze()).rejects.toMatchObject({ userMessage: limit });

    const mixed = await harness(
      [
        source(31, 'enorme.pdf', 'application/pdf', PDF_SCAN),
        source(33, 'productos.csv', 'text/csv', CSV),
      ],
      { classifyError: new BadRequestException(limit) },
    ).analyze();
    expect(mixed.error_detail).toMatchObject({
      sources: [{ source_id: 31, code: 'page_limit', message: limit }],
    });
  });

  it('las escrituras de import_sources van condicionadas al run en analyzing y en la revisión del job', async () => {
    const h = harness([source(33, 'productos.csv', 'text/csv', CSV)]);
    await h.analyze();
    expect(h.wheres).toEqual([
      { id: 33, run: { is: { status: 'analyzing', revision: 2 } } },
    ]);
  });
});

/**
 * u6-24 · §3.1 etapas 2–7: como dueño que agrega o corrige un archivo, quiero
 * que solo se analice ese y que la revisión me diga qué falta por decidir.
 */
describe('ImportFastLanePipeline · qué archivos analiza y cómo termina (u6-24)', () => {
  useImportScope();
  const csv = (id: number, extra: Row = {}) => ({ ...source(id, `f${id}.csv`, 'text/csv', CSV), ...extra });
  const covered = { lane: 'fast', format_class: 'sheet', row_count_estimate: 2 };
  const downloads = (h: ReturnType<typeof harness>) => h.s3.downloadFile.mock.calls.map(([key]) => key);

  it('con una tarjeta que bloquea termina en needs_input/decisions; sin ninguna, en ready', async () => {
    expect(await harness([csv(1)], { blocking: 2 }).analyze()).toMatchObject({
      status: 'needs_input',
      needs_input_reason: 'decisions',
    });
    const after = harness([csv(1)], { blocking: 1 });
    expect(await after.analyze({ phase: 'after_ai' })).toMatchObject({ needs_input_reason: 'decisions' });
    expect(await harness([csv(1)]).analyze()).toMatchObject({ status: 'ready' });
  });

  it('el PDF, la foto y el texto libre no pasan por las tablas; el Excel del mismo run sí, aunque falte la IA', async () => {
    const h = harness([
      source(31, 'escaneo.pdf', 'application/pdf', PDF_SCAN),
      source(34, 'foto.png', 'image/png', PNG),
      source(35, 'nota.txt', 'text/plain', FREE_TEXT),
      csv(33),
    ]);
    expect(await h.analyze()).toMatchObject({ needs_input_reason: 'ai_consent' });
    expect(h.analysed()).toEqual([[33, []]]);
  });

  it('archivo agregado: solo se lee ese, y lo que falló antes en los otros sigue dicho', async () => {
    const old = { source_id: 3, code: 'file_unreadable', message: 'dañado' };
    const h = harness([csv(1, covered), csv(2), csv(3)], {
      run: { context: { analysis_sources: [2] }, error_detail: { sources: [old], row_limit: { rows: 1 } } },
      tables: [{ source_id: 1, status: 'pending', row_count: 2 }],
    });
    expect(await h.analyze()).toMatchObject({ status: 'ready', error_detail: { sources: [old] } });
    expect(downloads(h)).toEqual(['imports/3/7/run/2']);
    expect(h.analysed()).toEqual([[2, []]]);
  });

  it('un archivo que no alcanzó a guardar sus filas se analiza con el agregado', async () => {
    const h = harness([csv(1, covered), csv(2)], {
      run: { context: { analysis_sources: [2] } },
      tables: [{ source_id: 1, status: 'pending', row_count: 0 }],
    });
    await h.analyze();
    expect(h.analysed()).toEqual([[1, []], [2, []]]);
  });

  it('las páginas que esperaban la IA siguen esperándola al agregar un Excel', async () => {
    const pdf = { ...source(1, 'e.pdf', 'application/pdf', PDF_SCAN), lane: 'ai', format_class: 'pdf', pages_pending: [2, 3] };
    const h = harness([pdf, csv(2)], { run: { context: { analysis_sources: [2] } } });
    expect(await h.analyze()).toMatchObject({
      needs_input_reason: 'ai_consent',
      ai_work: [{ source_id: 1, kind: 'pdf_image_pages', pages: [2, 3] }],
    });
    expect(downloads(h)).toEqual(['imports/3/7/run/2']);
  });

  it('versión corregida: la reemplazada no se vuelve a leer, salvo que la nueva sea ilegible', async () => {
    const fixed = csv(2, { origin_ref: 'replaces_source:1' });
    const h = harness([csv(1), fixed, csv(3, { origin_ref: 'replaces_source:2' })]);
    await h.analyze();
    expect(h.analysed()).toEqual([[3, [2, 1]]]);

    const broken = harness([csv(1), { ...source(2, 'x.bin', null, GARBAGE), origin_ref: 'replaces_source:1' }]);
    expect(await broken.analyze()).toMatchObject({ error_detail: { sources: [{ source_id: 2 }] } });
    expect(broken.analysed()).toEqual([[1, []]]);
  });

  describe('la versión corregida no se pudo leer (con analysis_sources, como la manda el botón)', () => {
    const broken = (id: number, replaces: number) => ({ ...source(id, 'x.bin', null, GARBAGE), origin_ref: `replaces_source:${replaces}` });
    const staged = [{ source_id: 1, status: 'pending', row_count: 2 }];

    it('sigue la anterior, sin releerla ni tocar sus tablas, y se dice cuál falló', async () => {
      const h = harness([csv(1, covered), broken(2, 1)], { run: { context: { analysis_sources: [2] } }, tables: staged });
      expect(await h.analyze()).toMatchObject({ status: 'ready', error_detail: { sources: [{ source_id: 2 }] } });
      expect(downloads(h)).toEqual(['imports/3/7/run/2']);
      expect(h.analysed()).toEqual([]);
    });

    it('si la anterior tampoco se leía, vale la que ella corregía', async () => {
      const old = { source_id: 2, code: 'file_unreadable', message: 'dañado' };
      const h = harness([csv(1, covered), broken(2, 1), broken(3, 2)], {
        run: { context: { analysis_sources: [3] }, error_detail: { sources: [old] } },
        tables: staged,
      });
      expect(await h.analyze()).toMatchObject({ status: 'ready' });
      expect(downloads(h)).toEqual(['imports/3/7/run/3']);
    });

    it('solo con encabezados cuenta igual: si la anterior no se había leído, se lee', async () => {
      const problem = { source_id: 2, code: 'file_unreadable', message: 'sin datos' };
      const h = harness([csv(1), csv(2, { origin_ref: 'replaces_source:1' })]);
      const walk = h.tables.analyze.getMockImplementation()!;
      h.tables.analyze.mockImplementationOnce(async (...args) => ({ ...(await walk(...args)), problems: [problem] }) as never);
      expect(await h.analyze()).toMatchObject({ status: 'ready', error_detail: { sources: [problem] } });
      expect(h.tables.analyze.mock.calls.map(([, s]) => (s as Row[]).map((x) => x.row.id))).toEqual([[2], [1]]);
    });
  });

  it('ningún archivo trae datos: nunca un «Listo» vacío', async () => {
    const problems = [{ source_id: 1, code: 'file_unreadable', message: 'sin datos' }];
    await expect(harness([csv(1)], { analysed: { problems } }).analyze()).rejects.toMatchObject({
      name: 'ImportAnalysisUnreadableError',
      userMessage: 'sin datos',
    });
  });

  it('el tope de filas cuenta los archivos que ya estaban y abre su tarjeta: no se confirma sin el agregado', async () => {
    const h = harness([csv(1, { ...covered, row_count_estimate: 50_000 }), csv(2)], {
      run: { context: { analysis_sources: [2] } },
      tables: [{ source_id: 1, status: 'pending', row_count: 50_000 }],
      stagedRows: 50_000,
    });
    expect(await h.analyze()).toMatchObject({
      status: 'needs_input',
      needs_input_reason: 'decisions',
      error_detail: { row_limit: { rows: 50_002 } },
    });
    expect(h.tables.analyze).not.toHaveBeenCalled();
    expect(h.cards.ensure).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1 }),
      expect.objectContaining({ kind: 'row_limit', impact: 'high' }),
    );
  });

  it('un run que ya no está en análisis no lee nada', async () => {
    const h = harness([csv(1)], { run: { status: 'cancelled' } });
    await expect(h.analyze()).rejects.toMatchObject({ name: 'ImportAnalysisCancelledError' });
    expect(h.s3.downloadFile).not.toHaveBeenCalled();
  });
});

/**
 * u5-44 · Como dueño con una foto ya leída, quiero agregar un Excel que no cupo,
 * liberar espacio y pulsar «Reintentar análisis» sin pagar otra vez la foto.
 *
 * El botón real (`ImportRunLifecycleService.analyze`) y el análisis real, sobre
 * la misma importación; lo que se pide a la IA es el `ai_work` del resultado.
 */
describe('ImportFastLanePipeline · «Reintentar análisis» cuando no cupo (u5-44)', () => {
  useImportScope();
  const key = (id: number) => `imports/3/7/run/${id}`;
  const readPhoto = (id: number, extra: Row = {}): Row => ({
    ...source(id, 'foto.png', 'image/png', PNG),
    lane: 'ai',
    format_class: 'image',
    pages_pending: [],
    ai_batches: [{ status: 'saved', pages: [1] }],
    ...extra,
  });
  const csv = (id: number): Row => source(id, `f${id}.csv`, 'text/csv', CSV);

  function world(sources: Row[], context: Row, tables: Row[] = []) {
    const h = harness(sources, { run: { status: 'ready', needs_input_reason: null, context }, tables });
    const run = h.run as Row;
    let cards: Row[] = [];
    const lifecycle = new ImportRunLifecycleService(
      {
        import_runs: {
          updateMany: jest.fn(async ({ where, data }: Row) => {
            if (where.revision !== run.revision || where.status !== run.status) return { count: 0 };
            Object.assign(run, data);
            return { count: 1 };
          }),
        },
      } as any,
      { add: jest.fn(async () => undefined) } as any,
      {
        authored: async () => ({ ...run }),
        assertNoEditInFlight: () => undefined,
        isEditable: () => true,
        context: () => ({ user_id: 42 }),
      } as any,
      // Scoped to the store, as the real one.
      { sources: async () => sources.filter((s) => s.store_id === run.store_id) } as any,
      {
        list: async () => cards,
        obsolete: async (_run: number, _table: null, kind: string) => {
          cards = cards.filter((c) => c.kind !== kind);
        },
      } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    /** «Analizar» o «Reintentar análisis»; `fits: false` = el espacio de la tienda está lleno. */
    const press = async (fits: boolean) => {
      await lifecycle.analyze(PUBLIC_ID, { revision: run.revision });
      h.s3.downloadFile.mockClear();
      h.tables.analyze.mockClear();
      const walk = h.tables.analyze.getMockImplementation()!;
      h.tables.analyze.mockImplementationOnce(async (...args) => ({ ...(await walk(...args)), fits }));
      const result: Row = await h.analyze();
      if (!fits) cards = [{ id: 9n, table_id: null, kind: 'staging_capacity', status: 'open' }];
      Object.assign(run, { status: fits ? result.status : 'needs_input', needs_input_reason: fits ? (result.needs_input_reason ?? null) : 'decisions' });
      return { result, read: h.s3.downloadFile.mock.calls.map(([k]) => k) };
    };
    /** «Agregar archivo» sobre la vista previa. */
    const add = (row: Row) => {
      sources.push(row);
      run.context = { ...run.context, pending_analysis_sources: [...(run.context.pending_analysis_sources ?? []), row.id] };
    };
    return { h, run, press, add };
  }

  it('foto ya leída y un Excel que no cupo: al reintentar se lee solo el Excel, las veces que haga falta', async () => {
    const w = world([readPhoto(1), csv(2)], { pending_analysis_sources: [2] });
    expect((await w.press(false)).read).toEqual([key(2)]);
    expect((await w.press(false)).read).toEqual([key(2)]);
    const { result, read } = await w.press(true);
    expect(read).toEqual([key(2)]);
    expect(w.h.analysed()).toEqual([[2, []]]);
    expect(result).toMatchObject({ status: 'ready' });
    expect(result).not.toHaveProperty('ai_work');
    expect(w.h.updates.filter((u) => u.id === 1)).toEqual([]);
  });

  it('un archivo agregado entre los dos intentos también se lee', async () => {
    const w = world([readPhoto(1), csv(2)], { pending_analysis_sources: [2] });
    await w.press(false);
    w.add({ ...source(3, 'otra.png', 'image/png', PNG) });
    const { result, read } = await w.press(true);
    expect(read).toEqual([key(2), key(3)]);
    // Solo la foto nueva pide IA.
    expect(result.ai_work).toEqual([{ source_id: 3, kind: 'photo', pages: [1] }]);
    expect(w.run.context).toMatchObject({ analysis_sources: [2, 3], pending_analysis_sources: [] });
  });

  it('el primer análisis, de toda la importación, no cupo: al reintentar cubre todos, también lo agregado después', async () => {
    const w = world([source(1, 'foto.png', 'image/png', PNG), csv(2)], {});
    expect((await w.press(false)).read).toEqual([key(1), key(2)]);
    w.add(csv(3));
    const { result, read } = await w.press(true);
    expect(read).toEqual([key(1), key(2), key(3)]);
    expect(w.run.context.analysis_sources).toEqual([]);
    expect(result.ai_work).toEqual([{ source_id: 1, kind: 'photo', pages: [1] }]);
  });

  it.each([
    ['sin nada más', [readPhoto(1)], []],
    ['con otro Excel ya cargado en la vista previa', [readPhoto(1), csv(4)], [key(4)]],
    ['si la página se escribió a mano', [readPhoto(1, { ai_batches: null })], []],
  ])('se quitó el Excel que no cupo (%s): la lista queda vacía y la foto tampoco se lee otra vez', async (_name, sources, expected) => {
    const w = world([...sources, csv(2)], { pending_analysis_sources: [2] }, [{ source_id: 4, status: 'pending', row_count: 2 }]);
    await w.press(false);
    // Como `ImportSourceRemoveService`: sale el archivo y su número de la lista.
    w.h.prisma.import_sources.findMany.mockImplementation(async () => sources.map(({ buffer, ...row }) => row) as never);
    w.run.context = { ...w.run.context, analysis_sources: [] };
    const { result, read } = await w.press(true);
    expect(read).toEqual(expected);
    expect(result).toMatchObject({ status: 'ready' });
    expect(result).not.toHaveProperty('ai_work');
  });

  it('sin la tarjeta de espacio, «Analizar» sigue leyendo solo lo pendiente', async () => {
    const w = world([csv(1), csv(2)], { analysis_sources: [1], pending_analysis_sources: [2] }, [{ source_id: 1, status: 'pending', row_count: 2 }]);
    expect((await w.press(true)).read).toEqual([key(2)]);
  });

  describe('un PDF con solo la página 1 escrita a mano (u5-43)', () => {
    /** Como «Escribir a mano» la página 1 deja el PDF: sin lotes, y las otras dos por leer. */
    const writeFirstPage = (sources: Row[]) =>
      Object.assign(sources.find((s) => s.id === 1)!, { pages_pending: [2, 3], pages_failed_ai: [{ page: 1, code: 'skipped' }], ai_batches: null });
    const byHand = { source_id: 1, status: 'ready', is_manual: true, row_count: 2 };

    it('el Excel no cupo: al reintentar se piden solo la 2 y la 3, y el PDF no se vuelve a leer', async () => {
      const sources = [source(1, 'escaneo.pdf', 'application/pdf', PDF_SCAN), csv(2)];
      const w = world(sources, {}, [byHand]);
      expect((await w.press(false)).read).toEqual([key(1), key(2)]);
      writeFirstPage(sources);
      const before = w.h.updates.length;
      const { result, read } = await w.press(true);
      expect(read).toEqual([key(2)]);
      expect(result).toMatchObject({ status: 'needs_input', needs_input_reason: 'ai_consent' });
      expect(result.ai_work).toEqual([{ source_id: 1, kind: 'pdf_image_pages', pages: [2, 3] }]);
      expect(w.h.updates.slice(before).filter((u) => u.id === 1)).toEqual([]);
      expect(sources[0]).toMatchObject({ pages_pending: [2, 3], pages_failed_ai: [{ page: 1, code: 'skipped' }] });
      expect(w.h.analysed()).toEqual([[2, []]]);
    });

    it('«Dividir» no nombra ningún archivo: no se lee ninguno y se piden solo la 2 y la 3', async () => {
      const sources = [{ ...source(1, 'escaneo.pdf', 'application/pdf', PDF_SCAN), lane: 'ai', format_class: 'pdf' }];
      writeFirstPage(sources);
      const w = world(sources, { pending_analysis_sources: [0] }, [byHand]);
      const { result, read } = await w.press(true);
      expect(read).toEqual([]);
      expect(result.ai_work).toEqual([{ source_id: 1, kind: 'pdf_image_pages', pages: [2, 3] }]);
      expect(sources[0]).toMatchObject({ pages_pending: [2, 3] });
    });

    it('si se quitó el Excel y la lista queda vacía, igual; y nunca entra el archivo de otra tienda', async () => {
      const foreign = { ...csv(8), store_id: 8 };
      const sources = [source(1, 'escaneo.pdf', 'application/pdf', PDF_SCAN), csv(2), foreign];
      const w = world(sources, {}, [byHand]);
      await w.press(false);
      writeFirstPage(sources);
      sources.splice(1, 1);
      w.run.context = { ...w.run.context, analysis_sources: [] };
      const { result, read } = await w.press(true);
      expect(read).toEqual([]);
      expect(result.ai_work).toEqual([{ source_id: 1, kind: 'pdf_image_pages', pages: [2, 3] }]);
      expect(w.run.context.analysis_sources).not.toContain(8);
    });
  });

  it('dos tiendas: el reintento no lee ni cuenta los archivos de la otra', async () => {
    const foreign = { ...csv(8), store_id: 8 };
    const w = world([readPhoto(1), csv(2), foreign], { pending_analysis_sources: [2] });
    await w.press(false);
    expect((await w.press(true)).read).toEqual([key(2)]);
    expect(w.run.context.analysis_sources).toEqual([2]);
  });
});

describe('ImportFastLanePipeline · alcance de B1 (§16.1)', () => {
  const csv = (id: number) => source(id, `f${id}.csv`, 'text/csv', CSV);

  it.each([
    ['un PDF', 'compras.csv', PDF_SCAN, /^Todavía no leemos PDF\. Expórtalo a Excel o CSV y súbelo$/],
    ['una foto', 'factura.csv', PNG, /^Todavía no leemos fotos\./],
    ['texto sin columnas', 'nota.txt', FREE_TEXT, /^Pega una tabla con columnas/],
    ['un archivo que nadie reconoce', 'raro.csv', GARBAGE, /^Todavía no leemos este tipo de archivo\./],
  ])('%s con otro nombre falla por sus bytes: sin trabajo de IA ni permiso', async (_name, file, bytes, message) => {
    const h = harness([source(1, file, file.endsWith('.txt') ? 'text/plain' : 'text/csv', bytes), csv(2)]);
    const result = await h.analyze();
    expect(result).toMatchObject({
      status: 'ready',
      error_detail: { sources: [{ source_id: 1, code: 'format_unsupported', message: expect.stringMatching(message) }] },
    });
    expect(result).not.toHaveProperty('ai_work');
    expect(h.pages.classifyPdfPages).not.toHaveBeenCalled();
    expect(h.updates[0]).toMatchObject({ id: 1, lane: 'fast' });
    expect(h.plan.forStore).not.toHaveBeenCalled();
    expect(h.analysed()).toEqual([[2, []]]);
  });

  it('solo texto sin columnas: el run falla diciendo qué hacer, nunca needs_input(ai_consent)', async () => {
    await expect(harness([source(1, 'nota.txt', 'text/plain', FREE_TEXT)]).analyze()).rejects.toMatchObject({
      name: 'ImportAnalysisUnreadableError',
      userMessage: expect.stringMatching(/^Pega una tabla con columnas/),
    });
  });

  it('texto con columnas separadas por |, ; o tabulador se analiza', async () => {
    const files = ['|', ';', '\t'].map((d, i) =>
      source(i + 1, 'pegado.txt', 'text/plain', Buffer.from(`sku${d}nombre${d}precio\nA1${d}Camisa${d}10000\nA2${d}Gorra${d}5000\n`)),
    );
    const h = harness(files);
    expect(await h.analyze()).toMatchObject({ status: 'ready' });
    expect(h.analysed()).toEqual([[1, []], [2, []], [3, []]]);
  });

  it('más filas por cargar que el máximo: tarjeta sin «Dividir» y el motivo en el run', async () => {
    const row_limit = { rows: 23_000, max: 10_000, split_max: 100_000, can_split: false, reason: 'Hay 23.000 filas por cargar' };
    const h = harness([csv(1)], { tables: [{ source_id: 1, status: 'pending', row_count: 0 }], analysed: { row_limit } });
    expect(await h.analyze()).toMatchObject({
      status: 'needs_input',
      needs_input_reason: 'decisions',
      error_detail: { row_limit },
    });
    expect(h.cards.ensure).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1 }),
      expect.objectContaining({ kind: 'row_limit', options: [{ value: 'remove_file', label: 'Quitar archivo' }] }),
    );
  });
});

/**
 * u6-21a · R6 · Como dueño que sube un Excel de más de 5 MB, quiero que se
 * analice igual que los pequeños y, si no terminó de subir o llegó otro, que me
 * lo diga en ese archivo sin perder los demás.
 */
describe('ImportFastLanePipeline · archivos de más de 5 MB (u6-21a)', () => {
  useImportScope();
  const csv = (id: number) => source(id, `f${id}.csv`, 'text/csv', CSV);
  const BIG = Buffer.concat([
    Buffer.from('sku,nombre,precio\n'),
    Buffer.from(Array.from({ length: 6_000 }, (_, i) => `A${i},${'x'.repeat(1_030)},100\n`).join('')),
  ]);
  /** What the browser announced; `arrived` is what S3 has (null = nothing). */
  const upload = (id: number, announced: Buffer, arrived: Buffer | null = announced): Row => ({
    ...source(id, `f${id}.csv`, 'text/csv', announced),
    s3_key: `imports/3/7/${PUBLIC_ID}/${sha(announced)}`,
    sha256: sha(announced),
    storage_status: 'pending_upload',
    buffer: arrived,
  });
  const confirmed = (h: ReturnType<typeof harness>) => h.updates.filter((u) => u.storage_status);

  it('uno de 6 MB se verifica, pasa a guardado con su versión y se analiza', async () => {
    expect(BIG.length).toBeGreaterThan(6_000_000);
    const h = harness([upload(1, BIG)]);
    expect(await h.analyze()).toMatchObject({ status: 'ready' });
    expect(h.s3.hashObject).toHaveBeenCalledWith(`imports/3/7/${PUBLIC_ID}/${sha(BIG)}`, 'v1');
    expect(confirmed(h)).toEqual([{ id: 1, storage_status: 'stored', s3_version_id: 'v1' }]);
    expect(h.wheres[0]).toEqual({
      id: 1,
      storage_status: 'pending_upload',
      run: { is: { status: 'analyzing', revision: 2 } },
    });
    expect(h.analysed()).toEqual([[1, []]]);
  });

  it.each([
    ['no terminó de subir', null, 'El archivo no terminó de subir. Intenta de nuevo.'],
    ['llegó con otro tamaño', Buffer.from('sku,nombre\n'), 'El archivo subido no tiene el tamaño anunciado. Súbelo de nuevo.'],
    ['llegó otro del mismo tamaño', Buffer.from(CSV.toString().replace('Camisa', 'Gorras')), 'El archivo subido no coincide con el anunciado (su huella sha256 es distinta). Súbelo de nuevo.'],
  ])('si %s, se dice en ese archivo y los demás se analizan; si era el único, el análisis dice por qué', async (_name, arrived, message) => {
    const h = harness([upload(1, CSV, arrived), csv(2)]);
    expect(await h.analyze()).toMatchObject({
      status: 'ready',
      error_detail: { sources: [{ source_id: 1, code: 'file_unreadable', message }] },
    });
    expect(confirmed(h)).toEqual([]);
    expect(h.analysed()).toEqual([[2, []]]);

    const alone = harness([upload(1, CSV, arrived)]);
    await expect(alone.analyze()).rejects.toMatchObject({ name: 'ImportAnalysisUnreadableError', userMessage: message });
    expect(alone.s3.downloadFile).not.toHaveBeenCalled();
  });

  it.each([
    ['se borra al calcular su sha256', 'hashObject', 'Este archivo ya no está guardado. Súbelo de nuevo.'],
    ['se borra antes de leerlo', 'downloadFile', 'Este archivo ya no está guardado. Súbelo de nuevo.'],
    ['se cambia antes de leerlo', 'downloadFile', 'Este archivo cambió después de subirlo. Súbelo de nuevo.'],
  ] as const)('si después de comprobarlo %s, es problema de ese archivo y los demás se analizan', async (what, call, message) => {
    const h = harness([upload(1, CSV), csv(2)]);
    if (what.startsWith('se cambia')) h.s3.downloadFile.mockResolvedValueOnce(Buffer.from('sku,nombre\nZZ,Otro\n') as never);
    else h.s3[call].mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'NoSuchKey' }) as never);
    expect(await h.analyze()).toMatchObject({
      status: 'ready',
      error_detail: { sources: [{ source_id: 1, code: 'file_unreadable', message }] },
    });
    expect(h.analysed()).toEqual([[2, []]]);
  });

  it('el reintento del job lo encuentra guardado y no lo verifica otra vez', async () => {
    const h = harness([upload(1, CSV)]);
    await h.analyze();
    await h.analyze();
    expect(h.s3.headObjectMeta).toHaveBeenCalledTimes(1);
    expect(h.s3.hashObject).toHaveBeenCalledTimes(1);
    expect(confirmed(h)).toHaveLength(1);
  });

  it('si otro intento del job lo guardó mientras tanto, sigue sin marcarlo como malo', async () => {
    const row = upload(1, CSV);
    const h = harness([row]);
    h.s3.hashObject.mockImplementationOnce(async () => {
      row.storage_status = 'stored';
      return { sha256: sha(CSV), size: CSV.length };
    });
    expect(await h.analyze()).toMatchObject({ status: 'ready' });
    expect(confirmed(h)).toEqual([]);
  });

  it.each(['headObjectMeta', 'hashObject', 'downloadFile'] as const)(
    'S3 caído (%s): el análisis se repite; el archivo no queda marcado',
    async (call) => {
      const h = harness([upload(1, CSV), csv(2)]);
      h.s3[call].mockRejectedValueOnce(new Error('ECONNRESET') as never);
      await expect(h.analyze()).rejects.toMatchObject({ name: 'ImportAnalysisStorageError' });
      expect(h.tables.analyze).not.toHaveBeenCalled();
      expect(await h.analyze()).toMatchObject({ status: 'ready' });
      expect(h.analysed()).toEqual([[1, []], [2, []]]);
    },
  );

  it('el de otra tienda no se verifica ni se lee', async () => {
    const h = harness([{ ...upload(1, CSV), store_id: 8 }, csv(2)]);
    await h.analyze();
    expect(h.s3.headObjectMeta).not.toHaveBeenCalled();
    expect(h.analysed()).toEqual([[2, []]]);
  });
});
