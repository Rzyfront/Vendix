import { TestLoginLockoutService } from '../../../testing/fake-lockout-redis';
import {
  LOGIN_COUNT_TTL_MS,
  LOGIN_LOCK_MS,
  LOGIN_PENDING_MS,
  loginAccountBucketKey,
} from '@common/utils/login-lockout.util';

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
    return attempt && service.fail(attempt, { ip_address: '203.0.113.7' });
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
      ip: '203.0.113.7',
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
    let compared = 0;
    const results = Promise.all(
      Array.from({ length: 40 }, async () => {
        const attempt = await service.begin('panel', 'ana@x.com');
        if (!attempt) return null;
        compared++;
        await new Promise((done) => setTimeout(done, 300));
        return service.fail(attempt);
      }),
    );
    await jest.advanceTimersByTimeAsync(2_000);

    const failures = (await results).filter((f) => f !== null);
    expect(compared).toBe(5);
    expect(failures.filter((f) => f.justLocked)).toHaveLength(1);
  });

  it('sin cupo pero sin bloqueo, espera al intento en curso en vez de rechazar', async () => {
    for (let i = 0; i < 4; i++) await failOnce();
    const running = (await service.begin('panel', 'ana@x.com'))!;
    const waiting = service.begin('panel', 'ana@x.com');
    await jest.advanceTimersByTimeAsync(200);
    await service.release(running);
    await jest.advanceTimersByTimeAsync(200);
    expect(await waiting).not.toBeNull();
  });

  it('un intento interrumpido no rechaza a nadie: devuelve su cupo solo', async () => {
    for (let i = 0; i < 4; i++) await failOnce();
    await service.begin('panel', 'ana@x.com'); // el proceso muere aquí
    const next = service.begin('panel', 'ana@x.com');
    await jest.advanceTimersByTimeAsync(LOGIN_PENDING_MS + 300);

    const attempt = await next;
    expect(attempt).not.toBeNull();
    // Y si falla, es el quinto: bloquea y avisa.
    expect((await service.fail(attempt!))!.justLocked).toBe(true);
  });

  it('si el proceso muere entre el quinto fallo y el bloqueo, el siguiente intento se atiende', async () => {
    for (let i = 0; i < 4; i++) await failOnce();
    const fifth = (await service.begin('panel', 'ana@x.com'))!;
    const multi = service.fakeRedis.multi.bind(service.fakeRedis);
    jest
      .spyOn(service.fakeRedis, 'multi')
      .mockImplementationOnce(multi)
      .mockImplementationOnce(() => ({ exec: () => Promise.reject(new Error('reinicio')) }));
    expect(await service.fail(fifth)).toBeNull();

    const next = service.begin('panel', 'ana@x.com');
    await jest.advanceTimersByTimeAsync(LOGIN_PENDING_MS + 300);
    const attempt = await next;
    expect(attempt).not.toBeNull();
    expect((await service.fail(attempt!))!.justLocked).toBe(true);
    expect(await service.begin('panel', 'ana@x.com')).toBeNull();
  });

  it('insistir durante el bloqueo no gasta la cubeta por cuenta', async () => {
    for (let i = 0; i < 5; i++) await failOnce();
    const bucket = loginAccountBucketKey('ana@x.com');
    await service.fakeRedis.multi([['set', bucket, '11', 'PX', 900_000]]).exec();
    expect(await service.begin('panel', 'ana@x.com')).toBeNull();
    expect(service.fakeRedis.keys()).not.toContain(bucket);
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

  it('clearAccount sin el panel solo borra la tienda de su organización', async () => {
    for (let i = 0; i < 5; i++) {
      await failOnce();
      await failOnce('ana@x.com', 'customer:1');
    }
    const panelKeys = service.fakeRedis
      .keys()
      .filter((key) => key.startsWith('auth:lockout:panel:'));
    expect(panelKeys).not.toHaveLength(0);
    const account = { email: 'ana@x.com', organization_id: 1 };
    expect(await service.clearAccount(account, { panel: false })).toBe(true);
    expect(service.fakeRedis.keys()).toEqual(panelKeys);
    // Solo cuenta como bloqueo lo que se borró.
    expect(await service.clearAccount(account, { panel: false })).toBe(false);
  });

  it('sin Redis admite el intento y avisa que decide la base', async () => {
    service.fakeRedis.down = true;
    const attempt = await service.begin('panel', 'ana@x.com');
    expect(attempt).toMatchObject({ degraded: true });
    expect(await service.fail(attempt!)).toBeNull();
    await expect(service.release(attempt!)).resolves.toBeUndefined();
    await expect(service.clear(attempt!)).resolves.toBeUndefined();
    // Solo `begin` consulta a Redis: el resto del ingreso no lo espera.
    expect(service.fakeRedis.calls).toBe(1);
  });

  it('si Redis no responde, el ingreso sigue tras una espera corta', async () => {
    service.fakeRedis.hangs = true;
    const begun = service.begin('panel', 'ana@x.com');
    await jest.advanceTimersByTimeAsync(50);
    expect(await begun).toMatchObject({ degraded: true });
  });

  it('settle completa el tiempo mínimo contando lo ya transcurrido', async () => {
    class Slow extends TestLoginLockoutService {
      protected override readonly failureFloorMs: number = 600;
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
