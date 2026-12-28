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

  describe('venta a crédito sin productos (QUI-1341)', () => {
    const REPLACE = { code: 'replace_credit_sale', label_key: 'ORD_ACTION_REPLACE_CREDIT_SALE', enabled: true };
    const BLOCKED_EDIT = { ...EDIT, enabled: false, reason: 'ORD_EMPTIED_CREDIT_001' };
    const credit = (replace: Record<string, unknown> = REPLACE, permissions = ['store:orders:order_flow:create']) =>
      Object.assign(
        page({ payment_form: '2', active_sales_invoice: null, available_actions: [BLOCKED_EDIT, replace, CANCEL] }),
        {
          authFacade: { userPermissions: () => permissions, userRoles: () => ['cashier'] },
          router: jasmine.createSpyObj('Router', ['navigate']),
          cancelKeptInterest: () => null,
        },
      );

    it('ofrece «Hacer venta nueva para este cliente» en vez de «Modificar» y abre el POS', () => {
      const self = credit();
      expect(buttonIds(self)).toEqual(['replace-credit-sale', 'cancel']);
      self.executeAction('replace-credit-sale');
      expect(self.router.navigate).toHaveBeenCalledWith(['/admin/pos'], { queryParams: { replaceOrder: 5 } });
    });

    it('con factura vigente el botón sigue visible, apagado y con su motivo', () => {
      const self = credit({ ...REPLACE, enabled: false, reason: 'ORD_INVOICED_LOCKED_001' });
      const button = self.orderButtons(self.order())[0];
      expect(button).toEqual(jasmine.objectContaining({ id: 'replace-credit-sale', enabled: false }));
      expect(self.actionDisabledReason(button)).toContain('factura');
    });

    it('con documento POS o factura rechazada no manda a emitir una nota crédito', () => {
      const self = credit({ ...REPLACE, enabled: false, reason: 'ORD_REPLACE_INVOICE_001' });
      const text = self.actionDisabledReason(self.orderButtons(self.order())[0]);
      expect(text).toContain('documento POS');
      expect(text).toContain('Cancelar Orden');
      expect(text).not.toContain('emite');
    });

    it('sin permiso para cancelar órdenes no se ofrece', () => {
      const self = credit(REPLACE, []);
      expect(buttonIds(self)).toEqual(['cancel']);
      expect(self.emptiedOrderNotice(self.order()).label).not.toContain('venta nueva');
      const allowed = credit();
      expect(allowed.emptiedOrderNotice(allowed.order()).label).toContain('venta nueva');
    });

    it('ya reemplazada pero sin cancelar: el aviso queda fijo y dice qué hacer', () => {
      const self = credit({ ...REPLACE, enabled: false, reason: 'ORD_EMPTIED_CONTINUED_001' });
      const notice = self.emptiedOrderNotice({
        ...self.order(), continues_in: { id: 9, order_number: 'ORD-9' },
      });
      expect(notice.color).toBe('warning');
      expect(notice.label).toContain('ORD-9');
      expect(notice.label).toContain('Cancelar Orden');
    });
  });
});
