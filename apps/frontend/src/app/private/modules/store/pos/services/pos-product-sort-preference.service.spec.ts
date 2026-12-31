import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { PosProductSortPreferenceService } from './pos-product-sort-preference.service';

/**
 * QUI-1527 · Como cajero, quiero que el POS recuerde el orden que elegí, para
 * no volver a escogerlo cada vez que entro.
 */
describe('PosProductSortPreferenceService', () => {
  const userId = signal<number | null>(901);
  const userSettings = signal<any>(null);
  const updateUserSettings = jasmine.createSpy('updateUserSettings');
  const keys = ['vendix:pos-product-sort:901', 'vendix:pos-product-sort:902'];
  let service: PosProductSortPreferenceService;

  beforeEach(() => {
    keys.forEach((key) => localStorage.removeItem(key));
    userId.set(901);
    userSettings.set(null);
    updateUserSettings.calls.reset();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthFacade,
          useValue: { userId, userSettings, updateUserSettings },
        },
      ],
    });
    service = TestBed.inject(PosProductSortPreferenceService);
  });
  afterAll(() => keys.forEach((key) => localStorage.removeItem(key)));

  it('QUI-1535: sin nada elegido vale menor precio primero', () => {
    expect(service.read()).toBe('price_asc');
  });

  it('guarda en la cuenta sin borrar las demás preferencias', () => {
    userSettings.set({ config: { panel: 1, preferences: { otra: true } } });
    service.save('price_asc');
    expect(updateUserSettings).toHaveBeenCalledOnceWith(
      {
        config: {
          panel: 1,
          preferences: { otra: true, pos_product_sort: 'price_asc' },
        },
      },
      { silent: true },
    );
  });

  it('en una caja compartida, cada cajero conserva su orden', () => {
    service.save('name_asc');
    userId.set(902);
    expect(service.read()).toBe('price_asc');
    userId.set(901);
    expect(service.read()).toBe('name_asc');
  });

  it('manda lo guardado en la cuenta sobre la copia local', () => {
    service.save('name_asc');
    userSettings.set({ config: { preferences: { pos_product_sort: 'featured' } } });
    expect(service.read()).toBe('featured');
  });

  it('QUI-1535: quien tenía guardado el antiguo «Por defecto» pasa a menor precio', () => {
    userSettings.set({ config: { preferences: { pos_product_sort: '' } } });
    expect(service.read()).toBe('price_asc');
  });

  it('un valor que ya no existe vale menor precio primero', () => {
    userSettings.set({ config: { preferences: { pos_product_sort: 'raro' } } });
    expect(service.read()).toBe('price_asc');
  });
});
