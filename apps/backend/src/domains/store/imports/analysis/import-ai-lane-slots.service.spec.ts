import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ACQUIRE_SLOT } from '../runs/import-run-limits.service';
import { ImportAiLaneSlotsService } from './import-ai-lane-slots.service';
import { IMPORT_ANALYZE_AI_SLOT_TTL_SECONDS } from './import-analyze-ai.types';

/**
 * u2-03 · §8.4: como dueño de una tienda, quiero que mis PDF escaneados no
 * ocupen más de 2 lectores de IA a la vez (el tercero espera su turno) y que
 * los de otra tienda no esperen por los míos.
 *
 * The fake Redis runs the same steps as `ACQUIRE_SLOT` (sorted set with an
 * expiry score per member) so the spec checks key, limit and TTL usage; the
 * Lua itself is proven against real Redis in the runtime verification, as in
 * `import-run-limits.service.spec.ts`.
 */
function fakeRedis() {
  const sets = new Map<string, Map<string, number>>();
  const scripts: string[] = [];
  return {
    scripts,
    sets,
    eval: jest.fn(
      async (
        script: string,
        _keys: number,
        key: string,
        member: string,
        limit: string,
        now: string,
        ttl: string,
      ) => {
        scripts.push(script);
        const set = sets.get(key) ?? new Map<string, number>();
        sets.set(key, set);
        for (const [m, expires] of set) if (expires <= Number(now)) set.delete(m);
        if (!set.has(member) && set.size >= Number(limit)) return 0;
        set.set(member, Number(now) + Number(ttl) * 1000);
        return 1;
      },
    ),
    zrem: jest.fn(async (key: string, member: string) => {
      sets.get(key)?.delete(member);
      return 1;
    }),
  };
}

describe('ImportAiLaneSlotsService (lectores IA por tienda)', () => {
  let redis: ReturnType<typeof fakeRedis>;
  let slots: ImportAiLaneSlotsService;

  beforeEach(() => {
    redis = fakeRedis();
    slots = new ImportAiLaneSlotsService(redis as any);
  });

  it('usa el mismo script de cupo que el carril rápido, la clave import:ai-readers:<tienda> y el TTL del lector', async () => {
    await slots.acquire(7, 'run-a', 1_000);

    expect(redis.scripts[0]).toBe(ACQUIRE_SLOT);
    const [, keys, key, member, limit, now, ttl] = redis.eval.mock.calls[0];
    expect(keys).toBe(1);
    expect(key).toBe('import:ai-readers:7');
    expect(member).toBe('run-a');
    expect(limit).toBe(String(IMPORT_LIMITS.maxConcurrentAiReadersPerStore));
    expect(now).toBe('1000');
    expect(ttl).toBe(String(IMPORT_ANALYZE_AI_SLOT_TTL_SECONDS));
  });

  it('el tercer PDF de la misma tienda espera; un PDF de otra tienda entra', async () => {
    expect(IMPORT_LIMITS.maxConcurrentAiReadersPerStore).toBe(2);
    expect(await slots.acquire(7, 'run-a', 1_000)).toBe(true);
    expect(await slots.acquire(7, 'run-b', 1_000)).toBe(true);
    expect(await slots.acquire(7, 'run-c', 1_000)).toBe(false);
    expect(await slots.acquire(8, 'run-x', 1_000)).toBe(true);
  });

  it('un reintento del mismo run renueva su cupo sin contar dos veces', async () => {
    await slots.acquire(7, 'run-a', 1_000);
    expect(await slots.acquire(7, 'run-a', 2_000)).toBe(true);
    expect(await slots.acquire(7, 'run-b', 2_000)).toBe(true);
    expect(redis.sets.get('import:ai-readers:7')?.size).toBe(2);
  });

  it('liberar devuelve el cupo a la tienda y un lector caído lo pierde al vencer el TTL', async () => {
    await slots.acquire(7, 'run-a', 1_000);
    await slots.acquire(7, 'run-b', 1_000);

    await slots.release(7, 'run-a');
    expect(redis.zrem).toHaveBeenCalledWith('import:ai-readers:7', 'run-a');
    expect(await slots.acquire(7, 'run-c', 1_000)).toBe(true);

    const afterTtl = 1_000 + IMPORT_ANALYZE_AI_SLOT_TTL_SECONDS * 1000;
    expect(await slots.acquire(7, 'run-d', afterTtl)).toBe(true);
  });
});
