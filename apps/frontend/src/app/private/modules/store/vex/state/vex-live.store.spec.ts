import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { BrowserSpeechService } from '../../../../../core/services/browser-speech.service';
import {
  type LiveMicrophoneHandlers,
  LiveMicrophoneService,
} from '../../../../../core/services/live-microphone.service';
import { PanelVoicePreferencesService } from '../../../../../core/services/panel-voice-preferences.service';
import { SpokenQueueService } from '../../../../../core/services/spoken-queue.service';
import { VexiVoicePipelineService } from '../../../../../core/services/vexi-voice-pipeline.service';
import { VexiVoiceSafetyService } from '../../../../../core/services/vexi-voice-safety.service';
import { engine, quiet, steadyVoice, voice } from '../../../../../core/services/voice-activity.fixtures';
import { VoiceCueService } from '../../../../../core/services/voice-cue.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { VexChatStore } from './vex-chat.store';
import { LIVE_IDLE_MS, VexLiveStore } from './vex-live.store';

describe('VexLiveStore · conversar en vivo (QUI-1540)', () => {
  const speaking = signal(false);
  /** Suena la voz del equipo; `owner` dice de quién. */
  const announcing = signal(false);
  let owner: 'payments' | null;
  /** La voz de Vex ya se oye; `speaking` también cubre la espera. */
  let sounding: boolean;
  const typing = signal(false);
  const resuming = signal(false);
  const voice_mode = signal(false);
  const active_id = signal<number | null>(7);
  const answer = signal('');
  /** Cuánto lleva sonando la respuesta con la voz de Vendix. */
  let heard_ms: number;
  let now: number;
  let mic: LiveMicrophoneHandlers;
  let handle: { setEnabled: jasmine.Spy; close: jasmine.Spy };
  let replies: { resolve: (text: string) => void; reject: (error: unknown) => void }[];
  let transcribeClip: jasmine.Spy;
  let chat: Record<string, unknown> & { sendMessage: jasmine.Spy; stopStream: jasmine.Spy; stopAudio: jasmine.Spy };
  let toast: { info: jasmine.Spy };
  let live: VexLiveStore;

  /** Entrega audio al ritmo real: el reloj avanza con él. */
  const hear = (audio: Float32Array) => {
    for (let at = 0; at < audio.length; at += 320) {
      now += 20;
      mic.audio(audio.slice(at, at + 320));
    }
  };
  /** Suena fuerte solo hasta que Vex se calla: así llega su propio eco. */
  const leakUntilQuiet = () => {
    const leak = voice(3000, 0.4);
    let at = 0;
    for (; speaking() && at < leak.length; at += 320) hear(leak.slice(at, at + 320));
    expect(at).toBeLessThan(leak.length);
    hear(quiet(1500));
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const say = async (text: string) => {
    hear(voice(900));
    hear(quiet(1500));
    await settle();
    replies.shift()!.resolve(text);
    await settle();
  };

  beforeEach(async () => {
    now = 1_000_000;
    spyOn(Date, 'now').and.callFake(() => now);
    for (const flag of [speaking, announcing, typing, resuming, voice_mode]) flag.set(false);
    active_id.set(7);
    answer.set('');
    heard_ms = 3000;
    owner = null;
    sounding = true;
    replies = [];
    handle = { setEnabled: jasmine.createSpy('setEnabled'), close: jasmine.createSpy('close') };
    transcribeClip = jasmine.createSpy('transcribeClip').and.callFake(
      () => new Promise<string>((resolve, reject) => replies.push({ resolve, reject })),
    );
    chat = {
      voice_mode,
      is_agent_typing: typing,
      is_resuming: resuming,
      activeNumericId: active_id,
      active_conversation: () => ({ messages: [{ id: 'a1', role: 'agent', content: answer() }] }),
      spoken_message_id: () => 'a1',
      ensureVoiceConversation: jasmine.createSpy('ensure').and.callFake(() => {
        active_id.set(8);
        return Promise.resolve(8);
      }),
      toggleVoiceMode: () => voice_mode.update((on) => !on),
      sendMessage: jasmine.createSpy('sendMessage'),
      stopStream: jasmine.createSpy('stopStream').and.callFake(() => typing.set(false)),
      stopAudio: jasmine.createSpy('stopAudio').and.callFake(() => speaking.set(false)),
    };
    toast = { info: jasmine.createSpy('info') };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        VexLiveStore,
        VexiVoiceSafetyService,
        { provide: VexChatStore, useValue: chat },
        {
          provide: VexiVoicePipelineService,
          useValue: {
            speaking,
            sounding: () => speaking() && sounding,
            reading: () => (speaking() ? { text: null, before: '', rate: 1, heard_ms } : null),
            transcribeClip,
            primeAudio: () => undefined,
            cancelTurn: () => undefined,
          },
        },
        { provide: BrowserSpeechService, useValue: { speaking: announcing } },
        { provide: SpokenQueueService, useValue: { owner: () => owner } },
        {
          provide: LiveMicrophoneService,
          useValue: {
            supported: () => true,
            open: (handlers: LiveMicrophoneHandlers) => {
              mic = handlers;
              return Promise.resolve(handle);
            },
          },
        },
        { provide: PanelVoicePreferencesService, useValue: { sensitivity: signal('normal') } },
        { provide: VoiceCueService, useValue: { unlock: () => undefined, play: () => undefined } },
        { provide: ToastService, useValue: toast },
      ],
    });
    live = TestBed.inject(VexLiveStore);
    await live.start();
    hear(quiet(1000));
  });

  afterEach(() => live.stop());

  it('sostiene cinco turnos sin tocar nada', async () => {
    expect(live.phase()).toBe('listening');
    expect(voice_mode()).toBeTrue();
    for (let turn = 1; turn <= 5; turn++) {
      await say(`Pregunta ${turn}`);
      expect(chat.sendMessage.calls.mostRecent().args).toEqual([`Pregunta ${turn}`]);
      // Vex responde en voz alta y luego vuelve a escuchar solo.
      speaking.set(true);
      hear(voice(3000, 0.04));
      speaking.set(false);
      hear(quiet(1000));
      expect(live.phase()).toBe('listening');
    }
    expect(chat.sendMessage).toHaveBeenCalledTimes(5);
    expect(transcribeClip).toHaveBeenCalledTimes(5);
  });

  it('el silencio y el ruido no llegan al servidor', async () => {
    hear(quiet(5000));
    hear(engine(5000));
    hear(quiet(3000));
    await settle();
    expect(transcribeClip).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('adelanta lo dicho antes de una pausa y lo envía en un solo mensaje', async () => {
    hear(voice(1200));
    hear(quiet(700));
    expect(transcribeClip).toHaveBeenCalledTimes(1);
    expect(live.phase()).toBe('hearing');
    hear(voice(1200));
    hear(quiet(1500));
    expect(transcribeClip).toHaveBeenCalledTimes(2);
    replies[1].resolve('de la semana pasada');
    replies[0].resolve('Quiero ver las ventas');
    await settle();
    expect(chat.sendMessage).toHaveBeenCalledOnceWith('Quiero ver las ventas de la semana pasada');
  });

  it('si sigue hablando antes del envío, va todo junto', async () => {
    hear(voice(900));
    hear(quiet(1500));
    hear(voice(900));
    replies[0].resolve('Muéstrame las ventas');
    await settle();
    expect(chat.sendMessage).not.toHaveBeenCalled();
    hear(quiet(1500));
    replies[1].resolve('y los gastos');
    await settle();
    expect(chat.sendMessage).toHaveBeenCalledOnceWith('Muéstrame las ventas y los gastos');
  });

  it('si la persona habla mientras Vex responde, Vex se calla y atiende lo nuevo', async () => {
    typing.set(true);
    speaking.set(true);
    hear(voice(3000, 0.04));
    expect(chat.stopAudio).not.toHaveBeenCalled();
    hear(voice(900, 0.4));
    expect(chat.stopAudio).toHaveBeenCalled();
    // Todavía puede ser ruido: la respuesta se detiene solo con un mensaje real.
    expect(chat.stopStream).not.toHaveBeenCalled();
    hear(quiet(1500));
    await settle();
    replies[0].resolve('Mejor las de ayer');
    await settle();
    expect(chat.stopStream).toHaveBeenCalledBefore(chat.sendMessage);
    expect(chat.sendMessage).toHaveBeenCalledOnceWith('Mejor las de ayer');
  });

  it('por altavoz no se calla con su propia voz, aunque antes suenen los avisos', async () => {
    for (let turn = 1; turn <= 3; turn++) {
      await say(`Pregunta ${turn}`);
      speaking.set(true);
      // La voz tarda en arrancar: hay silencio, pero todavía no es su eco.
      sounding = false;
      hear(quiet(2000));
      sounding = true;
      hear(steadyVoice(4000, 0.06));
      expect(chat.stopAudio).not.toHaveBeenCalled();
      speaking.set(false);
      hear(quiet(1000));
    }
    expect(transcribeClip).toHaveBeenCalledTimes(3);
  });

  it('un anuncio de pago no entra al chat ni calla a Vex', async () => {
    owner = 'payments';
    speaking.set(true);
    announcing.set(true);
    hear(voice(3000, 0.4));
    announcing.set(false);
    hear(quiet(1500));
    await settle();
    expect(chat.stopAudio).not.toHaveBeenCalled();
    expect(transcribeClip).not.toHaveBeenCalled();
    speaking.set(false);
    hear(quiet(1000));
    await say('Hola');
    expect(chat.sendMessage).toHaveBeenCalledOnceWith('Hola');
  });

  it('no se responde a sí mismo aunque el micrófono lo oiga', async () => {
    answer.set('El producto más vendido fue la hamburguesa doble');
    for (const echo of ['El producto más', 'más vendido fue la', 'producto más vendido fue la hamburguesa']) {
      speaking.set(true);
      hear(voice(3000, 0.04));
      leakUntilQuiet();
      await settle();
      replies.shift()!.resolve(echo);
      await settle();
    }
    expect(transcribeClip).toHaveBeenCalledTimes(3);
    expect(chat.stopStream).not.toHaveBeenCalled();
    expect(chat.sendMessage).not.toHaveBeenCalled();
  });

  it('repetir algo corto de la respuesta vale si Vex no lo está leyendo', async () => {
    const later = 'palabras de relleno para que falte mucho '.repeat(10);
    answer.set(`Hoy vendiste más. ${later} ¿Quieres ver las ventas de ayer?`);
    speaking.set(true);
    hear(voice(3000, 0.04));
    leakUntilQuiet();
    await settle();
    replies.shift()!.resolve('las ventas de ayer');
    await settle();
    expect(chat.sendMessage).toHaveBeenCalledOnceWith('las ventas de ayer');
    // Ya terminó de hablar: responder con sus mismas palabras también vale.
    hear(quiet(1000));
    await say('Hoy vendiste más');
    expect(chat.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('silenciado no oye, y lo que se estaba diciendo no se envía', async () => {
    hear(voice(600));
    live.toggleMute();
    expect(live.notice()!.text).toContain('no se envió');
    expect(handle.setEnabled).toHaveBeenCalledWith(false);
    hear(voice(2000));
    hear(quiet(1500));
    await settle();
    expect(transcribeClip).not.toHaveBeenCalled();
    live.toggleMute();
    hear(quiet(1000));
    await say('Ya volví');
    expect(chat.sendMessage).toHaveBeenCalledOnceWith('Ya volví');
  });

  it('mientras se confirma un cambio por voz, no escucha para el chat', async () => {
    const safety = TestBed.inject(VexiVoiceSafetyService);
    safety.holdForConsent();
    expect(live.paused()).toBeTrue();
    hear(voice(1500));
    hear(quiet(1500));
    await settle();
    expect(transcribeClip).not.toHaveBeenCalled();
    safety.releaseConsent();
    expect(live.paused()).toBeFalse();
  });

  it('lo dicho antes de una confirmación por voz se envía cuando esta termina', async () => {
    const safety = TestBed.inject(VexiVoiceSafetyService);
    hear(voice(900));
    hear(quiet(1500));
    await settle();
    safety.holdForConsent();
    replies[0].resolve('Muéstrame los gastos');
    await settle();
    hear(quiet(500));
    expect(chat.sendMessage).not.toHaveBeenCalled();
    safety.releaseConsent();
    hear(quiet(100));
    expect(chat.sendMessage).toHaveBeenCalledOnceWith('Muéstrame los gastos');
  });

  it('crea el chat solo cuando hay algo que decir', async () => {
    active_id.set(null);
    hear(quiet(3000));
    expect(chat['ensureVoiceConversation']).not.toHaveBeenCalled();
    await say('Hola');
    expect(chat['ensureVoiceConversation']).toHaveBeenCalledTimes(1);
    expect(transcribeClip.calls.mostRecent().args[1]).toEqual({ conversation_id: 8, agent_key: 'vex' });
    expect(chat.sendMessage).toHaveBeenCalledOnceWith('Hola');
  });

  it('si cambió de chat, lo dicho queda escrito y no se pierde', async () => {
    hear(voice(900));
    hear(quiet(1500));
    await settle();
    active_id.set(9);
    replies[0].resolve('Crea el producto');
    await settle();
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(live.unsent()).toBe('Crea el producto');
  });

  it('se cierra tras un rato sin voz, y lo avisa', () => {
    const check = () => (live as unknown as { checkIdle(): void }).checkIdle();
    now += LIVE_IDLE_MS - 5000;
    check();
    expect(live.active()).toBeTrue();
    now += 10_000;
    check();
    expect(live.active()).toBeFalse();
    expect(handle.close).toHaveBeenCalled();
    expect(live.notice()).toEqual(jasmine.objectContaining({ sticky: true }));
    expect(live.notice()!.text).toContain('sin que hablaras');
    // La voz de Vex queda como estaba antes de empezar.
    expect(voice_mode()).toBeFalse();
  });

  it('el ruido que parecía voz no alarga la conversación', async () => {
    const check = () => (live as unknown as { checkIdle(): void }).checkIdle();
    now += LIVE_IDLE_MS - 10_000;
    hear(voice(900));
    hear(quiet(1500));
    check();
    await settle();
    replies.shift()!.resolve('');
    await settle();
    now += 10_000;
    check();
    expect(live.active()).toBeFalse();
  });

  it('si falla un pedazo, no envía el mensaje a medias y deja escrito lo entendido', async () => {
    hear(voice(1200));
    hear(quiet(700));
    hear(voice(1200));
    hear(quiet(1500));
    replies[0].resolve('Quiero ver las ventas');
    replies[1].reject({ status: 500 });
    await settle();
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(live.active()).toBeTrue();
    expect(live.unsent()).toBe('Quiero ver las ventas');
    expect(live.notice()!.text).toContain('te dejé escrito');
  });

  it('si se cierra mientras pasa a texto, avisa y deja escrito lo que llegue', async () => {
    hear(voice(900));
    hear(quiet(1500));
    await settle();
    spyOnProperty(document, 'visibilityState').and.returnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(live.notice()!.text).toContain('no se envió');
    replies[0].resolve('Muéstrame los gastos');
    await settle();
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(live.unsent()).toBe('Muéstrame los gastos');
    expect(live.notice()).toEqual(jasmine.objectContaining({ sticky: true }));
  });

  it('se cierra al bloquear la pantalla, y lo avisa', () => {
    spyOnProperty(document, 'visibilityState').and.returnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(live.active()).toBeFalse();
    expect(handle.close).toHaveBeenCalled();
    expect(live.notice()!.text).toContain('se bloqueó la pantalla');
  });

  it('al salir de Vex suelta el micrófono y lo avisa', () => {
    TestBed.resetTestingModule();
    expect(handle.close).toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalled();
  });

  it('sin IA disponible se cierra con el motivo del servidor y no insiste', async () => {
    hear(voice(900));
    hear(quiet(1500));
    await settle();
    replies[0].reject({ status: 402, error: { message: 'Se acabó la IA de este plan' } });
    await settle();
    expect(live.active()).toBeFalse();
    expect(live.notice()!.text).toBe('Se acabó la IA de este plan');
  });

  it('un segundo toque termina, y un texto que llega tarde no se envía', async () => {
    hear(voice(900));
    hear(quiet(1500));
    await settle();
    live.stop();
    expect(live.active()).toBeFalse();
    expect(live.notice()!.text).toContain('no se envió');
    replies[0].resolve('Bórralo todo');
    await settle();
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(live.unsent()).toBe('Bórralo todo');
  });
});
