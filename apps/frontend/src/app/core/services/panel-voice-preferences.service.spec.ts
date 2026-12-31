import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../store/auth/auth.facade';
import { StoreVoiceModeService } from './store-voice-mode.service';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { type VoiceReadoutMode, autoFallbackNotice } from './voice-readout.types';

describe('PanelVoicePreferencesService (QUI-1298)', () => {
  const currentUser = signal<{ id: number; created_at?: string } | null>({ id: 101 });

  const storeMode = signal<VoiceReadoutMode>('device');

  const clearKeys = () => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('vendix:panel-voice/')) {
        localStorage.removeItem(key);
      }
    }
  };

  beforeEach(() => {
    clearKeys();
    currentUser.set({ id: 101 });
    storeMode.set('device');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { user: currentUser } },
        { provide: StoreVoiceModeService, useValue: { mode: storeMode } },
        PanelVoicePreferencesService,
      ],
    });
  });

  afterEach(clearKeys);

  it('arranca en la voz del dispositivo, que es gratis (QUI-1466)', () => {
    const service = TestBed.inject(PanelVoicePreferencesService);
    expect(service.mode()).toBe('device');
    expect(service.inherited()).toBeTrue();
    expect(service.activeSource()).toBe('device');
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
    expect(service.mode()).toBe('device');

    service.setMode('device');
    currentUser.set({ id: 101 });
    TestBed.flushEffects();
    expect(service.mode()).toBe('auto');
  });

  it('el aviso del modo automático sale una vez por cambio de voz y sin doble punto', () => {
    const service = TestBed.inject(PanelVoicePreferencesService);
    service.setMode('auto');
    const notice = autoFallbackNotice('Tu plan no incluye la voz de Vexi.');

    expect(notice).toBe('Tu plan no incluye la voz de Vexi. Leyendo con la voz del dispositivo.');
    expect(service.markFallbackToDevice(notice)).toBeTrue();
    expect(service.markFallbackToDevice(notice)).toBeFalse();

    // La voz Vendix volvió a sonar: el próximo respaldo se avisa de nuevo.
    service.resetActiveSource();
    expect(service.markFallbackToDevice(notice)).toBeTrue();
  });

  it('usa la voz de la tienda hasta que este equipo elija la suya', () => {
    const service = TestBed.inject(PanelVoicePreferencesService);
    // Mover el volumen no es elegir una voz.
    service.setVolume(40);
    storeMode.set('auto');
    expect(service.mode()).toBe('auto');

    service.setMode('device');
    expect(service.mode()).toBe('device');
    expect(service.inherited()).toBeFalse();

    service.useStoreMode();
    expect(service.mode()).toBe('auto');
  });

  describe('al pasar de la versión anterior', () => {
    const before = (prefs: object) => {
      localStorage.setItem(`${PanelVoicePreferencesService.LEGACY_STORAGE_PREFIX}:u:101`, JSON.stringify(prefs));
      return TestBed.inject(PanelVoicePreferencesService);
    };

    it('conserva la voz de quien la eligió a propósito, sin avisarle nada', () => {
      const service = before({ mode: 'auto', rate: 1.2, volume: 50 });
      expect(service.mode()).toBe('auto');
      expect(service.rate()).toBe(1.2);
      expect(service.moved()).toBeFalse();
    });

    it('pasa a la del dispositivo a quien tenía la de Vendix y avisa una sola vez', () => {
      const service = before({ mode: 'vendix', volume: 50 });
      expect(service.mode()).toBe('device');
      expect(service.volume()).toBe(50);
      expect(service.moved()).toBeTrue();

      service.acknowledgeMove();
      const reloaded = TestBed.runInInjectionContext(() => new PanelVoicePreferencesService());
      expect(reloaded.mode()).toBe('device');
      expect(reloaded.moved()).toBeFalse();
    });

    it('sin nada guardado avisa a quien ya usaba Vendix, no a un usuario nuevo', () => {
      currentUser.set({ id: 101, created_at: '2026-11-02T15:00:00.000Z' });
      expect(TestBed.inject(PanelVoicePreferencesService).moved()).toBeTrue();

      currentUser.set({ id: 202, created_at: '2027-01-15T15:00:00.000Z' });
      TestBed.flushEffects();
      expect(TestBed.inject(PanelVoicePreferencesService).moved()).toBeFalse();
    });

    it('la sensibilidad del modo en vivo empieza en normal y se conserva (QUI-1540)', () => {
      const prefs = TestBed.inject(PanelVoicePreferencesService);
      expect(prefs.sensitivity()).toBe('normal');
      prefs.setSensitivity('low');
      const reloaded = TestBed.runInInjectionContext(() => new PanelVoicePreferencesService());
      expect(reloaded.sensitivity()).toBe('low');
    });

    it('quien vuelve a la de Vendix la conserva', () => {
      before({ mode: 'vendix' }).setMode('vendix');
      const reloaded = TestBed.runInInjectionContext(() => new PanelVoicePreferencesService());
      expect(reloaded.mode()).toBe('vendix');
      expect(reloaded.moved()).toBeFalse();
    });
  });
});
