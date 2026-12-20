import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../store/auth/auth.facade';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { autoFallbackNotice } from './voice-readout.types';

describe('PanelVoicePreferencesService (QUI-1298)', () => {
  const currentUser = signal<{ id: number } | null>({ id: 101 });

  const clearKeys = () => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PanelVoicePreferencesService.STORAGE_PREFIX)) {
        localStorage.removeItem(key);
      }
    }
  };

  beforeEach(() => {
    clearKeys();
    currentUser.set({ id: 101 });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { user: currentUser } },
        PanelVoicePreferencesService,
      ],
    });
  });

  afterEach(clearKeys);

  it('arranca por defecto en voz Vendix para Vex y Vexi en el panel', () => {
    const service = TestBed.inject(PanelVoicePreferencesService);
    expect(service.mode()).toBe('vendix');
    expect(service.activeSource()).toBe('vendix');
    expect(service.rate()).toBe(1);
    expect(service.volume()).toBe(80);
  });

  it('conserva la preferencia por usuario y equipo al recargar', () => {
    const service = TestBed.inject(PanelVoicePreferencesService);
    service.setMode('device');
    service.setVoiceURI('Soledad::es-CO');
    service.setRate(1.3);
    service.setVolume(65);

    const reloaded = TestBed.runInInjectionContext(() => new PanelVoicePreferencesService());
    expect(reloaded.mode()).toBe('device');
    expect(reloaded.voiceURI()).toBe('Soledad::es-CO');
    expect(reloaded.rate()).toBe(1.3);
    expect(reloaded.volume()).toBe(65);
  });

  it('separa preferencias entre dos usuarios distintos en el mismo equipo', () => {
    const service = TestBed.inject(PanelVoicePreferencesService);
    service.setMode('auto');

    currentUser.set({ id: 202 });
    TestBed.flushEffects();
    expect(service.mode()).toBe('vendix');

    service.setMode('device');
    currentUser.set({ id: 101 });
    TestBed.flushEffects();
    expect(service.mode()).toBe('auto');
  });

  it('el aviso del modo automático sale una vez por cambio de voz y sin doble punto', () => {
    const service = TestBed.inject(PanelVoicePreferencesService);
    service.setMode('auto');
    const notice = autoFallbackNotice('Tu plan no incluye la voz de Vexi.');

    expect(notice).toBe('Tu plan no incluye la voz de Vexi. Leyendo con la voz de este equipo.');
    expect(service.markFallbackToDevice(notice)).toBeTrue();
    expect(service.markFallbackToDevice(notice)).toBeFalse();

    // La voz Vendix volvió a sonar: el próximo respaldo se avisa de nuevo.
    service.resetActiveSource();
    expect(service.markFallbackToDevice(notice)).toBeTrue();
  });
});
