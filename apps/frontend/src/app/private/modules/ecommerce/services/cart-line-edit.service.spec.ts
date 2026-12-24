import { provideZonelessChangeDetection } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CartItem, CartService } from './cart.service';
import { CartLineEditService } from './cart-line-edit.service';

/** QUI-1227: una sola regla para editar líneas (barra fija y página del carrito). */
describe('CartLineEditService', () => {
  let cartService: jasmine.SpyObj<CartService>;
  let toast: jasmine.SpyObj<ToastService>;
  let service: CartLineEditService;
  const item = { id: 1, product_id: 10, product_variant_id: null, quantity: 2 } as unknown as CartItem;

  beforeEach(() => {
    cartService = jasmine.createSpyObj<CartService>('CartService', ['updateCartItem', 'removeCartItem']);
    cartService.updateCartItem.and.returnValue(of({}) as any);
    cartService.removeCartItem.and.returnValue(of({}) as any);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['warning', 'error']);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: CartService, useValue: cartService },
        { provide: ToastService, useValue: toast },
      ],
    });
    service = TestBed.inject(CartLineEditService);
  });

  it('cambia la cantidad y avisa inicio y fin de la edición', () => {
    const busy: boolean[] = [];
    service.changeQuantity(item, 3, { maxQuantity: null, onBusy: (b) => busy.push(b) });
    expect(cartService.updateCartItem).toHaveBeenCalledWith(
      jasmine.objectContaining({ item_id: 1, product_id: 10 }),
      3,
    );
    expect(busy).toEqual([true, false]);
  });

  it('0 quita la línea y la misma cantidad no hace nada', () => {
    service.changeQuantity(item, 2, { maxQuantity: null });
    expect(cartService.updateCartItem).not.toHaveBeenCalled();
    service.changeQuantity(item, 0, { maxQuantity: null });
    expect(cartService.removeCartItem).toHaveBeenCalledWith(jasmine.objectContaining({ product_id: 10 }));
  });

  it('respeta el tope por producto', () => {
    service.changeQuantity(item, 5, { maxQuantity: 4 });
    expect(cartService.updateCartItem).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith('Puedes agregar máximo 4 unidades por producto.');
  });

  it('un rechazo del servidor muestra su mensaje y libera la línea', () => {
    cartService.updateCartItem.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 409, error: { message: 'Solo quedan 2 unidades de Café 500 g' } })),
    );
    const busy: boolean[] = [];
    service.changeQuantity(item, 3, { maxQuantity: null, onBusy: (b) => busy.push(b) });
    expect(toast.error).toHaveBeenCalledWith('Solo quedan 2 unidades de Café 500 g', 'Error al actualizar');
    expect(busy).toEqual([true, false]);
  });

  it('si quitar falla, avisa', () => {
    cartService.removeCartItem.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'No pudimos quitar el producto' } })),
    );
    service.remove(item);
    expect(toast.error).toHaveBeenCalledWith('No pudimos quitar el producto', 'Error al quitar el producto');
  });
});
