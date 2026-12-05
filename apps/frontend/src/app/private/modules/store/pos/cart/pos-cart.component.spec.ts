import { signal, type EnvironmentProviders, type Provider } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';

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
import type { CartItem, CartState } from '../models/cart.model';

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

function docenaLine(quantity: number, legacy = false): CartItem {
  return {
    id: 'line-huevos',
    itemType: 'product',
    product: {
      id: 7,
      name: 'Huevos AA',
      price: 600,
      final_price: 600,
      stock: 500,
      track_inventory: false,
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

  const summary = {
    subtotal: 0,
    taxAmount: 0,
    discountAmount: 0,
    total: 0,
    itemCount: 1,
    totalItems: 24,
  };

  async function mount(quantity: number, legacy = false): Promise<void> {
    cartState = signal<CartState>({
      items: [docenaLine(quantity, legacy)],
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
          getCurrentState: () => cartState(),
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
});

/**
 * QUI-1164 — a per-person package shows its people as the line quantity and the
 * + / − change the adults (the cart service re-quotes). Packages per group, saved
 * bookings and normal products keep their quantity as before.
 */
describe('PosCartComponent · personas del paquete por persona (QUI-1164)', () => {
  let fixture: ComponentFixture<PosCartComponent>;
  let updateCartItem: jasmine.Spy;
  let updatePlanLinePax: jasmine.Spy;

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

  async function mount(item: CartItem): Promise<void> {
    const cartState = signal<CartState>({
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
    TestBed.configureTestingModule({
      imports: [PosCartComponent],
      providers: cartProviders(
        loose({
          cartState,
          cartSummary: signal(summary),
          isEmpty: of(false),
          updateCartItem,
          updatePlanLinePax,
          planPaxPending: signal<ReadonlyMap<string, number>>(new Map()),
          getPromotionTierProgress: () => [],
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
  });
});
