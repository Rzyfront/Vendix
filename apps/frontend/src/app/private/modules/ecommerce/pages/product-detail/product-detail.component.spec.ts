import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Location } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import { ProductDetailComponent } from './product-detail.component';
import { CatalogService, ProductDetail } from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { EcommerceReviewsService } from '../../services/reviews.service';
import { TableContextService } from '../../services/table-context.service';
import { PromotionsAnalyticsService } from '../../services/promotions-analytics.service';
import { StoreSeoService } from '../../services/store-seo';
import { PriceResolverService } from '../../../../../shared/services/pricing';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';

function makeProduct(overrides: Partial<ProductDetail> = {}): ProductDetail {
  return {
    id: 7,
    name: 'Hamburguesa',
    slug: 'hamburguesa',
    product_type: 'physical',
    ...overrides,
  } as ProductDetail;
}

/**
 * QUI-1309 — detalle del producto: el botón grande «Agregar a la orden»
 * agrega y vuelve a la lista; el pequeño «Pagar» conserva la compra directa.
 */
describe('ProductDetailComponent — «Agregar a la orden» y «Pagar» (QUI-1309)', () => {
  let component: ProductDetailComponent;
  let addProduct: jasmine.Spy;
  let navigate: jasmine.Spy;
  let navigateByUrl: jasmine.Spy;
  let back: jasmine.Spy;
  let getState: jasmine.Spy;
  let toastSuccess: jasmine.Spy;
  let toastError: jasmine.Spy;
  const isOpenTab = signal(false);
  const isActive = signal(false);

  beforeEach(() => {
    isOpenTab.set(false);
    isActive.set(false);
    addProduct = jasmine.createSpy('addProduct').and.returnValue(of({ success: true }));
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    back = jasmine.createSpy('back');
    // Llegó desde la tienda (inicio → detalle).
    getState = jasmine.createSpy('getState').and.returnValue({ navigationId: 3 });
    toastSuccess = jasmine.createSpy('success');
    toastError = jasmine.createSpy('error');

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Router, useValue: { navigate, navigateByUrl } },
        { provide: ActivatedRoute, useValue: {} },
        { provide: Location, useValue: { back, getState } },
        { provide: CatalogService, useValue: {} },
        { provide: CartService, useValue: { addProduct } },
        { provide: EcommerceReviewsService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: PromotionsAnalyticsService, useValue: {} },
        {
          provide: StoreSeoService,
          useValue: {
            storeName: signal(null),
            origin: '',
            apply: () => undefined,
            release: () => undefined,
          },
        },
        { provide: TenantFacade, useValue: { domainConfig: signal(null) } },
        { provide: CurrencyFormatService, useValue: { currencyCode: signal('COP') } },
        {
          provide: TableContextService,
          useValue: { isOpenTab, isActive, hideDineInPurchase: signal(false) },
        },
        { provide: ToastService, useValue: { success: toastSuccess, error: toastError } },
      ],
    });
    component = TestBed.runInInjectionContext(() => new ProductDetailComponent());
  });

  // Las etiquetas («Agregar a la orden» / «Pagar») se prueban en
  // service-booking-cta.util.spec.ts.

  it('agrega con la cantidad elegida, confirma y vuelve a la lista de donde vino', () => {
    component.quantity.set(2);
    component.onAddToOrder(makeProduct());

    expect(addProduct).toHaveBeenCalledOnceWith(7, 2, jasmine.any(Object));
    expect(toastSuccess).toHaveBeenCalledWith('Se agregó Hamburguesa a la orden');
    expect(back).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
    expect(component.addingToOrder()).toBeFalse();
  });

  it('si se entró directo al detalle (sin pantalla anterior en la tienda), va al inicio', () => {
    getState.and.returnValue({ navigationId: 1 });
    component.onAddToOrder(makeProduct());

    expect(back).not.toHaveBeenCalled();
    expect(navigateByUrl).toHaveBeenCalledOnceWith('/');
  });

  it('si el servidor rechaza, avisa el error y se queda en el detalle', () => {
    addProduct.and.returnValue(
      throwError(() => ({ status: 400, error: { message: 'Sin stock' } })),
    );
    component.onAddToOrder(makeProduct());

    expect(toastError).toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();
    expect(navigateByUrl).not.toHaveBeenCalled();
    expect(component.addingToOrder()).toBeFalse();
  });

  it('invitado (carrito local, sin respuesta del servidor): confirma y vuelve', () => {
    addProduct.and.returnValue(undefined);
    component.onAddToOrder(makeProduct());

    expect(toastSuccess).toHaveBeenCalledWith('Se agregó Hamburguesa a la orden');
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('mesa activa sin cuenta abierta (no se agregó nada): no confirma ni vuelve', () => {
    isActive.set(true);
    addProduct.and.returnValue(undefined);
    component.onAddToOrder(makeProduct());

    expect(toastSuccess).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();
  });

  it('cuenta de mesa: vuelve solo si quedó agregado; el aviso lo da el carrito', () => {
    isOpenTab.set(true);
    isActive.set(true);
    addProduct.and.returnValue(of(null));
    component.onAddToOrder(makeProduct());
    expect(back).not.toHaveBeenCalled();

    addProduct.and.returnValue(of({ success: true }));
    component.onAddToOrder(makeProduct());
    expect(back).toHaveBeenCalledTimes(1);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('mientras agrega, un segundo toque no agrega otra vez', () => {
    const pending = new Subject<{ success: boolean }>();
    addProduct.and.returnValue(pending.asObservable());

    component.onAddToOrder(makeProduct());
    expect(component.addingToOrder()).toBeTrue();
    component.onAddToOrder(makeProduct());
    expect(addProduct).toHaveBeenCalledTimes(1);

    pending.next({ success: true });
    pending.complete();
    expect(back).toHaveBeenCalledTimes(1);
    expect(component.addingToOrder()).toBeFalse();
  });

  it('servicio con reserva: va a agendar, como antes', () => {
    component.onAddToOrder(
      makeProduct({ product_type: 'service', requires_booking: true } as Partial<ProductDetail>),
    );

    expect(navigate).toHaveBeenCalledWith(['/book', 7], { queryParams: undefined });
    expect(addProduct).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();
  });

  it('«Pagar» conserva la compra directa: agrega y va al carrito, sin volver atrás', () => {
    component.onBuyNow(makeProduct());

    expect(addProduct).toHaveBeenCalledOnceWith(7, 1, jasmine.any(Object));
    expect(navigate).toHaveBeenCalledOnceWith(['/cart']);
    expect(back).not.toHaveBeenCalled();
  });
});
