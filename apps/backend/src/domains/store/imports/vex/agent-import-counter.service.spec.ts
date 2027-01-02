import Redis from 'ioredis';
import { VendixHttpException } from '@common/errors';
import { IMPORT_RUN_FINISHED_EVENT, type ImportRunFinishedEvent } from '../runs/import-run-events';
import { AGENT_IMPORT_ROWS_TTL_SECONDS, AgentImportCounterService, agentImportRowsKey } from './agent-import-counter.service';
import { MemoryAgentImportRedis } from './testing/agent-import-redis.double';

/**
 * u5-12a (§10.3, SP29). Como dueño de tienda, quiero que el asistente no pueda
 * cargar por partes en una conversación lo que no puede cargar de una vez.
 */
const KEY = agentImportRowsKey(1, 77);

function setup() {
  const redis = new MemoryAgentImportRedis();
  return { redis, counter: new AgentImportCounterService(redis as never) };
}

const finished = (over: Partial<ImportRunFinishedEvent>): ImportRunFinishedEvent => ({
  run_id: 1, store_id: 1, status: 'completed', applied_rows: 0, vex_row_reservation: { key: KEY, reserved: 300 }, ...over,
});

describe('AgentImportCounterService', () => {
  it('300 + 300 en la misma conversación: la segunda no cabe y no deja nada reservado', async () => {
    const { redis, counter } = setup();
    expect(KEY).toBe('import:vex:1:77');
    expect(await counter.reserve(1, 77, 300)).toEqual({ ok: true, reservation: { key: KEY, reserved: 300, until: expect.any(Number) } });
    expect(await counter.reserve(1, 77, 300)).toEqual({ ok: false, used: 300 });
    expect(await counter.used(1, 77)).toBe(300);
    expect(redis.ttl.get(KEY)).toBe(AGENT_IMPORT_ROWS_TTL_SECONDS);
    expect(await counter.reserve(1, 77, 200)).toMatchObject({ ok: true });
    // Another conversation and another store have their own.
    expect(await counter.reserve(1, 78, 300)).toMatchObject({ ok: true });
    expect(await counter.reserve(2, 77, 300)).toMatchObject({ ok: true });
  });

  it('dos cargas de 300 en paralelo: una pasa y la otra no', async () => {
    const { counter } = setup();
    const both = await Promise.all([counter.reserve(1, 77, 300), counter.reserve(1, 77, 300)]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(await counter.used(1, 77)).toBe(300);
  });

  it('500 pasan y 501 no; sin conversación cada llamada se mide sola', async () => {
    const { redis, counter } = setup();
    expect((await counter.reserve(1, 77, 500)).ok).toBe(true);
    expect((await counter.reserve(1, 78, 501)).ok).toBe(false);
    for (let i = 0; i < 2; i++) expect(await counter.reserve(1, null, 300)).toEqual({ ok: true, reservation: null });
    expect(await counter.reserve(1, null, 501)).toEqual({ ok: false, used: 0 });
    expect(await counter.reserve(1, 77, 0)).toEqual({ ok: true, reservation: null });
    expect([...redis.values.keys()]).toEqual([KEY]);
  });

  it('al terminar queda lo que de verdad se cargó: 280 de 300; un run fallido lo devuelve todo', async () => {
    const { counter } = setup();
    await counter.reserve(1, 77, 300);
    await counter.onRunFinished(finished({ applied_rows: 280 }));
    expect(await counter.used(1, 77)).toBe(280);
    await counter.reserve(1, 77, 200);
    await counter.onRunFinished(finished({ status: 'failed', applied_rows: 0, vex_row_reservation: { key: KEY, reserved: 200 } }));
    expect(await counter.used(1, 77)).toBe(280);
  });

  it('sin reserva no toca nada; una ventana vencida no se vuelve a abrir ni baja de cero', async () => {
    const { redis, counter } = setup();
    await counter.onRunFinished(finished({ applied_rows: 10, vex_row_reservation: null }));
    await counter.onRunFinished(finished({ status: 'failed' }));
    expect(redis.values.size).toBe(0);
    await counter.reserve(1, 77, 100);
    await counter.onRunFinished(finished({ status: 'failed' }));
    expect(await counter.used(1, 77)).toBe(0);
  });

  it('una carga que termina con la ventana siguiente ya abierta no le descuenta nada; con la suya, sí', async () => {
    const { redis, counter } = setup();
    const taken = await counter.reserve(1, 77, 300);
    const reservation = taken.ok ? taken.reservation : null;
    // The 24 h end while the load is still running, and the conversation opens another window.
    redis.expire(KEY);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + AGENT_IMPORT_ROWS_TTL_SECONDS * 1000 + 60_000);
    try {
      const later = await counter.reserve(1, 77, 200);
      await counter.onRunFinished(finished({ status: 'failed', vex_row_reservation: reservation }));
      expect(await counter.used(1, 77)).toBe(200);
      await counter.onRunFinished(finished({ applied_rows: 150, vex_row_reservation: later.ok ? later.reservation : null }));
      expect(await counter.used(1, 77)).toBe(150);
    } finally {
      now.mockRestore();
    }
  });

  it('una reserva vencida, soltada cuando a la ventana nueva le quedan 30 minutos, no le descuenta', async () => {
    const { redis, counter } = setup();
    const DAY = AGENT_IMPORT_ROWS_TTL_SECONDS * 1000;
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const taken = await counter.reserve(1, 77, 300);
      redis.expire(KEY);
      now.mockReturnValue(start + DAY + 60_000);
      const later = await counter.reserve(1, 77, 200);
      // Last half hour of the second window: the person confirms the old import.
      now.mockReturnValue(start + 2 * DAY + 60_000 - 30 * 60_000);
      await counter.settle(taken.ok ? taken.reservation : null, 0);
      expect(await counter.used(1, 77)).toBe(200);
      // The one of this window still gives its rows back.
      await counter.settle(later.ok ? later.reservation : null, 150);
      expect(await counter.used(1, 77)).toBe(150);
    } finally {
      now.mockRestore();
    }
  });

  it('con Redis caído no se carga nada, y consultar no rompe', async () => {
    const { redis, counter } = setup();
    redis.down = true;
    const error = await counter.reserve(1, 77, 10).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).errorCode).toBe('IMPORT_INFRA_UNAVAILABLE');
    expect(await counter.used(1, 77)).toBe(0);
    await expect(counter.settle({ key: KEY, reserved: 10 }, 0)).resolves.toBeUndefined();
  });

  it('escucha el fin de la importación', () => {
    const metadata = Reflect.getMetadata('EVENT_LISTENER_METADATA', AgentImportCounterService.prototype.onRunFinished);
    expect(metadata).toEqual([expect.objectContaining({ event: IMPORT_RUN_FINISHED_EVENT })]);
  });
});

/**
 * The scripts themselves: `IMPORT_APPLY_REDIS_URL` brings a real Redis (the
 * «Backend Importador» CI job sets it), like `import-apply-lock.service.spec.ts`.
 */
const REDIS_URL = process.env.IMPORT_APPLY_REDIS_URL;
(REDIS_URL ? describe : describe.skip)('AgentImportCounterService sobre un Redis real', () => {
  // Far from real stores: nothing else of that Redis is touched.
  const store = 900_000_000 + Math.floor(Math.random() * 1_000_000);
  const key = agentImportRowsKey(store, 77);
  let redis: Redis;
  let counter: AgentImportCounterService;
  beforeAll(() => {
    redis = new Redis(REDIS_URL as string);
    counter = new AgentImportCounterService(redis);
  });
  afterEach(() => redis.del(key));
  afterAll(() => redis.quit());

  it('diez cargas de 100 en paralelo: entran cinco, y la ventana vence en 24 h', async () => {
    const all = await Promise.all(Array.from({ length: 10 }, () => counter.reserve(store, 77, 100)));
    expect(all.filter((r) => r.ok)).toHaveLength(5);
    expect(await counter.used(store, 77)).toBe(500);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(AGENT_IMPORT_ROWS_TTL_SECONDS - 60);
    expect(ttl).toBeLessThanOrEqual(AGENT_IMPORT_ROWS_TTL_SECONDS);
  });

  it('una que no cabe no deja rastro; al terminar queda lo cargado y nada baja de cero', async () => {
    expect(await counter.reserve(store, 77, 501)).toEqual({ ok: false, used: 0 });
    expect(await redis.exists(key)).toBe(0);
    await counter.reserve(store, 77, 300);
    await counter.settle({ key, reserved: 300 }, 280);
    expect(await counter.used(store, 77)).toBe(280);
    await counter.settle({ key, reserved: 300 }, 0);
    expect(await redis.exists(key)).toBe(0);
    // An expired window is not opened again.
    await counter.settle({ key, reserved: 300 }, 0);
    expect(await redis.exists(key)).toBe(0);
  });

  it('una reserva de la ventana anterior no descuenta de la nueva; la de la nueva, sí', async () => {
    const taken = await counter.reserve(store, 77, 200);
    const mine = taken.ok ? taken.reservation! : null;
    expect(mine!.until! - Date.now()).toBeGreaterThan((AGENT_IMPORT_ROWS_TTL_SECONDS - 60) * 1000);
    await counter.settle({ key, reserved: 300, until: Date.now() - 60_000 }, 0);
    expect(await counter.used(store, 77)).toBe(200);
    // Neither in the last half hour of the new one.
    await redis.pexpire(key, 30 * 60_000);
    await counter.settle({ key, reserved: 300, until: Date.now() - 23 * 3_600_000 }, 0);
    expect(await counter.used(store, 77)).toBe(200);
    await counter.settle(mine, 150);
    expect(await counter.used(store, 77)).toBe(150);
  });
});
