import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { provideMockStore } from '@ngrx/store/testing';

import { HospitalitySettingsForm } from './hospitality-settings-form.component';
import { HospitalitySettings } from '../../../../../../../core/models/store-settings.interface';

/** QUI-1063c — «payment_resubmit_minutes» goes out as a whole number, never when invalid. */
describe('HospitalitySettingsForm · payment_resubmit_minutes', () => {
  function build() {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        provideMockStore({ initialState: {} }),
      ],
    });
    const fixture = TestBed.createComponent(HospitalitySettingsForm);
    fixture.componentRef.setInput('settings', { payment_resubmit_minutes: 120 } as HospitalitySettings);
    const emitted: Partial<HospitalitySettings>[] = [];
    fixture.componentInstance.settingsChange.subscribe((v) => emitted.push(v));
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, emitted };
  }

  // `app-input` emits the typed text, so the control may hold a string.
  const type = (component: HospitalitySettingsForm, text: string) => {
    const control = component.resubmitMinutesControl;
    control.setValue(text as unknown as number);
    control.markAsDirty();
    component.onFieldChange();
  };

  afterEach(() => TestBed.resetTestingModule());

  it('envía 30 como número', () => {
    const { component, emitted, fixture } = build();
    type(component, '30');
    expect(emitted.at(-1)?.payment_resubmit_minutes).toBe(30);
    fixture.destroy();
  });

  for (const text of ['14', '1441', '30.5']) {
    it(`no envía ${text}`, () => {
      const { component, emitted, fixture } = build();
      type(component, text);
      expect(emitted.at(-1)).toBeDefined();
      expect(emitted.at(-1)?.payment_resubmit_minutes).toBeUndefined();
      expect(component.resubmitMinutesControl.invalid).toBeTrue();
      fixture.destroy();
    });
  }

  it('lo que se está escribiendo no se reescribe con su propio valor, y avisa si no se puede guardar', () => {
    const { component, emitted, fixture } = build();
    const valid: boolean[] = [];
    component.validChange.subscribe((value) => valid.push(value));
    const echo = () => {
      fixture.componentRef.setInput('settings', { payment_resubmit_minutes: 120, ...emitted.at(-1) });
      fixture.detectChanges();
    };

    component.fonturRateControl.setValue('2.0' as unknown as number);
    component.fonturRateControl.markAsDirty();
    component.onFieldChange();
    echo();
    expect(emitted.at(-1)?.fontur_rate_per_mil).toBe(2);
    expect(String(component.fonturRateControl.value)).toBe('2.0');
    expect(valid.at(-1)).toBeTrue();

    type(component, '14');
    expect(valid.at(-1)).toBeFalse();
    fixture.destroy();
  });
});
