import { signal } from '@angular/core';
import { OrderDetailsPageComponent } from './order-details-page.component';

/**
 * QUI-1311 — como cajero, en una orden facturada cuyos productos se
 * reembolsaron todos quiero ver «Modificar» y poder abrirlo, para seguir
 * vendiendo en una orden nueva. Corre los métodos REALES del prototipo con
 * dobles mínimos (patrón de `*.payment-receipt.spec`).
 */
describe('OrderDetailsPageComponent — orden vaciada con factura emitida (QUI-1311)', () => {
  const EDIT = { code: 'edit_order', label_key: 'ORD_ACTION_EDIT_ORDER', enabled: true };
  const CANCEL = { code: 'cancel', label_key: 'ORD_ACTION_CANCEL', enabled: true };
  const refunded = { id: 1, quantity: 1, refunded_qty: 1, cancelled_at: null };
  const active = { id: 2, quantity: 1, refunded_qty: 0, cancelled_at: null };

  const page = (over: Record<string, unknown> = {}) => {
    const order = {
      id: 5,
      state: 'refunded',
      order_items: [refunded],
      active_sales_invoice: { id: 70, status: 'accepted' },
      available_actions: [EDIT, CANCEL],
      ...over,
    };
    const self = Object.create(OrderDetailsPageComponent.prototype);
    Object.assign(self, {
      order: signal(order),
      invoiceLocked: signal(true),
      canGenerateRemision: signal(false),
      requiresDispatchFlow: signal(false),
      showItemsEditModal: signal(false),
      toastService: jasmine.createSpyObj('ToastService', ['info']),
    });
    return self;
  };
  const buttonIds = (self: any): string[] =>
    self.orderButtons(self.order()).map((b: { id: string }) => b.id);

  it('muestra «Modificar» y «Cancelar», y «Modificar» abre la ventana', () => {
    const self = page();
    expect(buttonIds(self)).toEqual(jasmine.arrayWithExactContents(['edit-order', 'cancel']));
    self.openItemsEditModal();
    expect(self.showItemsEditModal()).toBeTrue();
    expect(self.toastService.info).not.toHaveBeenCalled();
  });

  it('si el backend no la deja modificar, la factura la sigue bloqueando', () => {
    const self = page({ available_actions: [{ ...EDIT, enabled: false }, CANCEL] });
    expect(buttonIds(self)).toEqual(['cancel']);
    self.openItemsEditModal();
    expect(self.showItemsEditModal()).toBeFalse();
    expect(self.toastService.info).toHaveBeenCalledTimes(1);
  });

  it('con un producto activo, una orden facturada no se modifica', () => {
    const self = page({ state: 'created', order_items: [refunded, active] });
    expect(buttonIds(self)).toEqual(['cancel']);
    self.openItemsEditModal();
    expect(self.showItemsEditModal()).toBeFalse();
  });
});
