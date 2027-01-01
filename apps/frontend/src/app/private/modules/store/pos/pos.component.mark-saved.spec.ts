import { signal } from '@angular/core';
import { of, throwError } from 'rxjs';
import { PosComponent } from './pos.component';

/**
 * QUI-1324 c3 — «Guardar» limpia la marca de cambios sin guardar.
 *
 * Como cajero en el POS, quiero que después de pulsar «Guardar» en una orden
 * que edité, «Imprimir ticket» imprima la orden guardada (con el formato de la
 * tienda), no la pre-cuenta local del carrito.
 *
 * Pasos en pantalla: abre una orden en el POS, cambia una cantidad, pulsa
 * «Guardar» (ves «Orden #… guardada») y luego «Imprimir ticket»: sale el
 * tiquete de la orden. Si el guardado falla, el carrito sigue con cambios y
 * «Imprimir ticket» imprime la pre-cuenta del carrito.
 *
 * Los dos guardados del editor (`updateExistingOrder` y el `editorUpdated`
 * del shell) llaman `cartService.markSaved()`; si alguien borra esa llamada,
 * estos casos fallan.
 */
describe('POS «Guardar» marca el carrito como guardado (QUI-1324)', () => {
  const savedOrder = { id: 777, order_number: 'ORD-777' } as any;

  const harness = () => {
    const component = Object.create(PosComponent.prototype) as any;
    const live = { items: [{ id: 'line-1', finalPrice: 7000 }], summary: { total: 7000 } };
    const cartService = {
      markSaved: jasmine.createSpy('markSaved'),
      getCurrentState: () => live,
      saveOrder: jasmine.createSpy('saveOrder').and.callFake((work: () => unknown) => work()),
    };
    const ordersService = {
      updateOrderFromEditor: jasmine.createSpy('updateOrderFromEditor').and.returnValue(of(savedOrder)),
      extractApiError: () => ({ message: 'No se pudo guardar' }),
    };
    Object.assign(component, {
      cartService,
      ordersService,
      toastService: {
        success: jasmine.createSpy('success'),
        error: jasmine.createSpy('error'),
        warning: jasmine.createSpy('warning'),
      },
      loading: signal(false),
      editingOrderId: signal<string | null>('777'),
      editingOrder: signal<any>(null),
      readyToPayOrder: signal<any>(null),
      currentOrderId: signal<string | null>(null),
      currentOrderNumber: signal<string | null>(null),
      // La copia de la pantalla todavía trae el precio anterior.
      cartState: signal<any>({ items: [{ id: 'line-1', finalPrice: 1000 }], summary: { total: 1000 } }),
      destroyRef: { onDestroy: () => () => undefined },
      saleTicket: { afterCharge: jasmine.createSpy('afterCharge'), trackTransfer: jasmine.createSpy('trackTransfer') },
      buildEditorRequest: (state: any) => ({ items: state.items.map((item: any) => item.finalPrice) }),
      fetchPaymentMethodsCatalog: jasmine.createSpy('fetchPaymentMethodsCatalog'),
    });
    return { component, cartService, ordersService };
  };

  it('«Guardar» (updateExistingOrder) exitoso llama markSaved y avisa', () => {
    const { component, cartService, ordersService } = harness();

    component.updateExistingOrder();

    expect(ordersService.updateOrderFromEditor).toHaveBeenCalledOnceWith('777', { items: [7000] });
    expect(cartService.saveOrder).toHaveBeenCalledTimes(1);
    expect(cartService.markSaved).toHaveBeenCalledOnceWith(savedOrder);
    expect(component.editingOrder()).toBe(savedOrder);
    expect(component.saleTicket.afterCharge).not.toHaveBeenCalled();
    expect(component.toastService.success).toHaveBeenCalledOnceWith('Orden #ORD-777 guardada');
  });

  it('«Guardar» (updateExistingOrder) fallido no marca el carrito como guardado', () => {
    const { component, cartService, ordersService } = harness();
    ordersService.updateOrderFromEditor.and.returnValue(throwError(() => new Error('500')));

    component.updateExistingOrder();

    expect(cartService.markSaved).not.toHaveBeenCalled();
    expect(component.toastService.error).toHaveBeenCalledOnceWith('No se pudo guardar');
  });

  it('el shell guarda la orden (onEditorUpdated) y llama markSaved', () => {
    const { component, cartService } = harness();

    component.onEditorUpdated(savedOrder);

    expect(cartService.markSaved).toHaveBeenCalledOnceWith(savedOrder);
    expect(component.currentOrderId()).toBe('777');
    expect(component.currentOrderNumber()).toBe('ORD-777');
  });

  it('el shell avisa un guardado fallido (onEditorUpdated con null) y no llama markSaved', () => {
    const { component, cartService } = harness();
    component.loading.set(true);

    component.onEditorUpdated(null);

    expect(cartService.markSaved).not.toHaveBeenCalled();
    expect(component.loading()).toBeFalse();
  });
});

// QUI-1362 — «Cobrar saldo» de una orden que trae la propina de un cobro anulado.
describe('POS «Cobrar saldo» y la propina que la orden ya traía (QUI-1362)', () => {
  const charge = (extra: Record<string, unknown>) => {
    const component = Object.create(PosComponent.prototype) as any;
    const flowPayOrder = jasmine.createSpy('flowPayOrder').and.returnValue(of({}));
    Object.assign(component, {
      ordersService: { flowPayOrder },
      cartService: { getCurrentState: () => ({ linkedOrderId: null }) },
      toastService: { success: () => undefined, error: () => undefined, warning: () => undefined },
      readyToPayOrder: signal<any>({ id: 777, grand_total: 110000, tip_amount: 10000 }),
      isCharging: signal(false),
      saleTicket: { afterCharge: jasmine.createSpy('afterCharge'), trackTransfer: jasmine.createSpy('trackTransfer') },
      chargeModalOpen: signal(true),
      destroyRef: { onDestroy: () => () => undefined },
      focusSearchSoon: () => undefined,
      refreshReadyToPayOrder: () => undefined,
    });
    component.onPaymentSubmitted({ storePaymentMethodId: 3, methodType: 'card', amount: 110000, mode: 'contado', ...extra });
    return flowPayOrder.calls.mostRecent().args[1];
  };

  it('«Quitar propina» envía 0 y no el monto que aún la incluye', () => {
    const dto = charge({ removesPriorTip: true });
    expect(dto.tip_amount).toBe(0);
    expect(dto.amount).toBeUndefined();
  });

  it('sin tocarla, el cobro sale como siempre', () => {
    const dto = charge({});
    expect('tip_amount' in dto).toBeFalse();
    expect(dto.amount).toBe(110000);
  });
});

describe('POS «Cobrar saldo» con varios métodos', () => {
  const setup = (charging = false) => {
    const component = Object.create(PosComponent.prototype) as any;
    const flowPayOrder = jasmine.createSpy('flowPayOrder').and.returnValue(of({}));
    Object.assign(component, {
      ordersService: { flowPayOrder },
      cartService: { getCurrentState: () => ({ linkedOrderId: null }) },
      toastService: { success: () => undefined, error: () => undefined, warning: () => undefined },
      readyToPayOrder: signal<any>({ id: 777, grand_total: 11933.33 }),
      isCharging: signal(charging),
      saleTicket: { afterCharge: jasmine.createSpy('afterCharge'), trackTransfer: jasmine.createSpy('trackTransfer') },
      chargeModalOpen: signal(true),
      destroyRef: { onDestroy: () => () => undefined },
      focusSearchSoon: () => undefined,
      refreshReadyToPayOrder: () => undefined,
    });
    return { component, flowPayOrder };
  };
  const submit = {
    storePaymentMethodId: 1,
    methodType: 'cash',
    amount: 11933.33,
    mode: 'contado',
    legs: [
      { storePaymentMethodId: 1, methodType: 'cash', amount: 5000, amountReceived: 10000 },
      { storePaymentMethodId: 3, methodType: 'bank_transfer', amount: 6933.33, bankAccountId: 8 },
    ],
  };

  it('registra cada método con su monto, no todo en el primero', () => {
    const { component, flowPayOrder } = setup();
    component.onPaymentSubmitted(submit);
    const dto = flowPayOrder.calls.mostRecent().args[1];
    expect(dto.amount).toBeUndefined();
    expect(dto.payments).toEqual([
      { store_payment_method_id: 1, amount: 5000, amount_received: 10000 },
      { store_payment_method_id: 3, amount: 6933.33, bank_account_id: 8 },
    ]);
  });

  it('con un método, la propina va dentro del monto y reemplaza a la anterior', () => {
    const { component, flowPayOrder } = setup();
    const single = { ...submit, legs: undefined, amount: 50000, tip: 5000 };
    component.onPaymentSubmitted(single);
    expect(flowPayOrder.calls.mostRecent().args[1].amount).toBe(55000);

    component.isCharging.set(false);
    component.readyToPayOrder.set({ id: 777, grand_total: 50000, tip_amount: '2000.00' });
    component.onPaymentSubmitted(single);
    expect(flowPayOrder.calls.mostRecent().args[1].amount).toBe(53000);
  });

  it('al responder bien pide el ticket una vez con la orden cobrada', () => {
    const { component } = setup();
    component.onPaymentSubmitted(submit);
    expect(component.saleTicket.afterCharge).toHaveBeenCalledOnceWith(777);
  });

  it('si quedó contra entrega lo avisa; una transferencia por verificar no lo es', () => {
    const { component, flowPayOrder } = setup();
    const charge = (response: object) => {
      flowPayOrder.and.returnValue(of({ payment: {}, payment_recorded: false, ...response }));
      component.isCharging.set(false);
      component.readyToPayOrder.set({ id: 777, grand_total: 50000 });
      component.onPaymentSubmitted(submit);
      return component.saleTicket.afterCharge.calls.mostRecent().args;
    };
    expect(charge({})).toEqual([777, { cashOnDelivery: true }]);
    expect(component.saleTicket.trackTransfer).not.toHaveBeenCalled();
    expect(charge({ awaiting_transfer: true, payment: { id: 9 } })).toEqual([777]);
    expect(component.saleTicket.trackTransfer).toHaveBeenCalledOnceWith(777, jasmine.objectContaining({ payment: { id: 9 } }));
  });

  it('un cobro rechazado no pide el ticket; si se perdió la respuesta, se revisa la orden', () => {
    const { component, flowPayOrder } = setup();
    const fail = (status: number) =>
      flowPayOrder.and.returnValue(throwError(() => Object.assign(new Error('x'), { cause: { status } })));
    component.ordersService.extractApiError = () => ({ message: 'x' });
    component.releaseCollectedOrder = () => undefined;
    fail(409);
    component.onPaymentSubmitted(submit);
    expect(component.saleTicket.afterCharge).not.toHaveBeenCalled();
    fail(0);
    component.onPaymentSubmitted(submit);
    expect(component.saleTicket.afterCharge).toHaveBeenCalledOnceWith(777, { uncertain: true, since: jasmine.any(Number) });
  });

  it('mientras un cobro está en curso no envía otro', () => {
    const { component, flowPayOrder } = setup(true);
    component.onPaymentSubmitted(submit);
    expect(flowPayOrder).not.toHaveBeenCalled();
  });
});

// QUI-1228 — «¿Necesitas modificar los horarios?» lleva a los horarios, no a los datos de la tienda.
describe('POS fuera de horario: botón de Configuración (QUI-1228)', () => {
  it('abre la dirección de los horarios', () => {
    const component = Object.create(PosComponent.prototype) as any;
    const navigate = jasmine.createSpy('navigate');
    Object.assign(component, { router: { navigate } });

    component.goToSettings();

    expect(navigate).toHaveBeenCalledOnceWith(['/admin/settings/general/venta'], { fragment: 'section-hours' });
  });
});
