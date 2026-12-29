import { Subject } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import {
  PROGRESS_DEBOUNCE_MS,
  isEventOfOrder,
  loadOrderProgress,
  orderProgressEvents,
} from './order-progress-stream.util';

const PAYLOAD = {
  state: 'processing',
  progress: { kitchen: true, fulfillment: 'delivery', stage: 'ready' },
} as const;

describe('order-progress-stream (QUI-1486)', () => {
  it('solo reconoce avisos de la misma orden', () => {
    expect(isEventOfOrder({ type: 'ticket.updated', ticket: { order_id: 42 } }, 42)).toBe(true);
    expect(isEventOfOrder({ type: 'order.list_updated', data: { order_id: 42 } }, 42)).toBe(true);
    expect(isEventOfOrder({ type: 'ticket.ready', ticket: { order_id: 43 } }, 42)).toBe(false);
    expect(isEventOfOrder({ type: 'order.status_changed', data: { order_id: 43 } }, 42)).toBe(false);
    expect(isEventOfOrder({ type: 'order.created', data: { order_id: 42 } }, 42)).toBe(false);
    expect(isEventOfOrder({ type: 'notification' }, 42)).toBe(false);
    expect(isEventOfOrder({}, 42)).toBe(false);
  });

  it('la consulta se limita a la tienda y, con cuenta, al dueño de la orden', async () => {
    const findFirst = jest.fn().mockResolvedValue(null);
    const prisma = { orders: { findFirst } } as any;
    await expect(loadOrderProgress(prisma, { orderId: 42, storeId: 10, customerId: 5 })).resolves.toBeNull();
    expect(findFirst.mock.calls[0][0].where).toEqual({ id: 42, store_id: 10, customer_id: 5 });
    await loadOrderProgress(prisma, { orderId: 42, storeId: 10 });
    expect(findFirst.mock.calls[1][0].where).toEqual({ id: 42, store_id: 10 });
  });

  describe('orderProgressEvents', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const setup = (load: () => Promise<any>) => {
      const events$ = new Subject<Record<string, unknown>>();
      const out: any[] = [];
      orderProgressEvents(events$, 42, { store_id: 10 } as any, load).subscribe((message) =>
        out.push(JSON.parse(message.data as string)),
      );
      return { events$, out };
    };
    const settle = () => jest.advanceTimersByTimeAsync(PROGRESS_DEBOUNCE_MS);

    it('junta los avisos de un mismo gesto y nunca reenvía el aviso interno', async () => {
      const load = jest.fn(async () => {
        expect(RequestContextService.asyncLocalStorage.getStore()?.store_id).toBe(10);
        return PAYLOAD;
      });
      const { events$, out } = setup(load);
      events$.next({ type: 'ticket.ready', ticket: { order_id: 42, total_cost: 9 } });
      events$.next({ type: 'order.list_updated', data: { order_id: 42, reason: 'dispatch' } });
      events$.next({ type: 'ticket.ready', ticket: { order_id: 43 } });
      await settle();
      expect(load).toHaveBeenCalledTimes(1);
      expect(out).toEqual([{ type: 'order.progress', ...PAYLOAD, ts: expect.any(Number) }]);
    });

    it('un fallo de lectura no corta la conexión', async () => {
      const load = jest.fn().mockRejectedValueOnce(new Error('db')).mockResolvedValue(PAYLOAD);
      const { events$, out } = setup(load);
      events$.next({ type: 'ticket.ready', ticket: { order_id: 42 } });
      await settle();
      expect(out).toEqual([]);
      events$.next({ type: 'ticket.ready', ticket: { order_id: 42 } });
      await settle();
      expect(out).toHaveLength(1);
    });
  });
});
