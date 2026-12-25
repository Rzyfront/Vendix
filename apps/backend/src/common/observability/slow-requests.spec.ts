import { EventEmitter } from 'events';
import { performance } from 'perf_hooks';
import { RuntimePauses, runtimePauses } from './runtime-pauses';
import {
  getSlowRequests,
  PAUSES_SETTLE_MS,
  requestTimingMiddleware,
  SLOW_REQUEST_MS,
} from './slow-requests';
import { currentRequestTiming } from './request-timing';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const block = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

const respond = async (
  work: () => Promise<unknown>,
  contentType = 'application/json',
  { abandoned = false, accept = 'application/json' } = {},
) => {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => contentType });
  const req = {
    method: 'GET',
    url: '/api/store/orders/987?search=Ana',
    route: { path: '/api/store/orders/:id' },
    headers: { accept },
  };
  await new Promise<void>((resolve) =>
    requestTimingMiddleware(req as never, res as never, () => void work().then(() => resolve())),
  );
  if (!abandoned) res.emit('finish');
  res.emit('close');
};

describe('respuestas lentas (QUI-1396)', () => {
  beforeAll(() => runtimePauses.start());
  afterAll(() => runtimePauses.stop());

  it('una respuesta rápida o en vivo no se anota', async () => {
    await respond(async () => undefined);
    await respond(() => sleep(SLOW_REQUEST_MS + 20), 'text/event-stream; charset=utf-8');
    expect(getSlowRequests()).toEqual([]);
  });

  it('separa base, servidor ocupado y consultas, sin ids ni textos buscados', async () => {
    await respond(async () => {
      const timing = currentRequestTiming()!;
      timing.queries = 3;
      timing.db.begin();
      await sleep(200);
      timing.db.end();
      block(230);
    });
    await sleep(40);
    const [slow] = getSlowRequests();
    expect(slow).toMatchObject({
      method: 'GET', path: '/api/store/orders/:id', statusCode: 200, queries: 3, waitMs: 0, concurrent: 0,
      aborted: false,
    });
    expect(slow.dbMs).toBeGreaterThanOrEqual(195);
    expect(slow.loopMs).toBeGreaterThanOrEqual(190);
    expect(slow.totalMs).toBeGreaterThanOrEqual(SLOW_REQUEST_MS);
    expect(JSON.stringify(slow)).not.toMatch(/987|Ana/);
  });

  it('anota una sola vez, marcada, la que la persona abandona; nunca la que es en vivo', async () => {
    const before = getSlowRequests().length;
    await respond(() => sleep(SLOW_REQUEST_MS + 20), 'application/json', { abandoned: true });
    expect(getSlowRequests()).toHaveLength(before + 1);
    expect(getSlowRequests()[0]).toMatchObject({ aborted: true, concurrent: 0 });

    await respond(() => sleep(SLOW_REQUEST_MS + 20), 'text/event-stream', { abandoned: true });
    // Cerrada antes de escribir cabeceras: la delata lo que pidió el navegador.
    await respond(() => sleep(SLOW_REQUEST_MS + 20), '', {
      abandoned: true,
      accept: 'text/event-stream',
    });
    expect(getSlowRequests()).toHaveLength(before + 1);
  });

  it('anota la respuesta normal de una IA conectada, que acepta los dos formatos', async () => {
    const accept = 'application/json, text/event-stream';
    const before = getSlowRequests().length;
    await respond(() => sleep(SLOW_REQUEST_MS + 20), 'application/json', { accept });
    await respond(() => sleep(SLOW_REQUEST_MS + 20), '', { accept, abandoned: true });
    expect(getSlowRequests()).toHaveLength(before + 2);
  });

  it('la causa sigue anotada después de 501 pausas posteriores', async () => {
    await respond(async () => block(SLOW_REQUEST_MS + 50));
    await sleep(PAUSES_SETTLE_MS + 50);
    const fixed = getSlowRequests()[0].loopMs;
    expect(fixed).toBeGreaterThanOrEqual(SLOW_REQUEST_MS);

    // Reloj muy adelantado: estas pausas no se cruzan con ninguna otra prueba.
    let clock = 1e9;
    const now = jest.spyOn(performance, 'now').mockImplementation(() => (clock += 50));
    const pauses = runtimePauses as unknown as { tick(): void };
    for (let i = 0; i < 501; i++) pauses.tick();
    now.mockRestore();

    expect(getSlowRequests()[0].loopMs).toBe(fixed);
  });

  it('guarda solo las últimas 100, la más reciente primero', async () => {
    const now = jest.spyOn(performance, 'now');
    let clock = 1e6;
    now.mockImplementation(() => (clock += 1000));
    for (let i = 0; i < 105; i++) await respond(async () => undefined);
    now.mockRestore();
    expect(getSlowRequests()).toHaveLength(100);
  });
});

describe('RuntimePauses', () => {
  it('cuenta solo la parte de la pausa que cae dentro de la petición', async () => {
    const pauses = new RuntimePauses();
    pauses.start();
    await sleep(30);
    const from = performance.now();
    block(120);
    const during = pauses.within(from, performance.now()).loopMs;
    await sleep(40);
    const after = performance.now();
    await sleep(40);
    expect(during).toBeGreaterThanOrEqual(95);
    expect(pauses.within(from, after).loopMs).toBeGreaterThanOrEqual(95);
    expect(pauses.within(after, performance.now()).loopMs).toBeLessThan(40);
    pauses.stop();
  });
});
