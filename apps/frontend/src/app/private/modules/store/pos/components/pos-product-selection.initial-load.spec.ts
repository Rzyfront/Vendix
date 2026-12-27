import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { of } from 'rxjs';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { DialogService, ToastService } from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { CategoriesService } from '../../products/services/categories.service';
import { SerialNumbersService } from '../../serial-numbers/services/serial-numbers.service';
import { PosApiService } from '../services/pos-api.service';
import { PosCartService } from '../services/pos-cart.service';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { PosProductOptionsService } from '../services/pos-product-options.service';
import { PosProductService } from '../services/pos-product.service';
import { PosRestaurantIntegrationService } from '../services/pos-restaurant-integration.service';
import { PosSaleUnitService } from '../services/pos-sale-unit.service';
import { PosScaleService } from '../services/pos-scale.service';
import { PosProductSelectionComponent } from './pos-product-selection.component';

/**
 * QUI-1396 · Como cajero, quiero que el POS pida la lista de productos una sola
 * vez al abrirse, para verla antes.
 */
describe('PosProductSelectionComponent — carga inicial (QUI-1396)', () => {
  const searchProducts = jasmine.createSpy('searchProducts');
  const isRestaurantMode = signal(true);

  async function mount(inputs: Record<string, unknown> = {}) {
    const fixture = TestBed.createComponent(PosProductSelectionComponent);
    for (const [name, value] of Object.entries(inputs)) {
      fixture.componentRef.setInput(name, value);
    }
    await fixture.whenStable();
    return fixture;
  }

  beforeEach(() => {
    searchProducts.calls.reset();
    searchProducts.and.returnValue(of({ products: [], total: 0, page: 1 }));
    const stub = (token: unknown, useValue: object = {}) => ({
      provide: token,
      useValue,
    });
    TestBed.configureTestingModule({
      imports: [PosProductSelectionComponent],
      providers: [
        provideZonelessChangeDetection(),
        stub(PosProductService, {
          searchProducts,
          getCategories: () => of([]),
          getBrands: () => of([]),
          getPosStockScope: () => 'main_location',
        }),
        stub(CategoriesService, { getTopSellingCategories: () => of([]) }),
        stub(PosApiService, { getActivePromotions: () => of([]) }),
        stub(Store, { select: () => of(null), selectSignal: () => signal(null) }),
        stub(ToastService, { error: () => undefined }),
        stub(PosRestaurantIntegrationService, {
          isRestaurantMode,
          currentTableSession: signal(null),
        }),
        stub(PosCashRegisterService, { activeSession: signal(null) }),
        stub(PosCartService, { cartState: signal(null), cartItems: signal([]) }),
        stub(DialogService),
        stub(Router),
        stub(MenuFilterService),
        stub(CurrencyFormatService),
        stub(PosScaleService, { setReadingUnit: () => undefined }),
        stub(PosSaleUnitService),
        stub(SerialNumbersService),
        stub(PosProductOptionsService),
      ],
    });
    TestBed.overrideComponent(PosProductSelectionComponent, {
      set: { template: '', imports: [] },
    });
  });

  it('al abrir pide la lista una sola vez, también en restaurante', async () => {
    await mount();
    expect(searchProducts).toHaveBeenCalledTimes(1);
  });

  it('al volver a montarse después de una venta tampoco la repite', async () => {
    await mount({ refreshTrigger: 3 });
    expect(searchProducts).toHaveBeenCalledTimes(1);
  });

  it('después de cada venta sí la vuelve a pedir', async () => {
    const fixture = await mount();
    fixture.componentRef.setInput('refreshTrigger', 1);
    await fixture.whenStable();
    expect(searchProducts).toHaveBeenCalledTimes(2);
  });

  it('editando un pedido la primera lista ya viene sin planes', async () => {
    await mount({ excludePlans: true });
    expect(searchProducts).toHaveBeenCalledTimes(1);
    expect(searchProducts.calls.first().args[0].exclude_plans).toBeTrue();
  });
});
