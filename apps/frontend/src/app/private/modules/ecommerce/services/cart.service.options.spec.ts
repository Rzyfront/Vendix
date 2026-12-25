import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { of } from 'rxjs';
import { CartService } from './cart.service';
import { CartLineEditService } from './cart-line-edit.service';
import { CatalogService } from './catalog.service';
import { CartOptionSelection } from './ecommerce-product-options.service';
import { TableContextService } from './table-context.service';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { PriceResolverService } from '../../../../shared/services/pricing';
import { StoreAvailabilityService } from '../../../../core/services/store-availability.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';

/** QUI-1277 — adiciones en el carrito de la tienda en línea. */
describe('CartService — adiciones (QUI-1277)', () => {
  const pizza = { id: 100, name: 'Pizza', slug: 'pizza', sku: 'P', final_price: 45000, base_price: 45000 };
  const pick = (ids: number[]): CartOptionSelection => ({
    option_ids: ids,
    labels: ids.map((id) => `Ingredientes: ${id}`),
    delta_unit: ids.length * 5000,
    delta_parts: { per_unit: ids.length * 5000, per_line: 0 },
  });
  let http: HttpTestingController;

  const setup = (authenticated = false, table: object = { isOpenTab: () => false, isActive: () => false }): CartService => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => ({ store_id: 7 }) } },
        { provide: CatalogService, useValue: { getProducts: () => of({ data: [pizza] }) } },
        { provide: AuthFacade, useValue: { isAuthenticated$: of(authenticated) } },
        { provide: CurrencyFormatService, useValue: { currencyCode: () => 'COP' } },
        { provide: PriceResolverService, useValue: {} },
        { provide: StoreAvailabilityService, useValue: { unavailable: () => false } },
        { provide: TableContextService, useValue: table },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    return TestBed.inject(CartService);
  };
  const lines = (cart: CartService) =>
    cart.cart()!.items.map((i) => [i.options?.option_ids ?? [], i.quantity, i.total_price]);

  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it('invitado: $45.000 + 2 × $5.000 = $55.000; otra selección es otra línea y la misma suma', () => {
    const cart = setup();
    cart.addProduct(100, 1, { optionSelection: pick([11, 12]) });
    expect(cart.cart()!.subtotal).toBe(55000);

    cart.addProduct(100, 1, { optionSelection: pick([13]) });
    cart.addProduct(100, 1, { optionSelection: pick([12, 11]) });
    cart.addProduct(100, 1);

    expect(lines(cart)).toEqual([
      [[11, 12], 2, 110000],
      [[13], 1, 50000],
      [[], 1, 45000],
    ]);
    expect(new Set(cart.cart()!.items.map((i) => i.line_key)).size).toBe(3);
    expect(cart.cart()!.subtotal).toBe(205000);
  });

  it('cotiza el envío con el precio del carrito, o con el valor vigente si el servidor ya lo dijo', () => {
    const cart = setup();
    cart.addProduct(100, 1);
    cart.addProduct(100, 1, { optionSelection: pick([13]) });
    const prices = (gross?: number) => {
      cart.getShippingEstimates({ country_code: 'CO' }, gross).subscribe();
      const request = http.expectOne((r) => r.url.endsWith('/shipping/calculate'));
      request.flush([]);
      return request.request.body.items.map((i: { price: number }) => i.price);
    };
    expect(prices()).toEqual([45000, 50000]);
    expect(prices(48000)).toEqual([48000, 0]);
  });

  it('invitado: cambiar cantidad, nota o quitar toca solo esa línea', () => {
    const cart = setup();
    const edit = TestBed.inject(CartLineEditService);
    cart.addProduct(100, 1, { optionSelection: pick([11]) });
    cart.addProduct(100, 1, { optionSelection: pick([12]) });
    edit.changeQuantity(cart.cart()!.items[1], 3, { maxQuantity: null });
    cart.updateItemNotes(cart.cart()!.items[1], 'sin cortar');
    expect(lines(cart)).toEqual([[[11], 1, 50000], [[12], 3, 150000]]);
    expect(cart.cart()!.items.map((i) => i.notes)).toEqual([null, 'sin cortar']);

    edit.remove(cart.cart()!.items[0]);
    expect(lines(cart)).toEqual([[[12], 3, 150000]]);
  });

  it('con sesión: envía los ids y suma una sola vez el valor que devuelve el servidor', () => {
    const cart = setup(true);
    cart.addItem(100, 1, undefined, undefined, [11, 12]).subscribe();
    const req = http.expectOne((r) => r.method === 'POST' && r.url.endsWith('/cart/items'));
    expect(req.request.body.option_ids).toEqual([11, 12]);
    req.flush({
      success: true,
      data: {
        id: 9, currency: 'COP', subtotal: 45000, item_count: 1,
        items: [{
          id: 1, product_id: 100, product_variant_id: null, quantity: 1,
          unit_price: 45000, total_price: 45000, options: pick([11, 12]), product: pizza,
        }],
      },
    });
    expect(lines(cart)).toEqual([[[11, 12], 1, 55000]]);
    expect(cart.cart()!.subtotal).toBe(55000);

    http.expectOne((r) => r.url.endsWith('/cart/summary')).flush({
      data: { promotion_discount: 4500, promotional_subtotal: 40500 },
    });
    expect(cart.cart()!.promotional_subtotal).toBe(50500);
  });

  it('con sesión: el subtotal del servidor ya trae la adición y no se cuenta dos veces (E2E D5)', () => {
    const cart = setup(true);
    cart.addItem(100, 1, undefined, undefined, [11]).subscribe();
    // Respuesta real: `subtotal` = (45.000 + 5.000) + 1.150 = 51.150, con las
    // líneas al precio del producto solo.
    http.expectOne((r) => r.method === 'POST' && r.url.endsWith('/cart/items')).flush({
      success: true,
      data: {
        id: 9, currency: 'COP', subtotal: 51150, item_count: 2,
        items: [
          { id: 1, product_id: 100, product_variant_id: null, quantity: 1,
            unit_price: 45000, total_price: 45000, options: pick([11]), product: pizza },
          { id: 2, product_id: 200, product_variant_id: null, quantity: 1,
            unit_price: 1150, total_price: 1150, options: null, product: { ...pizza, id: 200 } },
        ],
      },
    });
    expect(lines(cart)).toEqual([[[11], 1, 50000], [[], 1, 1150]]);
    expect(cart.cart()!.subtotal).toBe(51150);
  });

  it('al iniciar sesión el carrito del invitado viaja con sus adiciones', () => {
    localStorage.setItem('vendix_cart', JSON.stringify([{ product_id: 100, quantity: 1, options: pick([11]) }]));
    setup(true);
    const req = http.expectOne((r) => r.url.endsWith('/cart/sync'));
    expect(req.request.body.items[0].option_ids).toEqual([11]);
  });

  it('en la mesa por QR las adiciones van a la cuenta de la mesa, no al carrito', () => {
    const addOrder = jasmine.createSpy('addOrder').and.returnValue(of(null));
    const cart = setup(false, { isOpenTab: () => true, isActive: () => true, addOrder });
    cart.addProduct(100, 1, { optionSelection: pick([11, 12]) });
    expect(addOrder.calls.mostRecent().args[0][0].option_ids).toEqual([11, 12]);
    expect(cart.cart()!.items).toEqual([]);
  });

  it('en la mesa por QR sin adiciones no manda option_ids (un backend anterior lo rechaza)', () => {
    const addOrder = jasmine.createSpy('addOrder').and.returnValue(of(null));
    const cart = setup(false, { isOpenTab: () => true, isActive: () => true, addOrder });
    cart.addProduct(100, 1, {});
    expect('option_ids' in addOrder.calls.mostRecent().args[0][0]).toBeFalse();
    cart.addProduct(100, 1, { optionSelection: pick([]) });
    expect('option_ids' in addOrder.calls.mostRecent().args[0][0]).toBeFalse();
  });

  it('conserva las adiciones que la versión anterior guardaba aparte', () => {
    localStorage.setItem('vendix_cart', JSON.stringify([{ product_id: 100, quantity: 1 }]));
    localStorage.setItem('vendix_cart_options', JSON.stringify({ '100:0:0': pick([11]) }));
    const cart = setup();
    expect(lines(cart)).toEqual([[[11], 1, 50000]]);
    expect(localStorage.getItem('vendix_cart_options')).toBeNull();
  });

  it('si la tienda deja de permitirlas, quedan a precio de producto y en una sola línea', () => {
    const cart = setup();
    cart.addProduct(100, 1, { optionSelection: pick([11]) });
    cart.addProduct(100, 2, { optionSelection: pick([12]) });
    cart.discardOptions();
    expect(lines(cart)).toEqual([[[], 3, 135000]]);
  });
});
