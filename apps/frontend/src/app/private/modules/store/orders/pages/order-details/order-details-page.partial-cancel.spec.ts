import { signal } from '@angular/core';
import { Subject } from 'rxjs';
import { OrderDetailsPageComponent } from './order-details-page.component';

/**
 * QUI-1333 — detalle de la orden: cancelar solo parte de las unidades.
 *
 * Como cajero, en el detalle de una orden con «Bandeja ×4» cancelo 2: se
 * envían las 2 y la cantidad que vi (4), el aviso dice «2 de 4 canceladas» y,
 * si la comanda ya salió impresa, sale la comanda de corrección.
 */
describe('OrderDetailsPageComponent — QUI-1333 cancelación parcial', () => {
  const proto = OrderDetailsPageComponent.prototype as any;

  const build = (maxUnits: number) => {
    const pending: Subject<unknown>[] = [];
    const self: any = {
      splitLocked: () => false,
      cancellationBlockedByPayment: () => false,
      canCancelItem: () => true,
      order: () => ({ id: 30 }),
      kitchenStateFor: () => null,
      cancellationTarget: signal<unknown>(null),
      cancellationError: signal<string | null>(null),
      cancellationNeedsDisposition: () => false,
      cancellationMaxUnits: () => maxUnits,
      kitchenTicketPrint: { printCorrection: jasmine.createSpy('printCorrection') },
      cancellingItemId: signal<number | null>(null),
      reversingItemId: signal<number | null>(null),
      dialogService: {
        confirm: jasmine.createSpy('confirm').and.resolveTo(true),
        prompt: jasmine.createSpy('prompt').and.resolveTo('Cliente se fue'),
      },
      ordersFlowService: {
        cancelOrderItem: jasmine.createSpy('cancelOrderItem').and.callFake(() => {
          const s = new Subject<unknown>();
          pending.push(s);
          return s.asObservable();
        }),
      },
      http: { post: jasmine.createSpy('post') },
      destroyRef: { onDestroy: () => () => undefined },
      toastService: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']),
      closeItemCancellationModal: jasmine.createSpy('closeItemCancellationModal'),
      openItemCancellationModal: jasmine.createSpy('openItemCancellationModal'),
      openRefundModal: jasmine.createSpy('openRefundModal'),
      refreshOrder: jasmine.createSpy('refreshOrder'),
    };
    return { self, pending };
  };
  const bandeja = { id: 13, product_name: 'Bandeja', quantity: 4, products: { product_type: 'prepared' } };

  it('cancela 2 de 4 con la cantidad vista y saca la comanda de corrección que pide el backend', () => {
    const { self, pending } = build(4);
    self.cancellationTarget.set({ item: bandeja, mode: 'cancel' });

    proto.submitItemCancellation.call(self, { reason: 'Eran 2', destination: 'waste', quantity: 2 });
    expect(self.ordersFlowService.cancelOrderItem).toHaveBeenCalledOnceWith(30, 13, {
      reason: 'Eran 2', quantity: 2, expected_quantity: 4,
    });
    pending[0].next({ id: 30, kitchen_correction_document_ids: ['70:correction:9:2'] });

    expect(self.toastService.success).toHaveBeenCalledOnceWith('2 de 4 canceladas; quedan 2');
    expect(self.kitchenTicketPrint.printCorrection).toHaveBeenCalledOnceWith(['70:correction:9:2']);
    expect(self.refreshOrder).toHaveBeenCalled();
  });

  it('petición vieja (la línea ya cambió): avisa que no se canceló nada, sin éxito ni comanda', () => {
    const { self, pending } = build(4);
    self.cancellationTarget.set({ item: bandeja, mode: 'cancel' });
    proto.submitItemCancellation.call(self, { reason: 'Eran 2', destination: 'waste', quantity: 2 });
    pending[0].next({ id: 30, item_cancel_stale: true });

    expect(self.toastService.success).not.toHaveBeenCalled();
    expect(self.toastService.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('no se canceló nada'));
    expect(self.kitchenTicketPrint.printCorrection).not.toHaveBeenCalled();
    expect(self.refreshOrder).toHaveBeenCalled();
  });

  it('doble clic: con una cancelación en vuelo no se envía otra', () => {
    const { self } = build(4);
    self.cancellationTarget.set({ item: bandeja, mode: 'cancel' });
    const submit = { reason: 'Eran 2', destination: 'waste', quantity: 2 };
    proto.submitItemCancellation.call(self, submit);
    proto.submitItemCancellation.call(self, submit);
    expect(self.ordersFlowService.cancelOrderItem).toHaveBeenCalledTimes(1);
  });

  it('«Cancelar todas» manda todas las unidades: el aviso es el de siempre', () => {
    const { self, pending } = build(4);
    self.cancellationTarget.set({ item: bandeja, mode: 'cancel' });
    proto.submitItemCancellation.call(self, { reason: 'Cliente se fue', destination: 'waste', quantity: 4 });
    expect(self.ordersFlowService.cancelOrderItem.calls.argsFor(0)[2]).toEqual({
      reason: 'Cliente se fue', quantity: 4, expected_quantity: 4,
    });
    pending[0].next({ id: 30 });
    expect(self.toastService.success).toHaveBeenCalledOnceWith('Plato cancelado');
    expect(self.kitchenTicketPrint.printCorrection).toHaveBeenCalledOnceWith(undefined);
  });

  it('sin selector (1 unidad o línea por peso): el body es el de siempre', () => {
    const { self } = build(1);
    self.cancellationTarget.set({ item: { ...bandeja, quantity: 1 }, mode: 'cancel' });
    proto.submitItemCancellation.call(self, { reason: 'Cliente se fue', destination: 'waste', quantity: 1 });
    expect(self.ordersFlowService.cancelOrderItem.calls.argsFor(0)[2]).toEqual({ reason: 'Cliente se fue' });
  });

  it('un ítem de varias unidades que no es plato abre el modal con selector, no el diálogo', () => {
    const { self } = build(3);
    proto.cancelItem.call(self, { id: 14, product_name: 'Gaseosa', quantity: 3, products: { product_type: 'physical' } });
    expect(self.openItemCancellationModal).toHaveBeenCalled();
    expect(self.dialogService.confirm).not.toHaveBeenCalled();
  });

  it('un ítem de 1 unidad que no es plato conserva el diálogo de siempre', () => {
    const { self } = build(1);
    proto.cancelItem.call(self, { id: 15, product_name: 'Gaseosa', quantity: 1, products: { product_type: 'physical' } });
    expect(self.openItemCancellationModal).not.toHaveBeenCalled();
    expect(self.dialogService.confirm).toHaveBeenCalled();
  });
});
