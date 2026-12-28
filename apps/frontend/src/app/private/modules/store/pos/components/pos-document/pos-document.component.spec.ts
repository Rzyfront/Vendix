import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Component, Type, signal, viewChild } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Store } from '@ngrx/store';
import { Subject, firstValueFrom, map, of, throwError, timer } from 'rxjs';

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
import { PosComponent } from '../../pos.component';
import { PosCartModalComponent } from '../pos-cart-modal.component';
import { PosDocumentSearchComponent } from '../pos-document-search/pos-document-search.component';
import { PosProductSelectionComponent } from '../pos-product-selection.component';
import { DOCUMENT_TIER_KEY, PosDocumentComponent } from './pos-document.component';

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
const SUGAR = product(3, 'Panela', 2000);
const WHOLESALE = { id: 7, name: 'Mayorista', is_active: true, discount_percentage: 10 };
const DEALER = { id: 8, name: 'Distribuidor', is_active: true, discount_percentage: 20 };
const tiered = (base: ReturnType<typeof product>, ...tierIds: number[]) => ({
  ...base,
  has_multiple_price_tiers: true,
  enabled_price_tier_ids: tierIds,
});

@Component({
  standalone: true,
  imports: [PosDocumentComponent, PosDocumentSearchComponent],
  template: `
    <app-pos-document
      documentDate="23/12/2026"
      cashierName="Ana"
      [(saleType)]="saleType"
      [(paymentMethodId)]="paymentMethodId"
      [hasFinancialSplit]="split()"
      [sellerOrderId]="sellerOrder()"
      [askSellerWithoutOwner]="sellerOrder() !== null"
      [isQuotationMode]="quotation()"
      [isLayawayMode]="layawayMode()"
      (quote)="onCreate('cotización')"
      (layaway)="onCreate('separé')"
      (checkout)="charged = charged + 1"
      (saveDraft)="onSave()"
      (chargeAccounts)="accounts = accounts + 1"
      (codeScanned)="codes.push($event)"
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
  readonly split = signal(false);
  readonly sellerOrder = signal<number | null>(null);
  readonly quotation = signal(false);
  readonly layawayMode = signal(false);
  onCreate: (kind: string) => void = () => undefined;
  charged = 0;
  accounts = 0;
  onSave: () => void = () => undefined;
  readonly codes: string[] = [];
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
        { provide: PriceResolverService, useValue: {
          resolve: (p: { base_price?: number }) => ({ unitPrice: Number(p.base_price ?? 0) }),
          resolveWithTier: (
            p: { base_price?: number },
            _variant: unknown,
            tier: { id: number; name: string; discount_percentage: number } | null,
          ) => ({
            unitPrice: Number(p.base_price ?? 0) * (1 - (tier?.discount_percentage ?? 0) / 100),
            appliedPriceTierId: tier?.id ?? null,
            appliedPriceTierName: tier?.name ?? null,
          }),
        } },
        {
          provide: PriceTierCacheService,
          useValue: loose({ getActiveTiers: () => of([WHOLESALE, DEALER]), getProductOverrides: () => of([]) }),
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

  /** La única línea con precio editable en estas pruebas. */
  function priceCell(fixture: ComponentFixture<unknown>): HTMLInputElement {
    return fixture.nativeElement.querySelector('.line__price input') as HTMLInputElement;
  }

  function typePrice(cell: HTMLInputElement, text: string): void {
    cell.dispatchEvent(new Event('focus'));
    cell.value = text;
    cell.dispatchEvent(new Event('input'));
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

  describe('capas de la ventana de búsqueda (F2)', () => {
    const chrome: HTMLElement[] = [];
    /** Menú lateral y barra de arriba de la app, con sus capas reales. */
    const addChrome = (menuWidth: number): void => {
      for (const css of [`left:0;top:0;bottom:0;width:${menuWidth}px;z-index:30`, 'left:0;top:0;right:0;height:56px;z-index:35']) {
        const el = document.createElement('div');
        el.style.cssText = `position:fixed;${css}`;
        document.body.appendChild(el);
        chrome.push(el);
      }
    };
    afterEach(() => chrome.splice(0).forEach((el) => el.remove()));

    // Menú abierto, plegado y sin menú (teléfono, donde es un cajón).
    for (const menuWidth of [240, 64, 0]) {
      it(`queda encima del menú (${menuWidth}px) y de la barra de arriba`, async () => {
        const fixture = await mount(SaleHost);
        document.body.appendChild(fixture.nativeElement);
        addChrome(menuWidth);
        fixture.componentInstance.search().openPicker();
        await settle(fixture);
        for (const [x, y] of [[10, 10], [10, window.innerHeight - 10], [window.innerWidth - 10, 10]]) {
          const top = document.elementFromPoint(x, y);
          expect(top?.closest('app-modal')).withContext(`${x},${y}`).not.toBeNull();
        }
      });
    }

    it('la lista de sugerencias sigue sobre la tabla y bajo «Finalizar venta»', async () => {
      const fixture = await mount(SaleHost);
      const wrapper = fixture.nativeElement.querySelector('.doc__search') as HTMLElement;
      expect(getComputedStyle(wrapper).zIndex).toBe('auto');
      const suggestions = Number(getComputedStyle(wrapper).getPropertyValue('--doc-suggestions-z'));
      expect(suggestions).toBeGreaterThan(2);
      expect(suggestions).toBeLessThan(6);
    });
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
    await settle(fixture);
    const cell = priceCell(fixture);
    cell.dispatchEvent(new Event('blur'));
    expect(cart.getCurrentState().items[0].isPriceOverridden).not.toBeTrue();
    typePrice(cell, '10000');
    cell.dispatchEvent(new Event('blur'));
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

  it('el precio descartado, vacío o rechazado no se queda en pantalla', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    const cart = TestBed.inject(PosCartService);
    spyOn(doc, 'canOverridePrices').and.returnValue(true);
    await fixture.componentInstance.search().onAddToCart({ ...OIL, allow_pos_price_override: true });
    await settle(fixture);
    const cell = priceCell(fixture);
    document.body.appendChild(fixture.nativeElement);
    expect(cell.value).toBe('11.900');

    cell.focus();
    typePrice(cell, '5000');
    expect(cell.value).toBe('5.000');
    cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    cell.dispatchEvent(new Event('blur'));
    await settle(fixture);
    expect(cell.value).toBe('11.900');

    typePrice(cell, '');
    cell.dispatchEvent(new Event('blur'));
    await settle(fixture);
    expect(cell.value).toBe('11.900');

    const save = spyOn(cart, 'updateCartItemPrice').and.returnValue(throwError(() => new Error('sin red')));
    typePrice(cell, '5000');
    cell.dispatchEvent(new Event('blur'));
    await settle(fixture);
    expect(save).toHaveBeenCalledTimes(1);
    expect(cell.value).toBe('11.900');
    expect(cart.getCurrentState().items[0].finalPrice).toBe(11900);

    // Tras descartar, el mismo precio se puede volver a escribir y guardar.
    save.and.callThrough();
    typePrice(cell, '5000');
    cell.dispatchEvent(new Event('blur'));
    await settle(fixture);
    expect(cell.value).toBe('5.000');
    expect(cart.getCurrentState().items[0].finalPrice).toBe(5000);
    fixture.nativeElement.remove();
  });

  it('F9 cobra con el cursor en la cantidad o en el precio', async () => {
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    spyOn(host.document(), 'canOverridePrices').and.returnValue(true);
    await host.search().onAddToCart({ ...OIL, allow_pos_price_override: true });
    await settle(fixture);
    // Como la pantalla del POS: solo atiende la tecla que el campo no canceló.
    const onKey = (event: Event) => {
      if (!event.defaultPrevented) host.document().handleShortcut(event as KeyboardEvent);
    };
    fixture.nativeElement.addEventListener('keydown', onKey);
    for (const selector of ['.line__qty input', '.line__price input']) {
      fixture.nativeElement
        .querySelector(selector)
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'F9', bubbles: true, cancelable: true }));
    }
    expect(host.charged).toBe(2);
  });

  it('cambiar la lista de precios no deja líneas en la anterior ni borra precios escritos a mano', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    const cart = TestBed.inject(PosCartService);
    const search = fixture.componentInstance.search();
    await search.onAddToCart(tiered(RICE, WHOLESALE.id));
    await search.onAddToCart(tiered(OIL, WHOLESALE.id, DEALER.id));
    await search.onAddToCart(tiered(product(3, 'Sal', 2000), WHOLESALE.id, DEALER.id));
    await settle(fixture);
    const prices = () =>
      Object.fromEntries(cart.getCurrentState().items.map((item) => [item.product.name, item.finalPrice]));
    const salt = cart.getCurrentState().items.find((item) => item.product.name === 'Sal')!;
    await firstValueFrom(cart.updateCartItemPrice({ itemId: salt.id, finalPrice: 1500 }));

    doc.onHeaderTierChange(WHOLESALE.id);
    await settle(fixture);
    expect(prices()).toEqual({ Arroz: 4500, Aceite: 10710, Sal: 1500 });

    doc.onHeaderTierChange(DEALER.id);
    await settle(fixture);
    expect(prices()).toEqual({ Arroz: 5000, Aceite: 9520, Sal: 1500 });

    doc.onHeaderTierChange(0);
    await settle(fixture);
    expect(prices()).toEqual({ Arroz: 5000, Aceite: 11900, Sal: 1500 });
  });

  describe('la lista de precios llega tarde', () => {
    async function lateTier() {
      const fixture = await mount(SaleHost);
      const host = fixture.componentInstance;
      const cart = TestBed.inject(PosCartService);
      const overrides = new Subject<never[]>();
      TestBed.inject(PriceTierCacheService).getProductOverrides = () => overrides;
      await host.search().onAddToCart(tiered(RICE, WHOLESALE.id));
      await settle(fixture);
      const doc = host.document();
      doc.onHeaderTierChange(WHOLESALE.id);
      return {
        fixture, host, cart, doc,
        price: () => cart.getCurrentState().items[0].finalPrice,
        arrive: async () => {
          overrides.next([]);
          overrides.complete();
          await pause();
          await settle(fixture);
        },
      };
    }

    it('no reemplaza el precio escrito mientras se consultaba', async () => {
      const { cart, price, arrive } = await lateTier();
      const { id } = cart.getCurrentState().items[0];
      await firstValueFrom(cart.updateCartItemPrice({ itemId: id, finalPrice: 4000 }));
      await arrive();
      expect(price()).toBe(4000);
      expect(cart.applyingTier()).toBeFalse();
    });

    it('ni aunque se lea otra unidad después de escribirlo', async () => {
      const { fixture, host, cart, price, arrive } = await lateTier();
      const { id } = cart.getCurrentState().items[0];
      await firstValueFrom(cart.updateCartItemPrice({ itemId: id, finalPrice: 4000 }));
      await host.search().onAddToCart(tiered(RICE, WHOLESALE.id));
      await settle(fixture);
      expect(cart.getCurrentState().items[0].quantity).toBe(2);
      expect(price()).toBe(4000);
      await arrive();
      expect(price()).toBe(4000);
    });

    it('si el cajero vuelve a precio normal antes, ya no se aplica', async () => {
      const { doc, cart, price, arrive } = await lateTier();
      doc.onHeaderTierChange(0);
      expect(cart.applyingTier()).toBeFalse();
      await arrive();
      expect(price()).toBe(5000);
    });

    it('F9 e «Imprimir» la esperan', async () => {
      const { fixture, host, cart, doc, price, arrive } = await lateTier();
      const printed: number[] = [];
      const printer = TestBed.inject(PosPreCuentaPrintService) as unknown as Record<string, unknown>;
      printer['printTicket'] = async (state: CartState) => void printed.push(state.items[0].finalPrice);
      const printing = doc.printTicket();
      await pause();
      expect(printed).toEqual([]);
      await arrive();
      await printing;
      expect(printed).toEqual([4500]);

      const again = new Subject<never[]>();
      TestBed.inject(PriceTierCacheService).getProductOverrides = () => again;
      cart.applyTierToCartItems([cart.getCurrentState().items[0].id], WHOLESALE as never).subscribe();
      doc.handleShortcut(new KeyboardEvent('keydown', { key: 'F9' }));
      await pause();
      expect(host.charged).toBe(0);
      again.next([]);
      again.complete();
      await pause();
      await settle(fixture);
      expect(host.charged).toBe(1);
      expect(price()).toBe(4500);
    });

    it('Enter la espera igual que F9: no abre el cobro a precio normal', async () => {
      const { host, price, arrive } = await lateTier();
      const pos = Object.create(PosComponent.prototype);
      Object.assign(pos, {
        cartState: TestBed.inject(PosCartService).cartState,
        cartService: TestBed.inject(PosCartService),
        hasAnyModalOpen: () => false,
        isQuotationMode: () => false,
        isLayawayMode: () => false,
        isCharging: () => false,
        visibleProductSelection: () => undefined,
        tableLayout: () => true,
        documentView: () => host.document(),
        onCheckout: () => host.charged++,
      });
      const enter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
      pos.handleCheckoutShortcut(enter);
      await pause();
      expect(enter.defaultPrevented).toBeTrue();
      expect(host.charged).toBe(0);
      await arrive();
      expect(host.charged).toBe(1);
      expect(price()).toBe(4500);
    });
  });

  // QUI-1472 — Como cajero, quiero ver una sola cifra del descuento en cualquier carrito.
  for (const [name, type, listsPromotion] of [
    ['computador', PosCartComponent, true],
    ['documento', PosDocumentComponent, true],
    ['celular', PosCartModalComponent, false],
  ] as Array<[string, Type<unknown>, boolean]>) {
    it(`carrito de ${name}: la promoción, el descuento y el IVA de la línea suman el total`, async () => {
      const cart = TestBed.inject(PosCartService);
      const line = {
        id: 'l1', itemType: 'product', product: tiered(product(9, 'Jabón', 10000), WHOLESALE.id),
        quantity: 5, unitPrice: 10000, finalPrice: 11900, totalPrice: 59500, taxAmount: 9500,
      };
      const discount = {
        id: 'PROMO_5', type: 'percentage', value: 10, description: 'Diez', amount: 5950, promotion_id: 5,
      };
      cart.cartState.set({
        ...cart.getCurrentState(),
        items: [line],
        appliedDiscounts: [discount],
        summary: { subtotal: 50000, discountAmount: 5000, taxAmount: 8550, total: 53550, itemCount: 1, totalItems: 5 },
      } as unknown as CartState);
      const fixture = TestBed.createComponent(type);
      if (type === PosCartModalComponent) {
        fixture.componentRef.setInput('isOpen', true);
        fixture.componentRef.setInput('cartState', cart.cartState());
      }
      await settle(fixture);

      const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
      expect(cart.getCurrentState().summary.total).toBe(53550);
      for (const figure of ['$50000', '-$5000', '$8550', '$53550']) expect(text).toContain(figure);
      expect(text.split('-$5000').length - 1).toBe(listsPromotion ? 2 : 1);
      expect(text.split('$8550').length - 1).toBe(2);
      for (const old of ['5950', '9500', 'Default']) expect(text).not.toMatch(new RegExp(`\\b${old}\\b`));
      expect(text).toContain('Precio normal');
    });
  }

  it('al recargar, la lista de precios de arriba coincide con las líneas; al vaciar se olvida', async () => {
    const first = await mount(SaleHost);
    const cart = TestBed.inject(PosCartService);
    await first.componentInstance.search().onAddToCart(tiered(RICE, WHOLESALE.id));
    await settle(first);
    first.componentInstance.document().onHeaderTierChange(WHOLESALE.id);
    await settle(first);
    first.destroy();

    const second = await mount(SaleHost);
    const doc = second.componentInstance.document();
    expect(doc.headerTierId()).toBe(WHOLESALE.id);
    await firstValueFrom(cart.clearCart());
    await settle(second);
    expect(doc.headerTierId()).toBeNull();
    expect(localStorage.getItem(DOCUMENT_TIER_KEY)).toBeNull();
  });

  /**
   * El detector separa lector y persona por el tiempo entre teclas. Las pruebas
   * marcan ese tiempo ellas mismas: con el real, un equipo cargado se pasaba de
   * los 50 ms y la lectura parecía escrita a mano.
   */
  let keyClock = 0;
  function readerKey(key: string): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    keyClock += 5;
    Object.defineProperty(event, 'timeStamp', { value: keyClock });
    return event;
  }
  /** Teclea como un lector: seguido, y cada tecla escribe solo si el campo la deja. */
  function readInto(cell: HTMLInputElement, text: string): void {
    for (const key of [...text, 'Enter']) {
      const event = readerKey(key);
      const allowed = cell.dispatchEvent(event);
      if (!allowed || key.length > 1) continue;
      cell.setRangeText(key, cell.selectionStart ?? 0, cell.selectionEnd ?? 0, 'end');
      cell.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  const pause = () => {
    keyClock += 80;
    return new Promise((resolve) => setTimeout(resolve, 80));
  };

  it('F8, 3 y Enter guarda la cantidad y suelta la celda; una lectura dentro no la cambia', async () => {
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    const cart = TestBed.inject(PosCartService);
    document.body.appendChild(fixture.nativeElement);
    await host.search().onAddToCart(RICE);
    await settle(fixture);
    const quantity = () => cart.getCurrentState().items[0].quantity;
    const press = (key: string) => host.document().handleShortcut(new KeyboardEvent('keydown', { key }));
    press('F8');
    const cell = document.activeElement as HTMLInputElement;
    expect(cell.closest('.line__qty')).not.toBeNull();
    readInto(cell, '3');
    await settle(fixture);
    expect(quantity()).toBe(3);
    expect(document.activeElement).toBe(document.body);
    expect(host.codes).toEqual([]);

    // Sin Enter: escribe 5 y lee el siguiente producto con el cursor en la cantidad.
    press('F8');
    cell.setRangeText('5', 0, cell.value.length, 'end');
    cell.dispatchEvent(new Event('input', { bubbles: true }));
    await pause();
    readInto(cell, '7701234567890');
    await settle(fixture);
    expect(quantity()).toBe(5);
    expect(cell.value).toBe('5');
    expect(host.codes).toEqual(['7701234567890']);

    // Recién seleccionada, el primer dígito reemplaza el valor: vuelve igual.
    press('F8');
    await pause();
    readInto(cell, 'ABC-1234');
    await settle(fixture);
    expect(quantity()).toBe(5);
    expect(host.codes[1]).toBe('ABC-1234');
    fixture.nativeElement.remove();
  });

  it('una lectura en la celda del precio no se cobra: queda el real o el que se escribió', async () => {
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    const cart = TestBed.inject(PosCartService);
    spyOn(host.document(), 'canOverridePrices').and.returnValue(true);
    document.body.appendChild(fixture.nativeElement);
    await host.search().onAddToCart({ ...OIL, allow_pos_price_override: true });
    await settle(fixture);
    const cell = priceCell(fixture);
    cell.focus();
    await pause();
    readInto(cell, '7701234567890');
    await settle(fixture);
    expect(cart.getCurrentState().items[0].finalPrice).toBe(11900);
    expect(cart.getCurrentState().items[0].isPriceOverridden).not.toBeTrue();
    expect(cell.value).toBe('11.900');

    cell.focus();
    typePrice(cell, '9000');
    await pause();
    readInto(cell, '7701234567890');
    await settle(fixture);
    expect(cart.getCurrentState().items[0].finalPrice).toBe(9000);
    expect(cell.value).toBe('9.000');
    expect(host.codes).toEqual(['7701234567890', '7701234567890']);
    fixture.nativeElement.remove();
  });

  it('↑ y ↓ cambian de línea también con el cursor en una celda', async () => {
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    document.body.appendChild(fixture.nativeElement);
    await host.search().onAddToCart(RICE);
    await host.search().onAddToCart(OIL);
    await settle(fixture);
    const [first, second] = TestBed.inject(PosCartService).getCurrentState().items;
    host.document().handleShortcut(new KeyboardEvent('keydown', { key: 'F8' }));
    expect(host.document().activeLineId()).toBe(first.id);
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
    );
    expect(host.document().activeLineId()).toBe(second.id);
    fixture.nativeElement.remove();
  });

  it('el precio editable dice por qué unidad es', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    spyOn(doc, 'canOverridePrices').and.returnValue(true);
    spyOn(doc, 'unitPriceSuffix').and.returnValue('/kg');
    await fixture.componentInstance.search().onAddToCart({ ...OIL, allow_pos_price_override: true });
    await settle(fixture);
    expect(fixture.nativeElement.querySelector('.line__per')?.textContent).toBe('por kg');
    expect(priceCell(fixture).getAttribute('aria-label')).toBe('Precio de Aceite/kg');
  });

  it('una línea que el cajero dejó en precio normal no vuelve a la lista al leer otra unidad', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    const cart = TestBed.inject(PosCartService);
    const rice = tiered(RICE, WHOLESALE.id);
    const add = async () => {
      await fixture.componentInstance.search().onAddToCart(rice);
      doc.onProductAdded(rice.id);
      await settle(fixture);
    };
    const line = () => cart.getCurrentState().items[0];
    doc.onHeaderTierChange(WHOLESALE.id);
    await add();
    await add();
    expect([line().quantity, line().finalPrice]).toEqual([2, 4500]);
    doc.onTierChange(line(), null);
    await settle(fixture);
    await add();
    expect([line().quantity, line().finalPrice]).toEqual([3, 5000]);
    // Quitada y vuelta a agregar, es una línea nueva de la orden.
    await firstValueFrom(cart.addToCart({ product: OIL as never, quantity: 1 }));
    doc.removeFromCart(cart.getCurrentState().items.find((item) => item.product.id === rice.id)!.id);
    await settle(fixture);
    await add();
    expect(line().finalPrice).toBe(4500);
  });

  it('la lista del cliente se ve arriba y se puede volver a precio normal', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    const cart = TestBed.inject(PosCartService);
    await fixture.componentInstance.search().onAddToCart(tiered(RICE, WHOLESALE.id));
    await fixture.componentInstance.search().onAddToCart(tiered(OIL, WHOLESALE.id));
    await settle(fixture);
    const [oil, rice] = cart.getCurrentState().items.map((item) => item.id);
    // Solo a una línea: no es la lista de la orden.
    await firstValueFrom(cart.applyTierToCartItems([oil], WHOLESALE as never));
    doc.onCustomerTierApplied(WHOLESALE.id);
    expect(doc.headerTierId()).toBeNull();
    await firstValueFrom(cart.applyTierToCartItems([rice], WHOLESALE as never));
    doc.onCustomerTierApplied(WHOLESALE.id);
    expect(doc.headerTierId()).toBe(WHOLESALE.id);
    doc.onHeaderTierChange(0);
    await settle(fixture);
    expect(cart.getCurrentState().items.map((item) => item.finalPrice)).toEqual([11900, 5000]);
  });

  it('en una orden guardada no ofrece lista de precios ni conserva la de la venta anterior', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    const cart = TestBed.inject(PosCartService);
    doc.headerOpen.set(true);
    await fixture.componentInstance.search().onAddToCart(tiered(RICE, WHOLESALE.id));
    await settle(fixture);
    const field = () => fixture.nativeElement.querySelector('label[for="pos-document-tier"]');
    doc.onHeaderTierChange(WHOLESALE.id);
    await settle(fixture);
    expect(field()).not.toBeNull();
    expect(doc.headerSummary()).toContain('Mayorista');

    cart.cartState.set({ ...cart.getCurrentState(), linkedOrderId: 90 });
    await settle(fixture);
    expect(field()).toBeNull();
    expect(doc.headerTierId()).toBeNull();
    expect(doc.headerSummary()).not.toContain('Mayorista');
    doc.onCustomerTierApplied(WHOLESALE.id);
    expect(doc.headerTierId()).toBeNull();

    // La siguiente venta nueva la vuelve a ofrecer, en precio normal.
    cart.cartState.set({ ...cart.getCurrentState(), items: [], linkedOrderId: null });
    await settle(fixture);
    expect(field()).not.toBeNull();
    expect(doc.headerTierId()).toBeNull();
  });

  it('F9 espera a que se guarde el precio de una orden guardada y cobra una sola vez', async () => {
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    const cart = TestBed.inject(PosCartService);
    await host.search().onAddToCart(OIL);
    await settle(fixture);
    const f9 = () => host.document().handleShortcut(new KeyboardEvent('keydown', { key: 'F9' }));

    cart.loading.set(true);
    f9();
    f9();
    await pause();
    expect(host.charged).toBe(0);
    cart.cartState.set({ ...cart.getCurrentState() });
    cart.loading.set(false);
    await pause();
    expect(host.charged).toBe(1);
  });

  it('Supr sostenida borra una sola línea', async () => {
    const fixture = await mount(SaleHost);
    const doc = fixture.componentInstance.document();
    await fixture.componentInstance.search().onAddToCart(RICE);
    await fixture.componentInstance.search().onAddToCart(OIL);
    await settle(fixture);
    doc.handleShortcut(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    doc.handleShortcut(new KeyboardEvent('keydown', { key: 'Delete' }));
    expect(doc.handleShortcut(new KeyboardEvent('keydown', { key: 'Delete', repeat: true }))).toBeTrue();
    expect(TestBed.inject(PosCartService).getCurrentState().items.length).toBe(1);
  });

  it('leer otra variante con el selector abierto entra de a una y no pierde lo elegido', async () => {
    const fixture = await mount(SaleHost);
    const search = fixture.componentInstance.search();
    const cart = TestBed.inject(PosCartService);
    const variant = (id: number) => ({ id, name: `Talla ${id}`, sku: `V-${id}`, stock: 50, final_price: 9000, attributes: [] });
    const shirt = { ...product(3, 'Camisa', 9000), has_variants: true, product_variants: [variant(31)] };
    const pants = { ...product(4, 'Pantalón', 9000), has_variants: true, product_variants: [variant(41)] };
    await search.onAddToCart(shirt, 5);
    await search.onVariantSelected(variant(41) as never, pants as never);
    expect(cart.getCurrentState().items.map((item) => item.quantity)).toEqual([1]);
    expect(search.showVariantSelector()).toBeTrue();
    expect(search.selectedProductForVariant()?.id).toBe('3');
    await search.onVariantSelected(variant(31) as never);
    expect(cart.getCurrentState().items.map((item) => [item.product.id, item.quantity])).toEqual([['3', 5], ['4', 1]]);
    expect(search.showVariantSelector()).toBeFalse();
  });

  it('con el lector apagado, un código con Enter se resuelve como lectura; un nombre se busca como siempre', async () => {
    const fixture = await mount(SaleHost);
    const search = fixture.componentInstance.search();
    const codes: string[] = [];
    search.codeEntered.subscribe((code) => codes.push(code));
    const field = fixture.nativeElement.querySelector('.doc-search__input input') as HTMLInputElement;
    const enter = async (text: string) => {
      field.value = text;
      search.onInlineText(text);
      search.onSearchEnter();
      await Promise.resolve();
    };
    await enter('arroz');
    expect(codes).toEqual([]);
    await enter('7700001');
    search.onSearchEnter(); // segundo Enter: ni otra lectura ni el primer resultado
    expect(codes).toEqual(['7700001']);
    expect(TestBed.inject(PosCartService).getCurrentState().items.length).toBe(0);
    search.codeSettled();
    await enter('7700002');
    expect(codes).toEqual(['7700001', '7700002']);
  });

  it('con cuentas divididas y sin líneas, «Cobrar cuentas» y F9 abren las cuentas; sin división no cobran', async () => {
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    const f9 = () => host.document().handleShortcut(new KeyboardEvent('keydown', { key: 'F9' }));
    f9();
    expect([host.charged, host.accounts]).toEqual([0, 0]);
    host.split.set(true);
    await settle(fixture);
    (fixture.nativeElement.querySelector('[aria-label="Cobrar cuentas"]') as HTMLButtonElement).click();
    expect(host.accounts).toBe(1);
    f9();
    expect([host.charged, host.accounts]).toEqual([0, 2]);
    host.quotation.set(true);
    await settle(fixture);
    f9();
    expect(host.accounts).toBe(2);
  });

  it('plegar y desplegar los datos vuelve a pedir el vendedor de la mesa, con la misma exigencia del cobro', async () => {
    const useOrder = jasmine.createSpy('useOrder').and.resolveTo();
    TestBed.overrideProvider(PosSellerCodeService, {
      useValue: loose({
        enabled: () => true, asks: () => false, sellerName: () => null,
        orderSellerName: () => 'Luis', useOrder,
      }),
    });
    const fixture = await mount(SaleHost);
    const host = fixture.componentInstance;
    host.sellerOrder.set(55);
    if (!host.document().headerOpen()) host.document().toggleHeader();
    await settle(fixture);
    useOrder.calls.reset();
    host.document().toggleHeader();
    await settle(fixture);
    host.document().toggleHeader();
    await settle(fixture);
    expect(useOrder.calls.allArgs()).toEqual([[55, true]]);
  });

  describe('cambios seguidos en una orden guardada', () => {
    const SAVE_MS = 60;
    const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    type SavedLine = { product_id: number; quantity: number; final_unit_price: number };

    /** Servidor simulado: guarda la lista completa que recibe y la devuelve con ids nuevos. */
    async function openSavedOrder() {
      const catalog = [RICE, OIL, SUGAR].map((p) => ({ ...p, allow_pos_price_override: true }));
      let rows: SavedLine[] = [
        { product_id: 2, quantity: 1, final_unit_price: 11900 },
        { product_id: 1, quantity: 1, final_unit_price: 5000 },
      ];
      let nextId = 1;
      const order = () => ({
        id: 90, order_number: 'ORD90', state: 'draft', notes: '', order_promotions: [], coupon_uses: [],
        order_items: rows.map((row) => ({
          ...row,
          id: nextId++,
          unit_price: row.final_unit_price,
          total_price: row.final_unit_price * row.quantity,
          tax_amount_item: 0,
          products: catalog.find((p) => p.id === String(row.product_id)),
        })),
      });
      const reject = { next: false };
      const api = TestBed.inject(PosApiService) as unknown as Record<string, unknown>;
      const save = jasmine.createSpy('updateOrderItems').and.callFake((_id: number, items: SavedLine[]) =>
        timer(SAVE_MS).pipe(
          map(() => {
            if (reject.next) {
              reject.next = false;
              throw new Error('sin red');
            }
            rows = items;
            return { id: 90 };
          }),
        ),
      );
      api['updateOrderItems'] = save;
      api['getOrderById'] = () => timer(SAVE_MS).pipe(map(order));

      const fixture = await mount(SaleHost);
      const host = fixture.componentInstance;
      const cart = TestBed.inject(PosCartService);
      spyOn(host.document(), 'canOverridePrices').and.returnValue(true);
      document.body.appendChild(fixture.nativeElement);
      await firstValueFrom(cart.loadFromOrder(order()));
      await settle(fixture);
      const cell = (index: number) =>
        fixture.nativeElement.querySelectorAll('.line__price input')[index] as HTMLInputElement;
      const write = (index: number, text: string) => {
        cell(index).focus();
        typePrice(cell(index), text);
      };
      const finish = async () => {
        await later(SAVE_MS * 7);
        await settle(fixture);
      };
      const prices = () => rows.map((row) => row.final_unit_price);
      return { fixture, host, cart, cell, write, finish, prices, save, reject, rows: () => rows };
    }

    it('dos precios seguidos quedan los dos', async () => {
      const { fixture, cart, cell, write, finish, prices, save } = await openSavedOrder();
      write(0, '10000');
      write(1, '4000');
      cell(1).blur();
      await finish();
      expect(save).toHaveBeenCalledTimes(2);
      expect(prices()).toEqual([10000, 4000]);
      expect(cart.getCurrentState().items.map((item) => item.finalPrice)).toEqual([10000, 4000]);
      expect([cell(0).value, cell(1).value]).toEqual(['10.000', '4.000']);
      expect(cart.loading()).toBeFalse();
      fixture.nativeElement.remove();
    });

    it('lo que se está escribiendo no se pierde cuando llega la respuesta del anterior', async () => {
      const { fixture, cell, write, finish, prices } = await openSavedOrder();
      write(0, '9000');
      write(1, '3000');
      const writing = cell(1);
      await finish();
      expect(prices()).toEqual([9000, 5000]);
      expect(cell(1)).toBe(writing);
      expect(document.activeElement).toBe(writing);
      expect(writing.value).toBe('3.000');
      writing.blur();
      await finish();
      expect(prices()).toEqual([9000, 3000]);
      fixture.nativeElement.remove();
    });

    it('la cantidad y la nota cambiadas mientras se guarda un precio no se pierden', async () => {
      const { fixture, host, cart, cell, write, finish, rows } = await openSavedOrder();
      write(0, '7000');
      cell(0).blur();
      const rice = cart.getCurrentState().items[1].id;
      host.document().updateQuantity(rice, 3);
      cart.updateNotes('Entregar en la puerta').subscribe();
      await finish();
      const state = cart.getCurrentState();
      expect(state.items[0].finalPrice).toBe(7000);
      expect(state.items.find((item) => item.id === rice)?.quantity).toBe(3);
      expect(state.notes).toBe('Entregar en la puerta');
      // El siguiente guardado ya lleva esa cantidad.
      write(0, '6000');
      cell(0).blur();
      await finish();
      expect(rows().map((row) => [row.final_unit_price, row.quantity])).toEqual([[6000, 1], [5000, 3]]);
      expect(cart.getCurrentState().notes).toBe('Entregar en la puerta');
      fixture.nativeElement.remove();
    });

    it('agregar otro producto mientras se guarda un precio conserva el precio', async () => {
      const { fixture, cart, cell, write, finish, rows } = await openSavedOrder();
      write(0, '7000');
      cell(0).blur();
      cart.addToCart({ product: SUGAR, quantity: 1 } as never).subscribe();
      await finish();
      expect(rows().find((row) => row.product_id === 2)?.final_unit_price).toBe(7000);
      expect(rows().map((row) => row.product_id).sort()).toEqual([1, 2, 3]);
      fixture.nativeElement.remove();
    });

    it('F9 no cobra si uno de los precios en espera se rechazó, y el otro queda', async () => {
      const { fixture, host, cell, write, finish, prices, reject } = await openSavedOrder();
      reject.next = true;
      write(0, '10000');
      write(1, '4000');
      host.document().handleShortcut(new KeyboardEvent('keydown', { key: 'F9' }));
      await finish();
      expect(host.charged).toBe(0);
      expect(prices()).toEqual([11900, 4000]);
      expect([cell(0).value, cell(1).value]).toEqual(['11.900', '4.000']);
      host.document().handleShortcut(new KeyboardEvent('keydown', { key: 'F9' }));
      expect(host.charged).toBe(1);
      fixture.nativeElement.remove();
    });

    /** Un toque en tableta: sale de la celda y pulsa el botón sin nada en medio. */
    const tap = (fixture: ComponentFixture<unknown>, button: string, leave?: HTMLInputElement) => {
      leave?.blur();
      (fixture.nativeElement.querySelector(button) as HTMLButtonElement).click();
    };
    const SAVE = '[title="Guardar orden en espera"]';
    const CHARGE = '[aria-label^="Cobrar"]';

    it('«Guardar / Espera» en el mismo toque que saca de la celda lleva el precio nuevo', async () => {
      const { fixture, host, cart, cell, write, finish, prices } = await openSavedOrder();
      const saved: number[][] = [];
      host.onSave = () => {
        expect(cart.loading()).toBeFalse();
        saved.push(cart.getCurrentState().items.map((item) => item.finalPrice));
      };
      write(0, '7000');
      tap(fixture, SAVE, cell(0));
      tap(fixture, SAVE);
      expect(saved).toEqual([]);
      await finish();
      expect(saved).toEqual([[7000, 5000]]);
      expect(prices()).toEqual([7000, 5000]);
      fixture.nativeElement.remove();
    });

    it('si el toque no saca el cursor de la celda, el precio también se guarda antes', async () => {
      const { fixture, host, write, finish, prices } = await openSavedOrder();
      let saves = 0;
      host.onSave = () => (saves += 1);
      write(0, '7000');
      tap(fixture, SAVE);
      expect(saves).toBe(0);
      await finish();
      expect(saves).toBe(1);
      expect(prices()).toEqual([7000, 5000]);
      fixture.nativeElement.remove();
    });

    it('«Cobrar» y «Cobrar cuentas» esperan el precio', async () => {
      const { fixture, host, cell, write, finish, prices } = await openSavedOrder();
      write(0, '7000');
      tap(fixture, CHARGE, cell(0));
      expect(host.charged).toBe(0);
      await finish();
      expect(host.charged).toBe(1);

      host.split.set(true);
      await settle(fixture);
      write(0, '6000');
      tap(fixture, CHARGE, cell(0));
      expect(host.accounts).toBe(0);
      await finish();
      expect(host.accounts).toBe(1);
      expect(host.charged).toBe(1);
      expect(prices()).toEqual([6000, 5000]);
      fixture.nativeElement.remove();
    });

    it('si el precio se rechaza, ni «Guardar / Espera» ni «Cobrar» siguen', async () => {
      const { fixture, host, cell, write, finish, reject } = await openSavedOrder();
      let saves = 0;
      host.onSave = () => (saves += 1);
      for (const button of [SAVE, CHARGE]) {
        reject.next = true;
        write(0, '7000');
        tap(fixture, button, cell(0));
        await finish();
      }
      expect([saves, host.charged]).toEqual([0, 0]);
      expect(cell(0).value).toBe('11.900');
      fixture.nativeElement.remove();
    });

    it('«Crear Cotización» y «Crear Plan Separé» llevan el precio recién escrito sin salir de la celda', async () => {
      const { fixture, host, cart, write, finish } = await openSavedOrder();
      const seen: [string, number][] = [];
      host.onCreate = (kind) => seen.push([kind, cart.getCurrentState().items[0].finalPrice]);
      host.quotation.set(true);
      await settle(fixture);
      write(0, '7000');
      tap(fixture, '.checkout-btn');
      await finish();
      host.quotation.set(false);
      host.layawayMode.set(true);
      await settle(fixture);
      write(0, '6000');
      tap(fixture, '.checkout-btn');
      await finish();
      expect(seen).toEqual([['cotización', 7000], ['separé', 6000]]);
      fixture.nativeElement.remove();
    });

    it('en una cotización nueva el botón también lleva el precio recién escrito', async () => {
      const { fixture, host, cart, write } = await openSavedOrder();
      cart.cartState.set({ ...cart.getCurrentState(), linkedOrderId: null, linkedOrderNumber: null });
      const seen: number[] = [];
      host.onCreate = () => seen.push(cart.getCurrentState().items[0].finalPrice);
      host.quotation.set(true);
      await settle(fixture);
      write(0, '7000');
      tap(fixture, '.checkout-btn');
      await settle(fixture);
      expect(seen).toEqual([7000]);
      fixture.nativeElement.remove();
    });

    it('«Imprimir» lleva el precio recién escrito sin salir de la celda; si se rechaza, no imprime', async () => {
      const { fixture, cart, write, finish, reject } = await openSavedOrder();
      const printed: number[] = [];
      const printer = TestBed.inject(PosPreCuentaPrintService) as unknown as Record<string, unknown>;
      printer['printTicket'] = async (state: CartState) => void printed.push(state.items[0].finalPrice);
      const PRINT = 'button[aria-label="Imprimir ticket"]';
      write(0, '7000');
      tap(fixture, PRINT);
      expect(printed).toEqual([]);
      await finish();
      expect(printed).toEqual([7000]);

      reject.next = true;
      write(0, '6000');
      tap(fixture, PRINT);
      await finish();
      expect(printed).toEqual([7000]);

      // Venta nueva: no hay guardado que esperar.
      cart.cartState.set({ ...cart.getCurrentState(), linkedOrderId: null, linkedOrderNumber: null });
      await settle(fixture);
      write(0, '5500');
      tap(fixture, PRINT);
      await settle(fixture);
      expect(printed).toEqual([7000, 5500]);
      fixture.nativeElement.remove();
    });

    it('el cliente elegido y sin guardar no se pierde al cambiar un precio', async () => {
      const { fixture, cart, cell, write, finish } = await openSavedOrder();
      write(0, '8000');
      cell(0).blur();
      await finish();
      expect(cart.getCurrentState().hasUnsavedChanges).toBeFalsy();
      cart.setCustomer({ id: 4, first_name: 'Eva', last_name: 'Gil' } as never).subscribe();
      write(0, '7000');
      cell(0).blur();
      await finish();
      const state = cart.getCurrentState();
      expect(state.items[0].finalPrice).toBe(7000);
      expect(state.customer?.id).toBe(4);
      // «Imprimir ticket» no imprime la orden guardada, que aún no tiene ese cliente.
      expect(state.hasUnsavedChanges).toBeTrue();
      fixture.nativeElement.remove();
    });

    it('un precio escrito mientras se guarda la orden espera su turno', async () => {
      const { fixture, cart, cell, write, finish, prices, save } = await openSavedOrder();
      let sent = false;
      cart.saveOrder(() => timer(SAVE_MS).pipe(map(() => (sent = true)))).subscribe();
      expect(cart.loading()).toBeTrue();
      write(0, '7000');
      cell(0).blur();
      expect(save).not.toHaveBeenCalled();
      await finish();
      expect(sent).toBeTrue();
      expect(prices()).toEqual([7000, 5000]);
      expect(cart.loading()).toBeFalse();
      fixture.nativeElement.remove();
    });

    it('vaciar mientras se guarda un precio no vuelve a traer la orden', async () => {
      const { fixture, cart, cell, write, finish } = await openSavedOrder();
      write(0, '7000');
      cell(0).blur();
      cart.clearCart().subscribe();
      await finish();
      expect(cart.getCurrentState().items).toEqual([]);
      expect(cart.getCurrentState().linkedOrderId).toBeNull();
      fixture.nativeElement.remove();
    });
  });
});
