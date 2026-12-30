import { SSE_METADATA } from '@nestjs/common/constants';
import { lastValueFrom, of } from 'rxjs';
import { AuditInterceptor } from './audit.interceptor';
import { AuditService } from './audit.service';

describe('AuditInterceptor — extractIdFromUrl (B3, release-855)', () => {
  let interceptor: AuditInterceptor;

  beforeEach(() => {
    interceptor = new AuditInterceptor({} as AuditService);
  });

  function extractIdFromUrl(url: string): number | null {
    return (interceptor as any).extractIdFromUrl(url);
  }

  it('resolves the order id right after /orders/, not a nested flow segment', () => {
    expect(extractIdFromUrl('/api/store/orders/42/flow/pay')).toBe(42);
  });

  it('resolves the order id even with a nested item id in /items/:itemId/deliver', () => {
    expect(extractIdFromUrl('/api/store/orders/42/items/999/deliver')).toBe(42);
  });

  it('resolves the order id even with a nested refund id', () => {
    expect(extractIdFromUrl('/api/store/orders/42/flow/refunds/7/resolve')).toBe(42);
  });

  it('resolves the order id when the sub-route has no trailing numeric segment', () => {
    expect(extractIdFromUrl('/api/store/orders/42/flow/refund')).toBe(42);
  });

  it('strips query params before resolving the order id', () => {
    expect(extractIdFromUrl('/api/store/orders/42/flow/pay?foo=bar')).toBe(42);
  });

  it('falls back to the last numeric segment for non-order resources', () => {
    expect(extractIdFromUrl('/api/store/customers/17')).toBe(17);
  });

  it('falls back to the last numeric segment for a nested non-order resource', () => {
    expect(extractIdFromUrl('/api/store/products/17/variants/5')).toBe(5);
  });

  it('returns null when there is no numeric segment at all', () => {
    expect(extractIdFromUrl('/api/store/orders')).toBeNull();
  });

  it('does not treat a long numeric-looking segment (e.g. a timestamp) as an id', () => {
    expect(extractIdFromUrl('/api/store/orders/1234567890123')).toBeNull();
  });
});

describe('AuditInterceptor — respuestas en vivo (QUI-1396)', () => {
  const run = async (live: boolean, ...messages: unknown[]) => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const handler = () => undefined;
    if (live) Reflect.defineMetadata(SSE_METADATA, true, handler);
    const context = {
      getHandler: () => handler,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'GET',
          url: '/api/store/orders/stream',
          query: {},
          headers: {},
          user: { id: 7, organization_id: 1, store_id: 5 },
        }),
      }),
    };
    await lastValueFrom(
      new AuditInterceptor(audit as never).intercept(context as never, { handle: () => of(...messages) }),
    );
    return audit.log;
  };

  it('una conexión deja una sola fila, no una por mensaje', async () => {
    const log = await run(true, 'latido', 'latido', 'pedido');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7, storeId: 5, action: 'VIEW', resource: 'orders' }),
    );
  });

  it('una consulta normal se sigue guardando igual', async () => {
    expect(await run(false, { data: [] })).toHaveBeenCalledTimes(1);
  });
});

describe('AuditInterceptor — archivar una receta (QUI-1530)', () => {
  const remove = async (url: string) => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const context = {
      getHandler: () => () => undefined,
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'DELETE',
          url,
          query: {},
          headers: {},
          user: { id: 7, organization_id: 1, store_id: 5 },
        }),
      }),
    };
    await lastValueFrom(
      new AuditInterceptor(audit as never).intercept(context as never, { handle: () => of(null) }),
    );
    return audit.log;
  };

  it('guarda quién la archivó', async () => {
    expect(await remove('/api/store/recipes/12')).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7, storeId: 5, action: 'DELETE', resource: 'recipes', resourceId: 12 }),
    );
  });

  it('quitar un ingrediente o borrarla del todo no cuenta como archivarla', async () => {
    expect(await remove('/api/store/recipes/12/items/3')).not.toHaveBeenCalled();
    expect(await remove('/api/store/recipes/12/hard')).not.toHaveBeenCalled();
  });

  it('los demás borrados se guardan igual', async () => {
    expect(await remove('/api/store/brands/9')).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'DELETE', resource: 'brands', resourceId: 9 }),
    );
  });
});
