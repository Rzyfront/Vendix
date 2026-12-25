import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AddressMapPickerComponent } from '../../../../ecommerce/components/address-map-picker/address-map-picker.component';
import { GeocodingService } from '../../../../ecommerce/services/geocoding.service';
import {
  GeolocationError,
  GeolocationService,
} from '../../../../ecommerce/services/geolocation.service';
import type { AttendanceSettingsView } from '../../../attendance/attendance.models';
import { AttendanceApiService } from '../../../attendance/services/attendance-api.service';
import { AttendanceSessionService } from '../../../attendance/services/attendance-session.service';
import { SettingsDraftService } from '../settings-draft.service';
import { AttendanceEditor } from './attendance.editor';

@Component({ selector: 'app-address-map-picker', standalone: true, template: '' })
class MapStub {
  readonly center = input<unknown>();
  readonly radiusM = input<number | null>(null);
  readonly hint = input('');
  readonly failedText = input('');
  readonly located = output<{ lat: number; lng: number }>();
}

const view = (): AttendanceSettingsView => ({
  settings: {
    enabled: true,
    place_label: 'Calle 1',
    latitude: 4.6,
    longitude: -74.08,
    radius_m: 150,
    renewal_time: '04:00',
    auto_close_hours: 12,
    role_ids: [2],
    user_ids: [],
    schedule: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      weekday,
      works: weekday < 7,
      start: '08:00',
      tolerance_minutes: 5,
      mark_from: '07:00',
      mark_until: '12:00',
    })),
  },
  timezone: 'America/Bogota',
  roles: [
    { id: 1, name: 'admin', is_system_role: true },
    { id: 2, name: 'cashier', is_system_role: true },
  ],
  people: [{ id: 7, name: 'Ana Ruiz' }],
  suggested_place: { label: 'Tienda', latitude: 4.7, longitude: -74.1 },
  limits: {
    radius_min_m: 20,
    radius_max_m: 50_000,
    auto_close_min_hours: 1,
    auto_close_max_hours: 24,
  },
});

describe('AttendanceEditor (QUI-1375)', () => {
  let api: jasmine.SpyObj<AttendanceApiService>;
  let auth: { storeSettings: ReturnType<typeof signal>; updateStoreSettings: jasmine.Spy };
  const session = { refresh: jasmine.createSpy('refresh') };
  let geo: { getPreciseFix: jasmine.Spy };
  let draft: Parameters<SettingsDraftService['register']>[0];
  let fixture: ComponentFixture<AttendanceEditor>;
  let editor: any;

  const text = (): string => fixture.nativeElement.textContent.replace(/\s+/g, ' ');
  async function open(value = view()): Promise<void> {
    api.settings.and.returnValue(of(value));
    fixture = TestBed.createComponent(AttendanceEditor);
    editor = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
  }

  beforeEach(() => {
    api = jasmine.createSpyObj<AttendanceApiService>('api', [
      'settings',
      'saveSettings',
      'testLocation',
      'exclusions',
    ]);
    api.exclusions.and.returnValue(of([]));
    auth = {
      storeSettings: signal<unknown>({ general: {} }),
      updateStoreSettings: jasmine.createSpy('update'),
    };
    geo = {
      getPreciseFix: jasmine
        .createSpy('fix')
        .and.resolveTo({ lat: 4.6, lng: -74.08, accuracy_m: 10, timestamp: Date.now() }),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AttendanceApiService, useValue: api },
        {
          provide: CurrencyFormatService,
          useValue: { currencyDecimals: () => 0, currencyFormatStyle: () => 'comma_dot' },
        },
        { provide: AuthFacade, useValue: auth },
        { provide: AttendanceSessionService, useValue: session },
        { provide: GeolocationService, useValue: geo },
        {
          provide: GeocodingService,
          useValue: {
            reverse: () => of({ address_line1: 'Carrera 9' }),
            forward: () => of({ lat: 4.8, lng: -74.2, label: 'Calle 80' }),
          },
        },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('toast', ['success', 'error', 'warning']),
        },
        { provide: DialogService, useValue: {} },
        {
          provide: SettingsDraftService,
          useValue: { register: (value: typeof draft) => (draft = value) },
        },
      ],
    });
    TestBed.overrideComponent(AttendanceEditor, {
      remove: { imports: [AddressMapPickerComponent] },
      add: { imports: [MapStub] },
    });
  });

  it('apagada solo muestra el interruptor', async () => {
    const value = view();
    value.settings.enabled = false;
    await open(value);
    expect(text()).toContain('Llevar asistencia');
    expect(text()).not.toContain('Punto de referencia');
    expect(draft.dirty()).toBeFalse();
    expect(api.exclusions).not.toHaveBeenCalled();
  });

  it('M5: avisa que Administrador incluye a los de toda la organización', async () => {
    await open();
    expect(text()).not.toContain('toda la organización');
    editor.toggleRole(1);
    fixture.detectChanges();
    expect(text()).toContain('Administrador incluye a quienes administran toda la organización');
  });

  it('N2: con un rango corto avisa el margen del GPS', async () => {
    await open();
    expect(text()).toContain('Distancia máxima al punto');
    editor.onRadius('50');
    fixture.detectChanges();
    expect(text()).toContain('El GPS puede fallar hasta 100 m');
  });

  it('escribe el rango en metros o kilómetros sin cambiarlo', async () => {
    await open();
    editor.onUnit('km');
    expect(editor.radiusText()).toBe('0,15');
    expect(editor.form().radius_m).toBe(150);
    editor.onRadius('1,2');
    expect(editor.form().radius_m).toBe(1_200);
    editor.onRadius('80');
    expect(draft.valid!()).toBeFalse();
    editor.onRadius('abc');
    expect(draft.valid!()).toBeFalse();
  });

  it('no deja guardar sin punto, sin quién marque o sin días', async () => {
    await open();
    expect(draft.valid!()).toBeTrue();
    for (const change of [
      { latitude: null, longitude: null },
      { role_ids: [], user_ids: [] },
      { schedule: view().settings.schedule.map((row) => ({ ...row, works: false })) },
      { renewal_time: '' },
    ]) {
      editor.patch(change);
      expect(draft.valid!()).withContext(JSON.stringify(change)).toBeFalse();
      draft.discard();
      expect(draft.dirty()).toBeFalse();
    }
    editor.onTolerance(1, '-3');
    expect(draft.valid!()).toBeFalse();
  });

  it('el punto se toma de la tienda, de otra dirección o del mapa', async () => {
    await open();
    editor.usePlace(view().suggested_place);
    expect(editor.form()).toEqual(
      jasmine.objectContaining({ place_label: 'Tienda', latitude: 4.7 }),
    );
    editor.query.set('Calle 80');
    editor.search();
    expect(editor.form()).toEqual(
      jasmine.objectContaining({ place_label: 'Calle 80', latitude: 4.8 }),
    );
    editor.onLocated({ lat: 4.9, lng: -74.3 });
    expect(editor.form()).toEqual(
      jasmine.objectContaining({ place_label: 'Carrera 9', latitude: 4.9 }),
    );
  });

  it('copiar las horas no cambia qué días se trabaja', async () => {
    await open();
    editor.copyDay({
      weekday: 1,
      works: true,
      start: '09:00',
      tolerance_minutes: 0,
      mark_from: '08:00',
      mark_until: '11:00',
    });
    const sunday = editor.form().schedule[6];
    expect(sunday).toEqual(
      jasmine.objectContaining({ works: false, start: '09:00', tolerance_minutes: 0 }),
    );
  });

  it('avisa en el día si la entrada queda fuera de «desde» y «hasta», también de noche', async () => {
    await open();
    editor.patchDay(1, { start: '13:00' });
    expect(editor.dayProblem(editor.form().schedule[0])).toContain('entre «desde» y «hasta»');
    editor.patchDay(1, { start: '22:00', mark_from: '21:00', mark_until: '02:00' });
    expect(editor.dayProblem(editor.form().schedule[0])).toBe('');
    editor.patchDay(1, { mark_until: '04:00' });
    expect(editor.dayProblem(editor.form().schedule[0])).toBe('');
  });

  it('«Probar mi ubicación» usa lo que hay en pantalla y muestra la respuesta', async () => {
    await open();
    api.testLocation.and.returnValue(
      of({ in_range: true, verdict: 'in_range', message: 'Estás a 35 m, dentro del rango' }),
    );
    editor.onRadius('300');
    await editor.test();
    expect(api.testLocation.calls.mostRecent().args[1]).toEqual({
      latitude: 4.6,
      longitude: -74.08,
      radius_m: 300,
    });
    fixture.detectChanges();
    expect(text()).toContain('Estás a 35 m, dentro del rango');

    geo.getPreciseFix.and.rejectWith(new GeolocationError('permission_denied', ''));
    await editor.test();
    expect(editor.testSteps().length).toBeGreaterThan(0);
  });

  it('al guardar, la sesión abierta empieza a pedir la marca', async () => {
    const off = view();
    off.settings.enabled = false;
    await open(off);
    editor.patch({ enabled: true });
    api.saveSettings.and.returnValue(of(view()));
    expect(await draft.save()).toBeTrue();
    expect(api.saveSettings.calls.mostRecent().args[0].enabled).toBeTrue();
    expect(auth.updateStoreSettings).toHaveBeenCalledOnceWith({
      general: {},
      attendance: { enabled: true },
    });
    expect(draft.dirty()).toBeFalse();
  });

  it('cambiar el punto con la función encendida actualiza a quien tiene la sesión abierta', async () => {
    await open();
    session.refresh.calls.reset();
    editor.usePlace({ label: 'x'.repeat(400), latitude: 4.7, longitude: -74.1 });
    api.saveSettings.and.returnValue(of(view()));
    await draft.save();
    expect(api.saveSettings.calls.mostRecent().args[0].place_label?.length).toBe(255);
    expect(session.refresh).toHaveBeenCalledTimes(1);
  });

  it('apagarla guarda solo el interruptor; si falla, nada cambia', async () => {
    await open();
    editor.patch({ radius_m: 900, enabled: false });
    api.saveSettings.and.returnValue(throwError(() => new Error('x')));
    expect(await draft.save()).toBeFalse();
    expect(api.saveSettings.calls.mostRecent().args[0]).toEqual({
      ...view().settings,
      enabled: false,
    });
    expect(auth.updateStoreSettings).not.toHaveBeenCalled();
    expect(draft.dirty()).toBeTrue();
  });
});
