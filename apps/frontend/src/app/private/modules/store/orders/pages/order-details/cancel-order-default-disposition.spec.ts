import { signal } from '@angular/core';
import { FormControl, FormGroup, Validators } from '@angular/forms';
import { of, throwError } from 'rxjs';
import { OrderDetailsPageComponent, cancellationBody, orderHasScheduledBookings } from './order-details-page.component';
import type { Order, ProductionDisposition } from '../../interfaces/order.interface';
import type { KitchenDisposition, ProductionCancelItem } from '../../services/store-orders.service';

describe('OrderDetailsPageComponent — reusar en cancelación de varios platos', () => {
  function setup(advancedItems: number) {
    const cancel = jasmine.createSpy('flowCancelOrder').and.returnValue(of({}));
    const component = Object.assign(Object.create(OrderDetailsPageComponent.prototype), {
      order: signal({ cancellation_policy: { can_cancel: true } } as unknown as Order),
      orderId: '42',
      cancelForm: new FormGroup({ reason: new FormControl('', [Validators.required, Validators.minLength(3)]) }),
      // QUI-1308 — texto del motivo como signal (marca el motivo rápido).
      cancelReasonText: signal(''),
      cancelKitchenDisposition: signal<KitchenDisposition | null>(null),
      // QUI-1015 — the cancel flow reads the advance retention block state.
      cancelRetention: signal(null),
      cancelProductionDisposition: signal<ProductionDisposition>('release'),
      cancelProductionSuggestion: signal<ProductionDisposition | null>(null),
      cancelProductionItems: signal<ProductionCancelItem[]>([]),
      cancelProductionChoices: signal<Record<number, ProductionDisposition>>({}),
      cancelRequiresDisposition: signal(advancedItems > 0),
      showCancelModal: signal(false),
      isProcessingAction: signal(false),
      ordersService: { flowCancelOrder: cancel },
      toastService: { success: jasmine.createSpy(), warning: jasmine.createSpy() },
      destroyRef: { onDestroy: () => () => undefined },
      loadData: jasmine.createSpy(),
    }) as OrderDetailsPageComponent;
    return { component, cancel };
  }

  for (const count of [1, 3]) {
    it(`preselecciona y envía reusar al cancelar ${count} plato(s)`, () => {
      const { component, cancel } = setup(count);
      component.openCancelModal();
      expect(component.cancelKitchenDisposition()).toBe('reuse');
      component.cancelForm.patchValue({ reason: 'Platos aprovechables' });
      component.submitCancellation();
      expect(cancel).toHaveBeenCalledWith('42', {
        reason: 'Platos aprovechables', kitchenDisposition: 'reuse',
      });
    });
  }

  it('respeta merma elegida por el usuario y vuelve a reusar en la siguiente apertura', () => {
    const { component, cancel } = setup(3);
    component.openCancelModal();
    component.selectCancelDisposition('waste');
    component.cancelForm.patchValue({ reason: 'Platos contaminados' });
    component.submitCancellation();
    expect(cancel).toHaveBeenCalledWith('42', {
      reason: 'Platos contaminados', kitchenDisposition: 'waste',
    });
    component.openCancelModal();
    expect(component.cancelKitchenDisposition()).toBe('reuse');
  });

  it('QUI-1308: un motivo rápido llena el motivo, se puede editar y se envía; reabrir lo limpia', () => {
    const { component, cancel } = setup(0);
    component.openCancelModal();
    component.pickCancelReason('Agotado');
    expect(component.cancelForm.value.reason).toBe('Agotado');
    expect(component.cancelForm.valid).toBeTrue();
    expect(component.cancelReasonText()).toBe('Agotado');

    component.cancelForm.patchValue({ reason: 'Agotado: sin pollo' });
    component.submitCancellation();
    expect(cancel).toHaveBeenCalledWith('42', { reason: 'Agotado: sin pollo' });

    component.openCancelModal();
    expect(component.cancelReasonText()).toBe('');
    expect(component.cancelForm.value.reason).toBeFalsy();
  });

  it('no manda disposición en órdenes sin platos avanzados ni cambia su reintegro automático', () => {
    const { component, cancel } = setup(0);
    component.openCancelModal();
    component.cancelForm.patchValue({ reason: 'Error de comanda' });
    component.submitCancellation();
    expect(cancel).toHaveBeenCalledWith('42', { reason: 'Error de comanda' });
  });

  // QUI-1015 — the backend retains only when the body carries retention_amount
  // (confirmation that the operator saw the preview); otherwise it refunds all.
  it('envía la retención mostrada en la vista previa del anticipo, con el motivo si se ajustó', () => {
    const { component, cancel } = setup(0);
    component.openCancelModal();
    (component.cancelRetention as any).set({
      applies: true, retention_amount: 30000, retention_reason: null, valid: true,
    });
    component.cancelForm.patchValue({ reason: 'Cliente canceló' });
    component.submitCancellation();
    expect(cancel).toHaveBeenCalledWith('42', { reason: 'Cliente canceló', retention_amount: 30000 });

    component.openCancelModal();
    (component.cancelRetention as any).set({
      applies: true, retention_amount: 0, retention_reason: 'Cliente frecuente', valid: true,
    });
    component.cancelForm.patchValue({ reason: 'Cliente canceló' });
    component.submitCancellation();
    expect(cancel).toHaveBeenCalledWith('42', {
      reason: 'Cliente canceló', retention_amount: 0, retention_reason: 'Cliente frecuente',
    });
  });

  it('envía el destino cuando quien tiene permiso lo cambió (saldo a favor)', () => {
    const { component, cancel } = setup(0);
    component.openCancelModal();
    (component.cancelRetention as any).set({
      applies: true, retention_amount: 0, retention_reason: 'Prefiere saldo', refund_destination: 'store_credit', valid: true,
    });
    component.cancelForm.patchValue({ reason: 'Cliente canceló' });
    component.submitCancellation();
    expect(cancel).toHaveBeenCalledWith('42', {
      reason: 'Cliente canceló', retention_amount: 0, retention_reason: 'Prefiere saldo', refund_destination: 'store_credit',
    });
  });

  it('sin vista previa aplicable no envía retención (el backend devuelve todo)', () => {
    const { component, cancel } = setup(0);
    component.openCancelModal();
    (component.cancelRetention as any).set({ applies: false, retention_amount: null, retention_reason: null, valid: true });
    component.cancelForm.patchValue({ reason: 'Cliente canceló' });
    component.submitCancellation();
    expect(cancel).toHaveBeenCalledWith('42', { reason: 'Cliente canceló' });
  });

  it('el reuso preseleccionado conserva el contrato de cancelación por ítem', () => {
    expect(cancellationBody('Plato aprovechable', 'reuse', true))
      .toEqual({ reason: 'Plato aprovechable', cancellation_type: 'after_fire_reused' });
  });
});

describe('OrderDetailsPageComponent — cod-auto-invoicing S5 nota crédito total al cancelar', () => {
  const blocked = {
    error: {
      error_code: 'ORD_CANCEL_CREDIT_NOTE_REQUIRED_001',
      message: 'La orden tiene la factura electrónica FE-12 aceptada por la DIAN',
      details: { invoice_id: 9, invoice_number: 'FE-12' },
    },
  };

  function setup(confirmed: boolean) {
    const cancel = jasmine.createSpy('flowCancelOrder').and.callFake(
      (_id: string, body: { issueCreditNote?: boolean }) =>
        body.issueCreditNote ? of({}) : throwError(() => blocked),
    );
    const confirm = jasmine.createSpy('confirm').and.resolveTo(confirmed);
    const toast = { success: jasmine.createSpy('success'), warning: jasmine.createSpy(), error: jasmine.createSpy('error') };
    const component = Object.assign(Object.create(OrderDetailsPageComponent.prototype), {
      order: signal({ cancellation_policy: { can_cancel: true } } as unknown as Order),
      orderId: '42',
      cancelForm: new FormGroup({ reason: new FormControl('', [Validators.required, Validators.minLength(3)]) }),
      // QUI-1308 — texto del motivo como signal (marca el motivo rápido).
      cancelReasonText: signal(''),
      cancelKitchenDisposition: signal<KitchenDisposition | null>(null),
      // QUI-1015 — the cancel flow reads the advance retention block state.
      cancelRetention: signal(null),
      cancelProductionDisposition: signal<ProductionDisposition>('release'),
      cancelProductionSuggestion: signal<ProductionDisposition | null>(null),
      cancelProductionItems: signal<ProductionCancelItem[]>([]),
      cancelProductionChoices: signal<Record<number, ProductionDisposition>>({}),
      cancelRequiresDisposition: signal(false),
      showCancelModal: signal(false),
      isProcessingAction: signal(false),
      ordersService: { flowCancelOrder: cancel },
      dialogService: { confirm },
      toastService: toast,
      destroyRef: { onDestroy: () => () => undefined },
      loadData: jasmine.createSpy(),
    }) as OrderDetailsPageComponent;
    return { component, cancel, confirm, toast };
  }

  it('confirma y reintenta con la nota crédito total cuando la factura está aceptada', async () => {
    const { component, cancel, confirm, toast } = setup(true);
    component.openCancelModal();
    component.cancelForm.patchValue({ reason: 'Cliente desistió' });
    component.submitCancellation();
    await Promise.resolve();
    await Promise.resolve();

    expect(confirm).toHaveBeenCalledWith(jasmine.objectContaining({
      confirmText: 'Emitir nota crédito y cancelar',
    }));
    expect(cancel.calls.mostRecent().args).toEqual(['42', {
      reason: 'Cliente desistió', issueCreditNote: true,
    }]);
    expect(toast.success).toHaveBeenCalledWith('Nota crédito emitida y orden cancelada');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('no emite nada si el usuario vuelve atrás', async () => {
    const { component, cancel, confirm } = setup(false);
    component.openCancelModal();
    component.cancelForm.patchValue({ reason: 'Cliente desistió' });
    component.submitCancellation();
    await Promise.resolve();
    await Promise.resolve();

    expect(confirm).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('OrderDetailsPageComponent — cancelar la orden sin el permiso que pide (QUI-1440)', () => {
  const rejectedWith = (errorCode: string, message: string): jasmine.Spy => {
    const error = jasmine.createSpy('error');
    const rejection = Object.assign(new Error(message), { errorCode, cause: { status: 403 } });
    const component = Object.assign(Object.create(OrderDetailsPageComponent.prototype), {
      orderId: '42',
      isProcessingAction: signal(false),
      ordersService: { flowCancelOrder: () => throwError(() => rejection) },
      toastService: { error },
      destroyRef: { onDestroy: () => () => undefined },
    });
    component.sendCancellation({ reason: 'Ya no lo quiere' });
    expect(component.isProcessingAction()).toBeFalse();
    return error;
  };

  it('con un producto ya entregado dice que lo cancela un encargado', () => {
    const message = 'Este producto ya se había entregado: lo cancela un encargado.';
    expect(rejectedWith('ORD_ITEM_CANCEL_DELIVERED_PERM_001', message)).toHaveBeenCalledOnceWith(message);
  });

  it('sin el permiso de cancelar conserva su mensaje de siempre', () => {
    expect(rejectedWith('AUTH_PERM_001', 'Forbidden')).toHaveBeenCalledOnceWith(
      'Requiere permiso de cancelar comandas (owner/admin)',
    );
  });
});

describe('OrderDetailsPageComponent — S6 disposición de producción por producto', () => {
  const items: ProductionCancelItem[] = [
    { production_order_id: 11, order_number: 'OP-11', product_name: 'Pan', suggestion: 'release' },
    { production_order_id: 12, order_number: 'OP-12', product_name: 'Torta', suggestion: 'waste' },
  ];

  function setup(result: unknown = {}) {
    const cancel = jasmine.createSpy('flowCancelOrder').and.returnValue(of(result));
    const toast = { success: jasmine.createSpy('success'), warning: jasmine.createSpy('warning'), error: jasmine.createSpy('error') };
    const component = Object.assign(Object.create(OrderDetailsPageComponent.prototype), {
      order: signal({ cancellation_policy: { can_cancel: true } } as unknown as Order),
      orderId: '42',
      cancelForm: new FormGroup({ reason: new FormControl('', [Validators.required, Validators.minLength(3)]) }),
      // QUI-1308 — texto del motivo como signal (marca el motivo rápido).
      cancelReasonText: signal(''),
      cancelKitchenDisposition: signal<KitchenDisposition | null>(null),
      // QUI-1015 — the cancel flow reads the advance retention block state.
      cancelRetention: signal(null),
      cancelProductionDisposition: signal<ProductionDisposition>('release'),
      cancelProductionSuggestion: signal<ProductionDisposition | null>('waste'),
      cancelProductionItems: signal<ProductionCancelItem[]>(items),
      cancelProductionChoices: signal<Record<number, ProductionDisposition>>({}),
      cancelRequiresDisposition: signal(false),
      showCancelModal: signal(false),
      isProcessingAction: signal(false),
      ordersService: { flowCancelOrder: cancel },
      toastService: toast,
      destroyRef: { onDestroy: () => () => undefined },
      loadData: jasmine.createSpy(),
    }) as OrderDetailsPageComponent;
    return { component, cancel, toast };
  }

  it('abre con Liberar preseleccionado en todos, aunque se sugiera Merma', () => {
    const { component } = setup();
    component.openCancelModal();
    expect(component.productionChoiceFor(11)).toBe('release');
    expect(component.productionChoiceFor(12)).toBe('release');
  });

  it('envía la elección de cada producto', () => {
    const { component, cancel } = setup();
    component.openCancelModal();
    component.selectProductionChoice(12, 'waste');
    component.cancelForm.patchValue({ reason: 'Cliente desistió' });
    component.submitCancellation();
    expect(cancel).toHaveBeenCalledWith('42', {
      reason: 'Cliente desistió',
      productionDispositions: [
        { production_order_id: 11, disposition: 'release' },
        { production_order_id: 12, disposition: 'waste' },
      ],
    });
  });

  it('muestra los avisos de la respuesta como advertencias', () => {
    const { component, toast } = setup({ warnings: ['La venta se canceló, pero lo producido no se pudo ajustar.'] });
    component.openCancelModal();
    component.cancelForm.patchValue({ reason: 'Cliente desistió' });
    component.submitCancellation();
    expect(toast.success).toHaveBeenCalledWith('Orden cancelada');
    expect(toast.warning).toHaveBeenCalledWith('La venta se canceló, pero lo producido no se pudo ajustar.', undefined, 10000);
  });
});

describe('orderHasScheduledBookings — aviso del modal de cancelar (QUI-1151)', () => {
  const withBookings = (...statuses: string[]) =>
    ({ bookings: statuses.map((status, i) => ({ id: i + 1, status })) }) as unknown as Pick<Order, 'bookings'>;

  it('avisa cuando la orden tiene una cita pendiente o confirmada', () => {
    expect(orderHasScheduledBookings(withBookings('confirmed'))).toBeTrue();
    expect(orderHasScheduledBookings(withBookings('cancelled', 'pending'))).toBeTrue();
  });

  it('no avisa sin citas o con citas ya cerradas', () => {
    expect(orderHasScheduledBookings(withBookings())).toBeFalse();
    expect(orderHasScheduledBookings({} as Pick<Order, 'bookings'>)).toBeFalse();
    expect(orderHasScheduledBookings(null)).toBeFalse();
    expect(orderHasScheduledBookings(withBookings('cancelled', 'completed', 'no_show'))).toBeFalse();
  });
});
