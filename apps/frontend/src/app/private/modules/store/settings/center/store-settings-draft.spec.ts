import { Component, inject, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import type { ApiResponse, StoreSettings } from '../../../../../core/models/store-settings.interface';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { StoreSettingsService } from '../general/services/store-settings.service';
import { sameValue } from './same-value';
import { SettingsDraftService } from './settings-draft.service';
import { StoreSettingsDraft } from './store-settings-draft';

@Component({ standalone: true, template: '', providers: [StoreSettingsDraft] })
class Host {
  readonly draft = inject(StoreSettingsDraft);
}

describe('StoreSettingsDraft', () => {
  let stored: Partial<StoreSettings>;
  let api: jasmine.SpyObj<StoreSettingsService>;

  const answer = () => ({ success: true, data: stored as StoreSettings }) as ApiResponse<StoreSettings>;

  beforeEach(() => {
    stored = {
      restaurant: { enable_table_checkout: true, kitchen_mode: 'hybrid' },
      membership: { ambient_access_enabled: false, max_capacity: 40 },
    };
    api = jasmine.createSpyObj<StoreSettingsService>('StoreSettingsService', ['getSettings', 'saveSettingsNow']);
    api.getSettings.and.callFake(() => of(answer()));
    api.saveSettingsNow.and.callFake((patch) => {
      stored = { ...stored, ...patch };
      return of(answer());
    });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsService, useValue: api },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
  });

  const open = async (): Promise<StoreSettingsDraft> => {
    const fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
    return fixture.componentInstance.draft;
  };

  it('el eco de un formulario sin cambios no deja nada por guardar', async () => {
    const draft = await open();
    draft.update('restaurant', { ...draft.restaurant(), qr_scan_behavior: 'menu_only', qr_auto_fire: false });
    draft.update('reservations', { allow_direct_reschedule: true });
    expect(draft.dirty()).toBeFalse();
  });

  it('de Restaurante envía solo lo que cambió', async () => {
    const draft = await open();
    draft.update('restaurant', { ...draft.restaurant(), enable_table_checkout: false });
    expect(await draft.save()).toBeTrue();
    expect(api.saveSettingsNow.calls.mostRecent().args[0]).toEqual({
      restaurant: { enable_table_checkout: false },
    } as never);
    expect(draft.dirty()).toBeFalse();
  });

  it('de Despachos envía solo lo que cambió: no pisa lo que otra persona acaba de guardar', async () => {
    const draft = await open();
    draft.update('dispatch', { enable_dispatch_to_pool: false });
    stored = { ...stored, dispatch: { ...stored.dispatch, enable_dispatch_with_remision: false } } as never;
    await draft.save();
    expect(api.saveSettingsNow.calls.mostRecent().args[0]).toEqual({
      dispatch: { enable_dispatch_to_pool: false },
    } as never);
  });

  it('un bloque que el servidor reemplaza va completo y con lo último guardado en el módulo', async () => {
    const draft = await open();
    draft.update('membership', { ambient_access_enabled: true });
    stored = { ...stored, membership: { ambient_access_enabled: false, max_capacity: 90, re_entry_mode: 'block' } };
    await draft.save();
    expect(api.saveSettingsNow.calls.mostRecent().args[0]).toEqual({
      membership: { ambient_access_enabled: true, max_capacity: 90, re_entry_mode: 'block' },
    });
  });

  it('antes de guardar no acepta una copia vieja: si la lectura falla, no guarda', async () => {
    const draft = await open();
    draft.update('membership', { max_capacity: 50 });
    api.getSettings.and.callFake((options) =>
      options?.allowStale === false ? throwError(() => new Error('sin conexión')) : of(answer()),
    );
    expect(await draft.save()).toBeFalse();
    expect(api.saveSettingsNow).not.toHaveBeenCalled();
    expect(draft.dirty()).toBeTrue();
  });

  it('lo que se cambia mientras guarda sigue pendiente', async () => {
    const draft = await open();
    draft.update('membership', { max_capacity: 50 });
    api.saveSettingsNow.and.callFake((patch) => {
      draft.update('membership', { re_entry_mode: 'block' });
      stored = { ...stored, ...patch };
      return of(answer());
    });
    await draft.save();
    expect(draft.membership().max_capacity).toBe(50);
    expect(draft.membership().re_entry_mode).toBe('block');
    expect(draft.dirty()).toBeTrue();
  });

  it('volver al valor anterior mientras guarda también queda pendiente', async () => {
    const draft = await open();
    draft.update('membership', { max_capacity: 50 });
    api.saveSettingsNow.and.callFake((patch) => {
      draft.update('membership', { max_capacity: 40 });
      stored = { ...stored, ...patch };
      return of(answer());
    });
    expect(await draft.save()).toBeFalse();
    expect(stored.membership?.max_capacity).toBe(50);
    expect(draft.membership().max_capacity).toBe(40);
    expect(draft.dirty()).toBeTrue();
  });

  it('volver al valor anterior mientras un guardado falla no deja nada pendiente', async () => {
    const draft = await open();
    draft.update('membership', { max_capacity: 50 });
    api.saveSettingsNow.and.callFake(() => {
      draft.update('membership', { max_capacity: 40 });
      return throwError(() => new Error('sin conexión'));
    });
    expect(await draft.save()).toBeFalse();
    expect(draft.membership().max_capacity).toBe(40);
    expect(draft.dirty()).toBeFalse();
  });

  it('la tarifa del repartidor se guarda completa; volver a la guardada no deja cambios', async () => {
    stored = { ...stored, carrier: { default_tariff: { mode: 'per_stop', amount: '5000.00' } } };
    const draft = await open();
    draft.update('carrier', { default_tariff: { mode: 'per_route', amount: '5000.00' } });
    expect(draft.dirty()).toBeTrue();
    draft.update('carrier', { default_tariff: { mode: 'per_stop', amount: '5000.00' } });
    expect(draft.dirty()).toBeFalse();
    draft.update('carrier', { default_tariff: { mode: 'per_stop', amount: '7000.00' } });
    await draft.save();
    expect(api.saveSettingsNow.calls.mostRecent().args[0]).toEqual({
      carrier: { default_tariff: { mode: 'per_stop', amount: '7000.00' } },
    });
  });

  it('volver al valor guardado retira el cambio; Descartar restaura todo', async () => {
    const draft = await open();
    draft.update('membership', { max_capacity: 50 });
    expect(draft.dirty()).toBeTrue();
    draft.update('membership', { max_capacity: 40 });
    expect(draft.dirty()).toBeFalse();

    draft.update('membership', { max_capacity: 50 });
    draft.setValid('lector', false);
    const revision = draft.revision();
    draft.discard();
    expect(draft.membership().max_capacity).toBe(40);
    expect(draft.dirty()).toBeFalse();
    expect(draft.valid()).toBeTrue();
    expect(draft.revision()).not.toBe(revision);
  });

  it('un valor inválido muestra la barra y no deja guardar', async () => {
    const draft = await open();
    draft.setValid('hotel', false);
    const bar = TestBed.inject(SettingsDraftService);
    expect(bar.dirty()).toBeTrue();
    expect(bar.canSave()).toBeFalse();
  });

  it('si el guardado falla, el cambio sigue', async () => {
    const draft = await open();
    draft.update('membership', { max_capacity: 50 });
    api.saveSettingsNow.and.returnValue(throwError(() => new Error('sin conexión')));
    expect(await draft.save()).toBeFalse();
    expect(draft.membership().max_capacity).toBe(50);
    expect(draft.dirty()).toBeTrue();
  });
});

describe('sameValue', () => {
  it('no mira el orden de las claves; ausente y null son iguales', () => {
    expect(sameValue({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1, c: undefined })).toBeTrue();
    expect(sameValue(undefined, null)).toBeTrue();
    expect(sameValue([1, 2], [2, 1])).toBeFalse();
    expect(sameValue(false, undefined)).toBeFalse();
  });
});
