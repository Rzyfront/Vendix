import { createPublicKey } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { type IssuerCredentials, PassIssuerRevokedError, PassPlatformError } from '../pass-platform';
import { fakeServiceAccount } from '../pass-platform.fakes-spec';
import {
  googleClass,
  googleClassId,
  googleObject,
  googleObjectId,
  type GoogleObjectInput,
  rewardText,
  shortName,
} from './google-pass.content';
import { GoogleWalletClient, MAX_SAVE_JWT } from './google-wallet.client';
import { FakeGoogleWallet } from './google-wallet.fakes-spec';
import { GoogleWalletLimiter } from './google-wallet.limiter';

const UUID = '00000000-0000-4000-8000-000000000001';

function issuer(modulus = 2048): IssuerCredentials {
  const { private_key, email } = fakeServiceAccount('prueba', modulus);
  return { id: 1, issuer_id: '3388000000000000001', service_account_email: email, key_id: 'abc123', private_key };
}

describe('cliente de Google Wallet, contra un servidor falso (QUI-1492)', () => {
  jest.setTimeout(30_000);
  const google = new FakeGoogleWallet();
  const account = issuer();
  const limiter = { wait: jest.fn().mockResolvedValue(undefined) };
  let client: GoogleWalletClient;
  const soon = () => AbortSignal.timeout(10_000);
  const insert = { method: 'POST', path: 'loyaltyClass', body: { id: 'c1' }, accept: [409] } as const;
  const call = (request: Parameters<GoogleWalletClient['call']>[1] = { ...insert, accept: [409] }) =>
    client.call(account, request, soon());

  beforeAll(() => google.start());
  afterAll(() => google.stop());
  beforeEach(() => {
    google.reset();
    limiter.wait.mockClear();
    client = new GoogleWalletClient(limiter as never, google.urls);
  });

  it.each([429, 500, 503])('ante %d repite y no duplica', async (status) => {
    let failures = 2;
    google.onRequest = () => (failures-- > 0 ? { status } : undefined);
    await expect(call()).resolves.toMatchObject({ status: 200 });
    expect(google.requests).toHaveLength(3);
    expect(google.classes.size).toBe(1);
    // Cada intento, y la sesión, pide su turno.
    expect(limiter.wait).toHaveBeenCalledTimes(4);
  });

  it('si Google guardó y falló al responder, el reintento encuentra lo mismo', async () => {
    google.onRequest = ({ body }) => {
      google.onRequest = () => undefined;
      google.classes.set(body.id, body);
      return { status: 503 };
    };
    await expect(call()).resolves.toMatchObject({ status: 409 });
    expect(google.classes.size).toBe(1);
  });

  it('se rinde al tercer intento y no repite un error definitivo', async () => {
    google.onRequest = () => ({ status: 503 });
    await expect(call()).rejects.toThrow('Google respondió 503');
    expect(google.requests).toHaveLength(3);
    google.reset();
    google.onRequest = () => ({
      status: 400,
      body: { error: { message: 'dato secreto', errors: [{ reason: 'invalidResource' }] } },
    });
    const error = await call().catch((e) => e);
    expect(error).toBeInstanceOf(PassPlatformError);
    expect(error.message).toBe('Google respondió 400 (invalidResource)');
    expect(google.requests).toHaveLength(1);
  });

  it('respeta el tiempo máximo', async () => {
    google.onRequest = () => ({ status: 503, headers: { 'retry-after': '60' } });
    const started = Date.now();
    await expect(client.call(account, insert as never, AbortSignal.timeout(300))).rejects.toThrow(
      'Google no respondió a tiempo',
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('reutiliza la sesión, y si Google la cierra abre otra', async () => {
    await call();
    await call();
    expect(google.tokens).toBe(1);
    google.onRequest = () => {
      google.onRequest = () => undefined;
      return { status: 401 };
    };
    await expect(call()).resolves.toMatchObject({ status: 409 });
    expect(google.tokens).toBe(2);
  });

  it('distingue una clave rechazada de un reloj corrido', async () => {
    google.token_error = { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' };
    await expect(client.check(account, soon())).rejects.toBeInstanceOf(PassIssuerRevokedError);
    google.token_error = {
      error: 'invalid_grant',
      error_description: 'Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe.',
    };
    const error = await client.check(account, soon()).catch((e) => e);
    expect(error).toBeInstanceOf(PassPlatformError);
    expect(error).not.toBeInstanceOf(PassIssuerRevokedError);
  });

  it('la prueba abre una sesión nueva y mira que la cuenta entre a ese emisor', async () => {
    await call();
    await client.check(account, soon());
    expect(google.tokens).toBe(2);
    expect(google.requests.at(-1)!.path).toBe('loyaltyClass?issuerId=3388000000000000001&maxResults=1');
    google.onRequest = () => ({ status: 403 });
    await expect(client.check(account, soon())).rejects.toThrow('Google no le da permiso a esta cuenta en el emisor');
  });

  it.each([2048, 4096])('con clave de %d, el enlace lleva solo identificadores y mide menos de 1.800', (modulus) => {
    const signer = issuer(modulus);
    const ids = { id: googleObjectId('3388000000000000001', UUID), classId: googleClassId('3388000000000000001', UUID) };
    const url = client.saveUrl(signer, ids);
    expect(url).toMatch(/^https:\/\/pay\.google\.com\/gp\/v\/save\//);
    const token = url.split('/').pop()!;
    expect(token.length).toBeLessThan(MAX_SAVE_JWT);
    const claims = new JwtService({}).verify(token, {
      algorithms: ['RS256'],
      publicKey: createPublicKey(signer.private_key).export({ type: 'spki', format: 'pem' }) as string,
    });
    expect(claims).toEqual({
      iss: signer.service_account_email,
      aud: 'google',
      typ: 'savetowallet',
      origins: [],
      iat: expect.any(Number),
      payload: { loyaltyObjects: [ids] },
    });
  });
});

describe('turnos hacia Google', () => {
  it('sin Redis no se envía nada: el límite no se podría cumplir', async () => {
    const limiter = new GoogleWalletLimiter({ eval: jest.fn().mockRejectedValue(new Error('caído')) } as never);
    await expect(limiter.wait(AbortSignal.timeout(1_000))).rejects.toBeInstanceOf(PassPlatformError);
  });

  it('con demasiados en fila no espera: vuelve a la cola', async () => {
    const limiter = new GoogleWalletLimiter({ eval: jest.fn().mockResolvedValue(-1) } as never);
    await expect(limiter.wait(AbortSignal.timeout(1_000))).rejects.toThrow('muchas tarjetas en espera');
  });
});

describe('lo que se ve en Google Wallet', () => {
  const base: GoogleObjectInput = {
    id: 'o', class_id: 'c', holder_name: 'Laura Gómez', scan_code: 'VXF0123456789ABCDEF', verified: true,
    progress: {
      version: {
        stamps_required: 8,
      } as never,
      stamps: 5, paused: false, rewards: [], benefits: [],
    },
    goal: { type: 'product', name: 'Hamburguesa', value: null, max_discount: null },
    ends_on: null,
    store: { name: 'Tienda Prueba', timezone: 'America/Bogota', currency: 'COP', hostname: 'tienda.example.com' },
  };

  it('avance, premio, código y enlace solo de la tienda; nada que suene', () => {
    const pass = googleObject(base);
    expect(pass).toEqual({
      id: 'o', classId: 'c', state: 'ACTIVE', accountName: 'Laura G.',
      loyaltyPoints: { label: 'Sellos', balance: { string: '5 de 8' } },
      barcode: { type: 'QR_CODE', value: 'VXF0123456789ABCDEF', alternateText: 'VXF0123456789ABCDEF' },
      textModulesData: [{ id: 'meta', header: 'Al completar la tarjeta', body: 'Hamburguesa gratis' }],
      linksModuleData: { uris: [{ id: 'tienda', uri: 'https://tienda.example.com/', description: 'Tienda Prueba' }] },
    });
    expect(JSON.stringify(pass)).not.toMatch(/notifyPreference|messages/);
  });

  it('con fecha de fin, dice el último día para sumar sellos', () => {
    expect(googleObject({ ...base, ends_on: '2027-07-31' }).textModulesData).toContainEqual({
      id: 'fin', header: 'Último día para sumar sellos',
      body: '31 de julio de 2027. Los premios ganados valen hasta su fecha.',
    });
  });

  it('premio listo con su fecha en la hora de la tienda', () => {
    const reward = {
      id: 'r', type: 'fixed', name: null, value: 10_000, max_discount: null, reserved: false,
      expires_at: new Date('2027-01-29T04:59:59Z'),
    };
    const texts = googleObject({
      ...base,
      progress: { ...base.progress, rewards: [reward, { ...reward, reserved: true }] },
    }).textModulesData.map(({ body }) => body);
    expect(texts.slice(0, 2)).toEqual([
      '$10.000 de descuento · hasta el 28 de enero',
      '$10.000 de descuento · apartado en una compra en curso',
    ]);
  });

  it('muestra el beneficio de una campaña con su sede y hasta cuándo', () => {
    const benefit = {
      kind: 'double_stamp' as const, message: 'Hoy sumas doble', ends_at: new Date('2027-01-29T02:00:00Z'),
      coupon_code: null, store_name: 'Sede Norte', timezone: 'America/Bogota',
    };
    const [stamp, coupon] = googleObject({
      ...base,
      progress: {
        ...base.progress,
        benefits: [benefit, { ...benefit, kind: 'coupon', coupon_code: 'VUELVE', ends_at: null }],
      },
    }).textModulesData;
    expect(stamp).toMatchObject({ id: 'beneficio_1', header: 'Doble sello' });
    expect(stamp.body).toMatch(/^Hoy sumas doble · Sede Norte · hasta el 28 de enero.*9:00/);
    expect(coupon).toEqual({ id: 'beneficio_2', header: 'Cupón VUELVE', body: 'Hoy sumas doble · Sede Norte' });
  });

  it('con beneficios y muchos premios nunca pasa de diez textos', () => {
    const reward = {
      id: 'r', type: 'fixed', name: null, value: 10_000, max_discount: null, reserved: false, expires_at: null,
    };
    const benefit = {
      kind: 'double_stamp' as const, message: 'x', ends_at: null, coupon_code: null, store_name: 'S', timezone: null,
    };
    const pass = googleObject({
      ...base, ends_on: '2027-07-31', verified: false,
      progress: { ...base.progress, paused: true, rewards: Array(9).fill(reward), benefits: Array(4).fill(benefit) },
    });
    expect(pass.textModulesData.length).toBeLessThanOrEqual(10);
  });

  it('sin confirmar o en pausa, lo dice', () => {
    const pass = googleObject({ ...base, verified: false, progress: { ...base.progress, paused: true } });
    expect(pass.textModulesData.map(({ id }) => id)).toEqual(['meta', 'pausa', 'confirmar']);
  });

  it.each([
    ['Laura Gómez', 'Laura G.'], ['  ana  ', 'ana'], ['', null], [null, null],
  ])('nombre corto: %p → %p', (name, short) => expect(shortName(name)).toBe(short));

  it.each([
    ['percent', 10, 20_000, '10 % de descuento (hasta $20.000)'],
    ['fixed', 5_000, null, '$5.000 de descuento'],
    ['store_credit', 5_000, null, '$5.000 de saldo a favor'],
    ['product', null, null, 'Café gratis'],
  ])('premio %s', (type, value, max_discount, text) =>
    expect(rewardText({ type, value, max_discount, name: 'Café' }, 'COP')).toBe(text),
  );

  it('cada comercio tiene su clase y cada ambiente las suyas', () => {
    const before = process.env.NODE_ENV;
    try {
      const ids = ['production', 'development'].map((env) => {
        process.env.NODE_ENV = env;
        return [googleClassId('338', UUID), googleObjectId('338', UUID)];
      });
      expect(new Set(ids.flat()).size).toBe(4);
      for (const id of ids.flat()) expect(id).toMatch(/^338\.[\w.-]+$/);
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  it('un color inválido no llega a Google; sin color, se borra el anterior', () => {
    const input = { id: 'c', store_name: 'T', title: 'Club', logo_url: 'https://example.com/l.png' };
    expect(googleClass({ ...input, background: '#A1B2C3' })).toMatchObject({ hexBackgroundColor: '#A1B2C3' });
    expect(googleClass({ ...input, background: 'rojo' })).toMatchObject({ hexBackgroundColor: null });
    expect(googleClass({ ...input, background: null })).toMatchObject({ hexBackgroundColor: null });
  });
});
