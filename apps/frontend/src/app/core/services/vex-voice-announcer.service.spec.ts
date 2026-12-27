import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';

import { ToastService } from '../../shared/components/toast/toast.service';
import { UnsavedWorkService } from '../app-update/unsaved-work.service';
import { BrowserSpeechService } from './browser-speech.service';
import { NotificationSoundPlayerService } from './notification-sound-player.service';
import {
  PanelMessageReadoutOptions,
  PanelMessageReadoutService,
} from './panel-message-readout.service';
import {
  DEFAULT_VEX_PREFERENCES,
  VexPreferencesService,
} from './vex-preferences.service';
import {
  VexTurnActivity,
  VexTurnActivityService,
} from './vex-turn-activity.service';
import { VexVoiceAnnouncerService } from './vex-voice-announcer.service';
import { VexiVoicePipelineService } from './vexi-voice-pipeline.service';

describe('VexVoiceAnnouncerService (QUI-1446)', () => {
  const turn: VexTurnActivity = {
    conversation_id: 7,
    title: 'Ventas',
    stream_id: 's',
    status: 'done',
  };
  let unsaid: ReturnType<typeof signal<VexTurnActivity[]>>;
  let waiting: ReturnType<typeof signal<boolean>>;
  let dialogs: Element[];
  let needsTouch: boolean;
  let url: string;
  let spoken: string[];
  let interrupt: jasmine.Spy;
  let info: jasmine.Spy;
  let warning: jasmine.Spy;
  let noAudio: boolean;
  let activeTurnId: ReturnType<typeof signal<string | null>>;
  let blockedTurnId: ReturnType<typeof signal<string | null>>;
  let service: VexVoiceAnnouncerService;
  let http: HttpTestingController;

  const flush = async () => {
    for (let i = 0; i < 4; i++) {
      TestBed.tick();
      for (let j = 0; j < 8; j++) await Promise.resolve();
    }
  };
  const later = async () => {
    jasmine.clock().tick(1_000);
    await flush();
  };
  const claims = () =>
    http.match((r) => r.url.endsWith('/conversations/7/turn/voice'));

  beforeEach(() => {
    jasmine.clock().install();
    unsaid = signal<VexTurnActivity[]>([]);
    waiting = signal(true);
    dialogs = [];
    needsTouch = false;
    url = '/admin/dashboard';
    spoken = [];
    activeTurnId = signal<string | null>(null);
    blockedTurnId = signal<string | null>(null);
    interrupt = jasmine
      .createSpy('interrupt')
      .and.callFake(() => activeTurnId.set(null));
    info = jasmine.createSpy('info');
    warning = jasmine.createSpy('warning');
    noAudio = false;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: Router,
          useValue: {
            get url() {
              return url;
            },
          },
        },
        { provide: ToastService, useValue: { info, warning } },
        {
          provide: VexTurnActivityService,
          useValue: {
            unsaid,
            said: () => unsaid.set([]),
            isWaiting: () => waiting(),
          },
        },
        {
          provide: VexPreferencesService,
          useValue: { preferences: signal(DEFAULT_VEX_PREFERENCES) },
        },
        {
          provide: PanelMessageReadoutService,
          useValue: {
            readMessage: async (options: PanelMessageReadoutOptions) => {
              if (!options.isCurrent() || noAudio) return;
              options.onStartTurn('mine');
              activeTurnId.set('mine');
              spoken.push(options.text);
            },
          },
        },
        {
          provide: VexiVoicePipelineService,
          useValue: {
            state: signal('idle'),
            activeTurnId,
            blockedTurnId,
            interrupt,
            primeAudio: () => (needsTouch = false),
          },
        },
        {
          provide: BrowserSpeechService,
          useValue: {
            isSpeaking: () => false,
            needsUserGesture: () => needsTouch,
          },
        },
        {
          provide: NotificationSoundPlayerService,
          useValue: { isPlaying: () => false },
        },
        { provide: UnsavedWorkService, useValue: { openDialogs: () => dialogs } },
      ],
    });
    service = TestBed.inject(VexVoiceAnnouncerService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => jasmine.clock().uninstall());

  it('dice el resumen una vez y se calla con un toque', async () => {
    service.attach();
    unsaid.set([turn]);
    await flush();
    const [claim] = claims();
    expect(claim.request.body).toEqual({ stream_id: 's', discreet: false });
    claim.flush({ data: { text: 'Listo. Vendiste más.' } });
    await flush();
    expect(spoken).toEqual(['Listo. Vendiste más.']);
    expect(service.speaking()).toBeTrue();
    service.mute();
    expect(interrupt).toHaveBeenCalled();
    expect(service.speaking()).toBeFalse();
    await later();
    expect(claims().length).toBe(0);
  });

  it('si no se pudo generar el audio, lo avisa una vez', async () => {
    noAudio = true;
    service.attach();
    unsaid.set([turn]);
    await flush();
    claims()[0].flush({ data: { text: 'Listo.' } });
    await flush();
    expect(spoken).toEqual([]);
    await later();
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('si otra pestaña ya lo dijo, no suena', async () => {
    service.attach();
    unsaid.set([turn]);
    await flush();
    claims()[0].flush({ data: { text: null } });
    await flush();
    expect(spoken).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });

  it('espera a que se cierre el cobro y a salir de la caja', async () => {
    service.attach();
    dialogs = [document.body];
    unsaid.set([turn]);
    await flush();
    expect(claims().length).toBe(0);
    dialogs = [];
    url = '/admin/pos';
    await later();
    expect(claims().length).toBe(0);
    url = '/admin/orders';
    await later();
    expect(claims().length).toBe(1);
  });

  it('si empieza un cobro mientras llega el resumen, lo guarda para después', async () => {
    service.attach();
    unsaid.set([turn]);
    await flush();
    dialogs = [document.body];
    claims()[0].flush({ data: { text: 'Listo.' } });
    await flush();
    expect(spoken).toEqual([]);
    expect(warning).not.toHaveBeenCalled();
    dialogs = [];
    await later();
    expect(spoken).toEqual(['Listo.']);
  });

  it('si empieza un cobro mientras habla, calla y lo dice al cerrarlo', async () => {
    service.attach();
    unsaid.set([turn]);
    await flush();
    claims()[0].flush({ data: { text: 'Listo.' } });
    await flush();
    expect(service.speaking()).toBeTrue();
    dialogs = [document.body];
    jasmine.clock().tick(250);
    await flush();
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(service.speaking()).toBeFalse();
    await later();
    expect(spoken).toEqual(['Listo.']);
    dialogs = [];
    await later();
    expect(spoken).toEqual(['Listo.', 'Listo.']);
    expect(claims().length).toBe(0);
  });

  it('si el navegador pide un toque, lo ofrece y suena al tocar', async () => {
    needsTouch = true;
    service.attach();
    unsaid.set([turn]);
    await flush();
    expect(service.blocked()).toBeTrue();
    expect(claims().length).toBe(0);
    service.listen();
    await flush();
    claims()[0].flush({ data: { text: 'Listo.' } });
    await flush();
    expect(spoken).toEqual(['Listo.']);
    expect(service.blocked()).toBeFalse();
  });

  it('si el navegador lo rechaza al sonar, se puede tocar para oírlo', async () => {
    service.attach();
    unsaid.set([turn]);
    await flush();
    claims()[0].flush({ data: { text: 'Listo.' } });
    await flush();
    activeTurnId.set(null);
    blockedTurnId.set('mine');
    expect(service.blocked()).toBeTrue();
    service.listen();
    await flush();
    expect(spoken).toEqual(['Listo.', 'Listo.']);
  });

  it('si entra a la caja mientras habla, calla y lo dice al salir', async () => {
    const release = service.attach();
    unsaid.set([turn]);
    await flush();
    claims()[0].flush({ data: { text: 'Listo.' } });
    await flush();
    url = '/admin/pos';
    release();
    expect(service.speaking()).toBeFalse();
    await later();
    expect(spoken).toEqual(['Listo.']);
    url = '/admin/orders';
    const leave = service.attach();
    await later();
    expect(spoken).toEqual(['Listo.', 'Listo.']);
    expect(claims().length).toBe(0);
    // Al abrir Vex ya no hace falta: ahí está la respuesta.
    leave(true);
    service.attach();
    await later();
    expect(spoken.length).toBe(2);
  });

  it('con Vex abierto no habla: el muñequito no está a la vista', async () => {
    const release = service.attach();
    release();
    unsaid.set([turn]);
    await flush();
    expect(claims().length).toBe(0);
  });
});
