import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter/dist/constants';
import { ORDER_PAYMENTS_CHANGED_EVENT, OrderSseService } from './order-sse.service';

describe('OrderSseService', () => {
  let service: OrderSseService;
  let push: jest.Mock;

  beforeEach(() => {
    push = jest.fn();
    service = new OrderSseService({ push } as unknown as NotificationsSseService);
  });

  it('broadcasts order.created with its store and order identifiers', () => {
    service.pushOrderEvent(27, 914, 'order.created', {
      order_number: 'V-914',
      grand_total: 125_000,
      currency: 'COP',
    });

    expect(push).toHaveBeenCalledWith(
      27,
      expect.objectContaining({
        type: 'order.created',
        data: {
          order_id: 914,
          kind: 'order.created',
          order_number: 'V-914',
          grand_total: 125_000,
          currency: 'COP',
        },
      }),
    );
  });

  it('does not publish an event without valid tenant and order ids', () => {
    service.pushOrderEvent(0, 914, 'order.created');
    service.pushOrderEvent(27, 0, 'order.created');

    expect(push).not.toHaveBeenCalled();
  });

  describe('order.list_updated (QUI-1328, saldo y despacho en el listado)', () => {
    it('un pago o abono avisa solo a la tienda de la orden, sin montos', () => {
      service.onOrderBalanceChanged({
        store_id: 27,
        order_id: 914,
        amount: 5000,
      } as never);

      expect(push).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledWith(
        27,
        expect.objectContaining({
          type: 'order.list_updated',
          data: { order_id: 914, kind: 'order.list_updated', reason: 'payment' },
        }),
      );
    });

    it('QUI-1351: un pago pendiente, confirmado o con comprobante nuevo usa ese aviso', () => {
      const events = Reflect.getMetadata(
        EVENT_LISTENER_METADATA,
        OrderSseService.prototype.onOrderBalanceChanged,
      ) as Array<{ event: string }>;
      expect(events.map((entry) => entry.event)).toContain(ORDER_PAYMENTS_CHANGED_EVENT);
    });

    it('devoluciones y recaudos de despacho están suscritos al mismo aviso', () => {
      const events = Reflect.getMetadata(
        'EVENT_LISTENER_METADATA',
        OrderSseService.prototype.onOrderBalanceChanged,
      ) as Array<{ event: string }>;
      expect(events.map((e) => e.event)).toEqual(
        expect.arrayContaining(['payment.received', 'payment.voided', 'refund.completed', 'order.balance_changed']),
      );
    });

    it('un cambio de despacho también avisa', () => {
      service.onOrderDispatchUpdated({ store_id: 27, order_id: 914 });

      expect(push.mock.calls[0][1].data).toEqual({
        order_id: 914,
        kind: 'order.list_updated',
        reason: 'dispatch',
      });
    });

    it('agregar o quitar productos avisa con su motivo, solo a esa tienda', () => {
      service.onOrderItemsChanged({ store_id: 27, order_id: 914 });

      expect(push).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledWith(
        27,
        expect.objectContaining({
          type: 'order.list_updated',
          data: { order_id: 914, kind: 'order.list_updated', reason: 'items' },
        }),
      );
    });

    it('un pago sin orden o sin tienda no publica, y un fallo del bus no se propaga', () => {
      service.onOrderBalanceChanged({ store_id: 27, order_id: null });
      service.onOrderBalanceChanged({ order_id: 914 });
      expect(push).not.toHaveBeenCalled();

      push.mockImplementation(() => {
        throw new Error('bus down');
      });
      expect(() =>
        service.onOrderBalanceChanged({ store_id: 27, order_id: 914 }),
      ).not.toThrow();
    });
  });

  describe('order.production_status_changed (chip del detalle de orden)', () => {
    const base = {
      type: 'production_order.updated' as const,
      store_id: 27,
      id: 55,
      order_id: 914,
      status: 'in_progress',
      started_at: null,
      produced_at: null,
      estimated_minutes: null,
    };

    it('reenvía el cambio de estado de la OP al canal de su tienda con la venta, la OP y el estado', () => {
      service.onProductionOrderUpdated({ ...base, status: 'completed' });

      expect(push).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledWith(
        27,
        expect.objectContaining({
          type: 'order.production_status_changed',
          data: {
            order_id: 914,
            kind: 'order.production_status_changed',
            production_order_id: 55,
            status: 'completed',
          },
        }),
      );
    });

    // PR #1468 r2 P1: el hub por tienda es compartido con la campana; el
    // stream /store/notifications/stream (y el effect del cliente) descartan
    // todo `order.*`. Con otro prefijo el evento entraba como notificación
    // fantasma y sonaba para todo el staff.
    it('usa el prefijo order.* que la campana de notificaciones descarta', () => {
      service.onProductionOrderUpdated(base);

      const event = push.mock.calls[0][1] as { type: string };
      expect(event.type.startsWith('order.')).toBe(true);
    });

    it('no publica OPs sin venta ligada ni sin tienda', () => {
      service.onProductionOrderUpdated({ ...base, order_id: null });
      service.onProductionOrderUpdated({ ...base, store_id: 0 });

      expect(push).not.toHaveBeenCalled();
    });

    it('un fallo del bus no se propaga a la operación que ya commiteó', () => {
      push.mockImplementation(() => {
        throw new Error('bus down');
      });

      expect(() => service.onProductionOrderUpdated(base)).not.toThrow();
    });
  });
});

