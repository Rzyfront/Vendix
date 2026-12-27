import { signal, type EnvironmentProviders, type Provider, type WritableSignal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { defer, of, Subject, throwError } from 'rxjs';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';

import { PosCartComponent } from './pos-cart.component';
import { PosCartService } from '../services/pos-cart.service';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { PosScaleService } from '../services/pos-scale.service';
import { PosPreCuentaPrintService } from '../services/pos-pre-cuenta-print.service';
import { PosApiService } from '../services/pos-api.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { TaxesService } from '../../products/services/taxes.service';
import { PriceTierCacheService } from '../../price-tiers';
import { PosSaleUnitService } from '../services/pos-sale-unit.service';
import { PosProductService } from '../services/pos-product.service';
import { PosStationBookingService } from '../services/pos-station-booking.service';
import { PriceResolverService } from '../../../../../shared/services/pricing';
import { WithholdingTaxService } from '../../withholding-tax/services/withholding-tax.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import type { CartItem, CartState } from '../models/cart.model';
import { BookingSchedulerModalComponent } from '../../../../../shared/components/booking-scheduler-modal/booking-scheduler-modal.component';

/**
 * QUI-1080 ronda 4 (decisión 29A) — la línea de caja/docena del carrito tiene
 * el +/- que suma una docena entera Y, al lado, el botón que reedita la
 * cantidad o cambia de unidad (docena → und). Monta el template real.
 */

/** Servicio de mentira: lo no declarado responde un observable vacío. */
function loose<T extends object>(base: Record<string, unknown>): T {
  return new Proxy(base, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === 'then' || typeof key === 'symbol') return undefined;
      return () => of(null);
    },
  }) as unknown as T;
}

function docenaLine(
  quantity: number,
  legacy = false,
  stock?: number,
): CartItem {
  return {
    id: 'line-huevos',
    itemType: 'product',
    product: {
      id: 7,
      name: 'Huevos AA',
      price: 600,
      final_price: 600,
      stock: stock ?? 500,
      track_inventory: stock != null,
    } as unknown as CartItem['product'],
    quantity,
    unitPrice: 600,
    finalPrice: 600,
    totalPrice: 600 * quantity,
    taxAmount: 0,
    addedAt: new Date(),
    sale_unit_code: 'docena',
    stock_units_per_sale_unit: 12,
    ...(legacy ? {} : { sale_unit_dimension: 'count' }),
  } as unknown as CartItem;
}

/** Providers of the real cart template; the cart service is the double of each describe. */
function cartProviders(
  cartService: unknown,
  scale: { showManualWeightModal?: jasmine.Spy } = {},
): Array<Provider | EnvironmentProviders> {
  return [
    provideHttpClient(),
    provideHttpClientTesting(),
    provideRouter([]),
    { provide: PosCartService, useValue: cartService },
    {
      provide: PosCashRegisterService,
      useValue: loose({ activeSession: signal(null) }),
    },
    { provide: ToastService, useValue: loose({}) },
    { provide: DialogService, useValue: loose({}) },
    {
      provide: CurrencyFormatService,
      useValue: loose({
        format: (v: number) => `$${v}`,
        formatCurrency: (v: number) => `$${v}`,
      }),
    },
    {
      provide: PosScaleService,
      useValue: loose({
        isConnected: () => false,
        showManualWeightModal: scale.showManualWeightModal,
      }),
    },
    { provide: PosPreCuentaPrintService, useValue: loose({}) },
    {
      provide: PosApiService,
      useValue: loose({ getActivePromotions: () => of([]) }),
    },
    {
      provide: AuthFacade,
      useValue: loose({
        userPermissions: signal<string[]>([]),
        userRoles: signal<string[]>([]),
      }),
    },
    {
      provide: TaxesService,
      useValue: loose({ getTaxCategories: () => of([]) }),
    },
    { provide: PriceTierCacheService, useValue: loose({}) },
    {
      provide: PosSaleUnitService,
      useValue: loose({
        explain: () => null,
        configFor: () => null,
        weighModalUnits: () =>
          Promise.resolve([
            { code: 'und', factorToBase: 1, isPrincipal: true },
            { code: 'docena', factorToBase: 12, isPrincipal: false },
          ]),
      }),
    },
  ];
}

describe('PosCartComponent · línea de caja/docena (QUI-1080 r4, 29A)', () => {
  let fixture: ComponentFixture<PosCartComponent>;
  let cartState: ReturnType<typeof signal<CartState>>;
  let updateCartItem: jasmine.Spy;
  let showManualWeightModal: jasmine.Spy;
  let oversellDetail: string | null;

  beforeEach(() => (oversellDetail = null));

  const summary = {
    subtotal: 0,
    taxAmount: 0,
    discountAmount: 0,
    total: 0,
    itemCount: 1,
    totalItems: 24,
  };

  async function mount(
    quantity: number,
    legacy = false,
    stock?: number,
  ): Promise<void> {
    cartState = signal<CartState>({
      items: [docenaLine(quantity, legacy, stock)],
      customer: null,
      notes: '',
      internalNotes: '',
      appliedDiscounts: [],
      pendingBookings: [],
      summary,
    } as unknown as CartState);
    updateCartItem = jasmine
      .createSpy('updateCartItem')
      .and.callFake(({ itemId, quantity: q }) => {
        const state = cartState();
        cartState.set({
          ...state,
          items: state.items.map((i) =>
            i.id === itemId ? { ...i, quantity: q } : i,
          ),
        });
        return of(cartState());
      });
    showManualWeightModal = jasmine
      .createSpy('showManualWeightModal')
      .and.resolveTo({ stockQuantity: 6, unitCode: 'und' });

    TestBed.configureTestingModule({
      imports: [PosCartComponent],
      providers: cartProviders(
        loose({
          cartState,
          cartSummary: signal(summary),
          isEmpty: of(false),
          updateCartItem,
          getPromotionTierProgress: () => [],
          setActivePromotions: () => undefined,
          getCurrentState: () => cartState(),
          allowNegativeStock: () => false,
          getOversellWarningForItem: () => null,
          getOversellDetailForItem: () => oversellDetail,
        }),
        { showManualWeightModal },
      ),
    });
    fixture = TestBed.createComponent(PosCartComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const stepperInput = (): HTMLInputElement =>
    el().querySelector('app-quantity-control input') as HTMLInputElement;
  const plus = (): HTMLButtonElement =>
    el().querySelector(
      'app-quantity-control button[aria-label="Aumentar cantidad"]',
    ) as HTMLButtonElement;
  const editButton = (): HTMLButtonElement | null =>
    el().querySelector('[data-testid="cart-sale-unit-edit"]');
  const label = (): string =>
    el()
      .querySelector('[data-testid="cart-sale-unit-quantity"]')
      ?.textContent?.trim() ?? '';

  it('QUI-1355: la línea en sobreventa solo muestra la etiqueta y tocarla no cambia la cantidad', async () => {
    oversellDetail = 'Pides 24 y hay 0 disponibles. Actualiza el inventario.';
    await mount(24);
    const badge = el().querySelector('[data-testid="cart-oversell-badge"]') as HTMLButtonElement;
    expect(badge.textContent?.trim()).toBe('Sobreventa');
    expect(el().textContent).not.toContain('Actualiza el inventario');
    badge.click();
    await fixture.whenStable();
    expect(updateCartItem).not.toHaveBeenCalled();
    expect(showManualWeightModal).not.toHaveBeenCalled();
  });

  it('QUI-1355: en 390 px la etiqueta va a la derecha de «Base» y no agrega una fila', async () => {
    oversellDetail = 'Pides 24 y hay 0 disponibles. Actualiza el inventario.';
    await mount(24);
    el().style.cssText = 'display:block;width:390px';
    cartState.set({
      ...cartState(),
      items: cartState().items.map((i) => ({ ...i, unitPrice: 123456789012345, notes: 'Sin hielo, por favor' })),
    });
    await fixture.whenStable();

    const base = el().querySelector('[data-testid="cart-base-price"]') as HTMLElement;
    const badge = el().querySelector('[data-testid="cart-oversell-badge"]') as HTMLElement;
    const b = base.getBoundingClientRect();
    const t = badge.getBoundingClientRect();
    expect(t.left).toBeGreaterThanOrEqual(b.right);
    expect(Math.abs((t.top + t.bottom) / 2 - (b.top + b.bottom) / 2)).toBeLessThan(4);
    expect(badge.scrollWidth).toBeLessThanOrEqual(badge.clientWidth);
    expect(base.scrollWidth).toBeGreaterThan(base.clientWidth);
    expect(t.right).toBeLessThanOrEqual(el().getBoundingClientRect().right);
  });

  it('2 docenas: el +/- marca 2, dice «2 docena» y el botón de reeditar está al lado', async () => {
    await mount(24);
    expect(stepperInput().value).toBe('2');
    expect(label()).toBe('2 docena');
    expect(plus()).not.toBeNull();
    expect(editButton()).not.toBeNull();
    expect(editButton()!.getAttribute('aria-label')).toBe(
      'Cambiar cantidad o unidad',
    );
  });

  it('el + suma una docena entera: 24 → 36 piezas', async () => {
    await mount(24);
    plus().click();
    expect(updateCartItem).toHaveBeenCalledWith(
      jasmine.objectContaining({ itemId: 'line-huevos', quantity: 36 }),
    );
  });

  it('el botón abre la reedición y cambia la línea a «und» (6 huevos sueltos)', async () => {
    await mount(24);
    editButton()!.click();
    await fixture.whenStable();
    expect(showManualWeightModal).toHaveBeenCalledWith(
      jasmine.objectContaining({ initialAmount: '2', initialUnitCode: 'docena' }),
    );
    expect(updateCartItem).toHaveBeenCalledWith(
      jasmine.objectContaining({
        itemId: 'line-huevos',
        quantity: 6,
        sale_unit_code: 'und',
        stock_units_per_sale_unit: 1,
      }),
    );
  });

  it('30 piezas (no es múltiplo de 12): el stepper va en piezas, sin decimales, y el + da 31', async () => {
    await mount(30);
    expect(stepperInput().value).toBe('30');
    expect(stepperInput().value).not.toContain('.');
    expect(label()).toBe('2,5 docena');
    expect(editButton()).not.toBeNull();
    plus().click();
    expect(updateCartItem).toHaveBeenCalledWith(
      jasmine.objectContaining({ itemId: 'line-huevos', quantity: 31 }),
    );
  });

  it('carrito viejo de localStorage sin dimensión: la docena sigue con +/- y botón', async () => {
    await mount(24, true);
    expect(stepperInput().value).toBe('2');
    expect(label()).toBe('2 docena');
    expect(editButton()).not.toBeNull();
  });

  // QUI-1148 — con menos piezas que una docena el tope no puede quedar en 0.
  it('QUI-1148: con 8 piezas en stock el tope de la docena es 1, no 0, y salir del campo no borra la línea', async () => {
    await mount(12, false, 8);
    const cmp = fixture.componentInstance;
    const line = cartState().items[0];
    expect(cmp.getSaleUnitMax(line)).toBe(1);
    expect(stepperInput().value).toBe('1');
    expect(plus().disabled).toBeTrue();
    stepperInput().dispatchEvent(new Event('blur'));
    await fixture.whenStable();
    expect(updateCartItem).not.toHaveBeenCalled();
  });

  it('QUI-1148: con 24 piezas en stock el tope de la docena es 2', async () => {
    await mount(12, false, 24);
    expect(fixture.componentInstance.getSaleUnitMax(cartState().items[0])).toBe(2);
  });

  it('QUI-1148: la reedición le pasa al modal las piezas disponibles', async () => {
    await mount(12, false, 8);
    editButton()!.click();
    await fixture.whenStable();
    expect(showManualWeightModal).toHaveBeenCalledWith(
      jasmine.objectContaining({ availableStock: 8 }),
    );
  });

  it('QUI-1148: sin inventario controlado no hay tope de piezas para el modal', async () => {
    await mount(24);
    editButton()!.click();
    await fixture.whenStable();
    expect(showManualWeightModal).toHaveBeenCalledWith(
      jasmine.objectContaining({ availableStock: null }),
    );
  });
});

/**
 * QUI-1164 — a per-person package shows its people as the line quantity and the
 * + / − change the adults (the cart service re-quotes). Packages per group, saved
 * bookings and normal products keep their quantity as before.
 */
describe('PosCartComponent · personas del paquete por persona (QUI-1164)', () => {
  let fixture: ComponentFixture<PosCartComponent>;
  let cartState: WritableSignal<CartState>;
  let updateCartItem: jasmine.Spy;
  let updatePlanLinePax: jasmine.Spy;
  let scheduleServiceLine: jasmine.Spy;

  const summary = {
    subtotal: 0,
    taxAmount: 0,
    discountAmount: 0,
    total: 0,
    itemCount: 1,
    totalItems: 1,
  };

  function tourLine(booking: Record<string, unknown>): CartItem {
    return {
      id: 'line-tour',
      itemType: 'product',
      product: {
        id: 972,
        name: 'Tour Isla (4 personas × $850000)',
        price: 850000,
        final_price: 850000,
        product_type: 'service',
        service_pricing_type: 'package',
        requires_booking: true,
        track_inventory: false,
      } as unknown as CartItem['product'],
      quantity: 1,
      unitPrice: 3400000,
      finalPrice: 3400000,
      totalPrice: 3400000,
      taxAmount: 0,
      addedAt: new Date(),
      booking: {
        date: '2026-12-10',
        start_time: '08:00',
        end_time: '12:00',
        pax_adults: 3,
        pax_children: 1,
        plan_price_mode: 'per_person',
        quoted_price: 3400000,
        quoted_unit_price: 850000,
        quoted_total_pax: 4,
        ...booking,
      },
    } as unknown as CartItem;
  }

  function productLine(quantity: number): CartItem {
    return {
      id: 'line-cafe',
      itemType: 'product',
      product: {
        id: 8,
        name: 'Café',
        price: 5000,
        final_price: 5000,
        track_inventory: false,
      } as unknown as CartItem['product'],
      quantity,
      unitPrice: 5000,
      finalPrice: 5000,
      totalPrice: 5000 * quantity,
      taxAmount: 0,
      addedAt: new Date(),
    } as unknown as CartItem;
  }

  /**
   * QUI-1164 r1 (P2-2) — a per-person package without «Requiere reserva previa»:
   * no schedule, one unit = one person at the price of one person.
   */
  function unscheduledPackageLine(quantity: number, priceMode: 'per_person' | 'per_group'): CartItem {
    return {
      id: 'line-paquete',
      itemType: 'product',
      product: {
        id: 973,
        name: 'Tour Ciudad',
        price: 120000,
        final_price: 120000,
        product_type: 'service',
        service_pricing_type: 'package',
        requires_booking: false,
        plan_price_mode: priceMode,
        track_inventory: false,
      } as unknown as CartItem['product'],
      quantity,
      unitPrice: 120000,
      finalPrice: 120000,
      totalPrice: 120000 * quantity,
      taxAmount: 0,
      addedAt: new Date(),
    } as unknown as CartItem;
  }

  async function mount(item: CartItem): Promise<void> {
    cartState = signal<CartState>({
      items: [item],
      customer: null,
      notes: '',
      internalNotes: '',
      appliedDiscounts: [],
      pendingBookings: [],
      linkedOrderId: null,
      summary,
    } as unknown as CartState);
    updateCartItem = jasmine.createSpy('updateCartItem').and.returnValue(of(cartState()));
    updatePlanLinePax = jasmine.createSpy('updatePlanLinePax').and.returnValue(of(cartState()));
    scheduleServiceLine = jasmine
      .createSpy('scheduleServiceLine')
      .and.returnValue(of({ bookingId: 0 }));
    TestBed.configureTestingModule({
      imports: [PosCartComponent],
      providers: cartProviders(
        loose({
          cartState,
          cartSummary: signal(summary),
          isEmpty: of(false),
          updateCartItem,
          updatePlanLinePax,
          scheduleServiceLine,
          planPaxPending: signal<ReadonlyMap<string, number>>(new Map()),
          getPromotionTierProgress: () => [],
          setActivePromotions: () => undefined,
          getCurrentState: () => cartState(),
        }),
      ),
    });
    fixture = TestBed.createComponent(PosCartComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;
  const stepperInput = (): HTMLInputElement | null =>
    el().querySelector('app-quantity-control input');
  const button = (label: string): HTMLButtonElement =>
    el().querySelector(`app-quantity-control button[aria-label="${label}"]`) as HTMLButtonElement;
  const paxText = (): string =>
    el().querySelector('[data-testid="cart-plan-pax"]')?.textContent?.trim() ?? '';
  const bookedChip = (): string =>
    el().querySelector('[data-testid="cart-booked-quantity"]')?.textContent?.trim() ?? '';
  const packagePaxText = (): string =>
    el().querySelector('[data-testid="cart-package-pax"]')?.textContent?.trim() ?? '';
  const rescheduleButton = (): HTMLButtonElement | undefined =>
    Array.from(el().querySelectorAll('button')).find(
      (candidate) => candidate.textContent?.trim() === 'Re-agendar',
    );

  it('3 adultos + 1 niño: la cantidad visible es 4 y dice «4 personas»', async () => {
    await mount(tourLine({}));
    expect(stepperInput()?.value).toBe('4');
    expect(paxText()).toBe('4 personas');
    expect(bookedChip()).toBe('');
  });

  it('+ pide 5 personas y − pide 3 al carrito (que cambia los adultos)', async () => {
    await mount(tourLine({}));
    button('Aumentar cantidad').click();
    expect(updatePlanLinePax).toHaveBeenCalledWith('line-tour', 5);
    expect(updateCartItem).not.toHaveBeenCalled();
  });

  it('− pide 3 personas', async () => {
    await mount(tourLine({}));
    button('Disminuir cantidad').click();
    expect(updatePlanLinePax).toHaveBeenCalledWith('line-tour', 3);
  });

  it('− no baja de 1 adulto: con 1 adulto + 1 niño se queda en 2', async () => {
    await mount(tourLine({ pax_adults: 1, pax_children: 1, quoted_total_pax: 2 }));
    button('Disminuir cantidad').click();
    expect(updatePlanLinePax).not.toHaveBeenCalledWith('line-tour', 1);
  });

  it('reserva ya guardada: muestra las personas sin + / −', async () => {
    await mount(tourLine({ booking_id: 55 }));
    expect(stepperInput()).toBeNull();
    expect(paxText()).toBe('4 personas');
  });

  it('no regresión: paquete por grupo sigue con «Cant. 1» y sin + / −', async () => {
    await mount(tourLine({ plan_price_mode: 'per_group', quoted_unit_price: 3400000 }));
    expect(stepperInput()).toBeNull();
    expect(bookedChip()).toBe('Cant. 1');
    expect(paxText()).toBe('');
  });

  it('no regresión: un producto normal sigue con su cantidad y su + suma una unidad', async () => {
    await mount(productLine(2));
    expect(stepperInput()?.value).toBe('2');
    button('Aumentar cantidad').click();
    expect(updateCartItem).toHaveBeenCalledWith({ itemId: 'line-cafe', quantity: 3 });
    expect(updatePlanLinePax).not.toHaveBeenCalled();
    expect(packagePaxText()).toBe('');
  });

  it('P1-1: + y luego «Re-agendar»: la agenda abre con los adultos actuales y guarda adultos + niños', async () => {
    await mount(tourLine({}));
    // The scheduler keeps its own copy of the schedule since the line was scheduled (3 + 1).
    fixture.componentInstance.cartBookingsByItemId.set(
      new Map([['line-tour', { ...tourLine({}).booking, provider_name: 'Guía Ana' }]]),
    );
    // The cart service turns + into one more adult on the line (4 + 1), as it does for real.
    updatePlanLinePax.and.callFake((itemId: string, totalPax: number) => {
      cartState.update((state) => ({
        ...state,
        items: state.items.map((line) =>
          line.id === itemId && line.booking
            ? {
                ...line,
                booking: {
                  ...line.booking,
                  pax_adults: totalPax - Number(line.booking.pax_children ?? 0),
                },
              }
            : line,
        ),
      }));
      return of(cartState());
    });

    button('Aumentar cantidad').click();
    fixture.detectChanges();
    expect(updatePlanLinePax).toHaveBeenCalledWith('line-tour', 5);
    expect(paxText()).toBe('5 personas');

    rescheduleButton()!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(fixture.componentInstance.schedulerExisting()).toEqual(
      jasmine.objectContaining({ pax_adults: 4, pax_children: 1, provider_name: 'Guía Ana' }),
    );
    const scheduler = fixture.debugElement.query(By.directive(BookingSchedulerModalComponent))
      .componentInstance as BookingSchedulerModalComponent;
    expect(scheduler.paxAdults()).toBe(4);
    expect(scheduler.paxChildren()).toBe(1);

    // The cashier adds a child in the agenda and confirms: the line keeps 4 adults + 2 children.
    scheduler.paxChildren.set(2);
    scheduler.onFinalConfirm();
    expect(scheduleServiceLine).toHaveBeenCalledWith(
      jasmine.objectContaining({
        replacesItemId: 'line-tour',
        block: jasmine.objectContaining({ pax_adults: 4, pax_children: 2 }),
      }),
    );
  });

  it('P2-2: paquete por persona sin «Requiere reserva previa»: dice «3 personas» y el + suma una persona', async () => {
    await mount(unscheduledPackageLine(3, 'per_person'));
    expect(stepperInput()?.value).toBe('3');
    expect(packagePaxText()).toBe('3 personas');
    button('Aumentar cantidad').click();
    expect(updateCartItem).toHaveBeenCalledWith({ itemId: 'line-paquete', quantity: 4 });
    expect(updatePlanLinePax).not.toHaveBeenCalled();
  });

  it('P2-2 no regresión: paquete por paquete sin agenda sigue sumando unidades, sin «personas»', async () => {
    await mount(unscheduledPackageLine(2, 'per_group'));
    expect(stepperInput()?.value).toBe('2');
    expect(packagePaxText()).toBe('');
    expect(paxText()).toBe('');
    button('Aumentar cantidad').click();
    expect(updateCartItem).toHaveBeenCalledWith({ itemId: 'line-paquete', quantity: 3 });
    expect(updatePlanLinePax).not.toHaveBeenCalled();
  });
});

describe('PosCartComponent · editar precio (QUI-1158 pulido)', () => {
  let component: PosCartComponent;
  let prompt: jasmine.Spy;
  let toastError: jasmine.Spy;
  let toastSuccess: jasmine.Spy;
  let updateCartItemPrice: jasmine.Spy;
  let planPriceEditHints: jasmine.Spy;

  const tourLine = {
    id: 'line-tour',
    itemType: 'product',
    product: {
      id: 972,
      name: 'Tour Isla (4 personas × $850000)',
      allow_pos_price_override: true,
      track_inventory: false,
    },
    quantity: 1,
    unitPrice: 3400000,
    finalPrice: 3400000,
    totalPrice: 3400000,
    taxAmount: 0,
    addedAt: new Date(),
  } as unknown as CartItem;

  function setup(): void {
    const summary = { subtotal: 0, taxAmount: 0, discountAmount: 0, total: 0, itemCount: 1, totalItems: 1 };
    const cartState = signal<CartState>({ items: [tourLine], summary } as unknown as CartState);
    updateCartItemPrice = jasmine.createSpy('updateCartItemPrice').and.returnValue(of(cartState()));
    planPriceEditHints = jasmine.createSpy('planPriceEditHints').and.returnValue({
      label: 'Precio total del grupo (4 personas)',
      helperFor: () => 'Quedan 4 personas × $750000 por persona.',
    });
    prompt = jasmine.createSpy('prompt').and.returnValues(
      Promise.resolve('3000000'),
      Promise.resolve('precio negociado'),
    );
    toastError = jasmine.createSpy('error');
    toastSuccess = jasmine.createSpy('success');
    TestBed.configureTestingModule({
      imports: [PosCartComponent],
      providers: [
        ...cartProviders(
          loose({
            cartState,
            cartSummary: signal(summary),
            isEmpty: of(false),
            updateCartItemPrice,
            planPriceEditHints,
            planPaxPending: signal<ReadonlyMap<string, number>>(new Map()),
            getPromotionTierProgress: () => [],
            setActivePromotions: () => undefined,
            getCurrentState: () => cartState(),
          }),
        ),
        { provide: ToastService, useValue: loose({ error: toastError, success: toastSuccess }) },
        { provide: DialogService, useValue: loose({ prompt }) },
        {
          provide: AuthFacade,
          useValue: loose({
            userPermissions: signal<string[]>(['store:pos:price_override']),
            userRoles: signal<string[]>([]),
          }),
        },
      ],
    });
    TestBed.overrideComponent(PosCartComponent, { set: { template: '' } });
    component = TestBed.createComponent(PosCartComponent).componentInstance;
  }

  it('paquete por persona: el diálogo pide el total del grupo y anticipa el precio por persona', async () => {
    setup();
    await component.editItemPrice(tourLine);
    expect(planPriceEditHints).toHaveBeenCalledWith(tourLine);
    const data = prompt.calls.first().args[0];
    expect(data.label).toBe('Precio total del grupo (4 personas)');
    expect(data.helperFor('3000000')).toBe('Quedan 4 personas × $750000 por persona.');
    expect(updateCartItemPrice).toHaveBeenCalledWith({
      itemId: 'line-tour',
      finalPrice: 3000000,
      reason: 'precio negociado',
    });
    expect(toastSuccess).toHaveBeenCalledWith('Precio actualizado');
  });

  it('no regresión: un servicio simple conserva el diálogo de siempre («Precio final», sin pistas)', async () => {
    setup();
    planPriceEditHints.and.returnValue(null);
    await component.editItemPrice(tourLine);
    const data = prompt.calls.first().args[0];
    expect(data.placeholder).toBe('Precio final');
    expect(data.label).toBeUndefined();
    expect(data.helperFor).toBeUndefined();
  });

  it('el servidor rechaza la edición: el cajero lee el motivo en español, no «Http failure response…»', async () => {
    setup();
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
    expect(toastError).toHaveBeenCalledTimes(1);
    const message = toastError.calls.first().args[0] as string;
    expect(message).toBe('No tienes permiso para realizar esta operación en POS.');
    expect(message).not.toContain('Http failure response');
  });
});

describe('PosCartComponent · Imprimir ticket (QUI-1324)', () => {
  let fixture: ComponentFixture<PosCartComponent>;
  let printTicket: jasmine.Spy;
  let toast: { warning: jasmine.Spy; error: jasmine.Spy };
  let cartState: WritableSignal<CartState>;

  beforeEach(async () => {
    const summary = { subtotal: 7200, taxAmount: 0, discountAmount: 0, total: 7200, itemCount: 1, totalItems: 12 };
    cartState = signal<CartState>({
      items: [docenaLine(12)],
      customer: null,
      notes: '',
      internalNotes: '',
      appliedDiscounts: [],
      pendingBookings: [],
      summary,
      linkedOrderId: null,
    } as unknown as CartState);
    printTicket = jasmine.createSpy('printTicket').and.resolveTo();
    toast = { warning: jasmine.createSpy('warning'), error: jasmine.createSpy('error') };
    TestBed.configureTestingModule({
      imports: [PosCartComponent],
      providers: cartProviders(
        loose({
          cartState,
          cartSummary: signal(summary),
          isEmpty: of(false),
          getPromotionTierProgress: () => [],
          setActivePromotions: () => undefined,
          getCurrentState: () => cartState(),
          allowNegativeStock: () => false,
          getOversellWarningForItem: () => null,
          getOversellDetailForItem: () => null,
        }),
      ),
    });
    TestBed.overrideProvider(PosPreCuentaPrintService, { useValue: { printTicket } });
    TestBed.overrideProvider(ToastService, { useValue: loose(toast) });
    fixture = TestBed.createComponent(PosCartComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  const button = (): HTMLButtonElement | null =>
    (fixture.nativeElement as HTMLElement).querySelector('button[aria-label="Imprimir ticket"]');

  it('el botón se llama «Imprimir ticket» (title y aria-label), ya no «pre-cuenta»', () => {
    expect(button()).not.toBeNull();
    expect(button()!.getAttribute('title')).toBe('Imprimir ticket');
    expect((fixture.nativeElement as HTMLElement).querySelector('button[aria-label="Imprimir pre-cuenta"]')).toBeNull();
  });

  it('al pulsarlo imprime el ticket del carrito actual', async () => {
    button()!.click();
    await fixture.whenStable();

    expect(printTicket).toHaveBeenCalledOnceWith(cartState());
    expect(fixture.componentInstance.ticketPrinting()).toBeFalse();
  });

  it('si la impresión falla avisa y libera el botón', async () => {
    printTicket.and.rejectWith(new Error('sin impresora'));

    await fixture.componentInstance.printTicket();

    expect(toast.error).toHaveBeenCalledOnceWith('No se pudo imprimir el ticket');
    expect(fixture.componentInstance.ticketPrinting()).toBeFalse();
  });
});

/** V10 — con el servicio real: la promoción se recalcula al cambiar la línea, no solo su cantidad. */
describe('PosCartComponent · promociones al cambiar lista de precios o precio', () => {
  let service: PosCartService;
  const tier = { id: 501, name: 'Mayorista', discount_percentage: 0 } as any;
  const samePrice = [
    { variant_id: null, price_tier_id: 501, override_price: 5000, override_units_per_package: null },
  ] as any;
  const soap: any = {
    id: 'a', itemType: 'product', quantity: 3, unitPrice: 10000, finalPrice: 11900, totalPrice: 35700, taxAmount: 5700,
    product: {
      id: '1', name: 'Jabón', price: 10000, category_ids: [1],
      tax_assignments: [{ tax_categories: { tax_rates: [{ rate: '0.19' }] } }],
    },
  };
  const cookie: any = {
    id: 'b', itemType: 'product', quantity: 1, unitPrice: 5000, finalPrice: 5000, totalPrice: 5000, taxAmount: 0,
    product: {
      id: '2', name: 'Galleta', price: 5000, final_price: 5000, category_ids: [2], tax_assignments: [],
      has_multiple_price_tiers: true, enabled_price_tier_ids: [501], track_inventory: false,
    },
  };
  const promo = {
    id: 5, name: 'Galleta', priority: 0, is_auto_apply: true, state: 'active', rule_type: 'flat',
    type: 'fixed_amount', value: 1000, scope: 'product', promotion_products: [{ product_id: 2 }],
  };
  const summary = () => service.getCurrentState().summary;

  const getExhaustedPromotions = jasmine.createSpy('getExhaustedPromotions');
  const validateCoupon = jasmine.createSpy('validateCoupon');
  const warning = jasmine.createSpy('warning');

  function setup(activePromo: unknown): void {
    localStorage.removeItem('vendix_pos_cart_1');
    TestBed.configureTestingModule({
      imports: [PosCartComponent],
      providers: [
        ...cartProviders(null),
        PosCartService,
        PriceResolverService,
        { provide: ToastService, useValue: loose({ warning }) },
        { provide: PosApiService, useValue: loose({ getActivePromotions: () => of([activePromo]), getExhaustedPromotions, validateCoupon }) },
        { provide: PosProductService, useValue: loose({}) },
        { provide: PosStationBookingService, useValue: loose({}) },
        {
          provide: PosSaleUnitService,
          useValue: loose({
            configFor: () => ({ priceUnitQuantity: 1, unitsPerCapture: 1, captureUnit: null }),
          }),
        },
        {
          provide: WithholdingTaxService,
          useValue: loose({ previewWithholding: () => of({ lines: [], total_withholding: 0 }) }),
        },
        {
          provide: AuthFacade,
          useValue: loose({
            userStore: () => ({ id: 1 }),
            userPermissions: signal<string[]>([]),
            userRoles: signal<string[]>([]),
          }),
        },
        {
          provide: StoreSettingsFacade,
          useValue: loose({ settings: () => ({ promotions: { exclude_tier_priced_lines: true } }) }),
        },
      ],
    });
    TestBed.overrideComponent(PosCartComponent, { set: { template: '' } });
    service = TestBed.inject(PosCartService);
    jasmine.clock().install();
    TestBed.createComponent(PosCartComponent);
    jasmine.clock().tick(1); // carga de promociones (`timer(0)`)
    TestBed.tick();
    service.cartState.set({ ...service.getCurrentState(), items: [soap, cookie], appliedDiscounts: [] });
    TestBed.tick();
  }

  afterEach(() => {
    jasmine.clock().uninstall();
    localStorage.removeItem('vendix_pos_cart_1');
  });

  it('la lista puesta después de agregar quita la promoción excluida, y al quitarla vuelve', () => {
    setup(promo);
    expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 1000, taxAmount: 5700, total: 39700 }));

    service.applyTierToCartItem('b', tier, samePrice).subscribe();
    TestBed.tick();
    expect(service.getCurrentState().items[1].applied_price_tier_id).toBe(501);
    expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 0, taxAmount: 5700, total: 40700 }));

    service.applyTierToCartItem('b', null).subscribe();
    TestBed.tick();
    expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 1000, taxAmount: 5700, total: 39700 }));
  });

  it('QUI-1404: al elegir un cliente que ya agotó la promoción, sale; al quitarlo, vuelve', () => {
    getExhaustedPromotions.and.callFake((id: number) => of({ data: id === 99 ? [5] : [] }));
    setup({ ...promo, per_customer_limit: 1 });
    expect(summary().total).toBe(39700);

    service.setCustomer({ id: 99, first_name: 'Ana' } as any).subscribe();
    TestBed.tick();
    expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 0, total: 40700 }));

    service.setCustomer({ id: 8, first_name: 'Luis' } as any).subscribe();
    TestBed.tick();
    expect(summary().total).toBe(39700);

    service.setCustomer({ id: 99, first_name: 'Ana' } as any).subscribe();
    TestBed.tick();
    service.setCustomer(null).subscribe();
    TestBed.tick();
    expect(summary().total).toBe(39700);
  });

  describe('QUI-1404: cupón del 10 % puesto antes de elegir al cliente que agotó la promoción', () => {
    const tenPercent = (_code: string, base: number) =>
      of({ data: {
        valid: true, kind: 'coupon', coupon_id: 9, coupon_code: 'DIEZ',
        discount_type: 'PERCENTAGE', discount_value: 10, discount_amount: Math.round(base * 10) / 100,
      } });
    const chooseAna = () => {
      service.setCustomer({ id: 99, first_name: 'Ana' } as any).subscribe();
      settle();
    };
    /** Deja pasar la espera entre cambios seguidos. */
    const settle = () => {
      TestBed.tick();
      TestBed.tick();
      jasmine.clock().tick(300);
      TestBed.tick();
    };

    beforeEach(() => {
      validateCoupon.calls.reset();
      warning.calls.reset();
      validateCoupon.and.callFake(tenPercent);
      getExhaustedPromotions.and.returnValue(of({ data: [5] }));
      setup({
        ...promo, type: 'percentage', value: 10, promotion_products: [{ product_id: 1 }], per_customer_limit: 1,
      });
      service.validateDiscountCode('DIEZ').subscribe((v) => service.applyCouponDiscount(v));
      TestBed.tick();
      expect(summary().total).toBe(33417);
      expect(validateCoupon).toHaveBeenCalledTimes(1);
    });

    it('el cupón se recalcula: $36.630, lo mismo que se cobra', () => {
      chooseAna();
      expect(validateCoupon).toHaveBeenCalledTimes(2);
      expect(validateCoupon.calls.mostRecent().args.slice(0, 3)).toEqual(['DIEZ', 40700, 99]);
      expect(summary().total).toBe(36630);
      expect(warning).not.toHaveBeenCalled();
    });

    it('si el cupón ya no se puede usar, sale y se avisa', () => {
      validateCoupon.and.returnValue(throwError(() => ({ error: { message: 'Cupón agotado' } })));
      chooseAna();
      expect(service.getAppliedCoupon()).toBeNull();
      expect(summary().total).toBe(40700);
      expect(warning).toHaveBeenCalledOnceWith('Se quitó el código "DIEZ": Cupón agotado');
    });

    it('si el cajero lo quitó mientras se validaba, no vuelve', () => {
      const reply = new Subject<any>();
      validateCoupon.and.returnValue(reply);
      chooseAna();
      service.removeCoupon();
      tenPercent('DIEZ', 40700).subscribe((response) => reply.next(response));
      expect(service.getAppliedCoupon()).toBeNull();
      expect(summary().total).toBe(40700);
    });

    it('quitar y volver a poner la galleta recalcula el cupón aunque la promoción no cambie', () => {
      service.removeFromCart('b').subscribe();
      settle();
      expect(service.promotionsTotal()).toBe(3570);
      expect(summary().total).toBe(28917);

      service.cartState.update((state) => ({ ...state, items: [...state.items, cookie] }));
      settle();
      expect(summary().total).toBe(33417);
      expect(validateCoupon).toHaveBeenCalledTimes(3);
      settle();
      expect(validateCoupon).toHaveBeenCalledTimes(3);
    });

    it('dos cambios seguidos hacen una sola consulta, con la compra final', () => {
      service.updateCartItem({ itemId: 'b', quantity: 3 }).subscribe();
      TestBed.tick();
      jasmine.clock().tick(100);
      service.updateCartItem({ itemId: 'b', quantity: 2 }).subscribe();
      settle();
      expect(validateCoupon).toHaveBeenCalledTimes(2);
      expect(summary().total).toBe(37917);
    });

    it('si la compra cambia mientras se valida el código, se usa la compra nueva', () => {
      service.removeCoupon();
      const reply = new Subject<any>();
      validateCoupon.and.returnValue(reply);
      service.validateDiscountCode('DIEZ').subscribe((v) => service.applyCouponDiscount(v));
      service.removeFromCart('b').subscribe();
      validateCoupon.and.callFake(tenPercent);
      tenPercent('DIEZ', 37130).subscribe((response) => reply.next(response));
      expect(summary().total).toBe(28917);
    });

    it('la orden abierta viaja en la validación para no contar su propio uso', () => {
      service.cartState.update((state) => ({ ...state, linkedOrderId: 700 }));
      service.refreshDiscountCode().subscribe();
      expect(validateCoupon.calls.mostRecent().args[6]).toBe(700);
    });

    it('un fallo de red se reintenta y el cupón sigue puesto', () => {
      let failures = 1;
      validateCoupon.and.callFake((code: string, base: number) =>
        defer(() => (failures-- > 0 ? throwError(() => ({ status: 0 })) : tenPercent(code, base))),
      );
      service.removeFromCart('b').subscribe();
      settle();
      jasmine.clock().tick(1000);
      expect(summary().total).toBe(28917);
      expect(warning).not.toHaveBeenCalled();
    });
  });

  it('editar el precio recalcula la promoción en porcentaje', () => {
    setup({ ...promo, type: 'percentage', value: 10 });
    expect(summary().discountAmount).toBe(500);

    service.updateCartItemPrice({ itemId: 'b', finalPrice: 4000 }).subscribe();
    TestBed.tick();
    expect(summary()).toEqual(jasmine.objectContaining({ discountAmount: 400, taxAmount: 5700, total: 39300 }));
  });
});
