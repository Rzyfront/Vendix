import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type VoiceUsage, VoiceUsageService } from '../../../../../../../core/services/voice-usage.service';
import { KdsStationsService } from '../../services/kds-stations.service';
import { KdsVoicePreferencesService } from '../../services/kds-voice-preferences.service';
import { KdsVoiceService, type KdsVoiceNotice } from '../../services/kds-voice.service';
import { KdsVoiceBarComponent } from './kds-voice-bar.component';

describe('KdsVoiceBarComponent (QUI-1272)', () => {
  const enabled = signal(true);
  const notice = signal<KdsVoiceNotice | null>(null);
  const activeSource = signal<'vendix' | 'device'>('vendix');
  const mode = signal<'vendix' | 'device' | 'auto'>('auto');
  const selectedStationId = signal<number | null>(null);
  const isLoading = signal(false);

  const createBar = () =>
    TestBed.runInInjectionContext(() => new KdsVoiceBarComponent());
  const message = () => createBar().message();

  beforeEach(() => {
    enabled.set(true);
    notice.set(null);
    activeSource.set('vendix');
    mode.set('auto');
    selectedStationId.set(null);
    isLoading.set(false);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: KdsVoiceService, useValue: { enabled, notice, activeSource } },
        { provide: KdsStationsService, useValue: { selectedStationId, isLoading } },
      ],
    });
  });

  it('encendida y sin estación (no cargaron) explica por qué no habla', () => {
    expect(message()).toContain('no hay una estación');
  });

  it('no avisa mientras las estaciones cargan, con estación ni con la voz apagada', () => {
    isLoading.set(true);
    expect(message()).toBeNull();

    isLoading.set(false);
    selectedStationId.set(1);
    expect(message()).toBeNull();

    selectedStationId.set(null);
    enabled.set(false);
    expect(message()).toBeNull();
  });

  it('con estación muestra el aviso de la voz', () => {
    selectedStationId.set(1);
    notice.set({ kind: 'problem', message: 'Sin cupo' });
    expect(message()).toBe('Sin cupo');
  });

  it('indica la voz activa cuando la voz está encendida', () => {
    activeSource.set('device');
    expect(createBar().activeSourceChip()).toBe('Voz del dispositivo · gratis');
    enabled.set(false);
    expect(createBar().activeSourceChip()).toBeNull();
  });

  describe('volver a la Voz de Vendix (QUI-1466)', () => {
    const setMode = jasmine.createSpy('setMode');

    /** Toca «Volver a la Voz de Vendix» y devuelve la barra con el gasto a la vista. */
    const askWith = async (usage: VoiceUsage) => {
      setMode.calls.reset();
      TestBed.overrideProvider(KdsVoiceService, {
        useValue: { available: signal(true), enabled, notice, activeSource, setMode },
      });
      TestBed.overrideProvider(KdsVoicePreferencesService, {
        useValue: { mode: signal('device'), moved: signal(true), acknowledgeMove: () => undefined },
      });
      TestBed.overrideProvider(VoiceUsageService, { useValue: { load: () => Promise.resolve(usage) } });
      const fixture = TestBed.createComponent(KdsVoiceBarComponent);
      await fixture.whenStable();
      const el = fixture.nativeElement as HTMLElement;
      const button = (label: string) =>
        [...el.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
      button('Volver a la Voz de Vendix')!.click();
      await fixture.whenStable();
      return { el, button };
    };

    it('con saldo dice cuánto queda y deja activarla', async () => {
      const { el, button } = await askWith({ enabled: true, used: 600, balance: { tokens: 6_400_000, from: 'window', paused: null }, minuteTokens: 320_000 });
      expect(el.textContent).toContain('que alcanza para 20 min de voz');
      button('Activar la Voz de Vendix')!.click();
      expect(setMode).toHaveBeenCalledOnceWith('vendix');
    });

    it('sin saldo o sin plan lo dice y no ofrece activarla', async () => {
      const { el, button } = await askWith({ enabled: true, used: 1800, balance: { tokens: 0, from: 'window', paused: 'La IA de tu tienda vuelve en 2 h.' }, minuteTokens: 320_000 });
      expect(el.textContent).toContain('vuelve en 2 h');
      expect(button('Activar la Voz de Vendix')).toBeUndefined();
    });
  });
});
