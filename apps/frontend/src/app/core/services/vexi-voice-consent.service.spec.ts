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
import { VexiRealtimeService } from './vexi-realtime.service';
import { VexiVoiceConsentService } from './vexi-voice-consent.service';
import { VexiVoicePipelineService } from './vexi-voice-pipeline.service';
import { VexiVoiceSafetyService } from './vexi-voice-safety.service';

describe('VexiVoiceConsentService (QUI-1298 M1)', () => {
  let service: VexiVoiceConsentService;
  let prefs: PanelVoicePreferencesService;
  let http: HttpTestingController;

  const clearKeys = () => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PanelVoicePreferencesService.STORAGE_PREFIX)) {
        localStorage.removeItem(key);
      }
    }
  };

  beforeEach(() => {
    clearKeys();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: { user: signal({ id: 33 }) } },
        { provide: VexiVoiceSafetyService, useValue: { epoch: signal(0), holdForConsent: () => undefined, releaseConsent: () => undefined } },
        {
          provide: VexiVoicePipelineService,
          useValue: {
            recording: signal(false),
            speaking: signal(false),
            interrupt: () => undefined,
          },
        },
        {
          provide: VexiRealtimeService,
          useValue: {
            state: signal('idle'),
            speaking: signal(false),
            active: () => false,
          },
        },
        {
          provide: BrowserSpeechService,
          useValue: { stop: () => undefined, speakConsent: async () => undefined },
        },
        PanelVoicePreferencesService,
        VexiVoiceConsentService,
      ],
    });
    service = TestBed.inject(VexiVoiceConsentService);
    prefs = TestBed.inject(PanelVoicePreferencesService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    clearKeys();
  });

  function stageRecording() {
    let stopListener: (() => void) | null = null;
    const fakeRecorder = {
      mimeType: 'audio/webm',
      addEventListener: (_event: string, cb: () => void) => {
        stopListener = cb;
      },
      stop: () => stopListener?.(),
    };
    const svc = service as any;
    svc.recorder = fakeRecorder;
    svc.session = 'sess-1';
    svc.started = Date.now() - 1000;
    svc.chunks = [new Blob([new Uint8Array(2048)], { type: 'audio/webm' })];
    svc.binding = {
      context: {
        conversation_id: 7,
        agent_key: 'vexi',
        channel: 'pipeline',
      },
      proposal: {
        tool: 'update_product_price',
        arguments: { price: 5000 },
        confirmationToken: 'tok-1',
      },
    };
    service.challenge.set({
      session_id: 'sess-1',
      proposal_id: 'prop-1',
      challenge_id: 'chal-1',
      expected_phrase: 'sí 123',
      expires_at: Date.now() + 60_000,
    });
    service.state.set('recording');
    spyOn(svc, 'captureAllowed').and.returnValue(true);
  }

  it('en modo «Voz de este equipo» NO adjunta speak en el FormData de /consent', async () => {
    prefs.setMode('device');
    stageRecording();

    const pending = service.releaseCapture();
    await Promise.resolve();

    const req = http.expectOne((r) =>
      r.url.endsWith('/store/vexi/voice/confirmations/consent'),
    );
    const body = req.request.body as FormData;
    expect(body.get('speak')).toBeNull();
    req.flush({
      data: {
        tool: 'update_product_price',
        output: '{}',
        summary: 'Listo, actualicé el precio.',
      },
    });
    await pending;
  });

  it('en modo «Voz Vendix» sí adjunta speak=true en el FormData de /consent', async () => {
    prefs.setMode('vendix');
    stageRecording();

    const pending = service.releaseCapture();
    await Promise.resolve();

    const req = http.expectOne((r) =>
      r.url.endsWith('/store/vexi/voice/confirmations/consent'),
    );
    const body = req.request.body as FormData;
    expect(body.get('speak')).toBe('true');
    req.flush({
      data: {
        tool: 'update_product_price',
        output: '{}',
        summary: 'Listo, actualicé el precio.',
      },
    });
    await pending;
  });
});
