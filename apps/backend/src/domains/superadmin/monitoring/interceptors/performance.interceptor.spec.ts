import { SSE_METADATA } from '@nestjs/common/constants';
import { Controller, NotFoundException, Sse } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { get } from 'http';
import { EMPTY, Observable, Subject, interval, lastValueFrom, map, of, throwError } from 'rxjs';
import { PerformanceCollectorService } from '../services/performance-collector.service';
import { PerformanceMetricsService } from '../services/performance-metrics.service';
import { PerformanceInterceptor } from './performance.interceptor';

describe('PerformanceInterceptor — latencia para el bot de monitoreo (QUI-1010)', () => {
  const collector = { record: jest.fn(), trackActiveRequest: jest.fn() };

  const contextFor = (handler: () => void) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ url: '/api/store/x', method: 'GET', route: { path: '/api/store/x' } }),
        getResponse: () => ({ statusCode: 200 }),
      }),
      getHandler: () => handler,
    }) as never;

  it('cada respuesta normal pasa al bot con su duración y ruta', async () => {
    const alerts = { captureSlowRequest: jest.fn() };
    const interceptor = new PerformanceInterceptor(collector as never, alerts as never);
    await lastValueFrom(interceptor.intercept(contextFor(() => undefined), { handle: () => of('ok') }));
    expect(alerts.captureSlowRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'GET', route: '/api/store/x', statusCode: 200 }),
    );
    expect(collector.record).toHaveBeenCalled();
  });

  it('la alerta lleva tienda, organización, usuario y parámetros resueltos del request', async () => {
    const alerts = { captureSlowRequest: jest.fn() };
    const interceptor = new PerformanceInterceptor(collector as never, alerts as never);
    const authContext = {
      switchToHttp: () => ({
        getRequest: () => ({
          url: '/api/store/invoicing/orders/987/emit',
          method: 'POST',
          route: { path: '/api/store/invoicing/orders/:orderId/emit' },
          params: { orderId: '987' },
          user: { id: 7, organization_id: 82, store_id: 105 },
        }),
        getResponse: () => ({ statusCode: 200 }),
      }),
      getHandler: () => () => undefined,
    } as never;

    await lastValueFrom(interceptor.intercept(authContext, { handle: () => of('ok') }));

    expect(alerts.captureSlowRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 82,
        storeId: 105,
        userId: 7,
        params: { orderId: '987' },
      }),
    );
  });

  it('los handlers SSE no cuentan como respuesta lenta', async () => {
    const alerts = { captureSlowRequest: jest.fn() };
    const handler = () => undefined;
    Reflect.defineMetadata(SSE_METADATA, true, handler);
    const interceptor = new PerformanceInterceptor(collector as never, alerts as never);
    await lastValueFrom(interceptor.intercept(contextFor(handler), { handle: () => of('a', 'b') }));
    expect(alerts.captureSlowRequest).not.toHaveBeenCalled();
  });

  it('sin el bot (proveedor opcional) sigue midiendo', async () => {
    const interceptor = new PerformanceInterceptor(collector as never);
    await expect(
      lastValueFrom(interceptor.intercept(contextFor(() => undefined), { handle: () => of('ok') })),
    ).resolves.toBe('ok');
  });
});

describe('PerformanceInterceptor — respuestas en vivo (QUI-1396)', () => {
  const live = () => undefined;
  Reflect.defineMetadata(SSE_METADATA, true, live);
  const normal = () => undefined;

  const setup = () => {
    const collector = new PerformanceCollectorService();
    const interceptor = new PerformanceInterceptor(collector);
    const open = (handler: () => void, source: Observable<unknown>, path = '/api/store/cash/:id/ai-summary') =>
      interceptor.intercept(
        {
          switchToHttp: () => ({
            getRequest: () => ({ url: path, method: 'GET', route: { path } }),
            getResponse: () => ({ statusCode: 200 }),
          }),
          getHandler: () => handler,
        } as never,
        { handle: () => source },
      );
    const errors = () =>
      collector.getMinuteBuckets().reduce(
        (sum, b) => ({ count: sum.count + b.count, e4: sum.e4 + b.errors4xx, e5: sum.e5 + b.errors5xx }),
        { count: 0, e4: 0, e5: 0 },
      );
    return { collector, open, errors };
  };

  it('muchos mensajes son una sola llamada, con el tiempo hasta el primero', async () => {
    const { collector, open } = setup();
    const source = new Subject<string>();
    const seen: unknown[] = [];
    const sub = open(live, source).subscribe((m) => seen.push(m));
    expect(collector.getActiveRequests()).toBe(1);
    expect(collector.getBuffer()).toHaveLength(0);

    source.next('a');
    const [first] = collector.getBuffer();
    await new Promise((resolve) => setTimeout(resolve, 30));
    source.next('b');
    source.next('c');
    expect(collector.getActiveRequests()).toBe(1);
    source.complete();

    expect(seen).toEqual(['a', 'b', 'c']);
    expect(collector.getBuffer()).toEqual([first]);
    expect(first).toMatchObject({ statusCode: 200, live: true });
    expect(first.duration).toBeLessThan(30);
    expect(collector.getActiveRequests()).toBe(0);
    sub.unsubscribe();
    expect(collector.getActiveRequests()).toBe(0);
  });

  it('si la persona cierra antes o después del primer mensaje, cuenta una vez y deja de estar activa', () => {
    const { collector, open } = setup();
    open(live, new Subject()).subscribe().unsubscribe();
    expect(collector.getBuffer()).toHaveLength(1);
    expect(collector.getActiveRequests()).toBe(0);

    const source = new Subject<string>();
    const sub = open(live, source).subscribe();
    source.next('a');
    sub.unsubscribe();
    expect(collector.getBuffer()).toHaveLength(2);
    expect(collector.getActiveRequests()).toBe(0);
  });

  it('una respuesta en vivo que termina sin mensajes también cuenta', () => {
    const { collector, open } = setup();
    open(live, EMPTY).subscribe();
    expect(collector.getBuffer()).toHaveLength(1);
    expect(collector.getActiveRequests()).toBe(0);
  });

  it('no pierde errores: ni antes del primer mensaje ni a mitad de camino', () => {
    const { collector, open, errors } = setup();
    const failed = jest.fn();
    open(live, throwError(() => new NotFoundException())).subscribe({ error: failed });
    expect(collector.getBuffer()[0]).toMatchObject({ statusCode: 404, live: true });
    expect(errors()).toEqual({ count: 1, e4: 1, e5: 0 });

    const source = new Subject<string>();
    open(live, source).subscribe({ error: failed });
    source.next('a');
    source.error(new Error('se cayó la IA'));
    expect(failed).toHaveBeenCalledTimes(2);
    expect(collector.getBuffer()).toHaveLength(2);
    expect(errors()).toEqual({ count: 2, e4: 1, e5: 1 });
    expect(collector.getActiveRequests()).toBe(0);
  });

  it('la lista de más lentos marca solo las que son en vivo; las demás no cambian de forma', async () => {
    const { collector, open } = setup();
    open(live, of('a', 'b', 'c')).subscribe();
    open(normal, of({ ok: true }), '/api/store/orders').subscribe();
    const cache = { get: async () => undefined, set: async () => undefined };
    const snapshot = (await new PerformanceMetricsService(collector, cache as never).getPerformanceSnapshot()) as {
      slowestEndpoints: Array<Record<string, unknown>>;
      activeRequests: number;
    };
    const find = (path: string) => snapshot.slowestEndpoints.find((e) => e.path === path)!;
    expect(find('/api/store/cash/:id/ai-summary')).toMatchObject({ count: 1, live: true });
    expect(Object.keys(find('/api/store/orders')).sort()).toEqual(
      ['avgDuration', 'count', 'method', 'p95Duration', 'path'],
    );
    expect(snapshot.activeRequests).toBe(0);
  });
});

@Controller()
class LiveController {
  @Sse('live')
  live(): Observable<{ data: string }> {
    return interval(10).pipe(map((i) => ({ data: `m${i}` })));
  }
}

describe('PerformanceInterceptor — conexión en vivo real por HTTP (QUI-1396)', () => {
  it('varios mensajes y la persona cierra: una llamada y nada activo', async () => {
    const collector = new PerformanceCollectorService();
    const moduleRef = await Test.createTestingModule({ controllers: [LiveController] }).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalInterceptors(new PerformanceInterceptor(collector));
    await app.listen(0, '127.0.0.1');
    try {
      const { port } = app.getHttpServer().address();
      let body = '';
      await new Promise<void>((resolve, reject) => {
        const req = get({ host: '127.0.0.1', port, path: '/live', agent: false }, (res) => {
          res.on('data', (chunk) => {
            body += chunk;
            if (!body.includes('m2')) return;
            expect(collector.getActiveRequests()).toBe(1);
            res.destroy();
            resolve();
          });
        });
        req.on('error', reject);
      });
      for (let i = 0; i < 100 && collector.getActiveRequests() !== 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(collector.getActiveRequests()).toBe(0);
      expect(collector.getBuffer()).toEqual([
        expect.objectContaining({ method: 'GET', path: '/live', statusCode: 200, live: true }),
      ]);
    } finally {
      await app.close();
    }
  });
});
