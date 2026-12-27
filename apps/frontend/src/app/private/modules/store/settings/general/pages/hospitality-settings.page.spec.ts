import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Subject } from 'rxjs';

import { HospitalitySettingsPage } from './hospitality-settings.page';
import { GeneralSettingsStore } from '../services/general-settings.store';
import { StoreSettingsService } from '../services/store-settings.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ConfigFacade } from '../../../../../../core/store/config';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { HospitalitySettings, StoreSettings } from '../../../../../../core/models/store-settings.interface';

/** QUI-1441 — a Hotelería tab left open never brings back an RNT changed in Datos fiscales. */
describe('HospitalitySettingsPage · RNT', () => {
  const PAUSE_MS = 600;
  let responses: Subject<{ data: Partial<StoreSettings> }>[];
  let saveSettingsNow: jasmine.Spy;
  let store: GeneralSettingsStore;
  /** What the form emits on any change: every valid field, the RNT included. */
  let change: (patch: Partial<HospitalitySettings>) => void;

  const sent = () => saveSettingsNow.calls.mostRecent().args[0].hospitality;
  const answer = (index: number, rnt_number: string) =>
    responses[index].next({ data: { hospitality: { rnt_number } as HospitalitySettings } });

  beforeEach(() => {
    jasmine.clock().install();
    responses = [];
    saveSettingsNow = jasmine.createSpy('saveSettingsNow').and.callFake(() => {
      const response = new Subject<{ data: Partial<StoreSettings> }>();
      responses.push(response);
      return response;
    });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        GeneralSettingsStore,
        { provide: ActivatedRoute, useValue: { snapshot: { fragment: null } } },
        { provide: StoreSettingsService, useValue: { saveSettingsNow } },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: ConfigFacade, useValue: { getCurrentConfig: () => null } },
        {
          provide: AuthFacade,
          useValue: { isRestaurant: signal(false), isHospitality: signal(true), isGym: signal(false) },
        },
        { provide: InvoicingService, useValue: {} },
        { provide: DialogService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(HospitalitySettingsPage, { set: { template: '', imports: [], styleUrls: [] } });
    store = TestBed.inject(GeneralSettingsStore);
    store.settings.set({ hospitality: { check_out_time: '12:00', rnt_number: '12345' } } as StoreSettings);
    const page = TestBed.createComponent(HospitalitySettingsPage).componentInstance as unknown as {
      queueSave(patch: Partial<HospitalitySettings>): void;
    };
    change = (patch) => page.queueSave(patch);
  });

  afterEach(() => jasmine.clock().uninstall());

  it('cambiar la hora de salida no envía el RNT y muestra el que quedó guardado', () => {
    change({ check_out_time: '11:00', rnt_number: '12345' });
    jasmine.clock().tick(PAUSE_MS);

    expect(sent().check_out_time).toBe('11:00');
    expect('rnt_number' in sent()).toBeFalse();

    answer(0, '67890');
    expect(store.settings().hospitality).toEqual(
      jasmine.objectContaining({ check_out_time: '11:00', rnt_number: '67890' }),
    );
  });

  it('el RNT escrito o borrado aquí sí se envía', () => {
    change({ rnt_number: '555' });
    jasmine.clock().tick(PAUSE_MS);
    expect(sent().rnt_number).toBe('555');

    change({ rnt_number: '' });
    jasmine.clock().tick(PAUSE_MS);
    expect(sent().rnt_number).toBe('');
  });

  it('volver al mismo número antes de guardar es no haberlo cambiado', () => {
    change({ rnt_number: '1234' });
    change({ rnt_number: '12345' });
    jasmine.clock().tick(PAUSE_MS);
    expect('rnt_number' in sent()).toBeFalse();
  });

  it('una respuesta que llega tarde no pisa lo que se está escribiendo', () => {
    change({ check_out_time: '11:00', rnt_number: '12345' });
    jasmine.clock().tick(PAUSE_MS);
    change({ rnt_number: '555' });
    answer(0, '67890');
    expect(store.settings().hospitality?.rnt_number).toBe('12345');

    jasmine.clock().tick(PAUSE_MS);
    expect(sent().rnt_number).toBe('555');
  });
});
