import { EventEmitter } from 'events';
import { RequestTiming, runWithRequestTiming } from '../../common/observability/request-timing';
import { getPoolStatus, MeteredPool, resolvePoolConfig } from './metered-pool';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Cliente de `pg` sin red: abre en 40 ms y responde en 30 ms. */
class FakeClient extends EventEmitter {
  static opened = 0;
  static queries: string[] = [];
  _queryable = true;
  connect(cb: (err?: Error) => void) {
    FakeClient.opened++;
    setTimeout(() => cb(), 40);
  }
  query(text: string, values?: unknown, cb?: (err: Error | null, res?: unknown) => void) {
    FakeClient.queries.push(text);
    const callback = typeof values === 'function' ? (values as typeof cb) : cb;
    const result = sleep(30).then(() => {
      if (text === 'falla') throw new Error('falla');
      return { rows: [text] };
    });
    if (!callback) return result;
    result.then((res) => callback(null, res), (err) => callback(err));
    return undefined;
  }
  end(cb?: () => void) {
    cb?.();
  }
  ref() {}
  unref() {}
}

const make = (config: object) =>
  new MeteredPool('Prueba', { Client: FakeClient, ...config } as never);

describe('resolvePoolConfig (QUI-1396)', () => {
  it('la API conserva las conexiones y no cambia el tope', () => {
    expect(resolvePoolConfig({ DATABASE_URL: 'x', VENDIX_PROCESS_ROLE: 'api' })).toEqual({
      connectionString: 'x', max: 20, min: 5, idleTimeoutMillis: 300_000,
      allowExitOnIdle: true, keepAlive: true, keepAliveInitialDelayMillis: 30_000,
    });
  });

  it('el proceso de fondo queda exactamente como estaba', () => {
    expect(resolvePoolConfig({ DATABASE_URL: 'x', VENDIX_PROCESS_ROLE: 'worker' })).toEqual({
      connectionString: 'x', max: 20,
    });
  });

  it('respeta el tope configurado y nunca reserva más que él', () => {
    expect(resolvePoolConfig({ DATABASE_POOL_MAX: '3', DATABASE_POOL_IDLE_MS: '1000' }))
      .toMatchObject({ max: 3, min: 3, idleTimeoutMillis: 1000 });
    expect(resolvePoolConfig({ DATABASE_POOL_MAX: 'abc', DATABASE_POOL_IDLE_MS: '-1' }))
      .toMatchObject({ max: 20, idleTimeoutMillis: 300_000 });
  });
});

describe('MeteredPool (QUI-1396)', () => {
  beforeEach(() => {
    FakeClient.opened = 0;
    FakeClient.queries = [];
  });

  it('tras una calma reutiliza las conexiones reservadas en vez de abrirlas', async () => {
    const pool = make({ max: 4, min: 2, idleTimeoutMillis: 20 });
    const burst = () => Promise.all([1, 2, 3, 4].map((n) => pool.query(`q${n}`)));
    await burst();
    expect(FakeClient.opened).toBe(4);
    await sleep(60);
    expect(pool.totalCount).toBe(2);
    await burst();
    expect(FakeClient.opened).toBe(6);
  });

  it('cuenta la espera y la base a la petición que preguntó, no a la que soltó la conexión', async () => {
    const pool = make({ max: 1 });
    const first = new RequestTiming();
    const second = new RequestTiming();
    await Promise.all([
      runWithRequestTiming(first, () => pool.query('uno')),
      runWithRequestTiming(second, () => pool.query('dos')),
    ]);
    expect([first.queries, second.queries]).toEqual([1, 1]);
    expect([first.newConnections, second.newConnections]).toEqual([1, 0]);
    // La segunda esperó la apertura (40) y la consulta de la primera (30).
    expect(first.wait.ms).toBeLessThan(second.wait.ms);
    expect(second.wait.ms).toBeGreaterThanOrEqual(60);
    expect(first.db.ms).toBeGreaterThanOrEqual(28);
    expect(second.db.ms).toBeLessThan(60);
  });

  it('consultas en paralelo cuentan el tiempo una sola vez', async () => {
    const pool = make({ max: 4 });
    const timing = new RequestTiming();
    await runWithRequestTiming(timing, () => Promise.all(['a', 'b', 'c', 'd'].map((q) => pool.query(q))));
    expect(timing.queries).toBe(4);
    expect(timing.db.ms).toBeLessThan(100);
  });

  it('mide las transacciones, y la conexión deja de ser suya al devolverla', async () => {
    const pool = make({ max: 1 });
    const timing = new RequestTiming();
    await runWithRequestTiming(timing, async () => {
      const client = await pool.connect();
      await client.query('BEGIN');
      await client.query('COMMIT');
      client.release();
    });
    expect(timing.queries).toBe(2);
    expect(timing.db.ms).toBeGreaterThanOrEqual(56);

    expect(await pool.query('fuera de petición')).toEqual({ rows: ['fuera de petición'] });
    const client = await pool.connect();
    await client.query('también fuera');
    client.release();
    expect(timing.queries).toBe(2);
    expect(FakeClient.queries).toEqual(['BEGIN', 'COMMIT', 'fuera de petición', 'también fuera']);
  });

  it('recuerda la consulta que más tardó, sin su espera por conexión ni sus valores', async () => {
    const pool = make({ max: 2 });
    const timing = new RequestTiming();
    await runWithRequestTiming(timing, async () => {
      await pool.query(
        `SELECT "public"."orders"."id", "public"."orders"."state" FROM "public"."orders"
          WHERE "public"."orders"."store_id" = $1 AND name = 'Ana Pérez' AND total > 987 LIMIT $2`,
      );
    });
    expect(timing.slowestQuery).toEqual({
      ms: expect.any(Number),
      shape: 'SELECT … FROM orders WHERE orders.store_id = $1 AND name = ? AND total > ? LIMIT $2',
    });
    expect(timing.slowestQuery!.ms).toBeLessThan(60);
    timing.noteQuery('UPDATE "orders" SET "note" = $1 WHERE id IN ($2,$3)', 5_000);
    timing.noteQuery('SELECT 1', 2);
    expect(timing.slowestQuery).toEqual({ ms: 5000, shape: 'UPDATE orders SET … WHERE id IN (…)' });
  });

  it('un error llega igual y cierra la medición', async () => {
    const pool = make({ max: 1 });
    const timing = new RequestTiming();
    await expect(runWithRequestTiming(timing, () => pool.query('falla'))).rejects.toThrow('falla');
    const closed = timing.db.ms;
    await sleep(20);
    expect(timing.db.ms).toBe(closed);
  });

  it('una conexión ya abierta respeta a quien observe `pg` después', async () => {
    const pool = make({ max: 1 });
    await pool.query('abre');
    const spy = jest.spyOn(FakeClient.prototype, 'query');
    await pool.query('después');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('publica cuántas conexiones hay abiertas, libres y en espera', async () => {
    const pool = make({ max: 1 });
    const pending = [pool.query('a'), pool.query('b')];
    expect(getPoolStatus().find((p) => p.name === 'Prueba')).toEqual({
      name: 'Prueba', total: 1, idle: 0, waiting: 1, max: 1,
    });
    await Promise.all(pending);
  });
});
