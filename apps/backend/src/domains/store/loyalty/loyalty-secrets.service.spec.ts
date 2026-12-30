import { LoyaltySecretsService } from './loyalty-secrets.service';

describe('LoyaltySecretsService (QUI-1492)', () => {
  const before = { ...process.env };
  const secrets = new LoyaltySecretsService();
  const TEST_KEY = 'k'.repeat(40);

  beforeEach(() => {
    process.env.LOYALTY_ENCRYPTION_KEY = TEST_KEY;
  });
  afterEach(() => {
    process.env = { ...before };
  });

  it('cifra distinto cada vez y lee lo que cifró', () => {
    const [a, b] = [secrets.encrypt('enlace ñ'), secrets.encrypt('enlace ñ')];
    expect(a).not.toBe(b);
    expect(a).not.toContain('enlace');
    expect([secrets.decrypt(a), secrets.decrypt(b)]).toEqual(['enlace ñ', 'enlace ñ']);
  });

  it('rechaza un valor alterado, otro formato u otra clave', () => {
    const value = secrets.encrypt('dato');
    const last = value.endsWith('0') ? '1' : '0';
    expect(() => secrets.decrypt(value.slice(0, -1) + last)).toThrow();
    expect(() => secrets.decrypt('texto en claro')).toThrow();
    process.env.LOYALTY_ENCRYPTION_KEY = 'z'.repeat(40);
    expect(() => secrets.decrypt(value)).toThrow();
  });

  it.each([undefined, '', 'corta'])('sin clave útil (%s) no guarda ni usa la fiscal', (key) => {
    if (key === undefined) delete process.env.LOYALTY_ENCRYPTION_KEY;
    else process.env.LOYALTY_ENCRYPTION_KEY = key;
    process.env.DIAN_ENCRYPTION_KEY = 'd'.repeat(40);
    const missing = expect.objectContaining({ errorCode: 'LOYALTY_ENCRYPTION_KEY_MISSING' });
    const error = (run: () => unknown) => {
      try {
        run();
      } catch (e) {
        return e;
      }
      return null;
    };
    expect(error(() => secrets.encrypt('dato'))).toEqual(missing);
    expect(error(() => secrets.hmac('phone', '+573000000000'))).toEqual(missing);
  });

  it('la huella es estable y distinta para cada uso', () => {
    const phone = secrets.hmac('phone', '+573000000000');
    expect(phone).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets.hmac('phone', '+573000000000')).toBe(phone);
    expect(secrets.hmac('token', '+573000000000')).not.toBe(phone);
  });
});
