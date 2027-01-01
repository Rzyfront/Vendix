import type { StageProgress } from '../contracts/imports-contract';
import { IMPORT_PROGRESS_EVENT } from '../contracts/imports-contract';
import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import {
  ImportProgressPublisher,
  buildImportProgressEvent,
} from './import-progress.publisher';
import { importEtaRange, importProgressSummary, importRunAiTokens } from './import-progress.event';
import { IMPORT_PROGRESS_TUNING } from './import-progress.constants';

/**
 * u2-09 · S6 · R6 (odd/tasks/importador-universal.md §13.1).
 *
 * Como dueño de una tienda que inicia una importación, quiero ver en vivo cómo
 * avanzan el análisis, la lectura con IA página por página, la precarga, la
 * carga y el deshacer, con un tiempo estimado en rango, y que nadie más de mi
 * tienda ni de otra tienda reciba ese avance, para que mis datos (conteos de
 * una nómina, nombres de archivo) no se expongan a quien no inició la
 * importación.
 *
 * Pasos: inicio un análisis → mi pestaña recibe `import.progress` con etapa,
 * porcentaje, contadores, rango de tiempo y la clave del texto; un cajero de
 * mi tienda y el personal de otra tienda conectados al mismo tiempo no reciben
 * nada.
 */

const PUBLIC_A = '11111111-1111-4111-8111-111111111111';
const PUBLIC_B = '22222222-2222-4222-8222-222222222222';
const PUBLIC_A2 = '33333333-3333-4333-8333-333333333333';

type Row = Record<string, any>;

const stage = (over: Partial<StageProgress> = {}): StageProgress => ({
  stage: 'validating',
  phase: 'analysis',
  status: 'running',
  unit: 'rows',
  done: 250,
  total: 1000,
  eta_seconds: 30,
  slow: false,
  message: 'Validando nomina_diciembre.xlsx',
  started_at: '2026-12-07T10:00:00.000Z',
  finished_at: null,
  ...over,
});

const COUNTERS = {
  created: 3,
  updated: 1,
  skipped: 0,
  errors: 2,
  reverted: 0,
  blocked: 0,
  ai_tokens: 1200,
};

function runRow(over: Row = {}): Row {
  return {
    store_id: 7,
    user_id: 42,
    public_id: PUBLIC_A,
    status: 'analyzing',
    needs_input_reason: null,
    counters: COUNTERS,
    stage_progress: [],
    ...over,
  };
}

/** `import_runs.findFirst` over rows, matching `where` like the scoped client. */
function fakePrisma(rows: Row[]) {
  return {
    import_runs: {
      findFirst: jest.fn(async ({ where, select }: Row) => {
        const row = rows.find((r) =>
          Object.entries(where).every(([k, v]) => r[k] === v),
        );
        if (!row) return null;
        return Object.fromEntries(
          Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]),
        );
      }),
    },
  };
}

function fakeSse() {
  return { push: jest.fn(), pushToUser: jest.fn() };
}

describe('buildImportProgressEvent (v2)', () => {
  it('lleva solo los campos del contrato: sin mensajes, fechas ni nombres de archivo', () => {
    const event = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'analyzing',
      needs_input_reason: null,
      counters: { ...COUNTERS, secret: 'x' },
      stage_progress: [
        stage({ stage: 'reading', status: 'done', done: 10, total: 10 }),
        stage(),
        stage({ stage: 'preview', phase: 'preload', status: 'pending', done: 0, total: null }),
      ],
    });
    expect(event).toEqual({
      type: IMPORT_PROGRESS_EVENT,
      public_id: PUBLIC_A,
      status: 'analyzing',
      needs_input_reason: null,
      stage: 'validating',
      percent: 25,
      counters: COUNTERS,
      eta_range: importEtaRange(30),
      message_key: 'imports.progress.validating',
    });
    expect(JSON.stringify(event)).not.toContain('nomina');
    expect(JSON.stringify(event)).not.toContain('secret');
  });

  it('el evento de una fuente lleva su source_id y el de una tabla su target', () => {
    const reading = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'analyzing',
      stage_progress: [
        stage({ stage: 'reading', unit: 'pages', done: 4, total: 12, source_id: 31 }),
      ],
    });
    expect(reading).toMatchObject({ stage: 'reading', source_id: 31, percent: 33 });
    expect(reading).not.toHaveProperty('target');

    const apply = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'applying',
      stage_progress: [
        stage({ stage: 'apply', phase: 'apply', done: 100, total: 400, target: 'products', source_id: 31 }),
      ],
    });
    expect(apply).toMatchObject({ stage: 'apply', target: 'products', source_id: 31, percent: 25 });
    expect(apply).not.toHaveProperty('load_modules');

    const modules = [
      { target: 'products', state: 'loading', written: 98, errors: 2, file_name: 'nomina.xlsx' },
      { target: 'customers', state: 'waiting' },
      { target: 'nope', state: 'waiting' },
      null,
    ] as unknown as StageProgress['modules'];
    const stages = [stage({ stage: 'apply', phase: 'apply', done: 100, total: 400, target: 'products', modules })];
    expect(buildImportProgressEvent({ public_id: PUBLIC_A, status: 'applying', stage_progress: stages }).load_modules).toEqual([
      { target: 'products', state: 'loading', written: 98, errors: 2 },
      { target: 'customers', state: 'waiting' },
    ]);
    expect(buildImportProgressEvent({ public_id: PUBLIC_A, status: 'completed', stage_progress: stages })).not.toHaveProperty('load_modules');
  });

  it('descarta un source_id o un target que no son válidos', () => {
    const event = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'applying',
      stage_progress: [
        stage({ stage: 'apply', phase: 'apply', source_id: -1, target: 'nomina' as any }),
      ],
    });
    expect(event).not.toHaveProperty('source_id');
    expect(event).not.toHaveProperty('target');
  });

  it('carril IA: «Leyendo la página N de M» llega por el stream con las páginas de la fuente en curso', () => {
    const event = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'analyzing',
      stage_progress: [
        stage({ stage: 'reading', unit: 'pages', done: 12, total: 40, source_id: 5, pages_done: 3, pages_total: 12 }),
      ],
    });
    // percent = páginas del carril (12 de 40); N de M = páginas de ESA fuente (3 de 12).
    expect(event).toMatchObject({
      message_key: 'imports.progress.reading_ai',
      percent: 30,
      source_id: 5,
      pages_done: 3,
      pages_total: 12,
    });
  });

  it('carril IA: sin fuente, fuera del carril o con páginas inválidas no viaja «N de M»', () => {
    const build = (s: StageProgress) =>
      buildImportProgressEvent({ public_id: PUBLIC_A, status: 'analyzing', stage_progress: [s] });
    const noSource = build(stage({ stage: 'reading', unit: 'pages', pages_done: 1, pages_total: 2 }));
    const notAi = build(stage({ stage: 'reading', unit: 'bytes', source_id: 5, pages_done: 1, pages_total: 2 }));
    const over = build(stage({ stage: 'reading', unit: 'pages', source_id: 5, pages_done: 3, pages_total: 2 }));
    const zero = build(stage({ stage: 'reading', unit: 'pages', source_id: 5, pages_done: 0, pages_total: 0 }));
    for (const event of [noSource, notAi, over, zero]) {
      expect(event).not.toHaveProperty('pages_done');
      expect(event).not.toHaveProperty('pages_total');
    }
  });

  it('etapas visibles: análisis, precarga, carga y deshacer tienen su clave', () => {
    const keyOf = (status: any, s: StageProgress) =>
      buildImportProgressEvent({ public_id: PUBLIC_A, status, stage_progress: [s] }).message_key;
    expect(keyOf('analyzing', stage({ stage: 'reading', unit: 'bytes' }))).toBe('imports.progress.reading');
    expect(keyOf('analyzing', stage({ stage: 'classifying', unit: 'tables' }))).toBe('imports.progress.classifying');
    expect(keyOf('analyzing', stage({ stage: 'preview', phase: 'preload' }))).toBe('imports.progress.preview');
    expect(keyOf('applying', stage({ stage: 'apply', phase: 'apply', target: 'customers' }))).toBe('imports.progress.apply');
    expect(keyOf('reverting', stage({ stage: 'revert', phase: 'revert', target: 'customers' }))).toBe('imports.progress.revert');
  });

  it('en cola: clave propia, 0 % y sin estimado', () => {
    const event = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'queued',
      stage_progress: [stage({ stage: 'apply', phase: 'apply', status: 'pending', done: 0, total: null })],
    });
    expect(event).toMatchObject({ message_key: 'imports.progress.queued', percent: 0, eta_range: null, stage: 'apply' });
  });

  it('en cola tras el análisis: la etapa es la carga, no la última del análisis', () => {
    const event = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'queued',
      stage_progress: [
        stage({ stage: 'reading', status: 'done', done: 10, total: 10 }),
        stage({ stage: 'validating', status: 'done', done: 10, total: 10 }),
      ],
    });
    expect(event).toMatchObject({ stage: 'apply', message_key: 'imports.progress.queued', percent: 0 });
  });

  it('counters.ai_tokens («IA usada») sale del uso de IA del run mientras se lee', () => {
    const event = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'analyzing',
      counters: { created: 0 },
      ai_usage: { total: 30_000, llm_tokens: 30_000, since_consent: 30_000, entries: [] },
      stage_progress: [stage({ stage: 'reading', unit: 'pages', done: 4, total: 12 })],
    });
    expect(event.counters.ai_tokens).toBe(30_000);
    expect(importRunAiTokens({ ai_tokens: 50 }, { total: 20 })).toBe(50);
    expect(importRunAiTokens(null, { llm_tokens: 7 })).toBe(7);
    expect(importRunAiTokens({}, 'x')).toBe(0);
  });

  it('«tardando más»: la clave de la etapa lleva .slow', () => {
    const event = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'applying',
      stage_progress: [stage({ stage: 'apply', phase: 'apply', slow: true })],
    });
    expect(event.message_key).toBe('imports.progress.apply.slow');
  });

  it('fuera de las etapas de trabajo usa la clave del estado y el motivo, 100 % y sin estimado', () => {
    const event = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'needs_input',
      needs_input_reason: 'ai_quota',
      stage_progress: [stage({ status: 'done', done: 1000 })],
    });
    expect(event).toMatchObject({
      needs_input_reason: 'ai_quota',
      percent: 100,
      eta_range: null,
      message_key: 'imports.status.needs_input.ai_quota',
    });
    const failed = buildImportProgressEvent({
      public_id: PUBLIC_A,
      status: 'failed',
      needs_input_reason: 'ai_quota',
      stage_progress: [stage({ status: 'failed' })],
    });
    expect(failed).toMatchObject({ needs_input_reason: null, message_key: 'imports.status.failed', eta_range: null });
  });

  it('sin etapas reportadas usa la etapa de su fase y contadores en cero', () => {
    expect(
      buildImportProgressEvent({ public_id: PUBLIC_A, status: 'queued', stage_progress: null }),
    ).toMatchObject({ stage: 'apply', percent: 0, counters: { created: 0, ai_tokens: 0 } });
    expect(
      buildImportProgressEvent({ public_id: PUBLIC_A, status: 'reverting', stage_progress: [{ junk: 1 }] }),
    ).toMatchObject({ stage: 'revert', message_key: 'imports.progress.revert' });
  });
});

describe('importEtaRange', () => {
  it('es un rango redondeado alrededor del estimado, nunca al segundo', () => {
    expect(importEtaRange(90)).toEqual([60, 120]);
    expect(importEtaRange(30)).toEqual([30, 40]);
    expect(importEtaRange(1200)).toEqual([960, 1500]);
    for (const seconds of [5, 45, 300, 7200]) {
      const [low, high] = importEtaRange(seconds)!;
      expect(high).toBeGreaterThan(low);
    }
  });

  it('sin estimado no hay rango', () => {
    expect(importEtaRange(null)).toBeNull();
    expect(importEtaRange(0)).toBeNull();
    expect(importEtaRange(Number.NaN)).toBeNull();
  });
});

describe('importProgressSummary (respaldo por polling)', () => {
  it('la vista del run da el mismo rango y clave que el stream', () => {
    const state = {
      public_id: PUBLIC_A,
      status: 'applying' as const,
      stage_progress: [stage({ stage: 'apply', phase: 'apply', eta_seconds: 90 })],
    };
    expect(importProgressSummary(state)).toEqual({
      eta_range: buildImportProgressEvent(state).eta_range,
      message_key: 'imports.progress.apply',
    });
  });
});

describe('ImportProgressPublisher', () => {
  afterEach(() => jest.restoreAllMocks());

  it('publica solo en el subject del autor del run, nunca en el de la tienda', async () => {
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(sse as any, fakePrisma([runRow()]) as any);

    expect(await publisher.publish({ public_id: PUBLIC_A, store_id: 7 }, 'analyzing', [stage()])).toBe(true);

    expect(sse.push).not.toHaveBeenCalled();
    expect(sse.pushToUser).toHaveBeenCalledTimes(1);
    const [storeId, userId, payload] = sse.pushToUser.mock.calls[0];
    expect([storeId, userId]).toEqual([7, 42]);
    expect(payload).toMatchObject({ type: 'import.progress', public_id: PUBLIC_A, counters: COUNTERS });
    // sin `id`: la campana lo ignora
    expect(payload).not.toHaveProperty('id');
  });

  it('el destinatario sale del run guardado, no de quien llama', async () => {
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(sse as any, fakePrisma([runRow({ user_id: 55 })]) as any);

    await publisher.publish({ public_id: PUBLIC_A, store_id: 7, user_id: 42 } as any, 'analyzing', [stage()]);

    expect(sse.pushToUser.mock.calls.map((c) => c[1])).toEqual([55]);
  });

  it('estado, motivo y contadores salen del run (el ejecutor puede tenerlos viejos)', async () => {
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(
      sse as any,
      fakePrisma([runRow({ status: 'needs_input', needs_input_reason: 'ai_quota' })]) as any,
    );

    await publisher.publish({ public_id: PUBLIC_A, store_id: 7 }, 'analyzing', [stage()]);

    expect(sse.pushToUser.mock.calls[0][2]).toMatchObject({
      status: 'needs_input',
      needs_input_reason: 'ai_quota',
      counters: { ai_tokens: 1200 },
    });
  });

  it('el chip «IA usada» del autor sube con el uso de IA guardado del run', async () => {
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(
      sse as any,
      fakePrisma([runRow({ counters: { ...COUNTERS, ai_tokens: 0 }, ai_usage: { total: 4_500 } })]) as any,
    );

    await publisher.publish({ public_id: PUBLIC_A, store_id: 7 }, 'analyzing', [stage()]);

    expect(sse.pushToUser.mock.calls[0][2].counters.ai_tokens).toBe(4_500);
  });

  it('un job de una revisión superada no publica sus etapas sobre la nueva', async () => {
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(sse as any, fakePrisma([runRow({ revision: 3 })]) as any);

    expect(await publisher.publish({ public_id: PUBLIC_A, store_id: 7, revision: 2 }, 'analyzing', [stage()])).toBe(false);
    expect(await publisher.publishPersisted({ public_id: PUBLIC_A, store_id: 7, revision: 2 })).toBe(false);
    expect(sse.pushToUser).not.toHaveBeenCalled();

    expect(await publisher.publish({ public_id: PUBLIC_A, store_id: 7, revision: 3 }, 'analyzing', [stage()])).toBe(true);
    expect(sse.pushToUser).toHaveBeenCalledTimes(1);
  });

  it('cancelado en la fila pero el job aún reporta: el mismo momento sigue limitado sin leer la fila', async () => {
    jest.spyOn(Date, 'now').mockImplementation(() => 1_000_000);
    const sse = fakeSse();
    const prisma = fakePrisma([runRow({ status: 'cancelled' })]);
    const publisher = new ImportProgressPublisher(sse as any, prisma as any);
    const ref = { public_id: PUBLIC_A, store_id: 7 };

    expect(await publisher.publish(ref, 'analyzing', [stage({ done: 100 })])).toBe(true);
    expect(sse.pushToUser.mock.calls[0][2].status).toBe('cancelled');
    expect(await publisher.publish(ref, 'analyzing', [stage({ done: 200 })])).toBe(false);
    expect(prisma.import_runs.findFirst).toHaveBeenCalledTimes(1);
    // El cierre del job (estado final) siempre sale.
    expect(await publisher.publish(ref, 'cancelled', [stage({ done: 200 })])).toBe(true);
  });

  it('un run de otra tienda (o inexistente) no se publica', async () => {
    const sse = fakeSse();
    const prisma = fakePrisma([runRow()]);
    const publisher = new ImportProgressPublisher(sse as any, prisma as any);

    expect(await publisher.publish({ public_id: PUBLIC_A, store_id: 8 }, 'analyzing', [stage()])).toBe(false);
    expect(await publisher.publish({ public_id: PUBLIC_B, store_id: 7 }, 'analyzing', [stage()])).toBe(false);
    expect(prisma.import_runs.findFirst.mock.calls[0][0].where).toEqual({ store_id: 8, public_id: PUBLIC_A });
    expect(sse.pushToUser).not.toHaveBeenCalled();
  });

  it('una fila que no es de la tienda pedida no se publica aunque el cliente la devuelva', async () => {
    const sse = fakeSse();
    const prisma = { import_runs: { findFirst: jest.fn(async () => ({ ...runRow(), store_id: 9 })) } };
    const publisher = new ImportProgressPublisher(sse as any, prisma as any);

    expect(await publisher.publish({ public_id: PUBLIC_A, store_id: 7 }, 'analyzing', [stage()])).toBe(false);
    expect(sse.pushToUser).not.toHaveBeenCalled();
  });

  it('rechaza referencias inválidas sin consultar', async () => {
    const sse = fakeSse();
    const prisma = fakePrisma([runRow()]);
    const publisher = new ImportProgressPublisher(sse as any, prisma as any);

    expect(await publisher.publish({ public_id: '', store_id: 7 }, 'analyzing', [stage()])).toBe(false);
    expect(await publisher.publish({ public_id: PUBLIC_A, store_id: 0 }, 'analyzing', [stage()])).toBe(false);
    expect(await publisher.publish(null as any, 'analyzing', [stage()])).toBe(false);
    expect(prisma.import_runs.findFirst).not.toHaveBeenCalled();
    expect(sse.pushToUser).not.toHaveBeenCalled();
  });

  it('el mismo momento sale como máximo cada publishMinIntervalMs y sin leer la fila', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const sse = fakeSse();
    const prisma = fakePrisma([runRow()]);
    const publisher = new ImportProgressPublisher(sse as any, prisma as any);
    const ref = { public_id: PUBLIC_A, store_id: 7 };

    expect(await publisher.publish(ref, 'analyzing', [stage({ done: 100 })])).toBe(true);
    now += IMPORT_PROGRESS_TUNING.publishMinIntervalMs - 1;
    expect(await publisher.publish(ref, 'analyzing', [stage({ done: 200 })])).toBe(false);
    expect(prisma.import_runs.findFirst).toHaveBeenCalledTimes(1);
    now += 1;
    expect(await publisher.publish(ref, 'analyzing', [stage({ done: 300 })])).toBe(true);
    expect(sse.pushToUser).toHaveBeenCalledTimes(2);
  });

  it('una etapa, fuente, tabla o «tardando más» nuevos salen al instante', async () => {
    jest.spyOn(Date, 'now').mockImplementation(() => 1_000_000);
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(sse as any, fakePrisma([runRow()]) as any);
    const ref = { public_id: PUBLIC_A, store_id: 7 };
    const page = (over: Partial<StageProgress>) =>
      stage({ stage: 'reading', unit: 'pages', source_id: 1, ...over });

    await publisher.publish(ref, 'analyzing', [page({ done: 1 })]);
    await publisher.publish(ref, 'analyzing', [page({ done: 2, source_id: 2 })]);
    await publisher.publish(ref, 'analyzing', [page({ done: 3, source_id: 2, slow: true })]);
    await publisher.publish(ref, 'analyzing', [stage({ stage: 'detecting', unit: 'tables' })]);
    await publisher.publish(ref, 'applying', [stage({ stage: 'apply', phase: 'apply', target: 'products' })]);
    await publisher.publish(ref, 'applying', [stage({ stage: 'apply', phase: 'apply', target: 'customers' })]);

    expect(sse.pushToUser).toHaveBeenCalledTimes(6);
    expect(sse.pushToUser.mock.calls.map((c) => c[2].source_id)).toEqual([1, 2, 2, undefined, undefined, undefined]);
  });

  it('el final de una fase siempre sale y suelta la memoria del run', async () => {
    jest.spyOn(Date, 'now').mockImplementation(() => 1_000_000);
    const rows = [runRow()];
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(sse as any, fakePrisma(rows) as any);
    const ref = { public_id: PUBLIC_A, store_id: 7 };

    await publisher.publish(ref, 'analyzing', [stage()]);
    expect(publisher.trackedRuns).toBe(1);
    rows[0].status = 'ready';
    await publisher.publish(ref, 'ready', [stage({ status: 'done', done: 1000 })]);

    expect(sse.pushToUser.mock.calls.at(-1)?.[2]).toMatchObject({ status: 'ready', percent: 100, message_key: 'imports.status.ready' });
    expect(publisher.trackedRuns).toBe(0);
  });

  it('publishPersisted manda el run como quedó guardado (etapas incluidas) al terminar un job', async () => {
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(
      sse as any,
      fakePrisma([
        runRow({
          status: 'completed',
          stage_progress: [stage({ stage: 'apply', phase: 'apply', status: 'done', done: 409, total: 409, target: 'products' })],
        }),
      ]) as any,
    );

    expect(await publisher.publishPersisted({ public_id: PUBLIC_A, store_id: 7 })).toBe(true);
    expect(sse.pushToUser.mock.calls[0].slice(0, 2)).toEqual([7, 42]);
    expect(sse.pushToUser.mock.calls[0][2]).toMatchObject({
      status: 'completed',
      stage: 'apply',
      target: 'products',
      percent: 100,
      message_key: 'imports.status.completed',
      counters: COUNTERS,
    });
  });

  it('deshacer: la barra por tabla llega al autor con su target', async () => {
    const sse = fakeSse();
    const publisher = new ImportProgressPublisher(sse as any, fakePrisma([runRow({ status: 'reverting' })]) as any);

    await publisher.publish({ public_id: PUBLIC_A, store_id: 7 }, 'reverting', [
      stage({ stage: 'revert', phase: 'revert', target: 'customers', done: 50, total: 200, eta_seconds: 60 }),
    ]);

    expect(sse.pushToUser.mock.calls[0][2]).toMatchObject({
      status: 'reverting',
      stage: 'revert',
      target: 'customers',
      percent: 25,
      message_key: 'imports.progress.revert',
      eta_range: importEtaRange(60),
    });
  });

  it('nunca lanza: un fallo de la consulta o del hub SSE solo devuelve false', async () => {
    const failing = { import_runs: { findFirst: jest.fn(async () => { throw new Error('db down'); }) } };
    const publisher = new ImportProgressPublisher(fakeSse() as any, failing as any);
    await expect(publisher.publish({ public_id: PUBLIC_A, store_id: 7 }, 'analyzing', [stage()])).resolves.toBe(false);
    await expect(publisher.publishPersisted({ public_id: PUBLIC_A, store_id: 7 })).resolves.toBe(false);

    const sse = fakeSse();
    sse.pushToUser.mockImplementation(() => {
      throw new Error('hub down');
    });
    const other = new ImportProgressPublisher(sse as any, fakePrisma([runRow()]) as any);
    await expect(other.publish({ public_id: PUBLIC_A, store_id: 7 }, 'analyzing', [stage()])).resolves.toBe(false);
  });

  it('la memoria de runs seguidos está acotada', async () => {
    const rows = Array.from({ length: IMPORT_PROGRESS_TUNING.publishTrackedRunsMax + 5 }, (_, i) =>
      runRow({ public_id: `run-${i}` }),
    );
    const publisher = new ImportProgressPublisher(fakeSse() as any, fakePrisma(rows) as any);
    for (const row of rows) {
      await publisher.publish({ public_id: row.public_id, store_id: 7 }, 'analyzing', [stage()]);
    }
    expect(publisher.trackedRuns).toBe(IMPORT_PROGRESS_TUNING.publishTrackedRunsMax);
  });
});

describe('ImportProgressPublisher · dos tiendas y dos usuarios (hub SSE real)', () => {
  /**
   * Tienda A (7): el dueño (42) inicia el run y un cajero (43) está conectado.
   * Tienda B (8): su personal está conectado, incluido un usuario con el MISMO
   * id 42 (los ids de usuario no son la llave de aislamiento por sí solos).
   */
  function connect() {
    const hub = new NotificationsSseService();
    const received: Record<string, Row[]> = {};
    const listen = (key: string, subject: { subscribe: (fn: (e: Row) => void) => unknown }) => {
      received[key] = [];
      subject.subscribe((event) => received[key].push(event));
    };
    listen('A:store', hub.getOrCreate(7));
    listen('A:42', hub.getOrCreateForUser(7, 42));
    listen('A:43', hub.getOrCreateForUser(7, 43));
    listen('B:store', hub.getOrCreate(8));
    listen('B:42', hub.getOrCreateForUser(8, 42));
    listen('B:44', hub.getOrCreateForUser(8, 44));
    const rows = [
      runRow({ public_id: PUBLIC_A, store_id: 7, user_id: 42 }),
      runRow({ public_id: PUBLIC_A2, store_id: 7, user_id: 43, counters: { created: 9 } }),
      runRow({ public_id: PUBLIC_B, store_id: 8, user_id: 44 }),
    ];
    return { publisher: new ImportProgressPublisher(hub, fakePrisma(rows) as any), received };
  }

  const progressOf = (received: Record<string, Row[]>, key: string) =>
    received[key].filter((e) => e.type === IMPORT_PROGRESS_EVENT).map((e) => e.public_id);

  it('el SSE de un run de la tienda A no llega a B ni a otro usuario de A', async () => {
    const { publisher, received } = connect();

    await publisher.publish({ public_id: PUBLIC_A, store_id: 7 }, 'analyzing', [stage()]);
    await publisher.publish({ public_id: PUBLIC_A, store_id: 7 }, 'analyzing', [stage({ stage: 'detecting', unit: 'tables' })]);
    await publisher.publishPersisted({ public_id: PUBLIC_A, store_id: 7 });

    expect(progressOf(received, 'A:42')).toEqual([PUBLIC_A, PUBLIC_A, PUBLIC_A]);
    expect(progressOf(received, 'A:43')).toEqual([]);
    expect(progressOf(received, 'A:store')).toEqual([]);
    expect(progressOf(received, 'B:42')).toEqual([]);
    expect(progressOf(received, 'B:44')).toEqual([]);
    expect(progressOf(received, 'B:store')).toEqual([]);
  });

  it('cada autor recibe solo su run: el cajero de A el suyo y el usuario de B el de B', async () => {
    const { publisher, received } = connect();

    await publisher.publish({ public_id: PUBLIC_A2, store_id: 7 }, 'applying', [stage({ stage: 'apply', phase: 'apply', target: 'products' })]);
    await publisher.publish({ public_id: PUBLIC_B, store_id: 8 }, 'analyzing', [stage()]);

    expect(progressOf(received, 'A:43')).toEqual([PUBLIC_A2]);
    expect(progressOf(received, 'B:44')).toEqual([PUBLIC_B]);
    expect(progressOf(received, 'A:42')).toEqual([]);
    expect(progressOf(received, 'B:42')).toEqual([]);
    expect(progressOf(received, 'A:store')).toEqual([]);
    expect(progressOf(received, 'B:store')).toEqual([]);
  });

  it('pedir el run de A con la tienda B no publica nada en ninguna tienda', async () => {
    const { publisher, received } = connect();

    expect(await publisher.publish({ public_id: PUBLIC_A, store_id: 8 }, 'analyzing', [stage()])).toBe(false);
    expect(await publisher.publishPersisted({ public_id: PUBLIC_A, store_id: 8 })).toBe(false);

    for (const key of Object.keys(received)) expect(progressOf(received, key)).toEqual([]);
  });
});
