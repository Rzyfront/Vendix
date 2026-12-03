import { signal } from '@angular/core';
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
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: PosCartService,
          useValue: loose({
            cartState,
            cartSummary: signal(summary),
            isEmpty: of(false),
            updateCartItem,
            getPromotionTierProgress: () => [],
            getCurrentState: () => cartState(),
          }),
        },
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
            showManualWeightModal,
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
      ],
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
