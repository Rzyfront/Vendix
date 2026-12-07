import { signal } from '@angular/core';
import { OrderDetailsPageComponent } from './order-details-page.component';
import { canScheduleExistingOrder, hasActiveKitchenItems } from './schedule-existing-order.util';

/**
 * QUI-1012 — «Programar entrega» en el detalle de una orden vendida sin
 * programación.
 */
describe('QUI-1012 — Programar entrega desde el detalle', () => {
  const ON = { storeUsesScheduledOrders: true, canCreate: true };

  describe('canScheduleExistingOrder', () => {
    it('aparece en una orden abierta sin programación (contado en cocina, crédito o anticipo)', () => {
      for (const state of ['created', 'pending_payment', 'processing', 'pending_delivery']) {
        expect(canScheduleExistingOrder({ state, scheduled_fulfillment: null }, ON)).withContext(state).toBeTrue();
      }
    });

    it('aparece en una venta de contado de mostrador ya finalizada que nunca se entregó', () => {
      expect(
        canScheduleExistingOrder({ state: 'finished', scheduled_fulfillment: null, closed_sale_schedulable: true }, ON),
      ).toBeTrue();
    });

    it('no aparece en una venta finalizada que ya se entregó (entregada → finalizada, auto-cierre, cocina)', () => {
      expect(
        canScheduleExistingOrder({ state: 'finished', scheduled_fulfillment: null, closed_sale_schedulable: false }, ON),
      ).toBeFalse();
      expect(canScheduleExistingOrder({ state: 'finished', scheduled_fulfillment: null }, ON)).toBeFalse();
    });

    it('no aparece en órdenes entregadas, canceladas, anuladas, despachadas o en borrador', () => {
      for (const state of ['delivered', 'cancelled', 'refunded', 'shipped', 'draft']) {
        expect(canScheduleExistingOrder({ state, scheduled_fulfillment: null }, ON)).withContext(state).toBeFalse();
      }
    });

    it('no aparece en una orden ya programada (usa el cambio de fecha)', () => {
      expect(
        canScheduleExistingOrder({ state: 'processing', scheduled_fulfillment: { id: 1 } }, ON),
      ).toBeFalse();
    });

    it('no aparece si la tienda no tiene activos los pedidos programados (ni en una venta de contado cerrada)', () => {
      const OFF = { storeUsesScheduledOrders: false, canCreate: true };
      expect(canScheduleExistingOrder({ state: 'processing' }, OFF)).toBeFalse();
      expect(
        canScheduleExistingOrder({ state: 'finished', scheduled_fulfillment: null, closed_sale_schedulable: true }, OFF),
      ).toBeFalse();
    });

    it('no aparece sin el permiso de programar pedidos', () => {
      expect(
        canScheduleExistingOrder({ state: 'processing' }, { storeUsesScheduledOrders: true, canCreate: false }),
      ).toBeFalse();
    });
  });

  describe('hasActiveKitchenItems', () => {
    it('detecta platos que siguen en la pantalla de cocina', () => {
      for (const status of ['pending', 'in_preparation', 'ready']) {
        expect(hasActiveKitchenItems({ order_items: [{ kitchen_ticket_items: [{ status }] }] }))
          .withContext(status)
          .toBeTrue();
      }
    });

    it('ignora platos entregados, cancelados o sin cocina', () => {
      expect(hasActiveKitchenItems({ order_items: [{ kitchen_ticket_items: [{ status: 'delivered' }] }] })).toBeFalse();
      expect(hasActiveKitchenItems({ order_items: [{ kitchen_ticket_items: [{ status: 'cancelled' }] }] })).toBeFalse();
      expect(hasActiveKitchenItems({ order_items: [{ kitchen_ticket_items: [] }, {}] })).toBeFalse();
      expect(
        hasActiveKitchenItems({ order_items: [{ cancelled_at: '2026-12-06', kitchen_ticket_items: [{ status: 'pending' }] }] }),
      ).toBeFalse();
      expect(hasActiveKitchenItems(null)).toBeFalse();
    });
  });

  describe('openScheduleExistingOrder', () => {
    const proto = OrderDetailsPageComponent.prototype as any;
    const build = (customer_id: number | null, answer: boolean) => {
      const self: any = {
        order: () => ({ id: 60, customer_id }),
        dialogService: { confirm: jasmine.createSpy('confirm').and.resolveTo(answer) },
        openChangeCustomer: jasmine.createSpy('openChangeCustomer').and.resolveTo(undefined),
        showScheduleExistingModal: signal(false),
      };
      return self;
    };

    it('con cliente abre el selector de programación', async () => {
      const self = build(7, false);
      await proto.openScheduleExistingOrder.call(self);
      expect(self.dialogService.confirm).not.toHaveBeenCalled();
      expect(self.showScheduleExistingModal()).toBeTrue();
    });

    it('sin cliente pide asignarlo antes de programar y abre el cambio de titular', async () => {
      const self = build(null, true);
      await proto.openScheduleExistingOrder.call(self);
      const data = self.dialogService.confirm.calls.mostRecent().args[0];
      expect(data.title).toBe('Asigna un cliente');
      expect(data.confirmText).toBe('Asignar cliente');
      expect(self.openChangeCustomer).toHaveBeenCalledTimes(1);
      expect(self.showScheduleExistingModal()).toBeFalse();
    });

    it('sin cliente y «Cancelar»: no abre nada', async () => {
      const self = build(null, false);
      await proto.openScheduleExistingOrder.call(self);
      expect(self.openChangeCustomer).not.toHaveBeenCalled();
      expect(self.showScheduleExistingModal()).toBeFalse();
    });
  });
});
