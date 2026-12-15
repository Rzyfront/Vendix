import type { StageProgress } from '../contracts/imports-contract';
import { IMPORT_PROGRESS_EVENT } from '../contracts/imports-contract';
import {
  ImportProgressPublisher,
  buildImportProgressEvent,
} from './import-progress.publisher';
import { IMPORT_PROGRESS_TUNING } from './import-progress.constants';

/**
 * T0.5 · S6 (odd/tasks/importador-universal.md §5 Transporte).
 *
 * Como dueño de una tienda que inicia una importación, quiero ver su avance en
 * vivo en mi pantalla, y que el resto del personal de la tienda NO reciba ese
 * avance (nombres de archivo, conteos de una nómina…), para que mis datos no
 * se expongan a quien no inició la importación.
 *
 * Pasos: inicio un análisis → mi pestaña recibe `import.progress` con solo
 * `public_id`, etapa, porcentaje y conteos; un cajero conectado a la misma
 * tienda no recibe nada.
 */

const PUBLIC_ID = '11111111-1111-4111-8111-111111111111';
const RUN = { public_id: PUBLIC_ID, store_id: 7, user_id: 42 };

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

function fakeSse() {
  return { push: jest.fn(), pushToUser: jest.fn() };
}

describe('buildImportProgressEvent', () => {
  it('lleva solo public_id, estado, etapa, porcentaje, conteos y estimación', () => {
    const event = buildImportProgressEvent(PUBLIC_ID, 'analyzing', [
      stage({ stage: 'reading', status: 'done', done: 10, total: 10 }),
      stage(),
      stage({ stage: 'preview', status: 'pending', done: 0, total: null }),
    ]);
    expect(event).toEqual({
      type: IMPORT_PROGRESS_EVENT,
      public_id: PUBLIC_ID,
      status: 'analyzing',
      stage: 'validating',
      percent: 25,
      counts: { total: 1000, processed: 250, created: 0, updated: 0, failed: 0, skipped: 0 },
      eta_seconds: 30,
      slow: false,
    });
    // nada de mensajes (pueden nombrar archivos), fechas ni datos extra
    expect(JSON.stringify(event)).not.toContain('nomina');
  });

  it('en la carga usa los conteos del módulo y su target', () => {
    const counts = { total: 400, processed: 100, created: 80, updated: 15, failed: 5, skipped: 0 };
    const event = buildImportProgressEvent(PUBLIC_ID, 'applying', [
      stage({ stage: 'apply', phase: 'apply', target: 'products', status: 'done', done: 400, total: 400 }),
      stage({
        stage: 'apply',
        phase: 'apply',
        target: 'customers',
        done: 100,
        total: 400,
        counts: { ...counts, extra: 'x' } as any,
      }),
    ]);
    expect(event).toMatchObject({ stage: 'apply', target: 'customers', percent: 25, counts });
    expect((event!.counts as any).extra).toBeUndefined();
  });

  it('porcentaje entero entre 0 y 100, aun con datos raros', () => {
    expect(buildImportProgressEvent(PUBLIC_ID, 'analyzing', [stage({ done: 1, total: 3 })])!.percent).toBe(33);
    expect(buildImportProgressEvent(PUBLIC_ID, 'analyzing', [stage({ done: 9, total: 3 })])!.percent).toBe(100);
    expect(buildImportProgressEvent(PUBLIC_ID, 'analyzing', [stage({ done: -4, total: 3 })])!.percent).toBe(0);
    expect(buildImportProgressEvent(PUBLIC_ID, 'analyzing', [stage({ done: 5, total: null })])!.percent).toBe(0);
  });

  it('al terminar bien el análisis reporta la última etapa al 100 %', () => {
    const event = buildImportProgressEvent(PUBLIC_ID, 'ready', [
      stage({ stage: 'reading', status: 'done', done: 0, total: 0 }),
      stage({ stage: 'validating', status: 'done', done: 0, total: 0 }),
    ]);
    expect(event).toMatchObject({ status: 'ready', stage: 'validating', percent: 100 });
  });

  it('al fallar reporta la etapa fallida con lo alcanzado', () => {
    const event = buildImportProgressEvent(PUBLIC_ID, 'failed', [
      stage({ stage: 'reading', status: 'done', done: 10, total: 10 }),
      stage({ stage: 'detecting', status: 'failed', done: 1, total: 4 }),
      stage({ stage: 'classifying', status: 'pending', done: 0, total: null }),
    ]);
    expect(event).toMatchObject({ status: 'failed', stage: 'detecting', percent: 25 });
  });

  it('sin etapas no hay evento', () => {
    expect(buildImportProgressEvent(PUBLIC_ID, 'analyzing', [])).toBeNull();
  });
});

describe('ImportProgressPublisher', () => {
  let now: number;
  let sse: ReturnType<typeof fakeSse>;
  let publisher: ImportProgressPublisher;

  beforeEach(() => {
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    sse = fakeSse();
    publisher = new ImportProgressPublisher(sse as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('publica import.progress SOLO por el subject del usuario que inició el run, nunca por el de tienda', () => {
    expect(publisher.publish(RUN, 'analyzing', [stage()])).toBe(true);
    expect(sse.push).not.toHaveBeenCalled();
    expect(sse.pushToUser).toHaveBeenCalledTimes(1);
    const [storeId, userId, payload] = sse.pushToUser.mock.calls[0];
    expect([storeId, userId]).toEqual([7, 42]);
    expect(payload).toEqual(buildImportProgressEvent(PUBLIC_ID, 'analyzing', [stage()]));
  });

  it('el evento no trae `id`, así que la campana de notificaciones lo ignora', () => {
    publisher.publish(RUN, 'analyzing', [stage()]);
    expect(sse.pushToUser.mock.calls[0][2].id).toBeUndefined();
  });

  it('sin usuario o tienda válidos no publica (nunca cae al broadcast de tienda)', () => {
    expect(publisher.publish({ ...RUN, user_id: 0 }, 'analyzing', [stage()])).toBe(false);
    expect(publisher.publish({ ...RUN, store_id: null as any }, 'analyzing', [stage()])).toBe(false);
    expect(publisher.publish({ ...RUN, user_id: 1.5 }, 'analyzing', [stage()])).toBe(false);
    expect(sse.pushToUser).not.toHaveBeenCalled();
    expect(sse.push).not.toHaveBeenCalled();
  });

  it('limita la frecuencia: avances seguidos de la misma etapa salen como mucho una vez por intervalo', () => {
    publisher.publish(RUN, 'analyzing', [stage({ done: 1 })]);
    now += 100;
    expect(publisher.publish(RUN, 'analyzing', [stage({ done: 2 })])).toBe(false);
    now += IMPORT_PROGRESS_TUNING.publishMinIntervalMs;
    expect(publisher.publish(RUN, 'analyzing', [stage({ done: 3 })])).toBe(true);
    expect(sse.pushToUser).toHaveBeenCalledTimes(2);
  });

  it('un cambio de etapa, de módulo o el aviso «tardando más» sale de inmediato', () => {
    publisher.publish(RUN, 'analyzing', [stage({ stage: 'reading' })]);
    now += 10;
    expect(publisher.publish(RUN, 'analyzing', [stage({ stage: 'detecting' })])).toBe(true);
    now += 10;
    expect(publisher.publish(RUN, 'analyzing', [stage({ stage: 'detecting', slow: true })])).toBe(true);
  });

  it('el estado final siempre sale, aunque llegue enseguida del último avance', () => {
    publisher.publish(RUN, 'analyzing', [stage({ status: 'done', done: 1000 })]);
    now += 10;
    expect(publisher.publish(RUN, 'ready', [stage({ status: 'done', done: 1000 })])).toBe(true);
    now += 10;
    // y un run nuevo con el mismo public_id (re-análisis) arranca limpio
    expect(publisher.publish(RUN, 'analyzing', [stage({ done: 1 })])).toBe(true);
  });

  it('los runs de usuarios distintos no se frenan entre sí', () => {
    publisher.publish(RUN, 'analyzing', [stage()]);
    const other = { public_id: '22222222-2222-4222-8222-222222222222', store_id: 7, user_id: 99 };
    expect(publisher.publish(other, 'analyzing', [stage()])).toBe(true);
    expect(sse.pushToUser.mock.calls.map((c) => c[1])).toEqual([42, 99]);
  });

  it('nunca lanza: si el hub SSE falla, el job sigue', () => {
    sse.pushToUser.mockImplementation(() => {
      throw new Error('hub down');
    });
    expect(() => publisher.publish(RUN, 'analyzing', [stage()])).not.toThrow();
    expect(publisher.publish(RUN, 'failed', [stage({ status: 'failed' })])).toBe(false);
  });

  it('no acumula memoria con runs abandonados', () => {
    for (let i = 0; i < IMPORT_PROGRESS_TUNING.publishTrackedRunsMax + 50; i += 1) {
      publisher.publish({ ...RUN, public_id: `run-${i}` }, 'analyzing', [stage()]);
    }
    expect(publisher.trackedRuns).toBeLessThanOrEqual(IMPORT_PROGRESS_TUNING.publishTrackedRunsMax);
  });
});
