import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildMmdbFixture } from '../../testing/mmdb-fixture';
import { GeoIpService } from './geoip.service';

/**
 * QUI-1264 — como persona con la cuenta bloqueada, quiero ver en el correo la
 * ubicación aproximada de los intentos, sin que mi IP salga del servidor.
 * Solo direcciones de documentación (RFC 5737 y RFC 3849), nunca reales.
 */
describe('GeoIpService (QUI-1264)', () => {
  const names = (es: string, en: string) => ({ names: { en, es } });
  let dir: string;
  let path: string;
  let service: GeoIpService;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'geoip-'));
    path = join(dir, 'fixture.mmdb');
    writeFileSync(
      path,
      buildMmdbFixture([
        {
          network: '203.0.113.0/24',
          data: {
            city: names('Ciudad Ejemplo', 'Example City'),
            subdivisions: [names('Región Ejemplo', 'Example Region')],
            country: { iso_code: 'ZZ', ...names('País Ejemplo', 'Example Country') },
          },
        },
        // Solo inglés y sin ciudad: se usa lo que haya.
        {
          network: '2001:db8::/32',
          data: { country: { iso_code: 'ZZ', names: { en: 'Example Country' } } },
        },
        // Una base con datos para una red privada no debe usarse.
        { network: '10.0.0.0/8', data: { country: names('Privado', 'Private') } },
      ]),
    );
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  beforeEach(() => {
    service = new GeoIpService();
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.GEOIP_CITY_DB_PATH;
  });

  it('carga la base de la variable de entorno en el primer uso, una sola vez', async () => {
    process.env.GEOIP_CITY_DB_PATH = path;
    const load = jest.spyOn(service, 'load');
    expect(load).not.toHaveBeenCalled();
    expect(await service.isAvailable()).toBe(true);
    expect(await service.describe('203.0.113.7')).toBe(
      'Ciudad Ejemplo, Región Ejemplo, País Ejemplo (aproximada)',
    );
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('lee la base sin bloquear (asíncrona) y una sola vez aunque lleguen consultas a la vez', async () => {
    process.env.GEOIP_CITY_DB_PATH = path;
    const read = jest.spyOn(service as any, 'read');
    const pending = [
      service.describe('203.0.113.7'),
      service.describe('2001:db8::1'),
      service.isAvailable(),
    ];
    // Devuelve promesas: la lectura no ocurre dentro de la llamada.
    expect(pending.every((p) => p instanceof Promise)).toBe(true);
    expect(await Promise.all(pending)).toEqual([
      'Ciudad Ejemplo, Región Ejemplo, País Ejemplo (aproximada)',
      'Example Country (aproximada)',
      true,
    ]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('no usa lecturas síncronas del disco', () => {
    const source = require('fs').readFileSync(
      join(__dirname, 'geoip.service.ts'),
      'utf8',
    ) as string;
    expect(source).not.toMatch(/readFileSync/);
  });

  it('reconoce la IPv4 que llega como IPv6 y las IPv6', async () => {
    await service.load(path);
    expect(await service.describe('::ffff:203.0.113.7')).toBe(
      'Ciudad Ejemplo, Región Ejemplo, País Ejemplo (aproximada)',
    );
    expect(await service.describe('2001:db8::1')).toBe('Example Country (aproximada)');
  });

  it.each([
    ['fuera de la base', '198.51.100.7'],
    ['privada', '10.1.2.3'],
    ['privada', '192.168.1.10'],
    ['local', '127.0.0.1'],
    ['local', '::1'],
    ['enlace local', 'fe80::1'],
    ['inválida', 'no-es-una-ip'],
    ['vacía', ''],
    ['desconocida', null],
  ])('una IP %s no tiene ubicación (%s)', async (_kind, ip) => {
    await service.load(path);
    expect(await service.describe(ip)).toBeNull();
  });

  it('sin la base, nada falla, no se reintenta y la ubicación queda «No disponible»', async () => {
    process.env.GEOIP_CITY_DB_PATH = join(dir, 'no-existe.mmdb');
    const read = jest.spyOn(service as any, 'read');
    await expect(service.isAvailable()).resolves.toBe(false);
    expect(await service.describe('203.0.113.7')).toBeNull();
    expect(await service.describe('203.0.113.8')).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('una base dañada se descarta', async () => {
    const broken = join(dir, 'broken.mmdb');
    writeFileSync(broken, Buffer.from('no es una base'));
    expect(await service.load(broken)).toBe(false);
    expect(await service.describe('203.0.113.7')).toBeNull();
  });
});
