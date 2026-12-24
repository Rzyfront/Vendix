import { Controller, Get, Header, INestApplication, MessageEvent, Sse } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { AddressInfo } from 'net';
import { brotliDecompressSync, gunzipSync } from 'zlib';
import { Observable, concat, NEVER, of } from 'rxjs';
import { CORS_PREFLIGHT_MAX_AGE_SECONDS } from '../cors/cors-preflight.constant';
import { createHttpCompression } from './http-compression.middleware';

const BIG = { data: Array.from({ length: 300 }, (_, i) => ({ id: i, name: 'Plato de la carta' })) };

@Controller()
class ProbeController {
  @Get('carta') carta() { return BIG; }
  @Get('corta') corta() { return { ok: true }; }
  @Get('foto') @Header('Content-Type', 'image/webp') foto() { return Buffer.alloc(5000).toString('binary'); }
  @Sse('vivo') vivo(): Observable<MessageEvent> {
    return concat(of({ data: BIG } as MessageEvent), NEVER);
  }
}

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: Buffer }

describe('compresión de la API', () => {
  let app: INestApplication;
  let port: number;

  async function start(flag?: string) {
    const module = await Test.createTestingModule({ controllers: [ProbeController] }).compile();
    app = module.createNestApplication();
    const compress = createHttpCompression(flag);
    if (compress) app.use(compress);
    app.enableCors({ origin: true, credentials: true, maxAge: CORS_PREFLIGHT_MAX_AGE_SECONDS });
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;
  }

  /** `firstChunk`: resuelve con lo primero que llega, sin esperar el cierre. */
  function get(path: string, headers: Record<string, string> = {}, firstChunk = false, method = 'GET') {
    return new Promise<Reply>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, headers, method }, (res) => {
        const chunks: Buffer[] = [];
        const done = () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) });
        res.on('data', (c: Buffer) => {
          chunks.push(c);
          if (firstChunk) { done(); req.destroy(); }
        });
        res.on('end', done);
      });
      req.on('error', reject);
      req.end();
    });
  }

  afterEach(async () => {
    (app.getHttpServer() as http.Server).closeAllConnections();
    await app.close();
  });

  it('comprime con brotli o gzip y el contenido llega idéntico', async () => {
    await start();
    const plain = await get('/carta');
    const br = await get('/carta', { 'Accept-Encoding': 'gzip, br' });
    const gz = await get('/carta', { 'Accept-Encoding': 'gzip' });

    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(br.headers['content-encoding']).toBe('br');
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(brotliDecompressSync(br.body)).toEqual(plain.body);
    expect(gunzipSync(gz.body)).toEqual(plain.body);
    expect(br.body.length).toBeLessThan(plain.body.length / 5);
    expect(br.headers.vary).toContain('Accept-Encoding');
  });

  it('no toca lo corto ni lo que ya viene comprimido', async () => {
    await start();
    const headers = { 'Accept-Encoding': 'gzip, br' };
    expect((await get('/corta', headers)).headers['content-encoding']).toBeUndefined();
    expect((await get('/foto', headers)).headers['content-encoding']).toBeUndefined();
  });

  it.each([{ Accept: 'text/event-stream' }, { Accept: '*/*' }])(
    'una conexión en vivo entrega el evento al instante y sin comprimir (%o)',
    async (accept) => {
      await start();
      const live = await get('/vivo', { 'Accept-Encoding': 'gzip, br', ...accept } as Record<string, string>, true);
      expect(live.headers['content-type']).toContain('text/event-stream');
      expect(live.headers['content-encoding']).toBeUndefined();
      expect(live.body.length).toBeGreaterThan(0);
    },
  );

  it('HTTP_COMPRESSION=off deja la API como antes', async () => {
    await start(' OFF ');
    expect((await get('/carta', { 'Accept-Encoding': 'br' })).headers['content-encoding']).toBeUndefined();
  });

  it('el navegador puede recordar la verificación CORS', async () => {
    await start();
    const preflight = await get('/carta', {
      Origin: 'https://tienda.example', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-store-id',
    }, false, 'OPTIONS');
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-max-age']).toBe('7200');
  });
});
