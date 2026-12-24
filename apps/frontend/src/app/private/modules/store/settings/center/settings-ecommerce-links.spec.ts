import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { Store } from '@ngrx/store';
import { NEVER, of } from 'rxjs';

import { DialogService, ToastService } from '../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { EcommerceComponent } from '../../ecommerce/ecommerce.component';
import { EcommerceService } from '../../ecommerce/services/ecommerce.service';
import { BrandsService } from '../../products/services/brands.service';
import { CategoriesService } from '../../products/services/categories.service';
import { ProductService } from '../../products/services/product.service';
import { ShippingMethodsService } from '../shipping/services/shipping-methods.service';
import { SETTINGS_SECTIONS } from './settings-catalog';

/** QUI-1228 · The links to Tienda en línea land on their block, not at the top. */
describe('Configuración · enlaces a Tienda en línea', () => {
  const groups = SETTINGS_SECTIONS.flatMap((section) => section.groups).filter(
    (group) => group.route === '/admin/ecommerce',
  );

  async function open(fragment: string | null) {
    TestBed.configureTestingModule({
      // Imported so that compileComponents resolves its `@defer` blocks.
      imports: [EcommerceComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { snapshot: { fragment } } },
        { provide: EcommerceService, useValue: { getSettings: () => of({ exists: true, config: {} }) } },
        { provide: ProductService, useValue: { getProducts: () => NEVER } },
        { provide: CategoriesService, useValue: { getAllCategories: () => NEVER } },
        { provide: BrandsService, useValue: { getAllBrands: () => NEVER } },
        { provide: ShippingMethodsService, useValue: { getShippingMethodStats: () => NEVER } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
        { provide: Store, useValue: { selectSignal: () => signal(null), select: () => NEVER } },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error', 'warning']) },
      ],
    });
    await TestBed.compileComponents();
    const fixture = TestBed.createComponent(EcommerceComponent);
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    return fixture;
  }

  it('lo visual sigue en Tienda en línea y su enlace llega a un bloque que existe', async () => {
    const fixture = await open(null);
    expect(groups.map((group) => group.id)).toEqual(['diseno-linea']);
    for (const group of groups) {
      expect(group.fragment).withContext(group.id).toBeTruthy();
      expect((fixture.nativeElement as HTMLElement).querySelector(`#${group.fragment}`)).withContext(group.id).not.toBeNull();
    }
  });

  it('baja al bloque una sola vez: recargar tras guardar no mueve la pantalla', async () => {
    const scroll = spyOn(Element.prototype, 'scrollIntoView');
    const fixture = await open('section-cart');
    expect(scroll).toHaveBeenCalledTimes(1);
    expect((scroll.calls.mostRecent().object as HTMLElement).id).toBe('section-cart');

    fixture.componentInstance.isLoading.set(true);
    await fixture.whenStable();
    fixture.componentInstance.isLoading.set(false);
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    expect(scroll).toHaveBeenCalledTimes(1);
  });
});
