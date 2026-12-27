import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { Subject, of, throwError } from 'rxjs';

import { PosCartModalComponent } from './pos-cart-modal.component';
import { PosCartService } from '../services/pos-cart.service';
import { PosSaleUnitService } from '../services/pos-sale-unit.service';
import { PosPreCuentaPrintService } from '../services/pos-pre-cuenta-print.service';
import { PosScaleService } from '../services/pos-scale.service';
import { PriceTierCacheService } from '../../price-tiers';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import type { CartItem } from '../models/cart.model';

/**
 * QUI-1158 pulido — «Editar precio» of the phone/tablet cart. The modal saves the edit
 * itself; it no longer asks the POS to open a second dialog with the old price.
 */

/** Fake service: anything not declared answers an empty observable. */
function loose<T extends object>(base: Record<string, unknown>): T {
  return new Proxy(base, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === 'then' || typeof key === 'symbol') return undefined;
      return () => of(null);
    },
  }) as unknown as T;
}

describe('PosCartModalComponent · editar precio (QUI-1158 pulido)', () => {
  let component: PosCartModalComponent;
  let prompt: jasmine.Spy;
  let toastError: jasmine.Spy;
  let toastSuccess: jasmine.Spy;
  let updateCartItemPrice: jasmine.Spy;
  let planPriceEditHints: jasmine.Spy;
  let reopened: CartItem[];

  const tourLine = {
    id: 'line-tour',
    itemType: 'product',
    product: { id: 972, name: 'Tour Isla', allow_pos_price_override: true },
    quantity: 1,
    unitPrice: 3400000,
    finalPrice: 3400000,
    totalPrice: 3400000,
    taxAmount: 0,
    addedAt: new Date(),
  } as unknown as CartItem;

  beforeEach(() => {
    updateCartItemPrice = jasmine.createSpy('updateCartItemPrice').and.returnValue(of({}));
    planPriceEditHints = jasmine.createSpy('planPriceEditHints').and.returnValue({
      label: 'Precio total del grupo (4 personas)',
      helperFor: () => 'Quedan 4 personas × $750000 por persona.',
    });
    prompt = jasmine
      .createSpy('prompt')
      .and.returnValues(Promise.resolve('3000000'), Promise.resolve('precio negociado'));
    toastError = jasmine.createSpy('error');
    toastSuccess = jasmine.createSpy('success');
    TestBed.configureTestingModule({
      imports: [PosCartModalComponent],
      providers: [
        { provide: PosCartService, useValue: loose({ updateCartItemPrice, planPriceEditHints }) },
        { provide: ToastService, useValue: loose({ error: toastError, success: toastSuccess }) },
        { provide: DialogService, useValue: loose({ prompt }) },
        {
          provide: CurrencyFormatService,
          useValue: loose({ loadCurrency: () => Promise.resolve(), format: (v: number) => `$${v}` }),
        },
        {
          provide: AuthFacade,
          useValue: loose({ userPermissions: signal<string[]>([]), userRoles: signal<string[]>([]) }),
        },
        { provide: PriceTierCacheService, useValue: loose({}) },
        { provide: PosSaleUnitService, useValue: loose({}) },
        { provide: PosPreCuentaPrintService, useValue: loose({}) },
        { provide: PosScaleService, useValue: loose({}) },
      ],
    });
    TestBed.overrideComponent(PosCartModalComponent, { set: { template: '' } });
    const fixture = TestBed.createComponent(PosCartModalComponent);
    fixture.componentRef.setInput('canOverridePrices', true);
    component = fixture.componentInstance;
    reopened = [];
    component.itemPriceEditRequested.subscribe((item) => reopened.push(item));
  });

  it('guarda el precio editado una sola vez y no vuelve a abrir el diálogo con el precio viejo', async () => {
    await component.editItemPrice(tourLine);
    expect(updateCartItemPrice).toHaveBeenCalledOnceWith({
      itemId: 'line-tour',
      finalPrice: 3000000,
      reason: 'precio negociado',
    });
    expect(toastSuccess).toHaveBeenCalledWith('Precio actualizado');
    expect(reopened).toEqual([]);
    // Price + reason: two prompts, never a third «Editar precio de venta».
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it('paquete por persona: el diálogo dice «Precio total del grupo» y anticipa el precio por persona', async () => {
    await component.editItemPrice(tourLine);
    const data = prompt.calls.first().args[0];
    expect(data.label).toBe('Precio total del grupo (4 personas)');
    expect(data.helperFor('3000000')).toBe('Quedan 4 personas × $750000 por persona.');
  });

  it('cancelar el diálogo no guarda nada (mismo flujo de hoy)', async () => {
    prompt.and.returnValue(Promise.resolve(undefined));
    await component.editItemPrice(tourLine);
    expect(updateCartItemPrice).not.toHaveBeenCalled();
    expect(reopened).toEqual([]);
  });

  it('el servidor rechaza la edición: mensaje en español, no «Http failure response…»', async () => {
    updateCartItemPrice.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 403,
            statusText: 'Forbidden',
            url: 'https://api.vendix.com/store/orders/123/items',
            error: { message: 'No tienes permiso para realizar esta operación en POS.' },
          }),
      ),
    );
    await component.editItemPrice(tourLine);
    const message = toastError.calls.first().args[0] as string;
    expect(message).toBe('No tienes permiso para realizar esta operación en POS.');
    expect(message).not.toContain('Http failure response');
  });
});

describe('PosCartModalComponent · Imprimir ticket (QUI-1324)', () => {
  let component: PosCartModalComponent;
  let printTicket: jasmine.Spy;
  let toastError: jasmine.Spy;
  let toastWarning: jasmine.Spy;
  let state: { items: unknown[]; linkedOrderId: number | null };
  let coupon: Subject<unknown>;
  let couponBlocked: boolean;

  beforeEach(() => {
    state = { items: [{ id: 'l1', itemType: 'custom', product: {} }], linkedOrderId: null };
    coupon = new Subject<unknown>();
    couponBlocked = false;
    printTicket = jasmine.createSpy('printTicket').and.resolveTo();
    toastError = jasmine.createSpy('error');
    toastWarning = jasmine.createSpy('warning');
    TestBed.configureTestingModule({
      imports: [PosCartModalComponent],
      providers: [
        { provide: PosCartService, useValue: loose({ getCurrentState: () => state, applyCode: () => coupon, couponBlocksCharge: () => couponBlocked }) },
        { provide: ToastService, useValue: loose({ error: toastError, warning: toastWarning }) },
        { provide: DialogService, useValue: loose({}) },
        {
          provide: CurrencyFormatService,
          useValue: loose({ loadCurrency: () => Promise.resolve(), format: (v: number) => `$${v}` }),
        },
        {
          provide: AuthFacade,
          useValue: loose({ userPermissions: signal<string[]>([]), userRoles: signal<string[]>([]) }),
        },
        { provide: PriceTierCacheService, useValue: loose({}) },
        { provide: PosSaleUnitService, useValue: loose({}) },
        { provide: PosPreCuentaPrintService, useValue: { printTicket } },
        { provide: PosScaleService, useValue: loose({}) },
      ],
    });
    TestBed.overrideComponent(PosCartModalComponent, { set: { template: '' } });
    component = TestBed.createComponent(PosCartModalComponent).componentInstance;
  });

  it('imprime el ticket del carrito actual (mismo servicio que el carrito lateral)', async () => {
    await component.printTicket();
    expect(printTicket).toHaveBeenCalledOnceWith(state as never);
    expect(component.ticketPrinting()).toBeFalse();
  });

  it('QUI-1435: con el cupón sin recalcular no imprime el descuento viejo', async () => {
    couponBlocked = true;
    await component.printTicket();
    expect(printTicket).not.toHaveBeenCalled();
    expect(component.ticketPrinting()).toBeFalse();
  });

  it('V13: un código que no sirve libera la ventana y deja corregirlo', () => {
    component.openCouponModal();
    component.couponCode.set('viejo');
    component.applyCoupon();
    expect(component.couponLoading()).toBeTrue();
    coupon.error(new Error('Este cupón ha expirado'));
    expect(component.couponLoading()).toBeFalse();
    expect(component.isCouponModalOpen()).toBeTrue();
    expect(component.couponCode()).toBe('viejo');
    expect(toastError).toHaveBeenCalledOnceWith('Este cupón ha expirado');
  });

  it('V13: cerrar mientras valida suelta la ventana y cancela el código', () => {
    component.openCouponModal();
    component.couponCode.set('diez');
    component.applyCoupon();
    component.closeCouponModal();
    expect(component.couponLoading()).toBeFalse();
    expect(component.isCouponModalOpen()).toBeFalse();
    expect(coupon.observed).toBeFalse();
  });

  it('carrito vacío: avisa y no imprime', async () => {
    state.items = [];
    await component.printTicket();
    expect(printTicket).not.toHaveBeenCalled();
    expect(toastWarning).toHaveBeenCalledOnceWith('Tu carrito está vacío');
  });

  it('si la impresión falla avisa y libera el botón', async () => {
    printTicket.and.rejectWith(new Error('sin impresora'));
    await component.printTicket();
    expect(toastError).toHaveBeenCalledOnceWith('No se pudo imprimir el ticket');
    expect(component.ticketPrinting()).toBeFalse();
  });
});
