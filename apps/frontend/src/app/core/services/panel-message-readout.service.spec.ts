import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../store/auth/auth.facade';
import { PanelMessageReadoutService } from './panel-message-readout.service';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { VexiVoicePipelineService } from './vexi-voice-pipeline.service';

describe('PanelMessageReadoutService (QUI-1298 M2 + m1)', () => {
  let service: PanelMessageReadoutService;
  let prefs: PanelVoicePreferencesService;
  let pipeline: {
    primeAudio: jasmine.Spy;
    startTurn: jasmine.Spy;
    enqueue: jasmine.Spy;
    finishTurn: jasmine.Spy;
    speakWithDevice: jasmine.Spy;
  };

  const clearKeys = () => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PanelVoicePreferencesService.STORAGE_PREFIX)) {
        localStorage.removeItem(key);
      }
    }
  };

  beforeEach(() => {
    clearKeys();
    pipeline = {
      primeAudio: jasmine.createSpy('primeAudio'),
      startTurn: jasmine.createSpy('startTurn'),
      enqueue: jasmine.createSpy('enqueue'),
      finishTurn: jasmine.createSpy('finishTurn'),
      speakWithDevice: jasmine
        .createSpy('speakWithDevice')
        .and.resolveTo({ ok: true }),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthFacade, useValue: { user: signal({ id: 5 }) } },
        { provide: VexiVoicePipelineService, useValue: pipeline },
        PanelVoicePreferencesService,
        PanelMessageReadoutService,
      ],
    });
    service = TestBed.inject(PanelMessageReadoutService);
    prefs = TestBed.inject(PanelVoicePreferencesService);
  });

  afterEach(clearKeys);

  it('en modo «Voz de este equipo» lee localmente y nunca invoca synthesize()', async () => {
    prefs.setMode('device');
    const synthesize = jasmine.createSpy('synthesize');
    const startedTurns: string[] = [];

    await service.readMessage({
      turnPrefix: 'vex-msg:',
      messageId: 'm1',
      text: 'Ventas de hoy: diez pedidos.',
      isCurrent: () => true,
      synthesize,
      onStartTurn: (id) => startedTurns.push(id),
    });

    expect(synthesize).not.toHaveBeenCalled();
    expect(pipeline.speakWithDevice).toHaveBeenCalledTimes(1);
    expect(startedTurns.length).toBe(1);
    expect(startedTurns[0]).toContain('vex-msg:device:m1');
  });

  it('en automático con cupo agotado muestra el motivo específico y solo avisa una vez entre mensajes seguidos', async () => {
    prefs.setMode('auto');
    const notices: string[] = [];
    const quotaError = new HttpErrorResponse({
      status: 429,
      error: {
        error_code: 'voice_quota_exhausted',
        message: 'Se acabó la lectura en voz de este mes',
      },
    });

    await service.readMessage({
      turnPrefix: 'vex-msg:',
      messageId: 'm1',
      text: 'Primer mensaje',
      isCurrent: () => true,
      synthesize: () => throwError(() => quotaError),
      onStartTurn: () => undefined,
      onNotice: (msg) => notices.push(msg),
    });

    await service.readMessage({
      turnPrefix: 'vex-msg:',
      messageId: 'm2',
      text: 'Segundo mensaje',
      isCurrent: () => true,
      synthesize: () => throwError(() => quotaError),
      onStartTurn: () => undefined,
      onNotice: (msg) => notices.push(msg),
    });

    expect(pipeline.speakWithDevice).toHaveBeenCalledTimes(2);
    expect(prefs.activeSource()).toBe('device');
    expect(notices).toEqual([
      'Se acabó la lectura en voz de este mes. Leyendo con la voz del dispositivo.',
    ]);
  });

  it('en automático con voz fuera del plan usa el motivo del plan', async () => {
    prefs.setMode('auto');
    const notices: string[] = [];
    const planError = new HttpErrorResponse({
      status: 403,
      error: {
        error_code: 'voice_not_in_plan',
        message: 'Tu plan no incluye la lectura en voz de Vex.',
      },
    });

    await service.readMessage({
      turnPrefix: 'vex-design-msg:',
      messageId: 'm3',
      text: 'Cambié el fondo.',
      isCurrent: () => true,
      synthesize: () => throwError(() => planError),
      onStartTurn: () => undefined,
      onNotice: (msg) => notices.push(msg),
    });

    expect(notices).toEqual([
      'Tu plan no incluye la lectura en voz de Vex. Leyendo con la voz del dispositivo.',
    ]);
  });

  it('en modo Vendix reproduce segmentos y reinicia la fuente activa', async () => {
    prefs.setMode('auto');
    prefs.markFallbackToDevice('previo');

    await service.readMessage({
      turnPrefix: 'vex-msg:',
      messageId: 'm4',
      text: 'Todo listo.',
      isCurrent: () => true,
      synthesize: () =>
        of({
          segments: [
            { index: 0, audio_base64: 'QUJD', content_type: 'audio/mpeg' },
          ],
          complete: true,
        }),
      onStartTurn: () => undefined,
    });

    expect(prefs.activeSource()).toBe('vendix');
    expect(pipeline.startTurn).toHaveBeenCalledTimes(1);
    expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
    expect(pipeline.finishTurn).toHaveBeenCalledTimes(1);
  });
});
