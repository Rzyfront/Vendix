import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import { ProductQuickViewModalComponent } from './product-quick-view-modal.component';
import { CatalogService, ProductDetail } from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { TableContextService } from '../../services/table-context.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';

/**
 * QUI-1290 (r1): el selector solo avisa «agregado» (`addedToCart`, que dispara
 * la confirmación de la tarjeta) cuando el servidor aceptó el ítem.
 */
describe('ProductQuickViewModalComponent — confirmar solo si se agregó (QUI-1290)', () => {
  let addProduct: jasmine.Spy;
  let toastError: jasmine.Spy;

  beforeEach(() => {
    addProduct = jasmine.createSpy('addProduct');
    toastError = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: CatalogService, useValue: {} },
        { provide: CartService, useValue: { addProduct } },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, currencyCode: signal('COP') },
        },
        {
          provide: TableContextService,
          useValue: { isOpenTab: signal(false), hideDineInPurchase: signal(false) },
        },
        { provide: ToastService, useValue: { error: toastError, success: jasmine.createSpy('success') } },
      ],
    });
  });

  function make(): { cmp: ProductQuickViewModalComponent; added: unknown[]; closed: number[] } {
    const cmp = TestBed.runInInjectionContext(() => new ProductQuickViewModalComponent());
    cmp.product.set({ id: 7, name: 'Pizza', product_type: 'physical' } as unknown as ProductDetail);
    const added: unknown[] = [];
    const closed: number[] = [];
    cmp.addedToCart.subscribe((p) => added.push(p));
    cmp.closed.subscribe(() => closed.push(1));
    return { cmp, added, closed };
  }

  it('el texto por defecto es «Agregar a la orden»', () => {
    const { cmp } = make();
    expect(cmp.addLabel()).toBe('Agregar a la orden');
  });

  it('si el servidor rechaza, NO emite addedToCart, muestra el error y deja el modal abierto', () => {
    addProduct.and.returnValue(throwError(() => ({ status: 400, error: { message: 'Sin stock' } })));
    const { cmp, added, closed } = make();

    cmp.onAddToCart();

    expect(added.length).toBe(0);
    expect(closed.length).toBe(0);
    expect(toastError).toHaveBeenCalled();
    expect(cmp.adding()).toBeFalse();
  });

  it('espera la respuesta: emite y cierra solo cuando el servidor acepta', () => {
    const response = new Subject<{ success: boolean }>();
    addProduct.and.returnValue(response.asObservable());
    const { cmp, added, closed } = make();

    cmp.onAddToCart();
    expect(cmp.adding()).toBeTrue();
    expect(added.length).toBe(0);

    response.next({ success: true });
    expect(added.length).toBe(1);
    expect(closed.length).toBe(1);
    expect(cmp.adding()).toBeFalse();
  });

  it('cuenta de mesa con error (addProduct devuelve null y ya avisó): no emite', () => {
    addProduct.and.returnValue(of(null));
    const { cmp, added, closed } = make();

    cmp.onAddToCart();

    expect(added.length).toBe(0);
    expect(closed.length).toBe(0);
  });

  it('invitado (carrito local, sin respuesta del servidor): emite y cierra en el acto', () => {
    addProduct.and.returnValue(undefined);
    const { cmp, added, closed } = make();

    cmp.onAddToCart();

    expect(added.length).toBe(1);
    expect(closed.length).toBe(1);
  });
});
