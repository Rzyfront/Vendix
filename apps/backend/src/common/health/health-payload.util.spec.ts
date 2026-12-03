import { buildHealthPayload } from './health-payload.util';

/**
 * QUI-1050: el health público no puede exponer memoria, uptime, versión ni la
 * IP del cliente sin autenticación.
 */
describe('buildHealthPayload (QUI-1050)', () => {
  const fixedNow = () => '2026-12-03T10:00:00.000Z';

  it('sin parámetros devuelve solo estado y fecha', () => {
    const body = buildHealthPayload({}, { now: fixedNow });
    expect(body).toEqual({ status: 'ok', timestamp: '2026-12-03T10:00:00.000Z' });
  });

  it('con ?detail=1 pero sin token sigue devolviendo el cuerpo mínimo', () => {
    const body = buildHealthPayload(
      { query: { detail: '1' }, headers: {} },
      { now: fixedNow, token: 'secreto' },
    );
    expect(Object.keys(body).sort()).toEqual(['status', 'timestamp']);
  });

  it('con token equivocado devuelve el cuerpo mínimo', () => {
    const body = buildHealthPayload(
      { query: { detail: '1' }, headers: { 'x-health-token': 'otro' } },
      { now: fixedNow, token: 'secreto' },
    );
    expect(body).not.toHaveProperty('memory');
    expect(body).not.toHaveProperty('client_ip');
  });

  it('sin token configurado nunca expone el detalle', () => {
    const body = buildHealthPayload(
      { query: { detail: '1' }, headers: { 'x-health-token': '' } },
      { now: fixedNow },
    );
    expect(body).not.toHaveProperty('uptime');
  });

  it('con token válido devuelve el detalle completo', () => {
    const body = buildHealthPayload(
      { query: { detail: '1' }, headers: { 'x-health-token': 'secreto' } },
      {
        now: fixedNow,
        token: 'secreto',
        clientIp: '190.1.2.3',
        trustProxyHops: 2,
        uptime: () => 123,
        memory: () => ({ rss: 1, heapTotal: 2, heapUsed: 3, external: 4, arrayBuffers: 5 }),
        version: '9.9.9',
      },
    );
    expect(body).toMatchObject({
      status: 'ok',
      uptime: 123,
      version: '9.9.9',
      client_ip: '190.1.2.3',
      trust_proxy_hops: 2,
      memory: { rss: 1, heapUsed: 3 },
    });
  });
});
