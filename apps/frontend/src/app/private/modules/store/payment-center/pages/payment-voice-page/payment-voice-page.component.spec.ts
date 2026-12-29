import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of, throwError } from 'rxjs';
import type { PaymentVoiceSettings } from '../../../../../../core/models/store-settings.interface';
import { BrowserSpeechService } from '../../../../../../core/services/browser-speech.service';
import { PaymentVoicePreferencesService } from '../../../../../../core/services/payment-voice/payment-voice-preferences.service';
import { PaymentVoiceService } from '../../../../../../core/services/payment-voice/payment-voice.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { PaymentVoiceDeviceComponent } from '../../../../../../shared/components/payment-voice-device/payment-voice-device.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { StoreSettingsService } from '../../../settings/general/services/store-settings.service';
import { PaymentVoicePageComponent } from './payment-voice-page.component';

const KEY = 'vendix:payment-voice/v1';

describe('PaymentVoicePageComponent (QUI-1465)', () => {
  let save: jasmine.Spy;
  let test: jasmine.Spy;
  let error: jasmine.Spy;
  let mayEdit: boolean;
  let mayHear: boolean;
  const saved = signal<{ payment_voice?: PaymentVoiceSettings }>({});
  const spanish = signal(true);

  beforeEach(() => {
    localStorage.removeItem(KEY);
    mayEdit = true;
    mayHear = true;
    saved.set({});
    spanish.set(true);
    save = jasmine.createSpy('save').and.returnValue(of({}));
    test = jasmine.createSpy('test').and.resolveTo('spoken');
    error = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      imports: [PaymentVoicePageComponent],
      providers: [
        { provide: AuthFacade, useValue: { hasPermission: (name: string) => (name === 'store:orders:read' ? mayHear : mayEdit) } },
        { provide: StoreSettingsFacade, useValue: { settings: saved } },
        { provide: StoreSettingsService, useValue: { saveSettingsNow: save } },
        { provide: ToastService, useValue: { error } },
        { provide: PaymentVoiceService, useValue: { test, testing: signal(false) } },
        {
          provide: BrowserSpeechService,
          useValue: {
            supported: signal(true),
            voicesLoaded: signal(true),
            hasSpanishVoices: spanish,
            voices: signal([]),
            resolveVoice: () => null,
          },
        },
      ],
    });
  });
  afterEach(() => localStorage.removeItem(KEY));

  const render = () => {
    const fixture = TestBed.createComponent(PaymentVoicePageComponent);
    fixture.detectChanges();
    return { page: fixture.componentInstance, root: fixture.nativeElement as HTMLElement, fixture };
  };

  it('starts off, and shows what it says only once it is on', () => {
    const { page, root, fixture } = render();
    expect(page.store().enabled).toBeFalse();
    expect(root.querySelector('[role="radiogroup"]')).toBeNull();
    saved.set({ payment_voice: { enabled: true } });
    fixture.detectChanges();
    const chosen = root.querySelector('[role="radio"][aria-checked="true"]');
    expect(chosen?.textContent).toContain('Solo el valor');
  });

  it('saves only what changed', () => {
    const { page } = render();
    page.toggle('enabled', true);
    expect(save).toHaveBeenCalledOnceWith({ payment_voice: { enabled: true } });
    page.toggle('announce_review', true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('offers a switch for each announcement, and the review ones can be turned off', () => {
    saved.set({ payment_voice: { enabled: true } });
    const { page, root } = render();
    expect(root.textContent).toContain('Pagos confirmados');
    expect(root.textContent).toContain('Pagos repetidos');
    expect(root.textContent).toContain('Pagos que hay que revisar');
    for (const reason of ['no coincide con la venta', 'el aviso del banco no llega', 'la foto parece editada']) {
      expect(root.textContent).toContain(reason);
    }
    page.toggle('announce_repeated', false);
    expect(save).toHaveBeenCalledOnceWith({ payment_voice: { announce_repeated: false } });
  });

  it('a failed save goes back to what the store has', async () => {
    save.and.returnValue(throwError(() => new Error('x')));
    const { page, fixture } = render();
    page.selectDetail('customer');
    await fixture.whenStable();
    expect(page.store().detail).toBe('amount');
    expect(error).toHaveBeenCalled();
  });

  it('without permission the store settings are read only', () => {
    mayEdit = false;
    render().page.toggle('enabled', true);
    expect(save).not.toHaveBeenCalled();
  });

  it('offers the sound of this device only to who may hear payments, and says what stays silent', () => {
    const { root } = render();
    expect(root.textContent).toContain('la cuota inicial de una venta a crédito');
    expect(root.textContent).toContain('los depósitos y anticipos de una reserva o una estación');
    mayHear = false;
    expect(render().root.querySelector('app-payment-voice-device')).toBeNull();
  });

  it('QUI-1488: «por verificar» follows the confirmed payments until the store chooses', () => {
    saved.set({ payment_voice: { enabled: true, announce_confirmed: false } });
    const { page } = render();
    expect(page.store().announce_unverified).toBeFalse();
    page.toggle('announce_unverified', true);
    expect(save).toHaveBeenCalledOnceWith({ payment_voice: { announce_unverified: true } });
  });

  it('volume and "announce everything" are saved on this device', () => {
    render();
    const preferences = TestBed.inject(PaymentVoicePreferencesService);
    preferences.update({ volume: 40, announceAll: true });
    expect(new PaymentVoicePreferencesService().current()).toEqual(
      jasmine.objectContaining({ volume: 40, announceAll: true, enabled: true }),
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('without a Spanish voice it explains it, and «Probar» leaves the text', async () => {
    spanish.set(false);
    test.and.resolveTo('no_spanish_voice');
    const { fixture, root } = render();
    expect(root.textContent).toContain('no tiene una voz en español');
    const device = fixture.debugElement.query(By.directive(PaymentVoiceDeviceComponent))
      .componentInstance as PaymentVoiceDeviceComponent;
    await device.test();
    expect(device.testNotice()).toBe('Pago confirmado: cuarenta y cinco mil pesos');
  });
});
