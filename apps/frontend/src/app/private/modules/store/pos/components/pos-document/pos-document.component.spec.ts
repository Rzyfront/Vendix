import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, Type, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Store } from '@ngrx/store';
import { firstValueFrom, of } from 'rxjs';

import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { PriceResolverService } from '../../../../../../shared/services/pricing';
import { PriceTierCacheService } from '../../../price-tiers';
import { CategoriesService } from '../../../products/services/categories.service';
import { TaxesService } from '../../../products/services/taxes.service';
import { SerialNumbersService } from '../../../serial-numbers/services/serial-numbers.service';
import { WithholdingTaxService } from '../../../withholding-tax/services/withholding-tax.service';
import { PosCartComponent } from '../../cart/pos-cart.component';
import type { CartState } from '../../models/cart.model';
import type { PaymentRequest } from '../../models/payment.model';
import { PosApiService } from '../../services/pos-api.service';
import { PosCartService } from '../../services/pos-cart.service';
import { PosCashRegisterService } from '../../services/pos-cash-register.service';
import { PosCustomerService } from '../../services/pos-customer.service';
import { PosPaymentService } from '../../services/pos-payment.service';
import { PosPreCuentaPrintService } from '../../services/pos-pre-cuenta-print.service';
import { PosProductOptionsService } from '../../services/pos-product-options.service';
import { PosProductService } from '../../services/pos-product.service';
import { PosRestaurantIntegrationService } from '../../services/pos-restaurant-integration.service';
import { PosSaleUnitService } from '../../services/pos-sale-unit.service';
import { PosScaleService } from '../../services/pos-scale.service';
import { PosSellerCodeService } from '../../services/pos-seller-code.service';
import { PosStationBookingService } from '../../services/pos-station-booking.service';
import { PosDocumentSearchComponent } from '../pos-document-search/pos-document-search.component';
import { PosProductSelectionComponent } from '../pos-product-selection.component';
import { PosDocumentComponent } from './pos-document.component';

/**
 * QUI-1224 — Como cajero, quiero vender desde un documento con los ítems en
 * tabla, y que la venta sea la misma que en el POS gráfico.
 */
function loose<T extends object>(base: Record<string, unknown> = {}): T {
  return new Proxy(base, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === 'then' || typeof key === 'symbol') return undefined;
      return () => of(null);
    },
  }) as unknown as T;
}

const product = (id: number, name: string, price: number) => ({
  id: String(id),
  name,
  sku: `SKU-${id}`,
  price,
  final_price: price,
  stock: 50,
  track_inventory: true,
  isActive: true,
  has_variants: false,
  product_variants: [],
  tax_assignments: [
    {
      product_id: id,
      tax_category_id: 1,
      is_inclusive: true,
      tax_categories: {
        id: 1, name: 'IVA', tax_type: 'iva', is_inclusive: true,
        tax_rates: [{ id: 1, rate: '0.19', is_inclusive: true }],
      },
    },
  ],
});
const RICE = product(1, 'Arroz', 5000);
const OIL = product(2, 'Aceite', 11900);
const WHOLESALE = { id: 7, name: 'Mayorista', is_active: true };

@Component({
  standalone: true,
  imports: [PosDocumentComponent, PosDocumentSearchComponent],
  template: `
    <app-pos-document
      documentDate="23/12/2026"
      cashierName="Ana"
      [(saleType)]="saleType"
      [(paymentMethodId)]="paymentMethodId"
      (checkout)="charged = charged + 1"
    >
      <app-pos-document-search></app-pos-document-search>
    </app-pos-document>
  `,
})
class SaleHost {
  readonly cart = viewChild(PosCartComponent);
  readonly selection = viewChild(PosProductSelectionComponent);
  readonly document = viewChild.required(PosDocumentComponent);
  readonly search = viewChild.required(PosDocumentSearchComponent);
  readonly saleType = signal<'mesa' | 'llevar' | 'enviar' | null>(null);
  readonly paymentMethodId = signal<string | null>(null);
  charged = 0;
}

describe('Venta en tabla (QUI-1224)', () => {
  let applyTier: jasmine.Spy;

  function configure(): void {
    localStorage.clear();
    const settings = signal({ inventory: { allow_negative_stock: false }, pos: {} });
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        PosCartService,
        {
          provide: PosProductService,
          useValue: loose({
            searchProducts: () => of({ products: [RICE, OIL], total: 2, hasMore: false }),
            getPosStockScope: () => 'main_location',
            getBrands: () => of([]),
            getCategories: () => of([]),
            getProductById: () => of(null),
          }),
        },
        {
          provide: PosApiService,
          useValue: loose({ getActivePromotions: () => of([]), getActiveOrderPromotions: () => of([]) }),
        },
        {
          provide: PosSaleUnitService,
          useValue: loose({
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
            explain: () => null,
          }),
        },
        { provide: PriceResolverService, useValue: { resolve: (p: { base_price?: number }) => ({ unitPrice: Number(p.base_price ?? 0) }) } },
        {
          provide: PriceTierCacheService,
          useValue: loose({ getActiveTiers: () => of([WHOLESALE]), getProductOverrides: () => of([]) }),
        },
        { provide: WithholdingTaxService, useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) } },
        {
          provide: CurrencyFormatService,
          useValue: loose({
            loadCurrency: () => Promise.resolve(null),
            format: (v: number) => `$${v}`,
            currentCurrency: signal(null),
            currencySymbol: () => '$',
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
          }),
        },
        {
          provide: AuthFacade,
          useValue: loose({
            userStore: () => ({ id: 1 }),
            userPermissions: signal<string[]>(['store:products:apply_pricing_tier']),
            userRoles: signal<string[]>([]),
            isRestaurant: () => false,
            isAuthenticated$: of(true),
          }),
        },
        { provide: StoreSettingsFacade, useValue: loose({ settings, settings$: of(settings()), pos: () => ({}) }) },
        { provide: PosStationBookingService, useValue: loose() },
        { provide: PosCashRegisterService, useValue: loose({ activeSession: signal(null), isEnabled: false }) },
        { provide: ToastService, useValue: loose() },
        { provide: DialogService, useValue: loose() },
        { provide: PosScaleService, useValue: loose({ isConnected: () => false }) },
        { provide: PosPreCuentaPrintService, useValue: loose() },
        { provide: TaxesService, useValue: loose({ getTaxCategories: () => of([]) }) },
        {
          provide: CategoriesService,
          useValue: loose({ getCategories: () => of([]), getTopSellingCategories: () => of([]) }),
        },
        { provide: Store, useValue: loose({ select: () => of(null) }) },
        { provide: MenuFilterService, useValue: loose({ industryAllowsModule: () => false }) },
        { provide: SerialNumbersService, useValue: loose() },
        { provide: PosProductOptionsService, useValue: loose({ getGroupsForProduct: () => of([]) }) },
        {
          provide: PosRestaurantIntegrationService,
          useValue: loose({ isRestaurantMode: signal(false), currentTableSession: signal(null) }),
        },
        {
          provide: PosSellerCodeService,
          useValue: loose({ enabled: () => false, sellerName: () => null }),
        },
        {
          provide: PosCustomerService,
          useValue: loose({ searchCustomers: () => of({ data: [{ id: 4, first_name: 'Eva', last_name: 'Gil' }] }) }),
        },
        {
          provide: PosPaymentService,
          useValue: loose({
            getPaymentMethods: () => of([{ id: '3', name: 'Datáfono', type: 'card', enabled: true }]),
          }),
        },
      ],
    });
    TestBed.overrideComponent(PosProductSelectionComponent, { set: { template: '', imports: [] } });
  }

  async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
    for (let i = 0; i < 6; i++) {
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  async function mount<T>(type: Type<T>): Promise<ComponentFixture<T>> {
    const fixture = TestBed.createComponent(type);
    await settle(fixture);
    return fixture;
  }

  /** Lo que se cobra: líneas y totales sin los identificadores propios de cada carrito. */
  function comparable(state: CartState): unknown {
    return JSON.parse(
      JSON.stringify({
        // Sumar unidades a una línea deja la marca «precio editado» en `false`;
        // agregarlas juntas la deja ausente. El cobro solo mira si es `true`.
        items: state.items.map(({ id: _id, addedAt: _added, ...line }) => ({
          ...line,
          isPriceOverridden: line.isPriceOverridden === true,
        })),
        summary: state.summary,
      }),
    );
  }

  /** El cobro exige cliente: el mismo en las dos vistas. */
  function withCustomer(): CartState {
    const cart = TestBed.inject(PosCartService);
    const customer = { id: 4, first_name: 'Eva', last_name: 'Gil' } as unknown as CartState['customer'];
    cart.cartState.set({ ...cart.getCurrentState(), customer });
    return cart.getCurrentState();
  }

  /** El envío real a `POST /store/payments/pos` con ese carrito. */
  async function saleRequest(state: CartState): Promise<Record<string, unknown>> {
    const post = jasmine.createSpy('post').and.returnValue(
      of({ data: { success: true, order: { id: 1 }, message: 'OK' } }),
    );
    const payment = new PosPaymentService(
      { post } as never,
      { getUserId: () => 1, getStoreIdOrThrow: () => 1 } as never,
      { isEnabled: false, getRegisterId: () => null } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await firstValueFrom(
      payment.processSaleWithPayment(
        state,
        {
          orderId: 'ORDER_1',
          amount: state.summary.total,
          paymentMethod: { id: '7', name: 'Efectivo', type: 'cash' },
          cashReceived: state.summary.total,
        } as unknown as PaymentRequest,
        'current_user',
      ),
    );
    return post.calls.mostRecent().args[1];
  }

  beforeEach(configure);
  afterEach(() => localStorage.clear());

  it('el POS encuentra las piezas nuevas donde ya buscaba carrito y catálogo', async () => {
    const host = (await mount(SaleHost)).componentInstance;
    expect(host.cart()).toBeInstanceOf(PosDocumentComponent);
    expect(host.selection()).toBeInstanceOf(PosDocumentSearchComponent);
  });

  it('la misma venta en las dos vistas deja el mismo carrito y manda el mismo cobro', async () => {
    const graphic = await mount(PosProductSelectionComponent);
    for (const item of [RICE, RICE, RICE, OIL]) await graphic.componentInstance.onAddToCart(item);
    const graphicState = withCustomer();
    const graphicSale = await saleRequest(graphicState);

    TestBed.resetTestingModule();
    configure();
    const table = await mount(SaleHost);
    const search = table.componentInstance.search();
    search.openPicker();
    search.setPicked(RICE as never, 3);
    search.setPicked(OIL as never, 1);
    search.confirmPicked();
    await settle(table);
    const tableState = withCustomer();

    expect(tableState.items.map((item) => item.quantity)).toEqual([1, 3]); // la última que entra va arriba
    expect(tableState.summary.total).toBe(26900);
    expect(tableState.summary.taxAmount).toBeGreaterThan(0);
    expect(comparable(tableState)).toEqual(comparable(graphicState));
    expect(JSON.stringify(await saleRequest(tableState))).toBe(JSON.stringify(graphicSale));
  });

  it('muestra la orden: datos arriba, líneas con código y total, y cobra con F9', async () => {
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    const el: HTMLElement = fixture.nativeElement;
    await host.search().onAddToCart(RICE, 2);
    await settle(fixture);
    expect(el.querySelector('h1')?.textContent).toContain('Orden de venta');
    const line = el.querySelector('.line') as HTMLElement;
    expect(line.textContent).toContain('SKU-1');
    expect(line.textContent).toContain('$10000');
    expect(el.querySelector('.doc__total')?.textContent).toContain('$10000');
    const press = (key: string) => host.document().handleShortcut(new KeyboardEvent('keydown', { key }));
    expect(press('F9')).toBeTrue();
    expect(host.charged).toBe(1);
    press('ArrowDown');
    expect(press('Delete')).toBeTrue();
    expect(TestBed.inject(PosCartService).getCurrentState().items.length).toBe(0);
  });

  it('el precio se escribe en la línea solo si el producto y el cajero lo permiten', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    const cart = TestBed.inject(PosCartService);
    await fixture.componentInstance.search().onAddToCart(RICE);
    await fixture.componentInstance.search().onAddToCart({ ...OIL, allow_pos_price_override: true });
    const [oil, rice] = cart.getCurrentState().items;
    // Sin el permiso `store:pos:price_override`, ninguno se edita.
    expect(doc.canTypePrice(oil)).toBeFalse();
    spyOn(doc, 'canOverridePrices').and.returnValue(true);
    expect(doc.canTypePrice(oil)).toBeTrue();
    expect(doc.canTypePrice(rice)).toBeFalse();
    doc.commitTypedPrice(oil);
    expect(cart.getCurrentState().items[0].isPriceOverridden).not.toBeTrue();
    doc.onPriceTyped(oil, 10000);
    doc.commitTypedPrice(oil);
    await settle(fixture);
    const edited = cart.getCurrentState().items[0];
    expect(edited.finalPrice).toBe(10000);
    expect(edited.isPriceOverridden).toBeTrue();
  });

  it('el encabezado plegado resume cliente, tipo de venta y forma de pago', async () => {
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    host.saleType.set('enviar');
    host.document().onPaymentMethodChange('3');
    host.document().headerOpen.set(false);
    await settle(fixture);
    expect(host.paymentMethodId()).toBe('3');
    expect(host.document().headerSummary()).toBe('Consumidor final · Domicilio · Datáfono');
  });

  it('un producto que entra después toma la lista de precios de la orden', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    const cart = TestBed.inject(PosCartService);
    applyTier = spyOn(cart, 'applyTierToCartItems').and.returnValue(of(cart.getCurrentState()) as never);
    await fixture.componentInstance.search().onAddToCart(RICE);
    await settle(fixture);
    doc.onProductAdded(RICE.id);
    expect(applyTier).not.toHaveBeenCalled();
    spyOn(doc as unknown as { acceptsTier: () => boolean }, 'acceptsTier').and.returnValue(true);
    doc.headerTierId.set(WHOLESALE.id);
    doc.onProductAdded(RICE.id);
    expect(applyTier.calls.mostRecent().args[0]).toEqual([cart.getCurrentState().items[0].id]);
  });
});
