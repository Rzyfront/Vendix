import { EventEmitter } from 'events';
import { RuntimePauses, runtimePauses } from './runtime-pauses';
import { getSlowRequests, requestTimingMiddleware, SLOW_REQUEST_MS } from './slow-requests';
import { currentRequestTiming } from './request-timing';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const block = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

const respond = async (work: () => Promise<unknown>, contentType = 'application/json') => {
  const res = Object.assign(new EventEmitter(), { statusCode: 200, getHeader: () => contentType });
  const req = {
    method: 'GET',
    url: '/api/store/orders/987?search=Ana',
    route: { path: '/api/store/orders/:id' },
  };
  await new Promise<void>((resolve) =>
    requestTimingMiddleware(req as never, res as never, () => void work().then(() => resolve())),
  );
  res.emit('finish');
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
    });
    expect(slow.dbMs).toBeGreaterThanOrEqual(195);
    expect(slow.loopMs).toBeGreaterThanOrEqual(190);
    expect(slow.totalMs).toBeGreaterThanOrEqual(SLOW_REQUEST_MS);
    expect(JSON.stringify(slow)).not.toMatch(/987|Ana/);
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
