import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type Action, Store } from '@ngrx/store';
import { BrowserSpeechService } from '../../../../../../core/services/browser-speech.service';
import { NotificationSoundPlayerService } from '../../../../../../core/services/notification-sound-player.service';
import { authReducer, initialAuthState } from '../../../../../../core/store/auth/auth.reducer';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import type { KitchenTicket } from '../interfaces';
import { KdsVoicePlayerService } from './kds-voice-player.service';
import { KdsVoicePreferencesService } from './kds-voice-preferences.service';
import { KdsVoiceService } from './kds-voice.service';

const DAY = '2026-12-17';
const T0 = Date.parse('2026-12-17T18:00:00Z');

describe('KdsVoiceService (QUI-1272)', () => {
  let http: HttpTestingController;
  let voice: KdsVoiceService;
  let preferences: KdsVoicePreferencesService;
  let settings: ReturnType<typeof signal<any>>;
  let storeVoice: ReturnType<typeof signal<unknown>>;
  let player: { isSupported: jasmine.Spy; unlock: jasmine.Spy; play: jasmine.Spy; stop: jasmine.Spy; release: jasmine.Spy };
  let browserSpeech: {
    supported: ReturnType<typeof signal<boolean>>;
    voicesLoaded: ReturnType<typeof signal<boolean>>;
    hasSpanishVoices: ReturnType<typeof signal<boolean>>;
    needsUserGesture: jasmine.Spy;
    isSpeaking: jasmine.Spy;
    unlock: jasmine.Spy;
    speak: jasmine.Spy;
    stop: jasmine.Spy;
  };
  let sounds: { holdForVoice: jasmine.Spy };
  let finishPlaying: (() => void) | null;

  const ticket = (id: number, status = 'pending', minute = 0): KitchenTicket =>
    ({
      id,
      status,
      business_date: DAY,
      fired_at: new Date(T0).toISOString(),
      updated_at: new Date(T0 + minute * 60_000).toISOString(),
      table: { id, name: `Mesa ${id}` },
      items: [],
    }) as unknown as KitchenTicket;

  const observe = (tickets: KitchenTicket[], over: object = {}) =>
    voice.observe({
      stationId: 1,
      snapshotVersion: 1,
      tickets,
      businessDate: DAY,
      now: T0,
      available: voice.available(),
      ...over,
    });

  const deviceOk = {
    ok: true,
    voice: {
      voiceURI: 'Soledad::es-CO',
      name: 'Soledad',
      lang: 'es-CO',
      localService: true,
      isLatinSpanish: true,
      voice: {} as SpeechSynthesisVoice,
    },
  };

  /** Deja correr las promesas encadenadas de la fila. */
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  /** Responde la única petición abierta y devuelve la frase pedida. */
  const answer = async (): Promise<string> => {
    await settle();
    const req = http.expectOne((r) => r.url.endsWith('/store/kds/voice'));
    req.flush({ data: { audioBase64: btoa('audio') } });
    await settle();
    return req.request.body.text;
  };

  /** Responde (o falla, sin valor) la lectura del interruptor al entrar. */
  const answerSwitch = (enabled?: boolean, mode?: string) => {
    const req = http.expectOne((r) => r.method === 'GET' && r.url.endsWith('/store/kds/voice/status'));
    if (enabled === undefined) req.flush(null, { status: 500, statusText: 'x' });
    else req.flush({ data: { enabled, mode } });
  };

  const finish = async () => {
    finishPlaying?.();
    await settle();
  };

  beforeEach(() => {
    localStorage.removeItem(KdsVoicePreferencesService.STORAGE_KEY);
    localStorage.removeItem(KdsVoicePreferencesService.LEGACY_STORAGE_KEY);
    finishPlaying = null;
    settings = signal<any>({ restaurant: { kds_voice_enabled: true } });
    storeVoice = signal<unknown>(null);
    player = {
      isSupported: jasmine.createSpy().and.returnValue(true),
      unlock: jasmine.createSpy().and.resolveTo(true),
      play: jasmine.createSpy().and.callFake(() => new Promise<void>((r) => (finishPlaying = r))),
      stop: jasmine.createSpy(),
      release: jasmine.createSpy('release'),
    };
    browserSpeech = {
      supported: signal(true),
      voicesLoaded: signal(true),
      hasSpanishVoices: signal(true),
      needsUserGesture: jasmine.createSpy('needsUserGesture').and.returnValue(false),
      isSpeaking: jasmine.createSpy('isSpeaking').and.returnValue(false),
      unlock: jasmine.createSpy('unlock'),
      speak: jasmine.createSpy('speak').and.resolveTo({
        ok: true,
        voice: {
          voiceURI: 'Soledad::es-CO',
          name: 'Soledad',
          lang: 'es-CO',
          localService: true,
          isLatinSpanish: true,
          voice: {} as SpeechSynthesisVoice,
        },
      }),
      stop: jasmine.createSpy('stop'),
    };
    sounds = { holdForVoice: jasmine.createSpy() };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreSettingsFacade, useValue: { settings } },
        {
          provide: Store,
          useValue: {
            selectSignal: () => storeVoice,
            dispatch: (action: Action) =>
              storeVoice.update(
                (store_settings) =>
                  authReducer({ ...initialAuthState, store_settings }, action).store_settings,
              ),
          },
        },
        { provide: KdsVoicePlayerService, useValue: player },
        { provide: BrowserSpeechService, useValue: browserSpeech },
        { provide: NotificationSoundPlayerService, useValue: sounds },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    preferences = TestBed.inject(KdsVoicePreferencesService);
    voice = TestBed.inject(KdsVoiceService);
    preferences.setEnabled(true);
    preferences.setMode('vendix');
    voice.enter(0);
    answerSwitch(true);
    observe([]);
  });

  afterEach(() => {
    http.verify();
    voice.leave();
    localStorage.removeItem(KdsVoicePreferencesService.STORAGE_KEY);
    localStorage.removeItem(KdsVoicePreferencesService.LEGACY_STORAGE_KEY);
  });

  it('apagada por defecto, con los cinco avisos de fábrica', () => {
    localStorage.removeItem(KdsVoicePreferencesService.STORAGE_KEY);
    const fresh = TestBed.runInInjectionContext(() => new KdsVoicePreferencesService());
    expect(fresh.enabled()).toBeFalse();
    expect(
      (['new', 'ready', 'cancelled', 'delayed', 'expired'] as const).every((k) => fresh.announces(k)),
    ).toBeTrue();
    expect(
      (['preparing', 'delivered', 'reverted'] as const).some((k) => fresh.announces(k)),
    ).toBeFalse();
  });

  it('la preferencia se conserva al volver a abrir la pantalla', () => {
    preferences.toggleKind('preparing');
    preferences.setVolume(35);
    const reopened = TestBed.runInInjectionContext(() => new KdsVoicePreferencesService());
    expect(reopened.enabled()).toBeTrue();
    expect(reopened.announces('preparing')).toBeTrue();
    expect(reopened.volume()).toBe(35);
  });

  it('con la voz apagada no pide ni suena nada, y al encenderla no lee lo atrasado', async () => {
    voice.setEnabled(false);
    observe([ticket(1)]);
    await settle();
    voice.setEnabled(true);
    observe([ticket(1)]);
    await settle();
    expect(player.play).not.toHaveBeenCalled();
  });

  it('cinco tickets juntos se dicen completos y de a uno', async () => {
    observe([1, 2, 3, 4, 5].map((id) => ticket(id)));
    const said: string[] = [];
    for (let i = 1; i <= 5; i++) {
      said.push(await answer());
      expect(player.play).toHaveBeenCalledTimes(i); // la siguiente espera a que esta termine
      await finish();
    }
    expect(said).toEqual([1, 2, 3, 4, 5].map((id) => `Nuevo pedido para la mesa ${id}`));
    expect(sounds.holdForVoice.calls.allArgs()).toEqual(
      said.flatMap(() => [[true], [false]]),
    );
  });

  it('la campana solo calla mientras la voz suena, no mientras se espera el audio', async () => {
    observe([ticket(1)]);
    await settle();
    expect(sounds.holdForVoice).not.toHaveBeenCalled();
    await answer();
    expect(sounds.holdForVoice.calls.allArgs()).toEqual([[true]]);
    await finish();
    expect(sounds.holdForVoice.calls.mostRecent().args).toEqual([false]);
  });

  it('los nuevos pasan delante de los demás', async () => {
    observe([ticket(1), ticket(2)]);
    expect(await answer()).toBe('Nuevo pedido para la mesa 1');
    observe([ticket(1, 'ready', 1), ticket(2), ticket(3)]);
    await finish();
    expect(await answer()).toBe('Nuevo pedido para la mesa 2');
    await finish();
    expect(await answer()).toBe('Nuevo pedido para la mesa 3');
    await finish();
    expect(await answer()).toBe('Pedido listo para la mesa 1');
    await finish();
  });

  it('si cambia antes de su turno solo se dice el último estado', async () => {
    observe([ticket(1), ticket(2)]);
    expect(await answer()).toBe('Nuevo pedido para la mesa 1');
    observe([ticket(1), ticket(2, 'ready', 1)]);
    await finish();
    expect(await answer()).toBe('Pedido listo para la mesa 2');
    await finish();
  });

  it('si cambia mientras su audio llega, ese audio no suena', async () => {
    observe([ticket(1)]);
    await settle();
    observe([ticket(1, 'ready', 1)]);
    expect(await answer()).toBe('Nuevo pedido para la mesa 1');
    expect(player.play).not.toHaveBeenCalled();
    expect(await answer()).toBe('Pedido listo para la mesa 1');
    await finish();
    expect(player.play).toHaveBeenCalledTimes(1);
  });

  it('un estado desactivado no se anuncia', async () => {
    observe([ticket(1, 'in_preparation')]);
    await settle();
    expect(player.play).not.toHaveBeenCalled();
  });

  it('una frase ya pedida en esta pantalla no se vuelve a pedir', async () => {
    observe([ticket(1, 'ready', 1)]);
    await answer();
    await finish();
    observe([ticket(1, 'in_preparation', 2)]);
    observe([ticket(1, 'ready', 3)]);
    await settle();
    expect(player.play).toHaveBeenCalledTimes(2);
    await finish();
  });

  it('al cambiar de estación no lee los tickets que ya estaban en ella', async () => {
    observe([ticket(7), ticket(8)], { stationId: 2 });
    await settle();
    expect(player.play).not.toHaveBeenCalled();
    expect(player.stop).toHaveBeenCalled();
  });

  it('hasta la primera foto nueva del servidor no hay línea base ni avisos', async () => {
    voice.enter(1);
    answerSwitch(true);
    observe([], { snapshotVersion: 1 });
    observe([ticket(1), ticket(2)], { snapshotVersion: 2 });
    await settle();
    expect(player.play).not.toHaveBeenCalled();
  });

  it('con el interruptor de la tienda apagado la pantalla no habla', async () => {
    settings.set({ restaurant: {} });
    expect(voice.enabled()).toBeFalse();
    observe([ticket(1)]);
    await settle();
    expect(player.play).not.toHaveBeenCalled();
  });

  describe('interruptor leído al entrar al tablero', () => {
    it('la encendieron desde otro equipo: aparece y habla sin volver a iniciar sesión', async () => {
      settings.set({ restaurant: { kds_voice_enabled: false } });
      voice.enter(0);
      expect(voice.available()).toBeFalse();
      answerSwitch(true);
      expect(voice.available()).toBeTrue();

      observe([]);
      observe([ticket(1)]);
      expect(await answer()).toBe('Nuevo pedido para la mesa 1');
      await finish();
    });

    it('la apagaron desde otro equipo: se calla', async () => {
      voice.enter(0);
      answerSwitch(false);
      expect(voice.enabled()).toBeFalse();
      observe([ticket(1)]);
      await settle();
      expect(player.play).not.toHaveBeenCalled();
    });

    it('el dueño volvió a la voz gratis desde otro equipo: el tablero deja de gastar (QUI-1466)', async () => {
      storeVoice.set({ voice: { default_mode: 'vendix' } });
      voice.useStoreMode();
      expect(voice.activeSource()).toBe('vendix');

      voice.enter(0);
      answerSwitch(true, 'device');
      expect(preferences.mode()).toBe('device');
      expect(voice.activeSource()).toBe('device');
      observe([]);
      observe([ticket(1)]);
      await settle();
      http.expectNone((r) => r.method === 'POST');
      expect(browserSpeech.speak).toHaveBeenCalledTimes(1);
    });

    it('la voz propia de la pantalla no cambia con la de la tienda (QUI-1466)', () => {
      storeVoice.set({ voice: { default_mode: 'device' } });
      voice.setMode('device');
      voice.enter(0);
      answerSwitch(true, 'vendix');
      expect(preferences.storeMode()).toBe('vendix');
      expect(preferences.mode()).toBe('device');
    });

    it('si la lectura falla queda lo que decía la sesión, sin avisos', () => {
      voice.enter(0);
      answerSwitch();
      expect(voice.available()).toBeTrue();
      expect(voice.notice()).toBeNull();

      settings.set({ restaurant: {} });
      voice.enter(0);
      answerSwitch();
      expect(voice.available()).toBeFalse();
    });

    it('un cambio guardado después en esta misma pantalla manda sobre lo leído', () => {
      settings.set({ restaurant: { kds_voice_enabled: false } });
      voice.enter(0);
      answerSwitch(true);
      settings.set({ restaurant: { kds_voice_enabled: false } });
      expect(voice.available()).toBeFalse();
    });

    it('al salir antes de la respuesta la lectura se cancela', () => {
      voice.enter(0);
      const req = http.expectOne((r) => r.url.endsWith('/status'));
      voice.leave();
      expect(req.cancelled).toBeTrue();
    });
  });

  describe('avisos que llegaron con el sonido bloqueado', () => {
    const touch = async () => {
      player.unlock.and.resolveTo(true);
      document.body.click();
      await settle();
    };

    beforeEach(() => player.unlock.and.resolveTo(false));

    it('se dicen tras el toque, con el último estado y solo si siguen en el tablero', async () => {
      observe([ticket(1), ticket(2), ticket(3)]);
      await settle();
      // El 1 ya está listo y el 2 salió del tablero.
      observe([ticket(1, 'ready', 1), ticket(3)]);
      await settle();
      await touch();

      expect(await answer()).toBe('Nuevo pedido para la mesa 3');
      await finish();
      expect(await answer()).toBe('Pedido listo para la mesa 1');
      await finish();
      expect(player.play).toHaveBeenCalledTimes(2);
    });

    it('no lee una lista larga: solo los tres últimos', async () => {
      observe([1, 2, 3, 4, 5].map((id) => ticket(id)));
      await settle();
      await touch();

      for (const id of [3, 4, 5]) {
        expect(await answer()).toBe(`Nuevo pedido para la mesa ${id}`);
        await finish();
      }
      expect(player.play).toHaveBeenCalledTimes(3);
    });

    it('si el toque es para apagar la voz no dice nada', async () => {
      observe([ticket(1)]);
      await settle();
      player.unlock.and.resolveTo(true);
      document.body.click();
      voice.setEnabled(false);
      await settle();
      expect(player.play).not.toHaveBeenCalled();
    });
  });

  it('con el sonido bloqueado avisa y no gasta una generación', async () => {
    player.unlock.and.resolveTo(false);
    observe([ticket(1)]);
    await settle();
    expect(voice.notice()?.kind).toBe('blocked');

    player.unlock.and.resolveTo(true);
    document.body.click();
    await settle();
    expect(voice.notice()).toBeNull();
    expect(await answer()).toBe('Nuevo pedido para la mesa 1');
    await finish();
  });

  it('sin cupo avisa, vacía la fila y sigue atendiendo los avisos siguientes', async () => {
    observe([ticket(1), ticket(2)]);
    await settle();
    http
      .expectOne((r) => r.url.endsWith('/store/kds/voice'))
      .flush({ error_code: 'KDS_VOICE_QUOTA_EXHAUSTED' }, { status: 429, statusText: 'x' });
    await settle();
    expect(voice.notice()?.message).toContain('sin saldo de IA');

    observe([ticket(1), ticket(2), ticket(3)]);
    expect(await answer()).toBe('Nuevo pedido para la mesa 3');
    expect(voice.notice()).toBeNull();
    await finish();
  });

  it('si una frase falla se salta y la siguiente suena', async () => {
    observe([ticket(1), ticket(2)]);
    await settle();
    http
      .expectOne((r) => r.url.endsWith('/store/kds/voice'))
      .flush(null, { status: 500, statusText: 'x' });
    expect(await answer()).toBe('Nuevo pedido para la mesa 2');
    expect(player.play).toHaveBeenCalledTimes(1);
    await finish();
  });

  it('al salir del tablero se calla y libera los sonidos de notificación', async () => {
    observe([ticket(1)]);
    await answer();
    voice.leave();
    expect(player.stop).toHaveBeenCalled();
    expect(sounds.holdForVoice.calls.mostRecent().args).toEqual([false]);
    await finish();
  });

  describe('modos de voz en KDS (QUI-1298)', () => {
    it('pantalla nueva arranca en «voz de este equipo»; la que hablaba con Vendix sin elegirla pasa a ella y se avisa una vez (QUI-1466)', () => {
      localStorage.removeItem(KdsVoicePreferencesService.STORAGE_KEY);
      const fresh = TestBed.runInInjectionContext(() => new KdsVoicePreferencesService());
      expect(fresh.mode()).toBe('device');

      localStorage.setItem(
        KdsVoicePreferencesService.LEGACY_STORAGE_KEY,
        JSON.stringify({ enabled: true, kinds: ['new'], volume: 90 }),
      );
      const legacyOn = TestBed.runInInjectionContext(() => new KdsVoicePreferencesService());
      expect(legacyOn.mode()).toBe('device');
      expect(legacyOn.enabled()).toBeTrue();
      expect(legacyOn.moved()).toBeTrue();

      localStorage.setItem(
        KdsVoicePreferencesService.LEGACY_STORAGE_KEY,
        JSON.stringify({ enabled: false, kinds: ['new'], volume: 90 }),
      );
      const legacyOff = TestBed.runInInjectionContext(() => new KdsVoicePreferencesService());
      expect(legacyOff.mode()).toBe('device');
      expect(legacyOff.moved()).toBeFalse();

      localStorage.setItem(
        KdsVoicePreferencesService.LEGACY_STORAGE_KEY,
        JSON.stringify({ enabled: true, mode: 'auto' }),
      );
      const chosen = TestBed.runInInjectionContext(() => new KdsVoicePreferencesService());
      expect(chosen.mode()).toBe('auto');
      expect(chosen.moved()).toBeFalse();
    });

    it('al volver a la voz de la tienda dice de una vez cuál suena (QUI-1466)', () => {
      storeVoice.set({ voice: { default_mode: 'auto' } });
      voice.setMode('device');
      expect(voice.activeSource()).toBe('device');

      voice.useStoreMode();
      expect(preferences.mode()).toBe('auto');
      expect(voice.activeSource()).toBe('vendix');

      // La tienda cambia la suya: la pantalla que la hereda también lo dice.
      storeVoice.set({ voice: { default_mode: 'device' } });
      expect(voice.activeSource()).toBe('device');
    });

    it('en modo «este equipo» no llama a POST /store/kds/voice y lee varios tickets en orden', async () => {
      voice.setMode('device');
      const spoken: string[] = [];
      let finishDevice: (() => void) | null = null;
      const doneDevice = () => {
        const fn = finishDevice;
        finishDevice = null;
        fn?.();
      };
      browserSpeech.speak.and.callFake((phrase: string) => {
        spoken.push(phrase);
        return new Promise((resolve) => {
          finishDevice = () =>
            resolve({
              ok: true,
              voice: {
                voiceURI: 'Soledad::es-CO',
                name: 'Soledad',
                lang: 'es-CO',
                localService: true,
                isLatinSpanish: true,
                voice: {} as SpeechSynthesisVoice,
              },
            });
        });
      });

      observe([ticket(1), ticket(2), ticket(3)]);
      await settle();
      expect(spoken).toEqual(['Nuevo pedido para la mesa 1']);
      http.expectNone((r) => r.url.endsWith('/store/kds/voice'));

      doneDevice();
      await settle();
      expect(spoken).toEqual([
        'Nuevo pedido para la mesa 1',
        'Nuevo pedido para la mesa 2',
      ]);

      doneDevice();
      await settle();
      expect(spoken).toEqual([
        'Nuevo pedido para la mesa 1',
        'Nuevo pedido para la mesa 2',
        'Nuevo pedido para la mesa 3',
      ]);
      doneDevice();
      await settle();
      expect(voice.activeSource()).toBe('device');
      expect(player.play).not.toHaveBeenCalled();
    });

    it('sin voces en español en el equipo muestra aviso claro y no llama al servidor', async () => {
      voice.setMode('device');
      browserSpeech.hasSpanishVoices.set(false);

      observe([ticket(1)]);
      await settle();

      expect(voice.notice()?.kind).toBe('problem');
      expect(voice.notice()?.message).toContain('no tiene una voz en español');
      expect(browserSpeech.speak).not.toHaveBeenCalled();
      http.expectNone((r) => r.url.endsWith('/store/kds/voice'));
    });

    it('en modo automático, al agotarse el cupo anuncia con la voz del equipo una sola vez y pasa los siguientes sin pedir más', async () => {
      voice.setMode('auto');
      observe([ticket(1)]);
      await settle();
      http
        .expectOne((r) => r.url.endsWith('/store/kds/voice'))
        .flush({ error_code: 'KDS_VOICE_QUOTA_EXHAUSTED' }, { status: 429, statusText: 'x' });
      await settle();

      expect(browserSpeech.speak).toHaveBeenCalledTimes(1);
      expect(browserSpeech.speak.calls.argsFor(0)[0]).toBe('Nuevo pedido para la mesa 1');
      expect(voice.activeSource()).toBe('device');
      expect(voice.notice()?.kind).toBe('info');
      expect(voice.notice()?.message).toContain('voz del dispositivo');

      // El siguiente ticket va directo a la voz del equipo sin volver a golpear el servidor.
      observe([ticket(1), ticket(2)]);
      await settle();
      http.expectNone((r) => r.url.endsWith('/store/kds/voice'));
      expect(browserSpeech.speak).toHaveBeenCalledTimes(2);
      expect(browserSpeech.speak.calls.argsFor(1)[0]).toBe('Nuevo pedido para la mesa 2');
    });

    describe('voz del equipo con el sonido bloqueado por el navegador (sin un toque)', () => {
      const spokenPhrases = () => browserSpeech.speak.calls.allArgs().map((args) => args[0]);
      const touch = async () => {
        browserSpeech.needsUserGesture.and.returnValue(false);
        document.body.click();
        await settle();
      };

      it('tablero recargado sin tocar: pide el toque, retiene los tres últimos y los dice tras el toque', async () => {
        voice.setMode('device');
        browserSpeech.needsUserGesture.and.returnValue(true);

        observe([1, 2, 3, 4, 5].map((id) => ticket(id)));
        await settle();

        expect(voice.notice()?.kind).toBe('blocked');
        expect(voice.notice()?.message).toContain('Toca la pantalla');
        expect(browserSpeech.speak).not.toHaveBeenCalled();

        browserSpeech.unlock.calls.reset();
        await touch();

        expect(browserSpeech.unlock).toHaveBeenCalled();
        expect(voice.notice()).toBeNull();
        expect(spokenPhrases()).toEqual([
          'Nuevo pedido para la mesa 3',
          'Nuevo pedido para la mesa 4',
          'Nuevo pedido para la mesa 5',
        ]);
        http.expectNone((r) => r.url.endsWith('/store/kds/voice'));
      });

      it('si el navegador rechaza la lectura (not-allowed) no pierde el aviso: lo retiene y lo dice tras el toque', async () => {
        voice.setMode('device');
        browserSpeech.speak.and.callFake(async () => {
          if (browserSpeech.speak.calls.count() === 1) {
            browserSpeech.needsUserGesture.and.returnValue(true);
            return { ok: false, reason: 'blocked' };
          }
          return deviceOk;
        });

        observe([ticket(1), ticket(2)]);
        await settle();

        expect(spokenPhrases()).toEqual(['Nuevo pedido para la mesa 1']);
        expect(voice.notice()?.kind).toBe('blocked');

        await touch();

        expect(spokenPhrases()).toEqual([
          'Nuevo pedido para la mesa 1',
          'Nuevo pedido para la mesa 1',
          'Nuevo pedido para la mesa 2',
        ]);
        expect(voice.notice()).toBeNull();
      });
    });

    it('en modo automático, si falla la voz Vendix el aviso se oye con la del equipo y no se repite', async () => {
      voice.setMode('auto');
      observe([ticket(1)]);
      await settle();
      http
        .expectOne((r) => r.url.endsWith('/store/kds/voice'))
        .flush(null, { status: 500, statusText: 'x' });
      await settle();

      expect(browserSpeech.speak).toHaveBeenCalledTimes(1);
      expect(browserSpeech.speak.calls.argsFor(0)[0]).toBe('Nuevo pedido para la mesa 1');
      expect(player.play).not.toHaveBeenCalled();
      expect(voice.activeSource()).toBe('device');
    });

    it('m5: si otro módulo cancela la voz del equipo a mitad de una frase, la cocina reencola y no la pierde', async () => {
      voice.setMode('device');
      let attempts = 0;
      browserSpeech.speak.and.callFake(async () => {
        attempts++;
        return attempts === 1 ? { ok: false, reason: 'cancelled' } : deviceOk;
      });

      observe([ticket(1)]);
      await settle();

      expect(browserSpeech.speak).toHaveBeenCalledTimes(2);
      expect(browserSpeech.speak.calls.argsFor(0)[0]).toBe('Nuevo pedido para la mesa 1');
      expect(browserSpeech.speak.calls.argsFor(1)[0]).toBe('Nuevo pedido para la mesa 1');
    });

    it('m5: en automático, ante fallo pasajero de Vendix y voz del equipo bloqueada, retiene la frase y la dice tras el toque sin volver a llamar a Vendix', async () => {
      voice.setMode('auto');
      browserSpeech.speak.and.callFake(async () => {
        if (browserSpeech.speak.calls.count() === 1) {
          browserSpeech.needsUserGesture.and.returnValue(true);
          return { ok: false, reason: 'blocked' };
        }
        return deviceOk;
      });

      observe([ticket(1)]);
      await settle();
      http
        .expectOne((r) => r.url.endsWith('/store/kds/voice'))
        .flush(null, { status: 500, statusText: 'x' });
      await settle();

      expect(voice.notice()?.kind).toBe('blocked');

      // Al tocar la pantalla, se desbloquea y anuncia la frase retenida con voz del equipo (sin pedir /store/kds/voice).
      browserSpeech.needsUserGesture.and.returnValue(false);
      document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await settle();

      http.expectNone((r) => r.url.endsWith('/store/kds/voice'));
      expect(browserSpeech.speak).toHaveBeenCalledTimes(2);
      expect(browserSpeech.speak.calls.argsFor(1)[0]).toBe('Nuevo pedido para la mesa 1');
    });
  });
});
