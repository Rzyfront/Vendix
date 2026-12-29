import { EventEmitter } from 'events';
import { ForbiddenException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { RequestContextService } from '@common/context/request-context.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { NotificationsSseService } from '../../store/notifications/notifications-sse.service';
import { PROGRESS_DEBOUNCE_MS } from '../shared/order-progress-stream.util';
import { AccountOrderStreamController } from './account-order-stream.controller';

describe('AccountOrderStreamController (QUI-1486)', () => {
  const OWNER = 5;
  const order = {
    state: 'pending_payment',
    delivery_type: 'home_delivery',
    stores: { industries: ['restaurant'] },
    dispatch_notes: [],
    order_items: [
      {
        products: { product_type: 'prepared' },
        kitchen_ticket_items: [{ id: 1, status: 'pending', is_delivery_only: false }],
      },
    ],
  };

  const setup = () => {
    const sse = new NotificationsSseService();
    const row = structuredClone(order);
    const findFirst = jest.fn(async ({ where }: any) =>
      where.id === 42 && where.store_id === 10 && where.customer_id === OWNER ? row : null,
    );
    const controller = new AccountOrderStreamController({ orders: { findFirst } } as any, sse);
    const open = (orderId: number, context: Record<string, unknown>) => {
      const req = Object.assign(new EventEmitter(), { destroyed: false });
      const out: any[] = [];
      let completed = false;
      const subscription = RequestContextService.runIsolated(context as any, () =>
        controller.stream(orderId, req as any),
      ).subscribe({
        next: (message) => out.push(JSON.parse(message.data as string)),
        complete: () => (completed = true),
      });
      return { req, out, subscription, isCompleted: () => completed };
    };
    return { sse, row, controller, open };
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('exige sesión: guard de cuenta y contexto de cliente', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, AccountOrderStreamController)).toContain(JwtAuthGuard);
    const { open } = setup();
    expect(() => open(42, { store_id: 10 })).toThrow(ForbiddenException);
  });

  it('da el avance real al abrir y luego cada cambio de cocina, sin datos internos', async () => {
    const { sse, row, open } = setup();
    const { out, subscription } = open(42, { store_id: 10, user_id: OWNER });
    await jest.advanceTimersByTimeAsync(0);
    expect(out).toEqual([
      {
        type: 'snapshot',
        order: {
          state: 'pending_payment',
          progress: { kitchen: true, fulfillment: 'delivery', stage: 'preparing' },
        },
        ts: expect.any(Number),
      },
    ]);

    row.order_items[0].kitchen_ticket_items[0].status = 'ready';
    sse.push(10, { type: 'ticket.ready', ticket: { order_id: 42, total_cost: 1 } } as any);
    sse.push(10, { type: 'ticket.ready', ticket: { order_id: 43 } } as any);
    await jest.advanceTimersByTimeAsync(PROGRESS_DEBOUNCE_MS);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ type: 'order.progress', progress: { stage: 'ready' } });
    expect(JSON.stringify(out)).not.toMatch(/cost|ticket"/);
    subscription.unsubscribe();
  });

  it('la orden de otra persona u otra tienda cierra la conexión sin emitir nada', async () => {
    const { open } = setup();
    for (const [id, context] of [
      [42, { store_id: 10, user_id: 6 }],
      [42, { store_id: 11, user_id: OWNER }],
      [43, { store_id: 10, user_id: OWNER }],
    ] as const) {
      const stream = open(id, context);
      await jest.advanceTimersByTimeAsync(0);
      expect(stream.out).toEqual([]);
      expect(stream.isCompleted()).toBe(true);
    }
  });
});
