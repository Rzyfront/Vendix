import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { PopProductSelectionComponent } from './pop-product-selection.component';
import { PopCartService } from '../services/pop-cart.service';
import { ProductsService } from '../../../products/services/products.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';

describe('PopProductSelectionComponent — variantes en masa (QUI-978)', () => {
  let cart: { addToCart: jasmine.Spy };
  let toast: { success: jasmine.Spy; error: jasmine.Spy };
  let component: PopProductSelectionComponent;

  beforeEach(() => {
    cart = { addToCart: jasmine.createSpy('addToCart').and.returnValue(of(null)) };
    toast = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
    };
    TestBed.configureTestingModule({
      providers: [
        { provide: PopCartService, useValue: cart },
        {
          provide: ProductsService,
          useValue: {
            getProducts: () => of({ data: [], pagination: { total: 0 } }),
          },
        },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
      ],
    });
    TestBed.overrideComponent(PopProductSelectionComponent, {
      set: { template: '', imports: [] },
    });
    component = TestBed.createComponent(
      PopProductSelectionComponent,
    ).componentInstance;
  });

  it('convierte variant.cost_price ($/g) a la unidad de compra ($/kg) con el factor compra→stock', () => {
    component.onAddToCart({
      id: 101,
      name: 'Carne molida',
      cost_price: 20,
      pricing_type: 'weight',
      stock_uom_id: 1,
      purchase_uom_id: 2,
    });

    component.onProductConfigConfirmed({
      quantity: 1,
      unit_cost: 20000,
      pricing_type: 'weight',
      purchase_uom_id: 2,
      stock_uom_id: 1,
      purchase_to_stock_factor: 1000,
      variants: [
        { id: 11, name: 'Magra', sku: 'CARNE-M', cost_price: 20 },
        { id: 12, name: 'Especial', sku: 'CARNE-E', cost_price: 24.5 },
        { id: 13, name: 'Sin costo', sku: 'CARNE-S', cost_price: 0 },
      ],
    });

    expect(cart.addToCart).toHaveBeenCalledTimes(3);
    expect(cart.addToCart.calls.argsFor(0)[0]).toEqual(
      jasmine.objectContaining({
        unit_cost: 20000,
        purchase_uom_id: 2,
        stock_uom_id: 1,
      }),
    );
    expect(cart.addToCart.calls.argsFor(1)[0]).toEqual(
      jasmine.objectContaining({
        unit_cost: 24500,
        purchase_uom_id: 2,
        stock_uom_id: 1,
      }),
    );
    expect(cart.addToCart.calls.argsFor(2)[0]).toEqual(
      jasmine.objectContaining({
        unit_cost: 20000,
        purchase_uom_id: 2,
        stock_uom_id: 1,
      }),
    );
  });

  it('sin factor de conversión conserva variant.cost_price sin escalar (producto por unidad)', () => {
    component.onAddToCart({
      id: 102,
      name: 'Camiseta',
      cost_price: 15000,
      pricing_type: 'unit',
    });

    component.onProductConfigConfirmed({
      quantity: 1,
      unit_cost: 15000,
      pricing_type: 'unit',
      variants: [{ id: 21, name: 'Talla M', sku: 'CAM-M', cost_price: 16500 }],
    });

    expect(cart.addToCart).toHaveBeenCalledTimes(1);
    expect(cart.addToCart.calls.argsFor(0)[0]).toEqual(
      jasmine.objectContaining({
        unit_cost: 16500,
      }),
    );
  });
});
