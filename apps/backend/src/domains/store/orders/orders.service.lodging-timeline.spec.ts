import { EventEmitter2 } from '@nestjs/event-emitter';
import { OrdersService } from './orders.service';
import { mockRequestContext } from 'src/testing/prisma-mock';

/**
 * QUI-1063 — the order born from a hotel reservation shows its deposit
 * ledger in the history as read-only steps, in both timeline branches,
 * without writing to `order_events` or `audit_logs`. Positional
 * construction mirrors `orders.service.history.spec.ts`.
 */
afterEach(() => {
  jest.restoreAllMocks();
});

describe('OrdersService.getTimeline — lodging deposit steps', () => {
  const ORDER_ID = 77;

  const lodgingOrder = {
    id: ORDER_ID,
    lodging_folio: {
      id: 3,
      reservation: {
        reservation_number: 'H-0026',
        deposits: [
          {
            id: 10,
            kind: 'received',
            status: 'completed',
            amount: '100000.00',
            method: 'cash',
            created_at: new Date('2026-11-28T10:00:00Z'),
          },
          {
            id: 11,
            kind: 'received',
            status: 'pending',
            amount: '50000.00',
            method: 'wompi_link',
            created_at: new Date('2026-11-29T10:00:00Z'),
          },
        ],
        deposit_movements: [
          {
            id: 12,
            kind: 'applied',
            status: 'completed',
            amount: '60000.00',
            method: null,
            created_at: new Date('2026-11-30T10:00:00Z'),
          },
        ],
      },
    },
  };

  const build = (orderEvents: unknown[], auditLogs: unknown[] = []) => {
    const prisma: any = {
      audit_logs: { findMany: jest.fn().mockResolvedValue(auditLogs) },
      order_events: { create: jest.fn() },
    };
    const orderHistoryService = {
      listForOrder: jest.fn().mockResolvedValue(orderEvents),
      record: jest.fn(),
    };
    const service = new OrdersService(
      prisma,
      {} as any,
      { emit: jest.fn() } as unknown as EventEmitter2,
      {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any,
      {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      orderHistoryService as any,
    );
    const findOne = jest
      .spyOn(service, 'findOne')
      .mockResolvedValue(lodgingOrder as any);
    return { prisma, orderHistoryService, service, findOne };
  };

  it('legacy:false — deposit steps join order_events ascending, never persisted', async () => {
    mockRequestContext({ store_id: 1, organization_id: 5, user_id: 3 });
    const { prisma, orderHistoryService, service } = build([
      {
        id: 1,
        event_type: 'state_changed',
        from_state: null,
        to_state: 'draft',
        users: null,
        actor_source: 'system',
        payment_id: null,
        order_item_id: null,
        amount: null,
        payload: null,
        created_at: new Date('2026-11-29T00:00:00Z'),
      },
    ]);

    const result = await service.getTimeline(ORDER_ID);

    expect(result.legacy).toBe(false);
    expect(
      (result.events as any[]).map((evt) => [evt.id, evt.event_type]),
    ).toEqual([
      ['lodging-deposit-10', 'lodging_deposit_received'],
      [1, 'state_changed'],
      ['lodging-deposit-12', 'lodging_deposit_applied'],
    ]);
    const received = (result.events as any[])[0];
    expect(received.amount).toBe('100000.00');
    expect(received.payload).toEqual({
      reservation_number: 'H-0026',
      method: 'cash',
      method_label: 'Efectivo',
      label: 'Anticipo recibido · Reserva H-0026',
    });
    expect(orderHistoryService.record).not.toHaveBeenCalled();
    expect(prisma.order_events.create).not.toHaveBeenCalled();
  });

  it('legacy:true with no audit_logs still shows the deposit steps, newest first', async () => {
    mockRequestContext({ store_id: 1, organization_id: 5, user_id: 3 });
    const { service } = build([]);

    const result = await service.getTimeline(ORDER_ID);

    expect(result.legacy).toBe(true);
    expect((result.events as any[]).map((evt) => evt.id)).toEqual([
      'lodging-deposit-12',
      'lodging-deposit-10',
    ]);
  });

  it('an order without lodging folio keeps its audit_logs untouched', async () => {
    mockRequestContext({ store_id: 1, organization_id: 5, user_id: 3 });
    const logs = [{ id: 5, action: 'CREATE', created_at: new Date() }];
    const { service, findOne } = build([], logs);
    findOne.mockResolvedValue({ id: ORDER_ID, lodging_folio: null } as any);

    const result = await service.getTimeline(ORDER_ID);

    expect(result).toEqual({ legacy: true, events: logs });
  });
});
