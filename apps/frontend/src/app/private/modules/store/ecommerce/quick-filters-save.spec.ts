import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { NEVER, of } from 'rxjs';
import { DialogService, ToastService } from '../../../../shared/components';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { BrandsService } from '../products/services/brands.service';
import { CategoriesService } from '../products/services/categories.service';
import { ProductService } from '../products/services/product.service';
import { ShippingMethodsService } from '../settings/shipping/services/shipping-methods.service';
import { EcommerceComponent } from './ecommerce.component';
import { EcommerceSettings } from './interfaces';
import { EcommerceService } from './services/ecommerce.service';

/**
 * QUI-1292 — lo que el formulario envía al guardar OTRO ajuste. La regla está en
 * `catalogPayload`; aquí se prueba que el formulario la usa.
 */
describe('EcommerceComponent — filtros rápidos al guardar (QUI-1292)', () => {
  let updateSettings: jasmine.Spy<(settings: EcommerceSettings) => unknown>;

  function create(saved: boolean): EcommerceComponent {
    updateSettings = jasmine.createSpy('updateSettings').and.returnValue(of({}));
    const getSettings = () =>
      of({ exists: true, config: { catalog: { enable_quick_filters: saved } } });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: EcommerceService, useValue: { getSettings, updateSettings } },
        { provide: ProductService, useValue: { getProducts: () => NEVER } },
        { provide: CategoriesService, useValue: { getAllCategories: () => NEVER } },
        { provide: BrandsService, useValue: { getAllBrands: () => NEVER } },
        { provide: ShippingMethodsService, useValue: { getShippingMethodStats: () => NEVER } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
        { provide: Store, useValue: { selectSignal: () => signal(null) } },
        { provide: Router, useValue: {} },
        { provide: ActivatedRoute, useValue: { snapshot: { fragment: null } } },
        { provide: DialogService, useValue: {} },
        {
          provide: ToastService,
          useValue: { success: () => undefined, warning: () => undefined, error: () => undefined },
        },
      ],
    });
    return TestBed.runInInjectionContext(() => new EcommerceComponent());
  }

  /** Guarda y devuelve el `catalog` enviado. */
  async function save(component: EcommerceComponent) {
    updateSettings.calls.reset();
    await component.onSubmit();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    return updateSettings.calls.mostRecent().args[0].catalog;
  }

  it('apagados: guardar otro ajuste no envía el campo', async () => {
    const component = create(false);
    component.allowReviewsControl.setValue(false);
    const catalog = await save(component);
    expect(catalog?.allow_reviews).toBeFalse();
    expect(catalog && 'enable_quick_filters' in catalog).toBeFalse();
  });

  it('encendidos: guardar otro ajuste los conserva', async () => {
    const component = create(true);
    component.allowReviewsControl.setValue(false);
    expect((await save(component))?.enable_quick_filters).toBeTrue();
  });

  it('encender y luego apagar sin recargar: los dos cambios viajan', async () => {
    const component = create(false);
    component.enableQuickFiltersControl.setValue(true);
    expect((await save(component))?.enable_quick_filters).toBeTrue();
    component.enableQuickFiltersControl.setValue(false);
    expect((await save(component))?.enable_quick_filters).toBeFalse();
  });
});
