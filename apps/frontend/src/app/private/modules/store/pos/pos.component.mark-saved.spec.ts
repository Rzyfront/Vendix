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
    const cartService = { markSaved: jasmine.createSpy('markSaved') };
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
      cartState: signal<any>({ items: [{ id: 'line-1' }], summary: { total: 1000 } }),
      destroyRef: { onDestroy: () => () => undefined },
      buildEditorRequest: () => ({ items: [] }),
      fetchPaymentMethodsCatalog: jasmine.createSpy('fetchPaymentMethodsCatalog'),
    });
    return { component, cartService, ordersService };
  };

  it('«Guardar» (updateExistingOrder) exitoso llama markSaved y avisa', () => {
    const { component, cartService, ordersService } = harness();

    component.updateExistingOrder();

    expect(ordersService.updateOrderFromEditor).toHaveBeenCalledOnceWith('777', { items: [] });
    expect(cartService.markSaved).toHaveBeenCalledTimes(1);
    expect(component.editingOrder()).toBe(savedOrder);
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

    expect(cartService.markSaved).toHaveBeenCalledTimes(1);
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
