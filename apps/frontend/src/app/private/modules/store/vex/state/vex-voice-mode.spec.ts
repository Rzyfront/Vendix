import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { VexTurnActivityService } from '../../../../../core/services/vex-turn-activity.service';
import { VexChatStore } from './vex-chat.store';
import { VexApiService, VexStreamChunk } from '../services/vex-api.service';
import { VexiApiService } from '../../../../../core/services/vexi-api.service';
import { VexiVoicePipelineService } from '../../../../../core/services/vexi-voice-pipeline.service';
import { PanelVoicePreferencesService } from '../../../../../core/services/panel-voice-preferences.service';
import { throwError } from 'rxjs';
import { VexiVoiceSafetyService } from '../../../../../core/services/vexi-voice-safety.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import type { VexMessage } from '../models/vex.models';

/** Lets every promise chain queued by the store settle (intent -> stream subscription). */
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe('VexChatStore voice mode, mic input and on-demand listen', () => {
  let store: VexChatStore;
  let api: jasmine.SpyObj<VexApiService>;
  let voice: {
    activeTurnId: ReturnType<typeof signal<string | null>>;
    primeAudio: jasmine.Spy;
    warm: jasmine.Spy;
    startTurn: jasmine.Spy;
    enqueue: jasmine.Spy;
    finishTurn: jasmine.Spy;
    wasSilenced: jasmine.Spy;
    notice: jasmine.Spy;
    speakWithDevice: jasmine.Spy;
    startDeviceTurn: jasmine.Spy;
    pushDeviceText: jasmine.Spy;
    finishDeviceTurn: jasmine.Spy;
    interrupt: jasmine.Spy;
    cancelRecording: jasmine.Spy;
  };
  let stream$: Subject<VexStreamChunk>;

  const seedConversations = () => {
    (store as any)._conversations.set([
      {
        id: '10',
        title: 'Chat A',
        created_at: new Date(),
        updated_at: new Date(),
        messages: [
          {
            id: 'm-1',
            role: 'agent',
            content: 'Ventas totales: $1.500.000. Excelente día.',
            created_at: new Date(),
          },
        ],
      },
      {
        id: '20',
        title: 'Chat B',
        created_at: new Date(),
        updated_at: new Date(),
        messages: [],
      },
    ]);
    (store as any).loaded_ids.add('10');
    (store as any).loaded_ids.add('20');
    (store as any)._active_id.set('10');
  };

  beforeEach(async () => {
    stream$ = new Subject<VexStreamChunk>();
    api = jasmine.createSpyObj('VexApiService', [
      'listConversations',
      'getConversation',
      'createStreamIntent',
      'streamConversation',
      'synthesizeSpeech',
    ]);
    api.listConversations.and.returnValue(
      of({ data: [], meta: { total: 0, page: 1, limit: 50, totalPages: 0 } }),
    );
    api.getConversation.and.callFake((id: number) =>
      of({
        id,
        title: `Chat ${id}`,
        status: 'active',
        metadata: { agent_key: 'vex' },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        messages: [],
      } as any),
    );
    api.createStreamIntent.and.returnValue(of('stream-1'));
    api.streamConversation.and.returnValue(stream$.asObservable());
    api.synthesizeSpeech.and.returnValue(
      of({
        segments: [
          { index: 0, audio_base64: 'AAA', content_type: 'audio/mpeg' },
          { index: 1, audio_base64: 'BBB', content_type: 'audio/mpeg' },
        ],
        complete: true,
      }),
    );

    const activeTurnId = signal<string | null>(null);
    voice = {
      activeTurnId,
      primeAudio: jasmine.createSpy('primeAudio'),
      warm: jasmine.createSpy('warm').and.returnValue(Promise.resolve()),
      startTurn: jasmine
        .createSpy('startTurn')
        .and.callFake((id: string) => activeTurnId.set(id)),
      enqueue: jasmine.createSpy('enqueue'),
      finishTurn: jasmine.createSpy('finishTurn'),
      wasSilenced: jasmine.createSpy('wasSilenced').and.returnValue(false),
      notice: jasmine.createSpy('notice'),
      speakWithDevice: jasmine
        .createSpy('speakWithDevice')
        .and.callFake((id: string) => {
          activeTurnId.set(id);
          return Promise.resolve({ ok: true });
        }),
      startDeviceTurn: jasmine
        .createSpy('startDeviceTurn')
        .and.callFake((id: string) => activeTurnId.set(id)),
      pushDeviceText: jasmine.createSpy('pushDeviceText'),
      finishDeviceTurn: jasmine.createSpy('finishDeviceTurn'),
      interrupt: jasmine
        .createSpy('interrupt')
        .and.callFake(() => activeTurnId.set(null)),
      cancelRecording: jasmine.createSpy('cancelRecording'),
    };
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(PanelVoicePreferencesService.STORAGE_PREFIX)) {
        localStorage.removeItem(k);
      }
    }

    TestBed.configureTestingModule({
      providers: [
        VexChatStore,
        { provide: VexApiService, useValue: api },
        {
          provide: VexTurnActivityService,
          useValue: {
            start: () => undefined,
            stop: () => undefined,
            setOpen: () => undefined,
            watch: () => undefined,
            markSeen: () => undefined,
            statusOf: () => null,
            stopTurn: () => Promise.resolve(),
          },
        },
        { provide: VexiApiService, useValue: {} },
        { provide: VexiVoicePipelineService, useValue: voice },
        {
          provide: VexiVoiceSafetyService,
          useValue: { invalidate: jasmine.createSpy('invalidate') },
        },
        {
          provide: ToastService,
          useValue: {
            error: jasmine.createSpy('error'),
            warning: jasmine.createSpy('warning'),
            info: jasmine.createSpy('info'),
          },
        },
      ],
    });
    // La Voz de Vendix se activa a mano (QUI-1466); aquí ya está activada.
    TestBed.inject(PanelVoicePreferencesService).setMode('vendix');
    store = TestBed.inject(VexChatStore);
    await Promise.resolve();
    seedConversations();
  });

  it('keeps voice_mode active when switching or creating conversations', () => {
    expect(store.voice_mode()).toBeFalse();

    store.toggleVoiceMode();
    expect(store.voice_mode()).toBeTrue();
    expect(voice.primeAudio).toHaveBeenCalled();
    expect(voice.warm).toHaveBeenCalled();

    store.selectConversation('20');
    expect(store.active_id()).toBe('20');
    expect(store.voice_mode()).toBeTrue();

    store.newConversation();
    expect(store.active_id()).toBeNull();
    expect(store.voice_mode()).toBeTrue();

    store.toggleVoiceMode();
    expect(store.voice_mode()).toBeFalse();
    expect(voice.interrupt).toHaveBeenCalled();
  });

  it('mic input sends text-only when voice_mode is OFF and spoken when voice_mode is ON', async () => {
    // Mic with waves OFF -> speak is NOT sent (response stays text).
    store.sendVoiceMessage('¿Cómo van las ventas?');
    await settle();
    expect(api.createStreamIntent).toHaveBeenCalledWith(
      10,
      '¿Cómo van las ventas?',
      { attachmentIds: undefined },
    );
    stream$.next({ type: 'done' });
    stream$.complete();

    // Turn waves ON -> both text and mic send speak: true.
    stream$ = new Subject<VexStreamChunk>();
    api.streamConversation.and.returnValue(stream$.asObservable());
    api.createStreamIntent.calls.reset();

    store.toggleVoiceMode();
    store.sendMessage('Dame el detalle de hoy');
    await settle();

    expect(api.createStreamIntent).toHaveBeenCalledWith(
      10,
      'Dame el detalle de hoy',
      { attachmentIds: undefined, speak: true },
    );
    expect(voice.startTurn).toHaveBeenCalledWith('stream-1', 10);
  });

  it('delivers all streamed audio segments before finishing the turn and caches them for «Escuchar»', async () => {
    store.toggleVoiceMode();
    store.sendMessage('Resumen del día');
    await settle();

    stream$.next({
      type: 'audio',
      index: 0,
      audio_base64: 'FILLER',
      content_type: 'audio/mpeg',
      filler: true,
    });
    stream$.next({ type: 'text', content: 'Primera parte. Segunda parte.' });
    stream$.next({
      type: 'audio',
      index: 1,
      audio_base64: 'SEG1',
      content_type: 'audio/mpeg',
    });
    stream$.next({
      type: 'audio',
      index: 2,
      audio_base64: 'SEG2',
      content_type: 'audio/mpeg',
    });

    // Must NOT have called finishTurn after segment 0 or 1.
    expect(voice.finishTurn).not.toHaveBeenCalled();
    expect(voice.enqueue).toHaveBeenCalledTimes(3);

    stream$.next({ type: 'voice_status', complete: true, lost_segments: 0 });
    stream$.next({ type: 'done' });
    stream$.complete();
    expect(voice.finishTurn).toHaveBeenCalledTimes(1);
    expect(voice.finishTurn).toHaveBeenCalledWith('stream-1');

    // Simulate playback finishing, then click «Escuchar» on the reply:
    // must replay from cache without calling POST /store/vex/speech!
    voice.activeTurnId.set(null);
    voice.enqueue.calls.reset();
    const reply = store.active_conversation()!.messages.at(-1)!;
    store.toggleListenMessage(reply);
    expect(api.synthesizeSpeech).not.toHaveBeenCalled();
    expect(voice.enqueue).toHaveBeenCalledTimes(2);
  });

  it('QUI-1541: una respuesta callada, aun después de terminar, no se repite desde el navegador', async () => {
    store.toggleVoiceMode();
    store.sendMessage('Resumen del día');
    await settle();
    stream$.next({ type: 'text', content: 'Primera parte. Segunda parte.' });
    stream$.next({ type: 'audio', index: 1, audio_base64: 'SEG1', content_type: 'audio/mpeg' });
    stream$.next({ type: 'audio', index: 2, audio_base64: 'SEG2', content_type: 'audio/mpeg' });
    stream$.next({ type: 'voice_status', complete: true, lost_segments: 0 });
    stream$.next({ type: 'done' });
    stream$.complete();

    voice.wasSilenced.and.callFake((id: string) => id === 'stream-1');
    voice.activeTurnId.set(null);
    const reply = store.active_conversation()!.messages.at(-1)!;
    store.toggleListenMessage(reply);
    await settle();
    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(1);

    // Lo que devolvió el servidor ya quedó cobrado: repetirlo es gratis.
    voice.activeTurnId.set(null);
    store.toggleListenMessage(reply);
    await settle();
    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(1);
  });

  it('«Escuchar» synthesizes ONLY on click, reuses cache on second click, and stops on click while playing', async () => {
    // Nothing pre-generated before click.
    expect(api.synthesizeSpeech).not.toHaveBeenCalled();

    const msg: VexMessage = store.active_conversation()!.messages[0];
    store.toggleListenMessage(msg);
    await Promise.resolve();
    await Promise.resolve();

    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(1);
    expect(api.synthesizeSpeech).toHaveBeenCalledWith(msg.content);
    expect(voice.enqueue).toHaveBeenCalledTimes(2);
    expect(voice.finishTurn).toHaveBeenCalledTimes(1);
    expect(store.speaking_message_id()).toBe(msg.id);

    // Click again while playing -> stops audio.
    store.toggleListenMessage(msg);
    expect(voice.interrupt).toHaveBeenCalled();
    expect(store.speaking_message_id()).toBeNull();

    // Click again after stopped -> replays from cache (0 new API calls!).
    voice.enqueue.calls.reset();
    store.toggleListenMessage(msg);
    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(1);
    expect(voice.enqueue).toHaveBeenCalledTimes(2);
  });

  it('«Escuchar» marks the clicked message as the one being read (presence highlights it, not an older one)', async () => {
    const msg: VexMessage = store.active_conversation()!.messages[0];
    store.toggleListenMessage(msg);
    await Promise.resolve();
    await Promise.resolve();

    expect(store.spoken_message_id()).toBe(msg.id);
  });

  it('a streamed turn that lost segments is not reused: «Escuchar» synthesizes the full text again', async () => {
    store.toggleVoiceMode();
    store.sendMessage('Resumen del día');
    await settle();

    stream$.next({
      type: 'text',
      content: 'Primera parte. Segunda parte. Tercera parte.',
    });
    stream$.next({
      type: 'audio',
      index: 1,
      audio_base64: 'SEG1',
      content_type: 'audio/mpeg',
    });
    // Segments 2 and 3 never arrived: the provider rejected them.
    stream$.next({ type: 'voice_status', complete: false, lost_segments: 2 });
    stream$.next({ type: 'done' });
    stream$.complete();

    voice.activeTurnId.set(null);
    voice.enqueue.calls.reset();
    const reply = store.active_conversation()!.messages.at(-1)!;
    store.toggleListenMessage(reply);
    await Promise.resolve();
    await Promise.resolve();

    // Not the one phrase that arrived: a fresh synthesis of the whole message.
    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(1);
    expect(api.synthesizeSpeech).toHaveBeenCalledWith(reply.content);
    expect(voice.enqueue).toHaveBeenCalledTimes(2);
  });

  it('a streamed turn without a completeness report is not cached either', async () => {
    store.toggleVoiceMode();
    store.sendMessage('Resumen del día');
    await settle();

    stream$.next({ type: 'text', content: 'Primera parte.' });
    stream$.next({
      type: 'audio',
      index: 1,
      audio_base64: 'SEG1',
      content_type: 'audio/mpeg',
    });
    stream$.next({ type: 'done' });
    stream$.complete();

    voice.activeTurnId.set(null);
    const reply = store.active_conversation()!.messages.at(-1)!;
    store.toggleListenMessage(reply);
    await Promise.resolve();
    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(1);
  });

  it('«Escuchar» plays an incomplete synthesis once but never caches it', async () => {
    api.synthesizeSpeech.and.returnValue(
      of({
        segments: [{ index: 0, audio_base64: 'AAA', content_type: 'audio/mpeg' }],
        complete: false,
      }),
    );
    const toast = TestBed.inject(ToastService) as unknown as {
      warning: jasmine.Spy;
    };
    const msg: VexMessage = store.active_conversation()!.messages[0];

    store.toggleListenMessage(msg);
    await Promise.resolve();
    await Promise.resolve();
    expect(voice.enqueue).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalled();

    // Stop, then click again: goes back to the server instead of the fragment.
    store.toggleListenMessage(msg);
    store.toggleListenMessage(msg);
    await Promise.resolve();
    await Promise.resolve();
    expect(api.synthesizeSpeech).toHaveBeenCalledTimes(2);
  });

  describe('QUI-1298: selector de modo de voz en Vex', () => {
    it('en modo «este equipo» «Escuchar» no llama al servidor y lee localmente', async () => {
      const panelVoice = TestBed.inject(PanelVoicePreferencesService);
      panelVoice.setMode('device');
      const msg: VexMessage = store.active_conversation()!.messages[0];

      store.toggleListenMessage(msg);
      await Promise.resolve();

      expect(api.synthesizeSpeech).not.toHaveBeenCalled();
      expect(voice.speakWithDevice).toHaveBeenCalledTimes(1);
      expect(voice.speakWithDevice.calls.argsFor(0)[1]).toBe(msg.content);
    });

    it('en modo «este equipo» el modo voz no gasta IA y lee frase por frase mientras llega la respuesta', async () => {
      const panelVoice = TestBed.inject(PanelVoicePreferencesService);
      panelVoice.setMode('device');
      store.toggleVoiceMode();
      expect(voice.warm).not.toHaveBeenCalled();
      store.sendMessage('Hola Vex');
      await settle();

      expect(api.createStreamIntent).toHaveBeenCalledWith(
        10,
        'Hola Vex',
        { attachmentIds: undefined },
      );

      stream$.next({ type: 'text', content: 'Respuesta de prueba. ' });
      expect(voice.startDeviceTurn).toHaveBeenCalledTimes(1);
      expect(voice.pushDeviceText.calls.mostRecent().args[1]).toContain('Respuesta de prueba.');
      expect(voice.finishDeviceTurn).not.toHaveBeenCalled();

      stream$.next({ type: 'done' });
      stream$.complete();
      await Promise.resolve();

      expect(voice.finishDeviceTurn).toHaveBeenCalledTimes(1);
      expect(voice.finishDeviceTurn.calls.argsFor(0)[1]).toContain('Respuesta de prueba.');
      expect(voice.startTurn).not.toHaveBeenCalled();
      expect(api.synthesizeSpeech).not.toHaveBeenCalled();
    });

    for (const decision of ['approved', 'rejected'] as const) {
      it(`con la voz del dispositivo, seguir después de «${decision}» no pide audio al servidor`, async () => {
        TestBed.inject(PanelVoicePreferencesService).setMode('device');
        store.toggleVoiceMode();
        store.continueBatchDecision('b-1', decision, 10);
        await settle();

        expect(api.createStreamIntent).toHaveBeenCalledTimes(1);
        const options = api.createStreamIntent.calls.mostRecent().args[2];
        expect(options?.continuation).toBe(decision);
        expect(options?.speak).not.toBeTrue();

        stream$.next({ type: 'text', content: 'Quedó listo. ' });
        expect(voice.startDeviceTurn).toHaveBeenCalledTimes(1);
        expect(voice.startTurn).not.toHaveBeenCalled();
      });
    }

    it('en modo automático si «Escuchar» falla con Voz Vendix pasa una sola vez a la voz del equipo', async () => {
      const panelVoice = TestBed.inject(PanelVoicePreferencesService);
      panelVoice.setMode('auto');
      api.synthesizeSpeech.and.returnValue(throwError(() => new Error('quota')));
      const msg: VexMessage = store.active_conversation()!.messages[0];

      store.toggleListenMessage(msg);
      await Promise.resolve();
      await Promise.resolve();

      expect(voice.speakWithDevice).toHaveBeenCalledTimes(1);
      expect(panelVoice.activeSource()).toBe('device');
    });

    it('en automático, si el servidor avisa que no hay saldo, sigue la voz del dispositivo sin esperar el final', async () => {
      const panelVoice = TestBed.inject(PanelVoicePreferencesService);
      panelVoice.setMode('auto');
      store.toggleVoiceMode();
      store.sendMessage('Hola Vex');
      await settle();
      expect(voice.startDeviceTurn).not.toHaveBeenCalled();

      stream$.next({ type: 'voice_notice', message: 'Se acabó la lectura en voz de este mes.' });
      expect(voice.startDeviceTurn).toHaveBeenCalledTimes(1);
      expect(panelVoice.activeSource()).toBe('device');
      expect(store.voice_in_use()).toBe('Automática · Voz del dispositivo · gratis');
    });
  });
});
