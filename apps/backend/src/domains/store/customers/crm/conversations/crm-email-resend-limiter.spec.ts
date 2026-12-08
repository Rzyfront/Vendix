import { Logger } from '@nestjs/common';
import {
  CrmEmailResendLimiter,
  RESEND_COOLDOWN_MS,
  RESEND_MAX_PER_ORIGINAL,
  RESEND_MAX_PER_USER,
  RESEND_ORIGINAL_WINDOW_MS,
  RESEND_USER_WINDOW_MS,
  RESEND_MAX_PER_STORE,
  RESEND_STORE_WINDOW_MS,
} from './crm-email-resend-limiter';

describe('CrmEmailResendLimiter', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('límites del plan: 60 s por correo, 3 por original en 24 h, 30 por usuario por hora', () => {
    expect(RESEND_COOLDOWN_MS).toBe(60_000);
    expect(RESEND_MAX_PER_ORIGINAL).toBe(3);
    expect(RESEND_ORIGINAL_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    expect(RESEND_MAX_PER_USER).toBe(30);
    expect(RESEND_USER_WINDOW_MS).toBe(60 * 60 * 1000);
    expect(RESEND_MAX_PER_STORE).toBe(300);
    expect(RESEND_STORE_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('Redis: un solo paso atómico con claves por tienda, original y usuario', async () => {
    const redis = { eval: jest.fn(async () => 0) };
    const limiter = new CrmEmailResendLimiter(redis as never);
    await expect(limiter.acquire(10, 1, 55)).resolves.toBe('ok');
    expect(redis.eval).toHaveBeenCalledWith(
      expect.any(String),
      4,
      'crm:email:resend:cooldown:10:55',
      'crm:email:resend:original:10:55',
      'crm:email:resend:user:10:1',
      'crm:email:resend:store:10',
      RESEND_COOLDOWN_MS,
      RESEND_MAX_PER_ORIGINAL,
      RESEND_ORIGINAL_WINDOW_MS,
      RESEND_MAX_PER_USER,
      RESEND_USER_WINDOW_MS,
      RESEND_MAX_PER_STORE,
      RESEND_STORE_WINDOW_MS,
    );
  });

  it('Redis: release borra la espera y descuenta los contadores sin bajar de cero', async () => {
    const redis = { eval: jest.fn(async () => 0) };
    await new CrmEmailResendLimiter(redis as never).release(10, 1, 55);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('DEL', KEYS[1])"),
      4,
      'crm:email:resend:cooldown:10:55',
      'crm:email:resend:original:10:55',
      'crm:email:resend:user:10:1',
      'crm:email:resend:store:10',
    );
  });

  it('release nunca lanza aunque Redis esté caído', async () => {
    const limiter = new CrmEmailResendLimiter({ eval: jest.fn(async () => { throw new Error('down'); }) } as never);
    await expect(limiter.release(10, 1, 55)).resolves.toBeUndefined();
  });

  it.each([
    [1, 'cooldown'],
    [2, 'original_limit'],
    [3, 'user_limit'],
    [4, 'store_limit'],
  ])('Redis responde %s → %s', async (code, result) => {
    const limiter = new CrmEmailResendLimiter({ eval: jest.fn(async () => code) } as never);
    await expect(limiter.acquire(10, 1, 55)).resolves.toBe(result);
  });

  describe('sin Redis (memoria, mismos límites)', () => {
    const down = () =>
      new CrmEmailResendLimiter({
        eval: jest.fn(async () => {
          throw new Error('ECONNREFUSED');
        }),
      } as never);

    it('espera 60 s entre reenvíos del mismo correo', async () => {
      const limiter = down();
      const t0 = 1_000_000;
      await expect(limiter.acquire(10, 1, 55, t0)).resolves.toBe('ok');
      await expect(limiter.acquire(10, 1, 55, t0 + 59_000)).resolves.toBe('cooldown');
      await expect(limiter.acquire(10, 1, 55, t0 + 60_000)).resolves.toBe('ok');
    });

    it('máximo 3 por correo original en 24 h; otro correo sigue libre', async () => {
      const limiter = down();
      const t0 = 1_000_000;
      for (let i = 0; i < 3; i++) {
        await expect(limiter.acquire(10, 1, 55, t0 + i * RESEND_COOLDOWN_MS)).resolves.toBe('ok');
      }
      await expect(limiter.acquire(10, 1, 55, t0 + 3 * RESEND_COOLDOWN_MS)).resolves.toBe(
        'original_limit',
      );
      await expect(limiter.acquire(10, 1, 56, t0 + 3 * RESEND_COOLDOWN_MS)).resolves.toBe('ok');
      await expect(limiter.acquire(10, 1, 55, t0 + RESEND_ORIGINAL_WINDOW_MS)).resolves.toBe('ok');
    });

    it('máximo 30 por usuario y tienda por hora; la otra tienda no comparte cupo', async () => {
      const limiter = down();
      const t0 = 1_000_000;
      for (let id = 1; id <= 30; id++) {
        await expect(limiter.acquire(10, 1, id, t0)).resolves.toBe('ok');
      }
      await expect(limiter.acquire(10, 1, 31, t0)).resolves.toBe('user_limit');
      await expect(limiter.acquire(20, 1, 31, t0)).resolves.toBe('ok');
      await expect(limiter.acquire(10, 1, 31, t0 + RESEND_USER_WINDOW_MS)).resolves.toBe('ok');
    });

    it('r5 H8 · máximo 300 reenvíos por tienda en 24 h, sumando a todos sus asesores', async () => {
      const limiter = down();
      const t0 = 1_000_000;
      for (let n = 0; n < RESEND_MAX_PER_STORE; n++) {
        const user = 1 + Math.floor(n / RESEND_MAX_PER_USER);
        await expect(limiter.acquire(10, user, 1000 + n, t0)).resolves.toBe('ok');
      }
      await expect(limiter.acquire(10, 99, 5000, t0)).resolves.toBe('store_limit');
      await expect(limiter.acquire(20, 99, 5000, t0)).resolves.toBe('ok');
      await expect(limiter.acquire(10, 99, 5000, t0 + RESEND_STORE_WINDOW_MS)).resolves.toBe('ok');
    });

    it('un intento rechazado no consume cupo', async () => {
      const limiter = down();
      const t0 = 1_000_000;
      await limiter.acquire(10, 1, 55, t0);
      for (let i = 0; i < 5; i++) await limiter.acquire(10, 1, 55, t0 + 1_000);
      await expect(limiter.acquire(10, 1, 55, t0 + RESEND_COOLDOWN_MS)).resolves.toBe('ok');
      await expect(limiter.acquire(10, 1, 55, t0 + 2 * RESEND_COOLDOWN_MS)).resolves.toBe('ok');
      await expect(limiter.acquire(10, 1, 55, t0 + 3 * RESEND_COOLDOWN_MS)).resolves.toBe(
        'original_limit',
      );
    });

    it('release devuelve el cupo de un envío que falló: se puede reintentar ya y no cuenta', async () => {
      const limiter = down();
      const t0 = 1_000_000;
      await expect(limiter.acquire(10, 1, 55, t0)).resolves.toBe('ok');
      await limiter.release(10, 1, 55);
      // Sin espera de 60 s y sin gastar uno de los 3 del original.
      for (let i = 0; i < 3; i++) {
        await expect(limiter.acquire(10, 1, 55, t0 + 1_000 + i * RESEND_COOLDOWN_MS)).resolves.toBe('ok');
      }
      await expect(limiter.acquire(10, 1, 55, t0 + 1_000 + 3 * RESEND_COOLDOWN_MS)).resolves.toBe(
        'original_limit',
      );
    });
  });
});
