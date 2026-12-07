import { signal } from '@angular/core';
import { OrderDetailsPageComponent } from './order-details-page.component';
import { canScheduleExistingOrder } from './schedule-existing-order.util';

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

    it('no aparece en órdenes entregadas, finalizadas, canceladas, anuladas, despachadas o en borrador', () => {
      for (const state of ['delivered', 'finished', 'cancelled', 'refunded', 'shipped', 'draft']) {
        expect(canScheduleExistingOrder({ state, scheduled_fulfillment: null }, ON)).withContext(state).toBeFalse();
      }
    });

    it('no aparece en una orden ya programada (usa el cambio de fecha)', () => {
      expect(
        canScheduleExistingOrder({ state: 'processing', scheduled_fulfillment: { id: 1 } }, ON),
      ).toBeFalse();
    });

    it('no aparece si la tienda no usa pedidos programados', () => {
      expect(
        canScheduleExistingOrder({ state: 'processing' }, { storeUsesScheduledOrders: false, canCreate: true }),
      ).toBeFalse();
    });

    it('no aparece sin el permiso de programar pedidos', () => {
      expect(
        canScheduleExistingOrder({ state: 'processing' }, { storeUsesScheduledOrders: true, canCreate: false }),
      ).toBeFalse();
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
