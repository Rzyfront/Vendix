import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { of } from 'rxjs';

import { GeneralSettingsStore } from './general-settings.store';
import { StoreSettingsService } from './store-settings.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ConfigFacade } from '../../../../../../core/store/config';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import { StoreSettings } from '../../../../../../core/models/store-settings.interface';

/**
 * QUI-1003 — «Guardar Cambios» de Configuración respeta el estado del slug que
 * publica el formulario General: no guarda mientras se verifica ni si no pasó
 * la verificación, y un slug sin cambios no viaja en el PATCH (un slug viejo
 * fuera de formato no debe bloquear el resto de General).
 */
describe('GeneralSettingsStore · slug (QUI-1003)', () => {
  let saveSettingsNow: jasmine.Spy;
  let toastError: jasmine.Spy;
  let updateStoreSlug: jasmine.Spy;
  let store: GeneralSettingsStore;

  beforeEach(() => {
    saveSettingsNow = jasmine.createSpy('saveSettingsNow').and.returnValue(of({}));
    toastError = jasmine.createSpy('error');
    updateStoreSlug = jasmine.createSpy('updateStoreSlug');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        GeneralSettingsStore,
        {
          provide: StoreSettingsService,
          useValue: {
            getSettings: () =>
              of({
                // r4 — el slug llega en `store_slug`, fuera de `general`.
                data: {
                  store_slug: 'tienda-vieja',
                  general: { name: 'Tienda Vieja' },
                },
              }),
            saveSettingsNow,
          },
        },
        { provide: ToastService, useValue: { error: toastError } },
        { provide: ConfigFacade, useValue: { getCurrentConfig: () => null } },
        {
          provide: AuthFacade,
          useValue: {
            isRestaurant: signal(false),
            isHospitality: signal(false),
            isGym: signal(false),
            updateStoreLogo: () => undefined,
            updateStoreSlug,
          },
        },
        { provide: InvoicingService, useValue: {} },
      ],
    });
    store = TestBed.inject(GeneralSettingsStore);
    store.loadSettings();
  });

  function saveDisabled(): boolean | undefined {
    return store.headerActions().find((a) => a.id === 'save')?.disabled;
  }

  function sentGeneral(): StoreSettings['general'] {
    return saveSettingsNow.calls.mostRecent().args[0].general;
  }

  it('«Guardar» queda deshabilitado mientras el slug se verifica o si no pasó', () => {
    store.hasUnsavedChanges.set(true);

    store.setGeneralSlugStatus('pending');
    expect(saveDisabled()).toBeTrue();

    store.setGeneralSlugStatus('invalid');
    expect(saveDisabled()).toBeTrue();

    store.setGeneralSlugStatus('valid');
    expect(saveDisabled()).toBeFalse();
  });

  it('con el slug verificándose, guardar no envía nada y lo explica', async () => {
    store.setGeneralSlugStatus('pending');

    await store.saveAllSettings();

    expect(saveSettingsNow).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(
      'Espera a que termine la verificación del slug antes de guardar.',
    );
  });

  it('con el slug que no pasó la verificación, guardar no envía nada y pide revisarlo', async () => {
    // El formulario publica las dos cosas: estado del slug y validez.
    store.setGeneralSlugStatus('invalid');
    store.setGeneralFormValidity(false);

    await store.saveAllSettings();

    expect(saveSettingsNow).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(
      'Revisa el slug: debe estar disponible y usar solo minúsculas, números y guiones (ej. tienda-central).',
    );
  });

  it('el slug sin cambios no viaja en el PATCH; el resto de General sí', async () => {
    store.settings.update((s) => ({
      ...s,
      general: { ...s.general, name: 'Tienda Renombrada' },
    }));

    await store.saveAllSettings();

    expect(saveSettingsNow).toHaveBeenCalledTimes(1);
    expect(sentGeneral()?.name).toBe('Tienda Renombrada');
    expect('slug' in (sentGeneral() ?? {})).toBeFalse();
  });

  it('un slug cambiado y verificado sí viaja en el PATCH', async () => {
    store.settings.update((s) => ({
      ...s,
      general: { ...s.general, slug: 'tienda-nueva' },
    }));

    await store.saveAllSettings();

    expect(sentGeneral()?.slug).toBe('tienda-nueva');
  });

  it('lee el slug de `store_slug` para el formulario y el sidebar', () => {
    expect(store.settings().general.slug).toBe('tienda-vieja');
    expect('store_slug' in store.settings()).toBeFalse();
    expect(updateStoreSlug).toHaveBeenCalledWith('tienda-vieja');
  });
});
