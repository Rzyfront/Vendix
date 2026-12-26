import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { Store } from '@ngrx/store';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { DialogService, ToastService } from '../../../../shared/components';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { BrandsService } from '../products/services/brands.service';
import { CategoriesService } from '../products/services/categories.service';
import { ProductService } from '../products/services/product.service';
import { ShippingMethodsService } from '../settings/shipping/services/shipping-methods.service';
import { EcommerceComponent } from './ecommerce.component';
import { EcommerceSettings } from './interfaces';
import { EcommerceService } from './services/ecommerce.service';
import { selectUserStore } from '../../../../core/store/auth/auth.selectors';

/**
 * QUI-1310 — configuración del logo del slider en «Slider Principal»: una sola
 * para todo el bloque (activar, forma y posición), apagada por defecto.
 */
describe('EcommerceComponent — logo del slider (QUI-1310)', () => {
  let updateSettings: jasmine.Spy<(settings: EcommerceSettings) => unknown>;
  const uploadSliderImage = jasmine.createSpy('uploadSliderImage');
  /** Tienda de la sesión (su `logo_url` es el logo propio de la tienda). */
  const userStore = signal<{ logo_url?: string | null } | null>(null);

  beforeEach(() => userStore.set(null));

  function create(slider?: EcommerceSettings['slider']): EcommerceComponent {
    updateSettings = jasmine.createSpy('updateSettings').and.returnValue(of({}));
    const getSettings = () => of({ exists: true, config: slider ? { slider } : {} });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: EcommerceService, useValue: { getSettings, updateSettings, uploadSliderImage } },
        { provide: ProductService, useValue: { getProducts: () => NEVER } },
        { provide: CategoriesService, useValue: { getAllCategories: () => NEVER } },
        { provide: BrandsService, useValue: { getAllBrands: () => NEVER } },
        { provide: ShippingMethodsService, useValue: { getShippingMethodStats: () => NEVER } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
        {
          provide: Store,
          useValue: {
            selectSignal: (selector: unknown) =>
              selector === selectUserStore ? userStore : signal(null),
          },
        },
        { provide: Router, useValue: {} },
        { provide: ActivatedRoute, useValue: { snapshot: { fragment: null } } },
        { provide: DialogService, useValue: {} },
        {
          provide: ToastService,
          useValue: { success: () => undefined, info: () => undefined, warning: () => undefined, error: () => undefined },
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

  it('sin logo en Inicio ni logo de la tienda: avisa que hay que subirlo', () => {
    const component = create({ enable: true, photos: [] });
    expect(component.hasStoreLogo()).toBeFalse();

    component.logoPreview.set('https://cdn.test/logo-inicio.png');
    expect(component.hasStoreLogo()).toBeTrue();
  });

  it('con el logo propio de la tienda no avisa (la tienda en línea lo usa primero)', () => {
    userStore.set({ logo_url: 'https://cdn.test/logo-tienda.png' });
    const component = create({ enable: true, photos: [] });
    expect(component.hasStoreLogo()).toBeTrue();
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

  it('la foto del slider se ve al instante; si falla no se guarda y se puede reintentar', async () => {
    const component = create();
    const photo = 'data:image/png;base64,AAAA';
    uploadSliderImage.and.returnValue(throwError(() => new Error('sin internet')));
    component.onSliderImagesAdded([photo]);
    expect(component.sliderImages()[0]).toEqual(jasmine.objectContaining({ url: photo, failed: true }));
    expect((await savedSlider(component))?.photos).toEqual([]);

    uploadSliderImage.and.returnValue(of({ key: 'k1', url: 'https://s3/k1' }));
    component.uploadSliderPhoto(component.sliderImages()[0]);
    expect(component.isUploadingImage()).toBeFalse();
    expect((await savedSlider(component))?.photos?.map((image) => image.key)).toEqual(['k1']);
  });

  const saveButton = (component: EcommerceComponent) =>
    component.ecommerceHeaderActions().find((action) => action.id === 'save');

  const PHOTO = 'data:image/png;base64,AAAA';
  const pickers: [string, (component: EcommerceComponent) => void, (settings: EcommerceSettings) => unknown][] = [
    ['banner', (c) => c.onSliderImagesAdded([PHOTO]), (s) => s.slider?.photos?.[0]?.key],
    ['logo', (c) => c.onLogoImageAdded([PHOTO]), (s) => s.inicio?.logo_url],
    ['favicon', (c) => c.onFaviconImageAdded([PHOTO]), (s) => s.inicio?.favicon_url],
  ];
  for (const [name, pick, saved] of pickers) {
    it(`${name}: no deja guardar mientras sube y luego viaja en el guardado`, async () => {
      const component = create();
      const upload = new Subject<{ key: string; url: string }>();
      uploadSliderImage.and.returnValue(upload);
      component.settingsForm.markAsDirty();
      pick(component);
      expect(saveButton(component)).toEqual(jasmine.objectContaining({ label: 'Subiendo imagen...', disabled: true }));
      await component.onSubmit();
      expect(updateSettings).not.toHaveBeenCalled();

      upload.next({ key: 'k1', url: 'https://s3/k1' });
      upload.complete();
      expect(saveButton(component)?.disabled).toBeFalse();
      await component.onSubmit();
      expect(saved(updateSettings.calls.mostRecent().args[0])).toBe('k1');
    });

    it(`${name}: no empieza a subir mientras se guarda`, () => {
      const component = create();
      uploadSliderImage.calls.reset();
      component.isSaving.set(true);
      pick(component);
      expect(uploadSliderImage).not.toHaveBeenCalled();
      expect(component.sliderImages()).toEqual([]);
    });
  }
});
