import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Location } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { NEVER, Subject, of, throwError } from 'rxjs';

import { ProductDetailComponent } from './product-detail.component';
import { CatalogService, ProductDetail } from '../../services/catalog.service';
import { CartService } from '../../services/cart.service';
import { EcommerceReviewsService } from '../../services/reviews.service';
import { TableContextService } from '../../services/table-context.service';
import { PromotionsAnalyticsService } from '../../services/promotions-analytics.service';
import { StoreSeoService } from '../../services/store-seo';
import { StoreUiService } from '../../services/store-ui.service';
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

/** Navegación que abrió el detalle (lo que importa para «volver»). */
type OpeningNavigation = {
  trigger: 'imperative' | 'popstate' | 'hashchange';
  extras: { replaceUrl?: boolean; skipLocationChange?: boolean };
  previousNavigation: object | null;
};

/** Desde otra pantalla de la tienda (inicio → ojo de la tarjeta → detalle). */
const FROM_STORE: OpeningNavigation = {
  trigger: 'imperative',
  extras: {},
  previousNavigation: {},
};

/**
 * QUI-1309 — detalle del producto en la tienda en línea: el botón grande
 * «Agregar a la orden» agrega y vuelve a la lista; el pequeño «Pagar»
 * conserva la compra directa. En la página de producto, la landing,
 * servicios y reservas (misma ficha) sigue «Comprar ahora» como principal.
 */
describe('ProductDetailComponent — «Agregar a la orden» y «Pagar» (QUI-1309)', () => {
  let component: ProductDetailComponent;
  let addProduct: jasmine.Spy;
  let navigate: jasmine.Spy;
  let navigateByUrl: jasmine.Spy;
  let back: jasmine.Spy;
  let toastSuccess: jasmine.Spy;
  let toastError: jasmine.Spy;
  let routerStub: {
    navigate: jasmine.Spy;
    navigateByUrl: jasmine.Spy;
    lastSuccessfulNavigation: OpeningNavigation | null;
  };
  const isOpenTab = signal(false);
  const isActive = signal(false);
  const routeStub: { snapshot: { data: Record<string, unknown> } } = { snapshot: { data: {} } };

  /** `routeData`: lo que trae la ruta; la tienda en línea marca `orderFlow`. */
  function create(routeData: Record<string, unknown> = { orderFlow: true }): ProductDetailComponent {
    routeStub.snapshot.data = routeData;
    return TestBed.runInInjectionContext(() => new ProductDetailComponent());
  }

  beforeEach(() => {
    isOpenTab.set(false);
    isActive.set(false);
    addProduct = jasmine.createSpy('addProduct').and.returnValue(of({ success: true }));
    navigate = jasmine.createSpy('navigate').and.resolveTo(true);
    navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    back = jasmine.createSpy('back');
    toastSuccess = jasmine.createSpy('success');
    toastError = jasmine.createSpy('error');
    routerStub = { navigate, navigateByUrl, lastSuccessfulNavigation: FROM_STORE };

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Router, useValue: routerStub },
        { provide: ActivatedRoute, useValue: routeStub },
        { provide: Location, useValue: { back } },
        { provide: CatalogService, useValue: { getProductBySlug: () => NEVER } },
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
    component = create();
  });

  // El detalle de cada etiqueta (servicios, agotado) se prueba en
  // service-booking-cta.util.spec.ts.

  /** Producto con existencias (sin producto cargado la ficha dice «Agotado»). */
  const IN_STOCK = { available_stock: 5 } as Partial<ProductDetail>;

  it('tienda en línea: el botón grande dice «Agregar a la orden» y el pequeño «Pagar»', () => {
    component.product.set(makeProduct(IN_STOCK));
    expect(component.orderFlow).toBeTrue();
    expect(component.primaryCtaLabel()).toBe('Agregar a la orden');
    expect(component.secondaryCtaLabel()).toBe('Pagar');
    expect(component.secondaryCtaIcon()).toBe('credit-card');
  });

  it('tienda en línea: el botón grande agrega y vuelve; el pequeño paga', () => {
    component.onPrimaryCta(makeProduct());
    expect(addProduct).toHaveBeenCalledTimes(1);
    expect(back).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();

    component.onSecondaryCta(makeProduct());
    expect(addProduct).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenCalledOnceWith(['/cart']);
  });

  it('página de producto, landing, servicio o reservas (sin la marca de la tienda): sigue «Comprar ahora» como botón grande', () => {
    component = create({});
    component.product.set(makeProduct(IN_STOCK));
    expect(component.orderFlow).toBeFalse();
    expect(component.primaryCtaLabel()).toBe('Comprar ahora');
    expect(component.secondaryCtaLabel()).toBe('Añadir');
    expect(component.secondaryCtaIcon()).toBe('shopping-cart');

    // Botón grande: agrega y va al carrito, sin volver a la lista.
    component.onPrimaryCta(makeProduct());
    expect(addProduct).toHaveBeenCalledOnceWith(7, 1, jasmine.any(Object));
    expect(navigate).toHaveBeenCalledOnceWith(['/cart']);
    expect(back).not.toHaveBeenCalled();
    expect(navigateByUrl).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('fuera de la tienda en línea, el botón pequeño «Añadir» agrega y se queda en la ficha', () => {
    component = create({});
    component.onSecondaryCta(makeProduct());

    expect(addProduct).toHaveBeenCalledOnceWith(7, 1, jasmine.any(Object));
    expect(navigate).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();
    expect(navigateByUrl).not.toHaveBeenCalled();
  });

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
    routerStub.lastSuccessfulNavigation = { trigger: 'imperative', extras: {}, previousNavigation: null };
    component.onAddToOrder(makeProduct());

    expect(back).not.toHaveBeenCalled();
    expect(navigateByUrl).toHaveBeenCalledOnceWith('/');
  });

  it('si se llegó al detalle con «atrás» del navegador, va al inicio (no se sabe qué hay antes)', () => {
    // Enlace compartido → logo (inicio) → atrás: el historial no tiene otra
    // pantalla de la tienda antes del detalle.
    routerStub.lastSuccessfulNavigation = {
      trigger: 'popstate',
      extras: { replaceUrl: true },
      previousNavigation: {},
    };
    component.onAddToOrder(makeProduct());

    expect(back).not.toHaveBeenCalled();
    expect(navigateByUrl).toHaveBeenCalledOnceWith('/');
  });

  it('si el detalle reemplazó la entrada del historial, va al inicio', () => {
    routerStub.lastSuccessfulNavigation = {
      trigger: 'imperative',
      extras: { replaceUrl: true },
      previousNavigation: {},
    };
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

    // Ya va de regreso: otro toque antes de salir de la ficha no agrega ni
    // vuelve otra vez (el botón sigue esperando).
    component.onAddToOrder(makeProduct());
    expect(addProduct).toHaveBeenCalledTimes(1);
    expect(back).toHaveBeenCalledTimes(1);
    expect(component.orderBusy()).toBeTrue();
  });

  it('invitado: un doble toque en «Agregar a la orden» agrega una vez y vuelve una vez', () => {
    addProduct.and.returnValue(undefined);

    component.onPrimaryCta(makeProduct());
    component.onPrimaryCta(makeProduct());

    expect(addProduct).toHaveBeenCalledTimes(1);
    expect(back).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(component.orderBusy()).toBeTrue();
  });

  it('si la ficha se reutiliza para otro producto (atrás a otro detalle), los botones se reactivan', () => {
    addProduct.and.returnValue(undefined);
    component.onAddToOrder(makeProduct());
    expect(component.orderBusy()).toBeTrue();

    component.loadProduct('papas');

    expect(component.orderBusy()).toBeFalse();
  });

  it('cuenta de mesa por QR: el botón grande dice «Agregar a mi cuenta» y no hay «Pagar»', () => {
    component.product.set(makeProduct(IN_STOCK));
    expect(component.showSecondaryCta()).toBeTrue();

    isOpenTab.set(true);
    isActive.set(true);

    expect(component.primaryCtaLabel()).toBe('Agregar a mi cuenta');
    expect(component.showSecondaryCta()).toBeFalse();

    // Fuera de la tienda en línea la ficha no cambia.
    component = create({});
    component.product.set(makeProduct(IN_STOCK));
    expect(component.primaryCtaLabel()).toBe('Comprar ahora');
    expect(component.showSecondaryCta()).toBeTrue();
  });

  it('servicio con reserva: va a agendar, como antes', () => {
    component.onAddToOrder(
      makeProduct({ product_type: 'service', requires_booking: true } as Partial<ProductDetail>),
    );

    expect(navigate).toHaveBeenCalledWith(['/book', 7], { queryParams: undefined });
    expect(addProduct).not.toHaveBeenCalled();
    expect(back).not.toHaveBeenCalled();
  });

  // Sin parpadeo de la barra vacía: mientras carga no se sabe si es un
  // servicio con reserva (`null`); al llegar el producto se sabe.
  it('avisa al layout si el detalle es un servicio con reserva, y `null` mientras carga', () => {
    const ui = TestBed.inject(StoreUiService);
    const response = new Subject<{ success: boolean; data?: ProductDetail }>();
    const catalog = TestBed.inject(CatalogService) as unknown as {
      getProductBySlug: () => Subject<{ success: boolean; data?: ProductDetail }>;
    };
    catalog.getProductBySlug = () => response;
    spyOn(component, 'loadRecommendations');
    spyOn(component, 'loadReviews');
    spyOn(component, 'checkCanReview');

    ui.setProductDetailBookable(false);
    component.loadProduct('masaje');
    expect(ui.product_detail_bookable()).toBeNull();
    response.next({
      success: true,
      data: makeProduct({ product_type: 'service', requires_booking: true } as Partial<ProductDetail>),
    });
    expect(ui.product_detail_bookable()).toBeTrue();

    component.loadProduct('hamburguesa');
    expect(ui.product_detail_bookable()).toBeNull();
    response.next({ success: true, data: makeProduct() });
    expect(ui.product_detail_bookable()).toBeFalse();

    // Si la carga falla, la barra vuelve a comportarse como siempre.
    component.loadProduct('roto');
    expect(ui.product_detail_bookable()).toBeNull();
    response.error({ status: 500 });
    expect(ui.product_detail_bookable()).toBeFalse();
  });

  it('«Pagar» conserva la compra directa: agrega y va al carrito, sin volver atrás', () => {
    component.onBuyNow(makeProduct());

    expect(addProduct).toHaveBeenCalledOnceWith(7, 1, jasmine.any(Object));
    expect(navigate).toHaveBeenCalledOnceWith(['/cart']);
    expect(back).not.toHaveBeenCalled();
  });
});

/**
 * QUI-1319 — en celular la barra del carrito también sale en el detalle: la
 * caja de compra pegada abajo («Agregar a la orden» / «Pagar») se apoya justo
 * encima de esa barra fija en vez de quedar tapada. Se miden los estilos
 * reales del detalle con una plantilla mínima: la barra publica su alto en
 * `--store-bottom-bar-height` desde el layout de la tienda.
 */
describe('ProductDetailComponent — caja de compra sobre la barra del carrito (QUI-1319)', () => {
  const frame = window.frameElement as HTMLElement | null;
  const frameWidth = frame?.style.width ?? '';
  let fixture: ComponentFixture<ProductDetailComponent>;

  beforeEach(() => {
    // 600 px: el detalle ya usa su diseño de celular (≤768 px). Por debajo de
    // 481 px Karma carga como global la hoja importada desde TypeScript en
    // `organization/orders/orders-list.component.css` (`* { overflow-x:
    // hidden !important }`), que apaga cualquier `sticky`; la tienda en línea
    // no carga ese módulo del panel.
    if (frame) frame.style.width = '600px';
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Router, useValue: { lastSuccessfulNavigation: null } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { data: { orderFlow: true } }, params: NEVER },
        },
        { provide: Location, useValue: { back: () => undefined } },
        {
          provide: CatalogService,
          useValue: { getProductBySlug: () => NEVER, getPublicConfig: () => NEVER },
        },
        { provide: CartService, useValue: {} },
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
          useValue: {
            isOpenTab: signal(false),
            isActive: signal(false),
            hideDineInPurchase: signal(false),
          },
        },
        { provide: ToastService, useValue: {} },
      ],
    });
    // Ficha larga: la caja de compra queda lejos y se pega abajo al hacer scroll.
    TestBed.overrideComponent(ProductDetailComponent, {
      set: {
        template: `
          <div>
            <div style="height: 3000px"></div>
            <div class="purchase-box purchase-box--order">
              <button type="button">Agregar a la orden</button>
              <button type="button">Pagar</button>
            </div>
          </div>
        `,
      },
    });
    fixture = TestBed.createComponent(ProductDetailComponent);
  });

  afterEach(() => {
    if (frame) frame.style.width = frameWidth;
  });

  /** Lo que el layout de la tienda pone cuando hay una barra fija abajo. */
  const render = async (barHeight: number) => {
    const host = fixture.nativeElement as HTMLElement;
    host.style.setProperty('--store-bottom-bar-height', `${barHeight}px`);
    host.classList.toggle('ecommerce-layout--bottom-bar', barHeight > 0);
    await fixture.whenStable();
  };

  const purchaseBox = () =>
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('.purchase-box')!;

  it('con la barra del carrito abajo, los botones quedan justo encima de ella', async () => {
    await render(84);
    const style = getComputedStyle(purchaseBox());
    expect(style.position).toBe('sticky');
    // El alto de la barra lo publica el layout y la caja se corre ese tanto.
    // Se mira el estilo aplicado y no el rectángulo: el alto del iframe de
    // Karma cambia entre máquinas y el resultado no depende de la app.
    expect(style.bottom).toBe('84px');
  });

  it('sin barra abajo, la caja de compra sigue pegada al borde de la pantalla', async () => {
    await render(0);
    const style = getComputedStyle(purchaseBox());
    expect(style.position).toBe('sticky');
    expect(style.bottom).toBe('0px');
  });
});
