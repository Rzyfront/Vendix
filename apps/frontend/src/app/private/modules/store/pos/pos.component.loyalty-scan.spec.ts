import { signal } from '@angular/core';
import { of } from 'rxjs';

import { PosComponent } from './pos.component';

const CARD = 'VXF0123456789ABCDEF';

describe('POS: escanear la tarjeta de fidelidad (QUI-1492)', () => {
  const harness = (window: { read: jasmine.Spy } | undefined) => {
    const component = Object.create(PosComponent.prototype) as any;
    const child = {
      blockedWithoutRegister: () => false,
      onAddToCart: jasmine.createSpy('onAddToCart').and.resolveTo(),
      showScannedProduct: () => undefined,
    };
    Object.assign(component, {
      loyaltyWindow: () => window,
      productSelectionList: () => [child],
      visibleProductSelection: () => child,
      productService: {
        lookupProductByBarcode: jasmine
          .createSpy('lookupProductByBarcode')
          .and.returnValue(of({ status: 'found', product: { id: '1', name: 'Arroz' } })),
      },
      destroyRef: { onDestroy: () => () => undefined },
      toastService: jasmine.createSpyObj('ToastService', ['info', 'error', 'success']),
      posLoyalty: { customer: signal<any>(null) },
      onCustomerSelected: jasmine.createSpy('onCustomerSelected'),
    });
    return { component, child };
  };

  it('la tarjeta no se busca como producto y suelta el campo', async () => {
    const window = { read: jasmine.createSpy('read').and.resolveTo() };
    const settled = jasmine.createSpy('settled');
    const { component } = harness(window);
    component.addByBarcode(CARD, { settled, showsCode: () => true });
    await Promise.resolve();
    await Promise.resolve();
    expect(window.read).toHaveBeenCalledOnceWith(CARD);
    expect(component.productService.lookupProductByBarcode).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve));
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('un código de producto entra como siempre, encendida o apagada', () => {
    for (const window of [{ read: jasmine.createSpy('read') }, undefined]) {
      const { component, child } = harness(window);
      component.addByBarcode('7702001044504');
      expect(component.productService.lookupProductByBarcode).toHaveBeenCalledOnceWith('7702001044504');
      expect(child.onAddToCart).toHaveBeenCalledTimes(1);
      if (window) expect(window.read).not.toHaveBeenCalled();
    }
  });

  it('apagada, un código VXF se trata como cualquier otro', () => {
    const { component } = harness(undefined);
    component.addByBarcode(CARD);
    expect(component.productService.lookupProductByBarcode).toHaveBeenCalledOnceWith(CARD);
  });

  it('el cliente de la tarjeta queda elegido; si ya estaba, no se cambia', () => {
    const { component } = harness(undefined);
    const customer = { id: 5, first_name: 'Ana' };
    component.customerService = {
      lookupCustomerById: jasmine.createSpy('lookup').and.returnValue(of({ status: 'found', customer })),
    };
    component.onLoyaltyCustomerPicked(5);
    expect(component.onCustomerSelected).toHaveBeenCalledOnceWith(customer);
    component.posLoyalty.customer.set({ id: 5, name: 'Ana' });
    component.onLoyaltyCustomerPicked(5);
    expect(component.customerService.lookupCustomerById).toHaveBeenCalledTimes(1);
  });
});
