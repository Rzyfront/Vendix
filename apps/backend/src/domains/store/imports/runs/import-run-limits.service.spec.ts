import { ImportRunLimitsService } from './import-run-limits.service';

/**
 * T0.5 (§2.1, §7 Abuso): los topes viajan a Redis con las claves del contrato
 * y los valores únicos de `IMPORT_LIMITS` (20 runs por hora, 2 análisis
 * simultáneos por tienda, TTL de 15 min). La semántica de los scripts Lua se
 * prueba contra Redis real en la verificación de runtime, no aquí.
 */
describe('ImportRunLimitsService', () => {
  const redis = { eval: jest.fn(), zrem: jest.fn(async () => 1) };
  const limits = new ImportRunLimitsService(redis as any);

  beforeEach(() => redis.eval.mockReset());

  it('20 runs nuevos por tienda y hora UTC, con la clave horaria del contrato', async () => {
    redis.eval.mockResolvedValueOnce(20).mockResolvedValueOnce(0);
    const at = new Date('2026-12-07T21:45:10Z');

    expect(await limits.consumeHourlyRun(7, at)).toBe(true);
    expect(await limits.consumeHourlyRun(7, at)).toBe(false);

    const [, keys, key, limit, ttl] = redis.eval.mock.calls[0];
    expect(keys).toBe(1);
    expect(key).toBe('import:runs:hourly:7:2026-12-07T21');
    expect(limit).toBe('20');
    expect(ttl).toBe('3600');
  });

  it('cupo de análisis: 2 por tienda, miembro = public_id, TTL de 15 min', async () => {
    redis.eval.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    expect(await limits.acquireAnalysisSlot(7, 'run-a', 1_000)).toBe(true);
    expect(await limits.acquireAnalysisSlot(7, 'run-c', 1_000)).toBe(false);

    const [, keys, key, member, limit, now, ttl] = redis.eval.mock.calls[0];
    expect(keys).toBe(1);
    expect(key).toBe('import:analyze:active:7');
    expect(member).toBe('run-a');
    expect(limit).toBe('2');
    expect(now).toBe('1000');
    expect(ttl).toBe('900');
  });

  it('liberar el cupo quita solo el run que lo tenía', async () => {
    await limits.releaseAnalysisSlot(7, 'run-a');
    expect(redis.zrem).toHaveBeenCalledWith('import:analyze:active:7', 'run-a');
  });
});
