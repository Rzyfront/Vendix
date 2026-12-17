import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NotificationSoundPlayerService } from '../../../../../../core/services/notification-sound-player.service';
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
  let player: { isSupported: jasmine.Spy; unlock: jasmine.Spy; play: jasmine.Spy; stop: jasmine.Spy };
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

  const finish = async () => {
    finishPlaying?.();
    await settle();
  };

  beforeEach(() => {
    localStorage.removeItem(KdsVoicePreferencesService.STORAGE_KEY);
    finishPlaying = null;
    settings = signal<any>({ restaurant: { kds_voice_enabled: true } });
    player = {
      isSupported: jasmine.createSpy().and.returnValue(true),
      unlock: jasmine.createSpy().and.resolveTo(true),
      play: jasmine.createSpy().and.callFake(() => new Promise<void>((r) => (finishPlaying = r))),
      stop: jasmine.createSpy(),
    };
    sounds = { holdForVoice: jasmine.createSpy() };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StoreSettingsFacade, useValue: { settings } },
        { provide: KdsVoicePlayerService, useValue: player },
        { provide: NotificationSoundPlayerService, useValue: sounds },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    preferences = TestBed.inject(KdsVoicePreferencesService);
    voice = TestBed.inject(KdsVoiceService);
    preferences.setEnabled(true);
    voice.enter(0);
    observe([]);
  });

  afterEach(() => {
    http.verify();
    voice.leave();
    localStorage.removeItem(KdsVoicePreferencesService.STORAGE_KEY);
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
    expect(said).toEqual([1, 2, 3, 4, 5].map((id) => `Nuevo, mesa ${id}`));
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
    expect(await answer()).toBe('Nuevo, mesa 1');
    observe([ticket(1, 'ready', 1), ticket(2), ticket(3)]);
    await finish();
    expect(await answer()).toBe('Nuevo, mesa 2');
    await finish();
    expect(await answer()).toBe('Nuevo, mesa 3');
    await finish();
    expect(await answer()).toBe('Listo, mesa 1');
    await finish();
  });

  it('si cambia antes de su turno solo se dice el último estado', async () => {
    observe([ticket(1), ticket(2)]);
    expect(await answer()).toBe('Nuevo, mesa 1');
    observe([ticket(1), ticket(2, 'ready', 1)]);
    await finish();
    expect(await answer()).toBe('Listo, mesa 2');
    await finish();
  });

  it('si cambia mientras su audio llega, ese audio no suena', async () => {
    observe([ticket(1)]);
    await settle();
    observe([ticket(1, 'ready', 1)]);
    expect(await answer()).toBe('Nuevo, mesa 1');
    expect(player.play).not.toHaveBeenCalled();
    expect(await answer()).toBe('Listo, mesa 1');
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

  it('con el sonido bloqueado avisa y no gasta una generación', async () => {
    player.unlock.and.resolveTo(false);
    observe([ticket(1)]);
    await settle();
    expect(voice.notice()?.kind).toBe('blocked');

    player.unlock.and.resolveTo(true);
    document.body.click();
    await settle();
    expect(voice.notice()).toBeNull();
  });

  it('sin cupo avisa, vacía la fila y sigue atendiendo los avisos siguientes', async () => {
    observe([ticket(1), ticket(2)]);
    await settle();
    http
      .expectOne((r) => r.url.endsWith('/store/kds/voice'))
      .flush({ error_code: 'KDS_VOICE_QUOTA_EXHAUSTED' }, { status: 429, statusText: 'x' });
    await settle();
    expect(voice.notice()?.message).toContain('cupo');

    observe([ticket(1), ticket(2), ticket(3)]);
    expect(await answer()).toBe('Nuevo, mesa 3');
    expect(voice.notice()).toBeNull();
    await finish();
  });

  it('si una frase falla se salta y la siguiente suena', async () => {
    observe([ticket(1), ticket(2)]);
    await settle();
    http
      .expectOne((r) => r.url.endsWith('/store/kds/voice'))
      .flush(null, { status: 500, statusText: 'x' });
    expect(await answer()).toBe('Nuevo, mesa 2');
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
});
