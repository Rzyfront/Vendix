import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { of } from 'rxjs';

import { GeneralSettingsStore } from './general-settings.store';
import { StoreSettingsService } from './store-settings.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ConfigFacade } from '../../../../../../core/store/config';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import { DialogService, UNSAVED_CHANGES_DIALOG } from '../../../../../../shared/components/dialog/dialog.service';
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
  let confirm: jasmine.Spy;
  let store: GeneralSettingsStore;
  let restaurant: Record<string, unknown> | undefined;

  beforeEach(() => {
    restaurant = undefined;
    saveSettingsNow = jasmine.createSpy('saveSettingsNow').and.returnValue(of({}));
    toastError = jasmine.createSpy('error');
    updateStoreSlug = jasmine.createSpy('updateStoreSlug');
    // QUI-1149 — la confirmación del cambio de slug: por defecto se acepta.
    confirm = jasmine.createSpy('confirm').and.returnValue(Promise.resolve(true));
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
                  ...(restaurant ? { restaurant } : {}),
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
        { provide: DialogService, useValue: { confirm } },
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
    // QUI-1149 — sin cambio de slug no hay nada que confirmar.
    expect(confirm).not.toHaveBeenCalled();
  });

  it('un slug cambiado y verificado sí viaja en el PATCH', async () => {
    store.settings.update((s) => ({
      ...s,
      general: { ...s.general, slug: 'tienda-nueva' },
    }));

    await store.saveAllSettings();

    expect(sentGeneral()?.slug).toBe('tienda-nueva');
  });

  // QUI-1272 — ese interruptor es de la configuración del KDS: el valor leído al
  // abrir esta página puede ser viejo y lo revertiría.
  for (const enabled of [false, true]) {
    it(`guardar no envía la voz del KDS (leída ${enabled}) y sí el resto de restaurante`, async () => {
      restaurant = { kds_voice_enabled: enabled, qr_auto_fire: true, kitchen_mode: 'virtual' };
      store.loadSettings();
      store.settings.update((s) => ({ ...s, general: { ...s.general, name: 'Otro nombre' } }));

      await store.saveAllSettings();

      expect(saveSettingsNow.calls.mostRecent().args[0].restaurant).toEqual({
        qr_auto_fire: true,
        kitchen_mode: 'virtual',
      });
    });
  }

  describe('lo que se elige en Industria → Despachos', () => {
    const methods = {
      order_state_update_mode: 'on_close' as const,
      enable_dispatch_with_remision: true,
      enable_dispatch_direct_delivery: true,
      enable_dispatch_to_pool: true,
    };
    const sentDispatch = () => saveSettingsNow.calls.mostRecent().args[0].dispatch;
    beforeEach(() =>
      store.settings.update((s) => ({
        ...s,
        dispatch: {
          ...methods,
          deliver_dishes_on_dispatch: false,
          ticket_print: 'never',
          default_method: 'direct',
        },
      })),
    );

    it('guardar desde una pestaña vieja no lo pisa', async () => {
      const changed = { ...store.settings().dispatch!, enable_dispatch_to_pool: false };
      store.onDispatchChange(changed);
      await store.saveAllSettings();
      expect(sentDispatch()).toEqual({ ...methods, enable_dispatch_to_pool: false });
    });

    it('apagar el método predeterminado lo olvida, aunque se vuelva a encender', async () => {
      store.onDispatchChange({
        ...store.settings().dispatch!,
        enable_dispatch_direct_delivery: false,
      });
      store.onDispatchChange({
        ...store.settings().dispatch!,
        enable_dispatch_direct_delivery: true,
      });
      await store.saveAllSettings();
      expect(sentDispatch()).toEqual({ ...methods, default_method: 'ask' });
    });
  });

  // QUI-1441 — el RNT también se edita en Datos fiscales: el leído al abrir puede ser viejo.
  it('guardar no envía el RNT y sí el resto de Hotelería', async () => {
    store.settings.update((s) => ({
      ...s,
      hospitality: { check_in_time: '15:00', rnt_number: '12345' } as StoreSettings['hospitality'],
    }));

    await store.saveAllSettings();

    expect(saveSettingsNow.calls.mostRecent().args[0].hospitality).toEqual({ check_in_time: '15:00' });
  });

  // QUI-1149 — cambiar el slug pide confirmación con el impacto.
  describe('confirmación del cambio de slug (QUI-1149)', () => {
    function changeSlug(slug: string): void {
      store.settings.update((s) => ({
        ...s,
        general: { ...s.general, name: 'Tienda Renombrada', slug },
      }));
      store.hasUnsavedChanges.set(true);
    }

    it('antes de guardar un slug nuevo pide confirmar con el impacto', async () => {
      changeSlug('tienda-nueva');

      await store.saveAllSettings();

      expect(confirm).toHaveBeenCalledTimes(1);
      const [data, config] = confirm.calls.mostRecent().args;
      expect(data.message).toContain('<strong>tienda-vieja</strong>');
      expect(data.message).toContain('<strong>tienda-nueva</strong>');
      expect(data.message).toContain('Enlaces viejos:');
      expect(data.message).toContain('App instalada:');
      expect(data.message).toContain('QR impresos:');
      expect(data.message).toContain('No hay redirección desde el slug anterior');
      expect(config).toEqual({ size: 'md' });
      expect(saveSettingsNow).toHaveBeenCalledTimes(1);
      expect(sentGeneral()?.slug).toBe('tienda-nueva');
    });

    it('Cancelar deja el slug igual: no guarda nada y el campo vuelve al slug guardado', async () => {
      confirm.and.returnValue(Promise.resolve(false));
      changeSlug('tienda-nueva');
      const resetBefore = store.slugResetRequest();

      await store.saveAllSettings();

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(saveSettingsNow).not.toHaveBeenCalled();
      expect(store.isSaving()).toBeFalse();
      expect(store.settings().general.slug).toBe('tienda-vieja');
      // El resto del borrador sigue pendiente de guardar.
      expect(store.settings().general.name).toBe('Tienda Renombrada');
      expect(store.hasUnsavedChanges()).toBeTrue();
      expect(store.slugResetRequest()).toBe(resetBefore + 1);
    });

    it('tras cancelar, guardar de nuevo envía el resto sin slug y sin volver a preguntar', async () => {
      confirm.and.returnValue(Promise.resolve(false));
      changeSlug('tienda-nueva');
      await store.saveAllSettings();

      await store.saveAllSettings();

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(saveSettingsNow).toHaveBeenCalledTimes(1);
      expect(sentGeneral()?.name).toBe('Tienda Renombrada');
      expect('slug' in (sentGeneral() ?? {})).toBeFalse();
    });

    it('mientras se espera la respuesta no se marca «guardando»', async () => {
      let answer!: (value: boolean) => void;
      confirm.and.returnValue(new Promise<boolean>((r) => (answer = r)));
      changeSlug('tienda-nueva');

      const saving = store.saveAllSettings();
      expect(store.isSaving()).toBeFalse();
      expect(saveSettingsNow).not.toHaveBeenCalled();

      answer(true);
      await saving;
      expect(saveSettingsNow).toHaveBeenCalledTimes(1);
    });

    it('un slug que no pasó la verificación no llega a pedir confirmación', async () => {
      changeSlug('tienda_mala');
      store.setGeneralSlugStatus('invalid');
      store.setGeneralFormValidity(false);

      await store.saveAllSettings();

      expect(confirm).not.toHaveBeenCalled();
      expect(saveSettingsNow).not.toHaveBeenCalled();
    });
  });

  it('lee el slug de `store_slug` para el formulario y el sidebar', () => {
    expect(store.settings().general.slug).toBe('tienda-vieja');
    expect('store_slug' in store.settings()).toBeFalse();
    expect(updateStoreSlug).toHaveBeenCalledWith('tienda-vieja');
  });
});

/**
 * QUI-1196 — the drafts of a notification flow are saved per flow, not by
 * «Guardar Cambios»: leaving Notificaciones with drafts asks first.
 */
describe('GeneralSettingsStore · borradores de avisos (QUI-1196)', () => {
  let confirm: jasmine.Spy;
  let store: GeneralSettingsStore;

  beforeEach(() => {
    confirm = jasmine.createSpy('confirm').and.returnValue(Promise.resolve(false));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        GeneralSettingsStore,
        { provide: StoreSettingsService, useValue: { getSettings: () => of({ data: {} }) } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
        { provide: ConfigFacade, useValue: { getCurrentConfig: () => null } },
        {
          provide: AuthFacade,
          useValue: {
            isRestaurant: signal(false),
            isHospitality: signal(false),
            isGym: signal(false),
            updateStoreLogo: () => undefined,
            updateStoreSlug: () => undefined,
          },
        },
        { provide: InvoicingService, useValue: {} },
        { provide: DialogService, useValue: { confirm } },
      ],
    });
    store = TestBed.inject(GeneralSettingsStore);
  });

  it('sin borradores sale sin preguntar', async () => {
    expect(await store.confirmDiscardFlowDrafts()).toBeTrue();
    expect(confirm).not.toHaveBeenCalled();
  });

  it('con borradores pregunta; «Seguir editando» se queda y los conserva', async () => {
    store.setFlowDraftCount('admin', 1);
    store.setFlowDraftCount('customer', 2);
    expect(store.flowDraftCount()).toBe(3);

    expect(await store.confirmDiscardFlowDrafts()).toBeFalse();
    expect(confirm).toHaveBeenCalledOnceWith(jasmine.anything(), UNSAVED_CHANGES_DIALOG);
    expect(confirm.calls.mostRecent().args[0].message).toContain('3 avisos tienen cambios sin guardar');
    expect(store.hasFlowDrafts()).toBeTrue();
  });

  it('«Salir sin guardar» deja salir; la cuenta sigue hasta que la pantalla se cierra', async () => {
    confirm.and.returnValue(Promise.resolve(true));
    store.setFlowDraftCount('admin', 1);

    expect(await store.confirmDiscardFlowDrafts()).toBeTrue();
    expect(confirm.calls.mostRecent().args[0].message).toContain('Un aviso tiene cambios sin guardar');
    // Another guard may cancel the navigation: the next attempt asks again.
    expect(store.hasFlowDrafts()).toBeTrue();
    expect(await store.confirmDiscardFlowDrafts()).toBeTrue();
    expect(confirm).toHaveBeenCalledTimes(2);

    // The flows screen reports 0 when it is destroyed.
    store.setFlowDraftCount('admin', 0);
    expect(store.hasFlowDrafts()).toBeFalse();
  });
});
