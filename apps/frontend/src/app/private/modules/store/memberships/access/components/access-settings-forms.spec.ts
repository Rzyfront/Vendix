import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideMockStore } from '@ngrx/store/testing';

import type { MembershipSettings } from '../../../../../../core/models/store-settings.interface';
import { AccessDeviceFormComponent } from './access-device-form/access-device-form.component';
import { CapacitySettingsFormComponent, capacityOf } from './capacity-settings-form/capacity-settings-form.component';

type Settings = Partial<MembershipSettings>;

describe('Zona Fit · formularios de acceso', () => {
  beforeEach(() =>
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({ initialState: {} }),
      ],
    }),
  );

  async function build<T extends CapacitySettingsFormComponent | AccessDeviceFormComponent>(
    type: new () => T,
    settings: Settings,
  ) {
    const fixture = TestBed.createComponent<T>(type);
    let current = settings;
    const emitted: Settings[] = [];
    const show = async () => {
      fixture.componentRef.setInput('settings', current);
      await fixture.whenStable();
    };
    fixture.componentInstance.settingsChange.subscribe((patch) => {
      emitted.push(patch);
      current = { ...current, ...patch };
    });
    await show();
    const root = fixture.nativeElement as HTMLElement;
    const click = async (text: string) => {
      const target = Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
        (el) => el.textContent?.trim() === text || el.getAttribute('aria-label') === text,
      );
      target!.click();
      await show();
    };
    const type_ = async (label: string, value: string) => {
      const input = root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await show();
    };
    return { fixture, root, emitted, click, type: type_, current: () => current };
  }

  it('sin nada guardado, muestra los valores de siempre', () => {
    expect(capacityOf(undefined)).toEqual({
      capacity_control_enabled: false,
      max_capacity: 0,
      turnstile_mode: false,
      auto_leveling_enabled: false,
      auto_leveling_interval_hours: 2,
      re_entry_mode: 'warn',
      re_entry_window_hours: 2,
    });
  });

  it('el torniquete apaga la nivelación automática', async () => {
    const form = await build(CapacitySettingsFormComponent, { auto_leveling_enabled: true });
    expect(form.root.textContent).toContain('Intervalo de nivelación');
    await form.click('Modo torniquete');
    expect(form.emitted).toEqual([{ turnstile_mode: true, auto_leveling_enabled: false }]);
    expect(form.root.textContent).not.toContain('Nivelación automática');
  });

  it('el lector con SDK no se puede guardar hasta tener proveedor y dirección', async () => {
    const form = await build(AccessDeviceFormComponent, { qr_kiosk_mode: true });
    const valid: boolean[] = [];
    form.fixture.componentInstance.validChange.subscribe((value) => valid.push(value));

    await form.click('Template + SDK');
    expect(valid.at(-1)).toBeFalse();
    await form.click('ZKTeco');
    await form.type('Dirección del lector', 'lector');
    expect(valid.at(-1)).toBeFalse();
    await form.type('Dirección del lector', 'http://192.168.1.50:8080/identify');
    expect(valid.at(-1)).toBeTrue();
    await form.type('Espera del lector en milisegundos', '50');
    expect(valid.at(-1)).toBeFalse();
    await form.type('Espera del lector en milisegundos', '5000');

    expect(form.current().fingerprint_device).toEqual({
      reader_type: 'template_sdk',
      sdk_provider: 'zkteco',
      endpoint: 'http://192.168.1.50:8080/identify',
      api_key_ref: undefined,
      timeout_ms: 5000,
      verify_timeout_ms: undefined,
    });
    expect(form.current().qr_kiosk_mode).toBeTrue();

    await form.click('ID directo');
    expect(valid.at(-1)).toBeTrue();
    expect(form.current().fingerprint_device).toEqual({ reader_type: 'id_wrapper' });
  });

  it('cambiar el kiosco no toca el lector guardado', async () => {
    const form = await build(AccessDeviceFormComponent, {
      fingerprint_device: { reader_type: 'template_sdk', sdk_provider: 'zkteco', endpoint: 'http://a/b' },
    });
    expect(form.root.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe('http://a/b');
    await form.click('Escáner QR siempre activo (kiosko)');
    expect(form.emitted).toEqual([{ qr_kiosk_mode: true }]);
  });
});
