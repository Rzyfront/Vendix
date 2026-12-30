import { ErrorCodes } from '../../../common/errors';
import { LoyaltyTurnService } from '../../store/loyalty/cards/loyalty-turn.service';
import { LoyaltyLimitsService } from './loyalty-limits.service';

function fakeRedis() {
  const values = new Map<string, number | string>();
  return {
    values,
    set: jest.fn(async (key: string, value: string) => (values.has(key) ? null : (values.set(key, value), 'OK'))),
    eval: jest.fn(async (script: string, _: number, key: string, arg: string | number) => {
      if (!script.includes('INCR')) return values.get(key) === arg ? Number(values.delete(key)) : 0;
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, next);
      return next;
    }),
  };
}
const BUSY = { errorCode: 'LOYALTY_ENROLL_BUSY' };
const phone = (n: number) => `+57300${String(n).padStart(7, '0')}`;
const device = (n: number) => `telefono-de-prueba-${n}`;

describe('límite de activaciones (QUI-1492)', () => {
  it('40 clientes en el mismo wifi, cada uno con su teléfono: nadie se queda por fuera', async () => {
    const limits = new LoyaltyLimitsService(fakeRedis() as never);
    for (let n = 0; n < 40; n++) {
      await limits.checkEnroll({ store_id: 1, ip: '10.0.0.1', phone: phone(n), device: device(n) });
    }
  });

  it('un mismo teléfono: cinco, y el siguiente espera sin afectar a los demás', async () => {
    const limits = new LoyaltyLimitsService(fakeRedis() as never);
    const from = { store_id: 1, ip: '10.0.0.1', device: device(1) };
    for (let n = 0; n < 5; n++) await limits.checkEnroll({ ...from, phone: phone(n) });
    await expect(limits.checkEnroll({ ...from, phone: phone(9) })).rejects.toMatchObject(BUSY);
    await limits.checkEnroll({ ...from, phone: phone(10), device: device(2) });
    await limits.checkEnroll({ ...from, phone: phone(11), store_id: 2 });
  });

  it.each([undefined, 'x', '<script>alert(1)</script>'])('sin identificador válido (%p) cuenta por red', async (bad) => {
    const limits = new LoyaltyLimitsService(fakeRedis() as never);
    const from = { store_id: 1, ip: '10.0.0.1', device: bad };
    for (let n = 0; n < 5; n++) await limits.checkEnroll({ ...from, phone: phone(n) });
    await expect(limits.checkEnroll({ ...from, phone: phone(9) })).rejects.toMatchObject(BUSY);
  });

  it('cambiar de teléfono no sirve para insistir con un mismo celular', async () => {
    const limits = new LoyaltyLimitsService(fakeRedis() as never);
    const from = { store_id: 1, ip: '10.0.0.1', phone: phone(1) };
    for (let n = 0; n < 10; n++) await limits.checkEnroll({ ...from, device: device(n) });
    await expect(limits.checkEnroll({ ...from, device: device(99) })).rejects.toMatchObject(BUSY);
  });

  it('no guarda el celular ni la red a la vista', async () => {
    const redis = fakeRedis();
    await new LoyaltyLimitsService(redis as never).checkEnroll({
      store_id: 1, ip: '10.0.0.1', phone: phone(1), device: device(1),
    });
    const keys = [...redis.values.keys()].join(' ');
    expect(keys).not.toContain('300');
    expect(keys).not.toContain('10.0.0.1');
  });

  it('cuenta y pone el vencimiento en un solo paso', async () => {
    const redis = fakeRedis();
    await new LoyaltyLimitsService(redis as never).checkEnroll({
      store_id: 1, ip: '10.0.0.1', phone: phone(1), device: device(1),
    });
    expect(redis.eval.mock.calls.map(([, , , seconds]) => seconds)).toEqual([600, 600, 3600, 3600]);
    for (const [script] of redis.eval.mock.calls) expect(script).toMatch(/INCR[\s\S]*TTL[\s\S]*EXPIRE/);
  });

  it('sin Redis no bloquea a nadie', async () => {
    const redis = { eval: jest.fn().mockRejectedValue(new Error('caído')) };
    await new LoyaltyLimitsService(redis as never).checkEnroll({ store_id: 1, ip: '10.0.0.1', phone: phone(1) });
  });
});

describe('turno por celular (QUI-1492)', () => {
  it('dos a la vez pasan de a una y sueltan el turno', async () => {
    const redis = fakeRedis();
    const turns = new LoyaltyTurnService(redis as never);
    const steps: string[] = [];
    const work = (name: string) => async () => {
      steps.push(`${name} entra`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      steps.push(`${name} sale`);
    };
    await Promise.all([turns.run('x', work('a')), turns.run('x', work('b'))]);
    expect(steps).toEqual(['a entra', 'a sale', 'b entra', 'b sale']);
    expect(redis.values.size).toBe(0);
  });

  it('un error también suelta el turno, y sin Redis se sigue', async () => {
    const redis = fakeRedis();
    await expect(new LoyaltyTurnService(redis as never).run('x', () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(redis.values.size).toBe(0);
    const down = { set: jest.fn().mockRejectedValue(new Error('caído')) };
    await expect(new LoyaltyTurnService(down as never).run('x', async () => 5)).resolves.toBe(5);
    await expect(new LoyaltyTurnService(down as never).first('x', 1_000)).resolves.toBe(true);
  });

  it('si el turno no llega, responde lo que pidió quien esperaba', async () => {
    jest.useFakeTimers();
    try {
      const turns = new LoyaltyTurnService({ set: async () => null } as never);
      for (const [busy, errorCode] of [
        [undefined, 'LOYALTY_ENROLL_BUSY'],
        [ErrorCodes.LOYALTY_WALLET_FAILED, 'LOYALTY_WALLET_FAILED'],
      ] as const) {
        const answer = expect(turns.run('x', async () => 5, busy)).rejects.toMatchObject({ errorCode });
        await jest.advanceTimersByTimeAsync(11_000);
        await answer;
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('en un mismo plazo solo cuenta el primero', async () => {
    const turns = new LoyaltyTurnService(fakeRedis() as never);
    expect([await turns.first('x', 1_000), await turns.first('x', 1_000), await turns.first('y', 1_000)]).toEqual([
      true, false, true,
    ]);
  });
});
