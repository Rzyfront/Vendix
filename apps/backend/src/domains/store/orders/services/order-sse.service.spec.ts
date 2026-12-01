import { NotificationsSseService } from '../../notifications/notifications-sse.service';
import { OrderSseService } from './order-sse.service';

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

