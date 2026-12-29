import { ChangeDetectionStrategy, Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { BrowserSpeechService } from '../../../../../../core/services/browser-speech.service';
import { type VoiceUsage, VoiceUsageService } from '../../../../../../core/services/voice-usage.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { PanelVoiceSelectorComponent } from '../../../../../../shared/components/panel-voice-selector/panel-voice-selector.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { StoreSettingsService } from '../../general/services/store-settings.service';
import { SettingsDraftService } from '../settings-draft.service';
import { VoiceEditor } from './voice.editor';

/** La voz de este equipo tiene sus propias pruebas. */
@Component({
  selector: 'app-panel-voice-selector',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: '',
})
class DeviceVoiceStub {}

/**
 * QUI-1466 · Como dueño en Configuración › Voz, quiero elegir la voz de toda la
 * tienda sabiendo cuánto gasta, para decidir yo si se usa saldo de IA.
 */
describe('VoiceEditor', () => {
  let fixture: ComponentFixture<VoiceEditor>;
  let saveSettingsNow: jasmine.Spy;
  let drafts: SettingsDraftService;
  let settings: Record<string, unknown>;

  const el = () => fixture.nativeElement as HTMLElement;
  const tap = async (target: HTMLElement | null | undefined) => {
    target!.click();
    await fixture.whenStable();
  };
  const option = (mode: string) => el().querySelector<HTMLElement>(`[data-testid="voice-mode-${mode}"]`);

  beforeEach(async () => {
    settings = { general: { name: 'Norte' } };
    saveSettingsNow = jasmine.createSpy('saveSettingsNow').and.callFake((changes: object) => {
      settings = { ...settings, ...changes };
      return of({ data: settings });
    });
    const usage: VoiceUsage = { enabled: true, used: 600, balance: { tokens: 6_400_000, from: 'window', paused: null }, minuteTokens: 320_000 };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreSettingsService, useValue: { getSettings: () => of({ data: settings }), saveSettingsNow } },
        { provide: AuthFacade, useValue: { updateStoreLogo: () => undefined, updateStoreSlug: () => undefined } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: VoiceUsageService, useValue: { usage: signal(usage), load: () => Promise.resolve(usage) } },
        {
          provide: BrowserSpeechService,
          useValue: {
            supported: signal(true),
            voicesLoaded: signal(true),
            hasSpanishVoices: signal(true),
            voices: signal([]),
            resolveVoice: () => null,
            unlock: () => undefined,
          },
        },
      ],
    });
    TestBed.overrideComponent(VoiceEditor, {
      remove: { imports: [PanelVoiceSelectorComponent] },
      add: { imports: [DeviceVoiceStub] },
    });
    fixture = TestBed.createComponent(VoiceEditor);
    drafts = TestBed.inject(SettingsDraftService);
    await fixture.whenStable();
  });

  it('empieza en la del dispositivo y muestra lo gastado y lo que queda', () => {
    expect(option('device')!.getAttribute('aria-checked')).toBe('true');
    expect(el().textContent).toContain('10 min');
    expect(el().textContent).toContain('que alcanza para 20 min de voz');
    expect(drafts.dirty()).toBeFalse();
  });

  it('activar la de Vendix pregunta primero y al guardar envía solo la voz', async () => {
    await tap(option('vendix'));
    expect(drafts.dirty()).toBeFalse();

    await tap([...el().querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Activar'));
    expect(drafts.dirty()).toBeTrue();
    expect(await drafts.save()).toBeTrue();
    expect(saveSettingsNow).toHaveBeenCalledOnceWith({ voice: { default_mode: 'vendix' } });
    await fixture.whenStable();
    expect(option('vendix')!.getAttribute('aria-checked')).toBe('true');
  });
});
