import {
  isReadyForHandOff,
  itemDeliveryControl,
  orderItemsCountLabel,
  pendingDeliveryItems,
} from './order-delivery-summary.util';

type Line = { id: number; delivered_at: string | null; cancelled_at: string | null };

const line = (id: number, over: Partial<Line> = {}): Line => ({
  id,
  delivered_at: null,
  cancelled_at: null,
  ...over,
});

describe('order-delivery-summary.util', () => {
  describe('pendingDeliveryItems', () => {
    it('returns active lines without delivered_at on an open order', () => {
      const items = [
        line(1),
        line(2, { delivered_at: '2026-12-01T10:00:00Z' }),
        line(3, { cancelled_at: '2026-12-01T10:00:00Z' }),
        line(4),
      ];
      expect(pendingDeliveryItems(items, 'processing').map((i) => i.id)).toEqual([1, 4]);
    });

    it('returns nothing once the order is closed (delivered, finished, shipped, cancelled, refunded)', () => {
      const items = [line(1), line(2)];
      for (const state of ['delivered', 'finished', 'shipped', 'cancelled', 'refunded']) {
        expect(pendingDeliveryItems(items, state)).toEqual([]);
      }
    });

    it('treats a missing order state as open', () => {
      expect(pendingDeliveryItems([line(1)], undefined).length).toBe(1);
    });
  });

  describe('orderItemsCountLabel', () => {
    it('shows the pending count when something is still undelivered', () => {
      expect(orderItemsCountLabel(5, 3)).toBe('3 productos sin entregar');
      expect(orderItemsCountLabel(5, 1)).toBe('1 producto sin entregar');
    });

    it('keeps the plain total when nothing is pending', () => {
      expect(orderItemsCountLabel(4, 0)).toBe('4 productos');
      expect(orderItemsCountLabel(0, 0)).toBe('0 productos');
    });
  });
});

describe('order-delivery-summary.util — entrega lista y control por ítem', () => {
  it('isReadyForHandOff: plato listo (o vencido) en KDS o producción finalizada', () => {
    expect(isReadyForHandOff('ready', null)).toBeTrue();
    expect(isReadyForHandOff('expired', null)).toBeTrue();
    expect(isReadyForHandOff(null, 'completed')).toBeTrue();
    expect(isReadyForHandOff('in_preparation', null)).toBeFalse();
    expect(isReadyForHandOff('pending', 'in_progress')).toBeFalse();
    expect(isReadyForHandOff(null, null)).toBeFalse();
  });

  describe('itemDeliveryControl', () => {
    const base = { cancelled: false, delivered: false, canDeliver: false, orderState: 'processing' };

    it('entregado: queda marcado aunque la orden ya esté cerrada', () => {
      expect(itemDeliveryControl({ ...base, delivered: true })).toBe('delivered');
      expect(itemDeliveryControl({ ...base, delivered: true, orderState: 'finished' })).toBe('delivered');
    });

    it('pendiente y entregable: casilla para marcar', () => {
      expect(itemDeliveryControl({ ...base, canDeliver: true })).toBe('deliverable');
    });

    it('pendiente pero aún no entregable (cocina sin terminar): casilla en espera', () => {
      expect(itemDeliveryControl(base)).toBe('waiting');
    });

    it('sin control: línea cancelada u orden cerrada sin entrega por línea', () => {
      expect(itemDeliveryControl({ ...base, cancelled: true, canDeliver: true })).toBe('none');
      expect(itemDeliveryControl({ ...base, canDeliver: true, orderState: 'delivered' })).toBe('none');
      expect(itemDeliveryControl({ ...base, orderState: 'cancelled' })).toBe('none');
    });
  });
});
