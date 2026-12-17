import { TestLoginLockoutService } from '../../../testing/fake-lockout-redis';
import { LOGIN_COUNT_TTL_MS, LOGIN_LOCK_MS } from '@common/utils/login-lockout.util';

/**
 * QUI-1264 — como persona que falla la contraseña, quiero que al quinto
 * intento el ingreso se bloquee 30 minutos y que después vuelva a tener 5.
 */
describe('LoginLockoutService (QUI-1264)', () => {
  let service: TestLoginLockoutService;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-17T15:00:00Z') });
    service = new TestLoginLockoutService();
  });
  afterEach(() => jest.useRealTimers());

  async function failOnce(email = 'ana@x.com', surface: 'panel' | 'customer:1' = 'panel') {
    const attempt = await service.begin(surface, email);
    return attempt && service.fail(attempt, { ip_address: '190.1.2.3' });
  }

  it('el quinto fallo bloquea una sola vez y entrega los 5 intentos', async () => {
    const results: Awaited<ReturnType<typeof failOnce>>[] = [];
    for (let i = 0; i < 5; i++) {
      results.push(await failOnce());
      jest.advanceTimersByTime(60_000);
    }

    expect(results.map((r) => r!.justLocked)).toEqual([false, false, false, false, true]);
    expect(results[4]!.attempts).toHaveLength(5);
    expect(results[4]!.attempts[0]).toEqual({
      at: new Date('2026-12-17T15:00:00Z'),
      ip: '190.1.2.3',
      device: null,
    });
    expect(results[4]!.lockedUntil).toEqual(new Date('2026-12-17T15:34:00Z'));
    expect(await service.begin('panel', 'ANA@x.com ')).toBeNull();
  });

  it('insistir no alarga el bloqueo; al terminar hay 5 intentos de nuevo', async () => {
    for (let i = 0; i < 5; i++) await failOnce();
    jest.advanceTimersByTime(LOGIN_LOCK_MS - 1);
    for (let i = 0; i < 8; i++) expect(await service.begin('panel', 'ana@x.com')).toBeNull();
    jest.advanceTimersByTime(1);

    const again: boolean[] = [];
    for (let i = 0; i < 5; i++) again.push((await failOnce())!.justLocked);
    expect(again).toEqual([false, false, false, false, true]);
  });

  it('una ráfaga en paralelo no prueba más de 5 contraseñas ni bloquea dos veces', async () => {
    const attempts = await Promise.all(
      Array.from({ length: 40 }, () => service.begin('panel', 'ana@x.com')),
    );
    const admitted = attempts.filter((a) => a !== null);
    expect(admitted).toHaveLength(5);

    const failures = await Promise.all(admitted.map((a) => service.fail(a!)));
    expect(failures.filter((f) => f!.justLocked)).toHaveLength(1);
  });

  it('rechazar una ráfaga sin bloqueo no deja al correo sin intentos', async () => {
    for (let i = 0; i < 4; i++) await failOnce();
    const admitted = (await service.begin('panel', 'ana@x.com'))!;
    expect(await service.begin('panel', 'ana@x.com')).toBeNull();
    await service.release(admitted);
    expect((await failOnce())!.justLocked).toBe(true);
  });

  it('un intento que no fue de contraseña incorrecta no cuenta', async () => {
    for (let i = 0; i < 4; i++) await failOnce();
    for (let i = 0; i < 5; i++) {
      const attempt = await service.begin('panel', 'ana@x.com');
      expect(attempt).not.toBeNull();
      await service.release(attempt!);
    }
    expect((await failOnce())!.justLocked).toBe(true);
  });

  it('el panel y los clientes de una organización cuentan por separado', async () => {
    for (let i = 0; i < 5; i++) await failOnce('ana@x.com', 'customer:1');
    expect(await service.begin('customer:1', 'ana@x.com')).toBeNull();
    expect(await service.begin('customer:2', 'ana@x.com')).not.toBeNull();
    expect(await service.begin('panel', 'ana@x.com')).not.toBeNull();
  });

  it('todo lo que escribe vence y no lleva el correo en claro', async () => {
    await failOnce();
    await service.begin('panel', 'otro@x.com');
    const redis = service.fakeRedis;
    expect(redis.keys()).not.toHaveLength(0);
    for (const key of redis.keys()) {
      expect(redis.expiry(key)).toBeLessThanOrEqual(Date.now() + LOGIN_COUNT_TTL_MS);
      expect(key).not.toContain('@');
    }
    jest.advanceTimersByTime(LOGIN_COUNT_TTL_MS);
    expect(redis.keys()).toEqual([]);
  });

  it('clearAccount desbloquea panel y tienda', async () => {
    for (let i = 0; i < 5; i++) {
      await failOnce();
      await failOnce('ana@x.com', 'customer:1');
    }
    const account = { email: 'ana@x.com', organization_id: 1 };
    expect(await service.clearAccount(account)).toBe(true);
    expect(service.fakeRedis.keys()).toEqual([]);
    expect(await service.clearAccount(account)).toBe(false);
  });

  it('sin Redis admite el intento y avisa que decide la base', async () => {
    service.fakeRedis.down = true;
    const attempt = await service.begin('panel', 'ana@x.com');
    expect(attempt).toMatchObject({ degraded: true });
    expect(await service.fail(attempt!)).toBeNull();
    await expect(service.release(attempt!)).resolves.toBeUndefined();
    await expect(service.clear('panel', 'ana@x.com')).resolves.toBeUndefined();
  });

  it('settle completa el tiempo mínimo contando lo ya transcurrido', async () => {
    class Slow extends TestLoginLockoutService {
      protected override readonly failureFloorMs = 600 as 0;
    }
    const slow = new Slow();
    const attempt = (await slow.begin('panel', 'a@x.com'))!;
    jest.advanceTimersByTime(400);
    const done = jest.fn();
    const waiting = slow.settle(attempt).then(done);
    await jest.advanceTimersByTimeAsync(199);
    expect(done).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toHaveBeenCalled();
  });
});
