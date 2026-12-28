import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AuthFacade } from '../store/auth/auth.facade';
import { BrowserSpeechService } from './browser-speech.service';
import { PanelVoicePreferencesService } from './panel-voice-preferences.service';
import { PanelVoiceTestService } from './panel-voice-test.service';
import { VexiVoicePipelineService } from './vexi-voice-pipeline.service';

describe('PanelVoiceTestService (QUI-1298 M3)', () => {
  let service: PanelVoiceTestService;
  let prefs: PanelVoicePreferencesService;
  let http: HttpTestingController;
  let browserSpeech: {
    unlock: jasmine.Spy;
    speak: jasmine.Spy;
  };
  let pipeline: {
    primeAudio: jasmine.Spy;
    startTurn: jasmine.Spy;
    enqueue: jasmine.Spy;
    finishTurn: jasmine.Spy;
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
    browserSpeech = {
      unlock: jasmine.createSpy('unlock'),
      speak: jasmine.createSpy('speak').and.resolveTo({ ok: true }),
    };
    pipeline = {
      primeAudio: jasmine.createSpy('primeAudio'),
      startTurn: jasmine.createSpy('startTurn'),
      enqueue: jasmine.createSpy('enqueue'),
      finishTurn: jasmine.createSpy('finishTurn'),
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: { user: signal({ id: 7 }) } },
        { provide: BrowserSpeechService, useValue: browserSpeech },
        { provide: VexiVoicePipelineService, useValue: pipeline },
        PanelVoicePreferencesService,
        PanelVoiceTestService,
      ],
    });
    service = TestBed.inject(PanelVoiceTestService);
    prefs = TestBed.inject(PanelVoicePreferencesService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    clearKeys();
  });

  it('prueba Vexi contra POST /store/ai-chat/speech (no /store/vex/speech)', async () => {
    prefs.setMode('vendix');

    const pending = service.test('vexi');
    const req = http.expectOne((r) => r.url.endsWith('/store/ai-chat/speech'));
    expect(req.request.method).toBe('POST');
    req.flush({
      data: {
        segments: [
          { index: 0, audio_base64: 'QUJD', content_type: 'audio/mpeg' },
        ],
      },
    });
    await pending;

    expect(pipeline.startTurn).toHaveBeenCalledTimes(1);
    expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
    expect(pipeline.finishTurn).toHaveBeenCalledTimes(1);
    expect(prefs.activeSource()).toBe('vendix');
    expect(service.notice()).toBeNull();
  });

  it('prueba Vex contra POST /store/vex/speech', async () => {
    prefs.setMode('vendix');

    const pending = service.test('vex');
    const req = http.expectOne((r) => r.url.endsWith('/store/vex/speech'));
    req.flush({
      data: {
        segments: [
          { index: 0, audio_base64: 'QUJD', content_type: 'audio/mpeg' },
        ],
      },
    });
    await pending;

    expect(pipeline.enqueue).toHaveBeenCalledTimes(1);
  });

  it('en modo «Voz de este equipo» nunca hace llamadas HTTP al servidor', async () => {
    prefs.setMode('device');

    await service.test('vexi');

    http.expectNone(() => true);
    expect(browserSpeech.speak).toHaveBeenCalledTimes(1);
    expect(service.notice()).toBeNull();
  });

  it('en automático, un 403 de permisos o Vex apagado NO marca respaldo ni cambia el indicador a equipo', async () => {
    prefs.setMode('auto');

    const pending = service.test('vex');
    const req = http.expectOne((r) => r.url.endsWith('/store/vex/speech'));
    req.flush(
      {
        error_code: 'AI_AGENT_004',
        message: 'Vex está desactivado para esta tienda.',
      },
      { status: 403, statusText: 'Forbidden' },
    );
    await pending;

    expect(prefs.activeSource()).toBe('vendix');
    expect(prefs.fallbackNotice()).toBeNull();
    expect(browserSpeech.speak).not.toHaveBeenCalled();
    expect(service.notice()).toContain('Vex está desactivado');
  });

  it('en automático, un 401 NO marca respaldo', async () => {
    prefs.setMode('auto');

    const pending = service.test('vexi');
    const req = http.expectOne((r) => r.url.endsWith('/store/ai-chat/speech'));
    req.flush({ message: 'No autenticado' }, { status: 401, statusText: 'Unauthorized' });
    await pending;

    expect(prefs.activeSource()).toBe('vendix');
    expect(browserSpeech.speak).not.toHaveBeenCalled();
  });

  it('en automático, ante cupo agotado (429 voice_quota_exhausted) pasa a la voz del equipo con aviso claro', async () => {
    prefs.setMode('auto');

    const pending = service.test('vexi');
    const req = http.expectOne((r) => r.url.endsWith('/store/ai-chat/speech'));
    req.flush(
      {
        error_code: 'voice_quota_exhausted',
        message: 'Se acabó la lectura en voz de este mes',
      },
      { status: 429, statusText: 'Too Many Requests' },
    );
    await pending;

    expect(prefs.activeSource()).toBe('device');
    expect(browserSpeech.speak).toHaveBeenCalledTimes(1);
    expect(service.notice()).toBe(
      'Se acabó la lectura en voz de este mes. Leyendo con la voz del dispositivo.',
    );
  });
});
