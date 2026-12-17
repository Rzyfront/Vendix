import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { KdsStationsService } from '../../services/kds-stations.service';
import { KdsVoiceService, type KdsVoiceNotice } from '../../services/kds-voice.service';
import { KdsVoiceBarComponent } from './kds-voice-bar.component';

describe('KdsVoiceBarComponent (QUI-1272)', () => {
  const enabled = signal(true);
  const notice = signal<KdsVoiceNotice | null>(null);
  const selectedStationId = signal<number | null>(null);
  const isLoading = signal(false);

  const message = () =>
    TestBed.runInInjectionContext(() => new KdsVoiceBarComponent()).message();

  beforeEach(() => {
    enabled.set(true);
    notice.set(null);
    selectedStationId.set(null);
    isLoading.set(false);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: KdsVoiceService, useValue: { enabled, notice } },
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
});
