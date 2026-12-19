import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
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
 * QUI-1310 — configuración del logo del slider en «Slider Principal»: una sola
 * para todo el bloque (activar, forma y posición), apagada por defecto.
 */
describe('EcommerceComponent — logo del slider (QUI-1310)', () => {
  let updateSettings: jasmine.Spy<(settings: EcommerceSettings) => unknown>;

  function create(slider?: EcommerceSettings['slider']): EcommerceComponent {
    updateSettings = jasmine.createSpy('updateSettings').and.returnValue(of({}));
    const getSettings = () => of({ exists: true, config: slider ? { slider } : {} });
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
        { provide: DialogService, useValue: {} },
        {
          provide: ToastService,
          useValue: { success: () => undefined, warning: () => undefined, error: () => undefined },
        },
      ],
    });
    return TestBed.runInInjectionContext(() => new EcommerceComponent());
  }

  async function savedSlider(component: EcommerceComponent) {
    updateSettings.calls.reset();
    await component.onSubmit();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    return updateSettings.calls.mostRecent().args[0].slider;
  }

  it('apagado por defecto: sin configuración guardada envía el logo desactivado', async () => {
    const component = create();
    expect(component.sliderProfileLogoEnabled()).toBeFalse();
    expect((await savedSlider(component))?.profile_logo).toEqual({
      enabled: false,
      shape: 'circle',
      position: 'left',
    });
  });

  it('carga la configuración guardada y la conserva al guardar otro ajuste', async () => {
    const component = create({
      enable: true,
      photos: [],
      profile_logo: { enabled: true, shape: 'rounded', position: 'right' },
    });
    expect(component.sliderProfileLogoEnabled()).toBeTrue();
    expect((await savedSlider(component))?.profile_logo).toEqual({
      enabled: true,
      shape: 'rounded',
      position: 'right',
    });
  });

  it('activar y elegir forma y posición: viaja al guardar', async () => {
    const component = create({ enable: true, photos: [] });
    const group = component.settingsForm.get('slider.profile_logo')!;
    group.patchValue({ enabled: true, shape: 'rounded', position: 'right' });
    expect(component.sliderProfileLogoEnabled()).toBeTrue();
    expect((await savedSlider(component))?.profile_logo).toEqual({
      enabled: true,
      shape: 'rounded',
      position: 'right',
    });
  });

  it('opciones en español simple', () => {
    const component = create();
    expect(component.sliderLogoShapeOptions.map((o) => o.label)).toEqual([
      'Circular',
      'Semicuadrada',
    ]);
    expect(component.sliderLogoPositionOptions.map((o) => o.label)).toEqual([
      'Izquierda',
      'Derecha',
    ]);
  });
});
