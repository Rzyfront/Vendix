/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the reader only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

import { AiExtractionError } from '@common/ai-ingest/extraction/ai-extraction.service';
import { RequestContextService } from '@common/context/request-context.service';
import type { ImportAiBatch } from '../contracts/imports-contract';
import { GenericDocumentExtractor } from '../extract/document/generic-document.extractor';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import { MemoryDb, MemoryStagingRepository, memoryPrisma } from '../staging/testing/staging-memory.double';
import { AiPauseService, IMPORT_AI_ORPHAN_SILENCE_MS } from './ai-pause.service';
import { ImportAiLaneDispatcher } from './import-ai-lane.dispatcher';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { importAnalyzeAfterAiJobId, importAnalyzeAiJobId } from './import-analyze-ai.types';
import { ImportRereadRescueService } from './import-reread-rescue.service';

/**
 * u4-06 · «Volver a leer páginas» cuando el proceso muere (§7.6, §8.5.2).
 *
 * Como dueño de una tienda que ya revisó su importación y pidió volver a leer
 * dos páginas, quiero que si el servidor se cae la importación vuelva sola a
 * la revisión con mis filas y mis cambios, para no perder el trabajo ni
 * quedarme mirando «Leyendo con IA».
 *
 * Pasos: abrir una importación lista → «Volver a leer» las páginas 1 y 2 → el
 * proceso muere → en unos minutos la pantalla vuelve a la revisión.
 *
 * Criterios observables: la importación queda lista (o con sus decisiones
 * pendientes), nunca «falló»; cada página muestra sus filas de antes o las
 * nuevas, nunca las dos ni ninguna; la vista dice qué páginas no se
 * releyeron; no se paga otra lectura.
 */

const STORE = 7;
const ORG = 3;
const PUBLIC_ID = '0b9a6f4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const AT = '2026-12-20T09:00:00.000Z';
const CONSENT = { mode: 'all', accepted_by: 5, accepted_at: '2026-12-14T10:00:00.000Z', accepted_estimate: { tokens_with_margin: 1 } };

function build(consent: unknown = null) {
  const db = new MemoryDb();
  const base = memoryPrisma(db);
  const prisma = { ...base, withoutScope: () => base };
  const run = db.insert('import_runs', {
    id: 1,
    public_id: PUBLIC_ID,
    store_id: STORE,
    organization_id: ORG,
    user_id: 5,
    number: 1,
    origin: 'importer',
    status: 'analyzing',
    revision: 4,
    ai_pause_seq: 0,
    completed_at: null,
    failure_code: null,
    error_detail: null,
    split_group_id: null,
    stage_progress: [{ stage: 'reading', phase: 'analysis', status: 'running', unit: 'pages', done: 0, total: 2 }],
    ai_consent: consent,
    ai_usage: { total: 150, llm_tokens: 150, since_consent: 150, entries: [] },
  });
  const batch = (pages: number[]): ImportAiBatch => ({
    pages,
    mode: 'reread',
    estimate: 9_000,
    tokens_in: 0,
    tokens_out: 0,
    calls: 0,
    dedup_id: `import:${PUBLIC_ID}:s11:${pages[0]}:1`,
    status: 'in_flight',
    accepted_by: 5,
    accepted_at: AT,
  });
  const source = db.insert('import_sources', {
    id: 11,
    run_id: 1,
    store_id: STORE,
    organization_id: ORG,
    storage_status: 'stored',
    s3_key: 'original',
    format_class: 'pdf',
    pages_total: 2,
    pages_done: 2,
    ai_batches: [batch([1, 2])],
  });
  const table = (page: number, over: Record<string, unknown> = {}) => {
    const row = db.insert('import_tables', {
      run_id: 1,
      store_id: STORE,
      organization_id: ORG,
      source_id: 11,
      table_key: `p${page}`,
      status: 'rereading',
      target_key: 'products',
      movement: 'create',
      row_count: 1,
      column_map: [{ column_index: 0, header: 'Producto', field: 'name', decided_by: 'user' }],
      ...over,
    });
    db.insert('import_staging_rows', {
      run_id: 1,
      store_id: STORE,
      organization_id: ORG,
      table_id: row.id,
      row_number: 1,
      row_ref: `11:p${page}:f1`,
      raw: { cells: [`viejo ${page}`], edits: { '0': `corregido ${page}` } },
      edited: true,
    });
    return row;
  };
  const old = [table(1), table(2)];
  run.ai_usage.reread = {
    accepted_at: AT,
    revision: 4,
    pause_seq: 0,
    tables: Object.fromEntries(old.map((t) => [String(t.id), 'pending'])),
  };

  const jobs = new Map<string, string>();
  const queue = {
    add: jest.fn(),
    getJob: jest.fn(async (id: string) => (jobs.has(id) ? { data: {}, getState: async () => jobs.get(id) } : undefined)),
  };
  const dispatcher = new ImportAiLaneDispatcher(prisma, queue as any, queue as any);
  const validate = jest.fn(async (_run: unknown, _table: bigint): Promise<void> => undefined);
  const decisions = new ImportStagingDecisionsService(prisma);
  const repo = new MemoryStagingRepository(db);
  const staging = new ImportStagingWriterService(
    prisma,
    repo as never,
    { tenantOf: () => ({ store_id: STORE, organization_id: ORG }) } as never,
    { revalidateTable: validate, documentTables: async () => [], validateDocuments: async () => undefined } as never,
    decisions,
  );
  const hooks = { afterMove: jest.fn(async () => undefined) };
  const alerts = { capture: jest.fn() };
  const rescue = new ImportRereadRescueService(prisma, staging, decisions, hooks as any, alerts as any);
  const pause = new AiPauseService(prisma, dispatcher, {} as any, {} as any, undefined, hooks as any, undefined, undefined, rescue);
  const ask = jest.fn(async () => ({
    data: {
      document_kind: 'list',
      tables: [1, 2].map((page) => ({ page, headers: ['Producto'], rows: [[`nuevo ${page}`]] })),
    },
    usage: { promptTokens: 90, completionTokens: 60, totalTokens: 150, calls: 1 },
  }));
  const sleep = jest.fn(async (_ms: number): Promise<void> => undefined);
  const reader = new GenericDocumentExtractor(
    prisma,
    { downloadFile: async () => Buffer.from('%PDF'), putObjectEncrypted: async () => ({ versionId: null }) } as never,
    {
      openPdf: async () => ({ close: async () => undefined, page_count: 2 }),
      prepareForAi: async (_f: unknown, o: { pageRange: { from: number; to: number } }) => ({
        source: 'pdf',
        page_count: 2,
        unreadable_pages: [],
        page_range: o.pageRange,
        pages: [1, 2].map((n) => ({ page_number: n, mode: 'image', text: '', image: 'data:image/jpeg;base64,anBn' })),
      }),
    } as never,
    { extractWithUsage: ask } as never,
    { assertVisionModelLinked: async () => undefined } as never,
    { check: async () => ({ allowed: true }) } as never,
    staging,
    new ImportAnalysisRunWriter(prisma),
    pause as never,
    { capture: jest.fn() } as never,
    undefined,
    { sleep } as never,
  );

  const read = () =>
    inStore(() =>
      reader.read({
        run: { ...run } as never,
        consent: null,
        reread: { accepted_at: AT },
        signal: new AbortController().signal,
        isCancelled: async () => false,
        report: async () => true,
      }),
    );
  /** Reads until `reached` is called: from there the process is dead. */
  const dieAt = async (arm: (die: () => Promise<never>) => void) => {
    let dead!: () => void;
    const died = new Promise<void>((resolve) => (dead = resolve));
    arm(() => {
      dead();
      return new Promise<never>(() => undefined);
    });
    void read();
    await died;
  };
  const sweep = () => {
    run.updated_at = new Date(Date.now() - 2 * IMPORT_AI_ORPHAN_SILENCE_MS);
    return pause.sweepOrphans();
  };
  /** What the preview shows: rows of the tables still in it. */
  const shown = () =>
    db
      .rows('import_tables')
      .filter((t) => t.status !== 'skipped')
      .flatMap((t) => db.rows('import_staging_rows', { table_id: t.id }).map((r) => r.raw.edits?.['0'] ?? r.raw.cells[0]))
      .sort();
  return { db, prisma, decisions, run, source, old, table, batch, jobs, queue, staging, repo, validate, hooks, alerts, rescue, ask, sleep, read, dieAt, sweep, shown };
}

function inStore<T>(fn: () => Promise<T>): Promise<T> {
  return RequestContextService.runIsolated({ store_id: STORE, organization_id: ORG, user_id: 5, is_super_admin: false, is_owner: false } as never, fn);
}

const AI_JOB = importAnalyzeAiJobId(PUBLIC_ID, 4, 0, AT);
const AFTER_JOB = importAnalyzeAfterAiJobId(PUBLIC_ID, 4, 0, AT);
const NOTHING = { queued: 0, asked: 0, failed: 0, flagged: 0 };
const BEFORE = ['corregido 1', 'corregido 2'];

describe('ImportRereadRescueService (u4-06)', () => {
  it.each([['sin ai_consent', null], ['con ai_consent', CONSENT]])(
    'el proceso muere preguntando a la IA, %s: vuelve a la revisión con sus filas y sus cambios, y cuenta lo gastado',
    async (_name, consent) => {
      const w = build(consent);
      await w.dieAt((die) => w.ask.mockImplementation(die));
      w.jobs.set(AI_JOB, 'failed');
      expect(await w.sweep()).toEqual(NOTHING);

      expect(w.run).toMatchObject({ status: 'ready', needs_input_reason: null, failure_code: null, ai_consent: consent });
      expect(w.shown()).toEqual(BEFORE);
      expect(w.old.map((t) => t.status)).toEqual(['pending', 'pending']);
      expect(w.source.ai_batches).toEqual([expect.objectContaining({ pages: [1, 2], status: 'failed', reason: 'skipped', calls: 1 })]);
      expect(w.source.ai_batches[0]).not.toHaveProperty('staged_from');
      // Its estimate, in the run's total and not in the first reading's.
      expect(w.run.ai_usage).toMatchObject({ total: 9_150, llm_tokens: 9_150, estimated_tokens: 9_000, has_estimates: true, since_consent: 150 });
      expect(w.run.stage_progress[0]).toMatchObject({ status: 'done' });
      expect(w.ask).toHaveBeenCalledTimes(1);
      expect(w.queue.add).not.toHaveBeenCalled();
      expect(w.validate).not.toHaveBeenCalled();
      expect(w.hooks.afterMove).toHaveBeenCalledTimes(1);

      await w.sweep();
      expect(w.hooks.afterMove).toHaveBeenCalledTimes(1);
      expect(w.run.ai_usage.total).toBe(9_150);
    },
  );

  it('con «Quedaron páginas sin leer» y ya dentro del máximo: vuelve sin tarjeta, sin motivo y sin la marca de «parte 1» (u5-43)', async () => {
    const w = build();
    Object.assign(w.run, {
      split_group_id: '00000000-0000-4000-8000-000000000543', split_part: 1,
      error_detail: { row_limit: { rows: 51_000, max: 50_000, split_max: 100_000, can_split: null }, split_waits: 'unsolved_pages' },
    });
    const card = w.db.insert('import_decisions', { run_id: 1, store_id: STORE, organization_id: ORG, table_id: null, kind: 'row_limit', impact: 'high', status: 'open', options: [] });
    await w.sweep();
    expect(w.run).toMatchObject({ status: 'ready', needs_input_reason: null, split_group_id: null, split_part: null });
    expect(w.run.error_detail).toEqual({});
    expect(card.status).toBe('obsolete');
  });

  it('un lote que no se llegó a pedir se cierra sin gasto', async () => {
    const w = build();
    await w.sweep();
    expect(w.run).toMatchObject({ status: 'ready' });
    expect(w.source.ai_batches).toMatchObject([{ status: 'failed', calls: 0 }]);
    expect(w.run.ai_usage).toMatchObject({ total: 150, entries: [] });
  });

  it.each([
    ['su job espera', AI_JOB, 'delayed'],
    ['su job lee', AI_JOB, 'active'],
    ['la pasada final espera', AFTER_JOB, 'waiting'],
  ])('%s → no toca nada', async (_name, id, state) => {
    const w = build();
    w.jobs.set(id, state);
    await w.sweep();
    expect(w.run.status).toBe('analyzing');
    expect(w.source.ai_batches).toMatchObject([{ status: 'in_flight' }]);
    expect(w.old.map((t) => t.status)).toEqual(['rereading', 'rereading']);
  });

  it('BullMQ no responde, o la importación acaba de moverse → no decide', async () => {
    const w = build();
    w.queue.getJob.mockRejectedValue(new Error('redis down'));
    await w.sweep();
    expect(w.run.status).toBe('analyzing');

    const rescued = await inStore(() =>
      w.rescue.rescue({ ...(w.run as any) }, { accepted_at: AT, cutoff: new Date(Date.now() - 10 * IMPORT_AI_ORPHAN_SILENCE_MS) }),
    );
    expect(rescued).toBe(false);
    expect(w.source.ai_batches).toMatchObject([{ status: 'in_flight' }]);
  });

  describe('el proceso muere cambiando las filas de la página', () => {
    it('escribiendo las nuevas: se descartan y quedan las de antes, una sola vez', async () => {
      const w = build();
      await w.dieAt((die) => {
        const real = w.repo.insertChunk.bind(w.repo);
        let n = 0;
        // The first new table is written; the second one stays without rows.
        w.repo.insertChunk = ((...args: Parameters<typeof real>) => (++n === 2 ? die() : real(...args))) as never;
      });
      expect(w.db.rows('import_tables')).toHaveLength(4);
      await w.sweep();

      expect(w.run.status).toBe('ready');
      expect(w.db.rows('import_tables')).toEqual(w.old);
      expect(w.shown()).toEqual(BEFORE);
      expect(w.db.rows('import_staging_rows')).toHaveLength(2);
      // This answer did arrive: its real spend, not the estimate again.
      expect(w.run.ai_usage).toMatchObject({ total: 300 });
      expect(w.run.ai_usage.has_estimates).toBeUndefined();
      expect(w.source.ai_batches).toMatchObject([{ status: 'failed', tokens_in: 90, tokens_out: 60, calls: 1 }]);
    });

    it('justo antes del cambio, que va en una sola transacción: quedan las de antes', async () => {
      const w = build();
      await w.dieAt((die) => void (w.prisma.$transaction = die));
      await w.sweep();
      expect(w.shown()).toEqual(BEFORE);
      expect(w.db.rows('import_tables')).toHaveLength(2);
    });

    it('justo después, sin validar: quedan solo las nuevas, y se validan', async () => {
      const w = build();
      let dead = true;
      await w.dieAt((die) => void w.validate.mockImplementation(() => (dead ? die() : Promise.resolve())));
      dead = false;
      w.validate.mockClear();
      await w.sweep();

      expect(w.run.status).toBe('ready');
      expect(w.shown()).toEqual(['nuevo 1', 'nuevo 2']);
      const fresh = w.db.rows('import_tables').filter((t) => t.table_key.startsWith('ai-'));
      expect(fresh.map((t) => t.status)).toEqual(['pending', 'pending']);
      expect(w.validate.mock.calls.map(([, id]) => id)).toEqual(fresh.map((t) => t.id));
      expect(w.source.ai_batches).toMatchObject([{ status: 'saved', pages: [1, 2] }]);
      expect(w.run.ai_usage.total).toBe(300);
    });
  });

  describe('u5-29 · el gasto de un lote partido en dos', () => {
    const usage = { promptTokens: 90, completionTokens: 60, totalTokens: 150, calls: 1 };
    /** The first call of the batch is cut: its two pages are asked one by one. */
    const cut = () => Object.assign(new AiExtractionError('truncated', 'cortada'), { usage });

    it('la segunda mitad muere sin responder: cuentan la llamada cortada, la primera mitad y el estimado de la segunda', async () => {
      const w = build();
      await w.dieAt((die) => {
        const answer = w.ask.getMockImplementation()!;
        w.ask.mockRejectedValueOnce(cut()).mockImplementationOnce(answer).mockImplementationOnce(die);
      });
      expect(w.ask).toHaveBeenCalledTimes(3);
      await w.sweep();
      expect(w.run.status).toBe('ready');
      // 150 before + 150 + 150 + half of 9 000.
      expect(w.run.ai_usage).toMatchObject({ total: 4_950, llm_tokens: 4_950, estimated_tokens: 4_500, has_estimates: true, since_consent: 150 });
      expect(w.run.ai_usage.entries.map((e: any) => e.total_tokens)).toEqual([150, 150, 4_500]);
      expect(w.source.ai_batches).toEqual([expect.objectContaining({ status: 'failed', calls: 3 })]);
      expect(w.source.ai_batches[0]).not.toHaveProperty('asked');
      expect(w.shown()).toEqual(BEFORE);
      await w.sweep();
      expect(w.run.ai_usage.total).toBe(4_950);
    });

    it('las tres respondieron y el proceso muere escribiendo: cada una cuenta una vez, sin estimados', async () => {
      const w = build();
      await w.dieAt((die) => {
        w.ask.mockRejectedValueOnce(cut());
        w.repo.insertChunk = die as never;
      });
      await w.sweep();
      expect(w.run.ai_usage.total).toBe(600);
      expect(w.run.ai_usage.has_estimates).toBeUndefined();
      expect(w.source.ai_batches).toMatchObject([{ status: 'failed', calls: 3 }]);
    });

    it('la respuesta llegó y su gasto no se pudo guardar: al cerrar cuenta su estimado', async () => {
      const w = build();
      const answer = w.ask.getMockImplementation()!;
      const real = w.prisma.import_runs.updateMany;
      w.ask.mockImplementationOnce(async () => {
        let left = 1;
        w.prisma.import_runs.updateMany = async (args: any) => {
          if (left-- > 0) throw new Error('db down');
          return real(args);
        };
        return answer();
      });
      expect(await w.read()).toEqual({ outcome: 'read' });
      expect(w.run.ai_usage).toMatchObject({ total: 9_150, estimated_tokens: 9_000 });
      expect(w.source.ai_batches).toEqual([expect.objectContaining({ status: 'failed' })]);
      expect(w.source.ai_batches[0]).not.toHaveProperty('asked');
      expect(w.shown()).toEqual(BEFORE);
    });
  });

  it('u5-29: una tabla que no se pudo validar ni preguntar no se queda muda: el barrido siguiente la deja en revisión', async () => {
    const w = build();
    w.validate.mockRejectedValue(new Error('validator down'));
    const ensure = jest.spyOn(w.decisions, 'ensure').mockRejectedValue(new Error('db down'));
    await expect(w.read()).rejects.toThrow('IMPORT_REREAD_NOT_CLOSED');
    w.jobs.set(AI_JOB, 'failed');
    // Still down: the import does not go back to its preview with a table nobody explains.
    await w.sweep();
    expect(w.run.status).toBe('analyzing');
    expect(w.hooks.afterMove).not.toHaveBeenCalled();

    ensure.mockRestore();
    await w.sweep();
    expect(w.run).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    const fresh = w.db.rows('import_tables').filter((t) => t.table_key.startsWith('ai-'));
    expect(fresh.map((t) => t.status)).toEqual(['pending', 'pending']);
    expect(w.db.rows('import_decisions', { status: 'open' }).map((d) => [d.kind, d.table_id])).toEqual(fresh.map((t) => ['target', t.id]));
    expect(w.shown()).toEqual(['nuevo 1', 'nuevo 2']);
    expect(w.ask).toHaveBeenCalledTimes(1);
    expect(w.hooks.afterMove).toHaveBeenCalledTimes(1);
  });

  it('una página nueva sin módulo: el rescate no la devuelve a revisión sin su pregunta (u5-43)', async () => {
    const w = build();
    const table = w.db.insert('import_tables', { run_id: 1, store_id: STORE, organization_id: ORG, source_id: 11, table_key: 'ai-p3', status: 'pending', target_key: null, row_count: 1, column_map: [{ column_index: 0, header: 'Producto' }] });
    w.db.insert('import_staging_rows', { run_id: 1, store_id: STORE, organization_id: ORG, table_id: table.id, row_number: 1, row_ref: '11:ai-p3:f1', raw: { cells: ['nuevo 3'] } });
    const closing = jest.spyOn(ImportStagingWriterService.prototype, 'closeAiRead').mockRejectedValue(new Error('db down'));
    const ensure = jest.spyOn(w.decisions, 'ensure').mockRejectedValue(new Error('db down'));
    try {
      await w.sweep();
      expect(w.run.status).toBe('analyzing');
      ensure.mockRestore();
      await w.sweep();
    } finally {
      closing.mockRestore();
    }
    expect(w.run).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    expect(w.db.rows('import_decisions', { status: 'open' }).map((d) => [d.kind, d.table_id])).toEqual([['target', table.id]]);
  });

  it('u6-23: la revisión de las otras páginas de la factura quedó a medias: la tabla no vuelve como revisada con el mismo número de filas', async () => {
    const w = build();
    // Page 1 was replaced in an earlier batch; table 2 kept its rows and its count.
    w.source.ai_batches = [{ ...w.batch([1]), status: 'saved' }, w.batch([2])];
    await w.sweep();
    expect(w.validate.mock.calls.map(([, id]) => id)).toEqual(expect.arrayContaining(w.old.map((t) => t.id)));
    expect(w.run.status).toBe('ready');

    const down = build();
    down.source.ai_batches = [{ ...down.batch([1]), status: 'saved' }, down.batch([2])];
    down.validate.mockRejectedValue(new Error('validator down'));
    await down.sweep();
    expect(down.run).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    expect(down.db.rows('import_decisions', { status: 'open' }).map((d) => d.table_id)).toEqual(down.old.map((t) => t.id));
  });

  it('u6-23: una tabla imposible de cerrar en 5 barridos → una sola alerta, sin datos del archivo, y se sigue intentando', async () => {
    const w = build();
    w.old[0].row_count = 5;
    w.validate.mockRejectedValue(new Error('No existe «corregido 1»'));
    const ensure = jest.spyOn(w.decisions, 'ensure').mockRejectedValue(new Error('No existe «corregido 1»'));
    for (let i = 0; i < 5; i += 1) await w.sweep();
    expect(w.run.status).toBe('analyzing');
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    const [alert] = w.alerts.capture.mock.calls[0];
    expect(alert).toMatchObject({ errorType: 'IMPORT_REREAD_NOT_CLOSED', storeId: STORE, organizationId: ORG, details: { run_id: 1, tries: 3 } });
    expect(JSON.stringify(alert)).not.toMatch(/corregido|Producto/);
    // Its spend does not grow with each try.
    expect(w.run.ai_usage.total).toBe(150);

    ensure.mockRestore();
    await w.sweep();
    expect(w.run.status).toBe('needs_input');
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
  });

  it('u5-34: el proceso muere en el tercer intento, sin llegar a avisar → el siguiente avisa, y una sola vez', async () => {
    const w = build();
    w.old[0].row_count = 5;
    w.validate.mockRejectedValue(new Error('No existe «corregido 1»'));
    const ensure = jest.spyOn(w.decisions, 'ensure').mockRejectedValue(new Error('No existe «corregido 1»'));
    for (let i = 0; i < 2; i += 1) await w.sweep();
    expect(w.alerts.capture).not.toHaveBeenCalled();
    // The third one takes the import and nothing else of it is ever heard.
    let dead!: () => void;
    const died = new Promise<void>((resolve) => (dead = resolve));
    w.validate.mockImplementationOnce(() => {
      dead();
      return new Promise<never>(() => undefined);
    });
    void w.sweep();
    await died;
    expect(w.run.ai_usage.reread_rescue.tries).toBe(3);
    expect(w.alerts.capture).not.toHaveBeenCalled();

    for (let i = 0; i < 3; i += 1) await w.sweep();
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    expect(w.alerts.capture.mock.calls[0][0]).toMatchObject({ errorType: 'IMPORT_REREAD_NOT_CLOSED', details: { run_id: 1, tries: 3 } });
    ensure.mockRestore();
    await w.sweep();
    expect(w.run.status).toBe('needs_input');
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
  });

  it('u6-23: el proveedor rechazó la llamada sin cobrar y el proceso muere esperando: el gasto no sube', async () => {
    const w = build();
    const limited = new AiExtractionError('ai_failed', 'Too many requests', { success: false, error: 'Too many requests', failure_reason: 'rate_limited' } as never);
    w.ask.mockRejectedValue(limited);
    await w.dieAt((die) => (w.sleep.mockImplementation(die) as unknown as void));
    w.jobs.set(AI_JOB, 'failed');
    await w.sweep();
    expect(w.run.status).toBe('ready');
    expect(w.shown()).toEqual(BEFORE);
    expect(w.run.ai_usage).toMatchObject({ total: 150, since_consent: 150 });
    expect(w.source.ai_batches[0]).not.toHaveProperty('asked');
  });

  it('todo leído y la entrega final se perdió: vuelve a la revisión sin analizar otra vez', async () => {
    const w = build();
    w.source.ai_batches[0].status = 'saved';
    w.jobs.set(AI_JOB, 'completed');
    w.jobs.set(AFTER_JOB, 'failed');
    await w.sweep();
    expect(w.run.status).toBe('ready');
    expect(w.source.ai_batches).toMatchObject([{ status: 'saved' }]);
    expect(w.queue.add).not.toHaveBeenCalled();
  });

  it('con una decisión pendiente vuelve a needs_input(decisions); una tabla «No importar» sigue igual', async () => {
    const w = build();
    const out = w.table(1, { table_key: 'p1t2', status: 'skipped' });
    const card = w.db.insert('import_decisions', { run_id: 1, store_id: STORE, organization_id: ORG, table_id: w.old[0].id, kind: 'movement', impact: 'high' });
    await w.sweep();
    expect(w.run).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    expect(card.status).toBe('open');
    expect(out.status).toBe('skipped');
  });

  it('una tabla que cambió y no se puede validar pregunta su módulo: nunca se carga sin revisar', async () => {
    const w = build();
    w.old[0].row_count = 5; // Another page of it was already replaced.
    w.validate.mockRejectedValue(new Error('validator down'));
    await w.sweep();
    expect(w.run).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions' });
    expect(w.old.map((t) => t.status)).toEqual(['pending', 'pending']);
    expect(w.db.rows('import_decisions')).toMatchObject([
      { table_id: w.old[0].id, kind: 'target', status: 'open', options: [{ value: 'products', label: 'Productos' }, { value: 'skip' }] },
    ]);
  });

  it('dos rescates a la vez: uno solo mueve la importación y el gasto se cuenta una vez', async () => {
    const w = build();
    w.source.ai_batches[0].staged_from = [];
    await Promise.all([w.sweep(), w.sweep()]);
    expect(w.run.status).toBe('ready');
    expect(w.hooks.afterMove).toHaveBeenCalledTimes(1);
    expect(w.run.ai_usage.total).toBe(9_150);
  });

  it('sin la marca del run reconoce la relectura por sus lotes en vuelo; cancelada o con otra revisión no la toca', async () => {
    const w = build();
    delete w.run.ai_usage.reread;
    await w.sweep();
    expect(w.run.status).toBe('ready');

    const c = build();
    const target = { id: 1, store_id: STORE, revision: 4, ai_pause_seq: 0 };
    expect(await inStore(() => c.rescue.rescue({ ...target, revision: 3 }, { accepted_at: AT }))).toBe(false);
    expect(await inStore(() => c.rescue.rescue({ ...target, store_id: 8 }, { accepted_at: AT }))).toBe(false);
    c.run.status = 'cancelled';
    expect(await inStore(() => c.rescue.rescue(target, { accepted_at: AT }))).toBe(false);
    expect(c.source.ai_batches).toMatchObject([{ status: 'in_flight' }]);
  });
});
