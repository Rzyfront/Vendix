import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { VexiRealtimeService } from '../../../../../../core/services/vexi-realtime.service';
import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import type { AiPoolStatusView } from '../../../../../../core/services/subscription-access.service';
import { aiPool, aiWindow } from '../../../../../../shared/components/ai-usage/ai-usage.fixtures';
import { VexiVoicePipelineService } from '../../../../../../core/services/vexi-voice-pipeline.service';
import { VoiceCueService } from '../../../../../../core/services/voice-cue.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { VexConversation, VexMessage } from '../../models/vex.models';
import { VexApiService } from '../../services/vex-api.service';
import { VexChatStore } from '../../state/vex-chat.store';
import { VexLivePhase, VexLiveStore } from '../../state/vex-live.store';
import { VexPresenceStore } from '../../state/vex-presence.store';
import { VexPresenceState } from '../../state/vex-presence.state';
import { VexComposerComponent } from './vex-composer.component';

function msg(partial: Partial<VexMessage> & Pick<VexMessage, 'id' | 'role'>): VexMessage {
  return { content: '', created_at: new Date('2026-12-01T12:00:00Z'), ...partial };
}

function liveStub() {
  const phase = signal<VexLivePhase>('off');
  return {
    phase,
    active: () => phase() !== 'off',
    muted: signal(false),
    paused: signal(false),
    level: signal<number | null>(null),
    transcribing: signal(false),
    sent: signal(0),
    notice: signal<{ text: string; sticky: boolean } | null>(null),
    unsent: signal<string | null>(null),
    clearNotice(): void {
      this.notice.set(null);
    },
    clearUnsent(): void {
      this.unsent.set(null);
    },
    start: jasmine.createSpy('start'),
    stop: jasmine.createSpy('stop'),
    toggleMute: jasmine.createSpy('toggleMute'),
  };
}

describe('VexComposerComponent status line', () => {
  const pool = signal<AiPoolStatusView | null>(null);
  const conversation = signal<VexConversation | null>(null);
  const store = {
    active_conversation: conversation,
    context_percent: signal<number | null>(19),
    context_warning: signal(false),
    active_context_budget: signal(null),
    voice_mode: signal(false),
    voice_in_use: signal('Voz del dispositivo · gratis'),
    is_agent_typing: signal(false),
    is_resuming: signal(false),
    stream_progress: signal(''),
    stopStream: jasmine.createSpy('stopStream'),
    sendMessage: jasmine.createSpy('sendMessage'),
  };
  const presence = {
    state: signal<VexPresenceState>('silent'),
    reading_aloud: signal(false),
    speaking_message_id: signal<string | null>(null),
    recording_seconds: signal(0),
    mic_level: signal<number | null>(null),
    stopReading: jasmine.createSpy('stopReading'),
    noteTyping: () => undefined,
    clearTyping: () => undefined,
  };
  const pipeline = {
    recording: signal(false),
    state: signal('idle'),
    errorMessage: signal<string | null>(null),
    issue: signal<string | null>(null),
    cancelTurn: () => undefined,
  };
  let fixture: ComponentFixture<VexComposerComponent>;

  async function show(messages: VexMessage[]): Promise<HTMLElement> {
    const at = new Date('2026-12-01T12:00:00Z');
    conversation.set({ id: '1', title: 'Chat', messages, created_at: at, updated_at: at });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const vexAnswer = [
    msg({ id: 'u1', role: 'user', content: 'creo que me equivoque' }),
    msg({ id: 'a1', role: 'agent', content: 'Cuéntame en una frase qué querías corregir.' }),
  ];

  beforeEach(() => {
    pool.set(null);
    presence.state.set('silent');
    presence.reading_aloud.set(false);
    presence.speaking_message_id.set(null);
    store.context_percent.set(19);
    store.context_warning.set(false);
    store.is_agent_typing.set(false);
    store.is_resuming.set(false);
    store.sendMessage.calls.reset();
    TestBed.configureTestingModule({
      imports: [VexComposerComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VexChatStore, useValue: store },
        { provide: VexPresenceStore, useValue: presence },
        { provide: VexLiveStore, useValue: liveStub() },
        { provide: VexiVoicePipelineService, useValue: pipeline },
        { provide: VexiRealtimeService, useValue: { voiceConsentEnabled: () => Promise.resolve(false) } },
        { provide: VoiceCueService, useValue: { unlock: () => undefined, play: () => undefined } },
        { provide: VexApiService, useValue: {} },
        { provide: ToastService, useValue: {} },
        {
          provide: AiUsageStatusService,
          useValue: { pool, ensure: () => Promise.resolve(), refresh: () => Promise.resolve() },
        },
      ],
    });
    fixture = TestBed.createComponent(VexComposerComponent);
  });

  it('state and «Contexto N %» share ONE row: state on the left, context on the right', async () => {
    const el = await show(vexAnswer);
    const row = el.querySelector('[data-testid="vex-composer-status"]') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.className).toContain('justify-between');
    const presenceEl = row.querySelector('vendix-vex-presence');
    const context = row.querySelector('[data-testid="vex-composer-context"]');
    expect(presenceEl).not.toBeNull();
    expect(context).not.toBeNull();
    expect(presenceEl!.compareDocumentPosition(context!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(context!.textContent).toContain('Contexto 19 %');
    expect(el.querySelectorAll('[role="meter"]').length).toBe(1);
  });

  it('a context warning stays on that row (text hidden on phones, kept for readers)', async () => {
    store.context_warning.set(true);
    const el = await show(vexAnswer);
    const context = el.querySelector('[data-testid="vex-composer-context"]') as HTMLElement;
    const warning = context.querySelector('[role="status"]') as HTMLElement;
    expect(warning.textContent).toContain('Contexto casi lleno');
    expect(warning.className).toContain('sr-only');
    expect(warning.className).toContain('sm:not-sr-only');
  });

  it('cerca del tope de IA, en celular el contexto queda en el anillo (QUI-1476)', async () => {
    const el = await show(vexAnswer);
    const text = () => el.querySelector('[data-testid="vex-composer-context-text"]')!.className;
    expect(text()).toBe('');
    pool.set(aiPool([aiWindow('window', 5), aiWindow('week', 100, 'paused')], { level: 'paused' }));
    await fixture.whenStable();
    expect(text()).toBe('hidden sm:inline');
    expect(el.querySelector('[role="meter"]')!.getAttribute('aria-label')).toBe('Contexto 19 %');
  });

  it('con el modo voz se ve cuál voz habla y si gasta (QUI-1466)', async () => {
    store.voice_mode.set(true);
    const el = await show(vexAnswer);
    expect(el.querySelector('[data-testid="vex-composer-voice"]')!.textContent).toContain(
      'Voz del dispositivo · gratis',
    );
    store.voice_mode.set(false);
  });

  it('no context meter until the first answer gives an estimate', async () => {
    store.context_percent.set(null);
    const el = await show(vexAnswer);
    expect(el.querySelector('[data-testid="vex-composer-context"]')).toBeNull();
    expect(el.querySelector('[data-testid="vex-composer-status"] vendix-vex-presence')).not.toBeNull();
  });

  it('the last Vex answer shows the avatar: the status line does not repeat it', async () => {
    const el = await show(vexAnswer);
    expect(el.querySelector('[data-testid="vex-presence-mark"]')).toBeNull();
    expect(el.querySelector('img[src="assets/vex/vexicon-96.webp"]')).toBeNull();
    expect(el.textContent).toContain('En silencio');
  });

  it('while Vex thinks (its answer has nothing to show yet) the status line carries the one avatar and the one loader', async () => {
    presence.state.set('thinking');
    store.is_agent_typing.set(true);
    const el = await show([
      ...vexAnswer,
      msg({ id: 'u2', role: 'user', content: 'Crea el producto' }),
      msg({ id: 'a2', role: 'agent', streaming: true }),
    ]);
    expect(el.querySelectorAll('img[src="assets/vex/vexicon-96.webp"]').length).toBe(1);
    expect(el.querySelectorAll('.vex-orbit').length).toBe(1);
    expect(el.querySelector('app-spinner')).toBeNull();
  });

  it('while Vex reads a message aloud the zone above the composer has no «Detener» (the message has it)', async () => {
    presence.state.set('speaking');
    presence.reading_aloud.set(true);
    presence.speaking_message_id.set('a1');
    const el = await show(vexAnswer);
    const status = el.querySelector('[data-testid="vex-composer-status"]') as HTMLElement;
    expect(status.textContent).toContain('Hablando');
    expect(status.textContent).not.toContain('Detener');
    expect(el.querySelector('[data-testid="vex-presence-stop-reading"]')).toBeNull();
  });

  it('QUI-1295: allows sending a message while Vex is resuming a card decision', async () => {
    store.is_agent_typing.set(true);
    store.is_resuming.set(true);
    fixture.componentInstance.text.set('Agrégale doble queso');
    const el = await show(vexAnswer);
    const sendBtn = el.querySelector<HTMLButtonElement>(
      '[data-testid="vex-composer-send-while-resuming"]',
    );
    expect(sendBtn).not.toBeNull();
    sendBtn!.click();
    expect(store.sendMessage).toHaveBeenCalledWith('Agrégale doble queso', []);
  });
});

/** QUI-1539 · Hablarle a Vex: cada momento se ve y ningún intento queda en silencio. */
describe('VexComposerComponent · mensaje de voz', () => {
  const conversation = signal<VexConversation | null>(null);
  const active_id = signal<string | null>('7');
  const store = {
    active_conversation: conversation,
    active_id,
    activeNumericId: () => Number(active_id()),
    context_percent: signal<number | null>(null),
    context_warning: signal(false),
    active_context_budget: signal(null),
    voice_mode: signal(false),
    voice_in_use: signal(''),
    is_agent_typing: signal(false),
    is_resuming: signal(false),
    stream_progress: signal(''),
    spoken_message_id: signal<string | null>(null),
    ensureVoiceConversation: () => Promise.resolve(7 as number | null),
    sendMessage: jasmine.createSpy('sendMessage'),
    stopStream: () => undefined,
  };
  let state: ReturnType<typeof signal<string>>;
  let issue: ReturnType<typeof signal<string | null>>;
  let error: ReturnType<typeof signal<string | null>>;
  let start: (ok: boolean) => void;
  let finish: (text: string | null) => void;
  let pipeline: Record<string, unknown> & { cancelTurn: jasmine.Spy };
  let cues: { unlock: jasmine.Spy; play: jasmine.Spy };
  let live: ReturnType<typeof liveStub>;
  let fixture: ComponentFixture<VexComposerComponent>;
  let el: HTMLElement;

  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const stage = () => el.querySelector('[data-testid="vex-voice-stage"]');
  const label = () => el.querySelector('[data-testid="vex-voice-stage-label"]')?.textContent?.trim();
  const notice = () => el.querySelector('[data-testid="vex-composer-notice"]')?.textContent?.trim() ?? '';
  const point = (x = 0): PointerEvent =>
    ({ preventDefault: () => undefined, clientX: x, clientY: 0, pointerId: 1, currentTarget: {} }) as unknown as PointerEvent;
  const press = async () => {
    fixture.componentInstance.voiceDown(point());
    await settle();
  };
  const record = async () => {
    await press();
    state.set('recording');
    start(true);
    await settle();
  };
  const release = async () => {
    fixture.componentInstance.voiceUp(point());
    await settle();
  };

  beforeEach(async () => {
    live = liveStub();
    state = signal('idle');
    issue = signal<string | null>(null);
    error = signal<string | null>(null);
    active_id.set('7');
    store.is_agent_typing.set(false);
    store.voice_mode.set(false);
    store.sendMessage.calls.reset();
    store.sendMessage.and.callFake(() => store.is_agent_typing.set(true));
    cues = { unlock: jasmine.createSpy('unlock'), play: jasmine.createSpy('play') };
    pipeline = {
      state,
      issue,
      errorMessage: error,
      micLevel: signal<number | null>(0.5),
      recording: () => state() === 'recording',
      speaking: () => state() === 'speaking',
      primeAudio: () => undefined,
      interrupt: () => undefined,
      startRecording: () => {
        state.set('preparing');
        return new Promise<boolean>((resolve) => (start = resolve));
      },
      stopRecording: () => {
        state.set('transcribing');
        return new Promise<string | null>((resolve) => (finish = resolve));
      },
      cancelTurn: jasmine.createSpy('cancelTurn').and.callFake(() => state.set('idle')),
    };
    TestBed.configureTestingModule({
      imports: [VexComposerComponent],
      providers: [
        provideZonelessChangeDetection(),
        VexPresenceStore,
        { provide: VexLiveStore, useValue: live },
        { provide: VexChatStore, useValue: store },
        { provide: VexiVoicePipelineService, useValue: pipeline },
        { provide: VoiceCueService, useValue: cues },
        { provide: VexiRealtimeService, useValue: { voiceConsentEnabled: () => Promise.resolve(true) } },
        { provide: VexApiService, useValue: {} },
        { provide: ToastService, useValue: {} },
        {
          provide: AiUsageStatusService,
          useValue: { pool: signal(null), ensure: () => Promise.resolve(), refresh: () => Promise.resolve() },
        },
      ],
    });
    fixture = TestBed.createComponent(VexComposerComponent);
    el = fixture.nativeElement as HTMLElement;
    await settle();
  });

  it('va de preparar a escuchar, pasar a texto, recibido y pensando, cada uno distinto', async () => {
    expect(stage()).toBeNull();
    await press();
    expect(label()).toBe('Preparando micrófono');
    expect(cues.play).not.toHaveBeenCalled();
    expect(el.querySelector('textarea')!.classList).toContain('hidden');

    state.set('recording');
    start(true);
    await settle();
    expect(label()).toBe('Te escucho, habla');
    expect(cues.play.calls.allArgs()).toEqual([['start']]);
    expect(el.querySelectorAll('[data-testid="vex-voice-stage-wave"] i').length).toBeGreaterThan(7);
    // El lector de pantalla lo oye en la línea de estado, que nunca se quita.
    expect(el.querySelector('vendix-vex-presence [role="status"]')!.textContent).toContain('Te escucho, habla');

    await release();
    expect(label()).toBe('Pasando a texto');
    expect(cues.play.calls.mostRecent().args).toEqual(['end']);

    finish('¿Cuánto vendí hoy?');
    await settle();
    expect(store.sendMessage).toHaveBeenCalledOnceWith('¿Cuánto vendí hoy?');
    state.set('idle');
    await settle();
    expect(label()).toBe('Mensaje recibido');
    expect(el.querySelector('textarea')!.classList).not.toContain('hidden');

    await new Promise((resolve) => setTimeout(resolve, 1300));
    await settle();
    expect(label()).toBe('Pensando');
    expect(notice()).toBe('');
  });

  it('al soltar antes de que grabe lo dice y no envía nada', async () => {
    await press();
    (fixture.componentInstance as unknown as { voiceDownAt: number }).voiceDownAt = 0;
    await release();
    expect(notice()).toContain('antes de que el micrófono estuviera listo');
    expect(stage()).toBeNull();
    // El micrófono que abre tarde ya no cuenta.
    start(true);
    await settle();
    expect(cues.play).not.toHaveBeenCalled();
  });

  for (const [kind, text] of [
    ['permission_ready', 'Mantenlo presionado otra vez'],
    ['permission_denied', 'Actívalo en los permisos'],
    ['no_microphone', 'No encontré un micrófono'],
  ]) {
    it(`si no puede grabar (${kind}) explica qué hacer`, async () => {
      await press();
      issue.set(kind);
      start(false);
      await settle();
      expect(notice()).toContain(text);
      expect(stage()).toBeNull();
    });
  }

  for (const [kind, text] of [
    ['too_short', 'muy corto'],
    ['no_speech', 'No oí nada'],
    ['transcription', 'Se acabó la IA de este plan'],
  ]) {
    it(`si no queda texto (${kind}) lo dice`, async () => {
      await record();
      await release();
      issue.set(kind);
      if (kind === 'transcription') error.set('Se acabó la IA de este plan');
      finish(null);
      await settle();
      expect(notice()).toContain(text);
      expect(store.sendMessage).not.toHaveBeenCalled();
    });
  }

  it('deslizar y soltar cancela sin enviar', async () => {
    await record();
    fixture.componentInstance.voiceMove(point(200));
    await settle();
    expect(el.querySelector('[data-testid="vex-voice-stage-hint"]')!.textContent).toContain('Suelta para cancelar');
    await release();
    expect(pipeline.cancelTurn).toHaveBeenCalled();
    expect(notice()).toContain('No se envió nada');
  });

  it('«Cancelar» y Esc sirven mientras pasa a texto: el texto que llega tarde no se envía', async () => {
    await record();
    await release();
    expect(el.querySelector('[data-testid="vex-composer-voice-cancel"]')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    finish('Bórralo todo');
    await settle();
    expect(store.sendMessage).not.toHaveBeenCalled();
    expect(notice()).toContain('No se envió nada');
  });

  it('si cambió de chat, lo que dijo queda escrito y no se pierde', async () => {
    await record();
    await release();
    active_id.set('8');
    finish('Crea el producto');
    await settle();
    await settle();
    expect(store.sendMessage).not.toHaveBeenCalled();
    expect(el.querySelector('textarea')!.value).toBe('Crea el producto');
    expect(notice()).toContain('Te lo dejé escrito');
  });

  it('en modo voz se ve igual cuando Vex responde a un mensaje escrito', async () => {
    store.is_agent_typing.set(true);
    await settle();
    expect(stage()).toBeNull();
    store.voice_mode.set(true);
    await settle();
    expect(label()).toBe('Pensando');
    state.set('speaking');
    await settle();
    expect(label()).toBe('Hablando');
  });

  describe('conversación en vivo (QUI-1540)', () => {
    const find = (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const hint = () => find('vex-voice-stage-hint')!.textContent;

    it('un toque la empieza y otro la termina; al escribir, ese lugar es de «Enviar»', async () => {
      find('vex-live-start')!.click();
      expect(live.start).toHaveBeenCalledTimes(1);
      live.phase.set('listening');
      await settle();
      expect(find('vex-live-start')).toBeNull();
      find('vex-live-end')!.click();
      expect(live.stop).toHaveBeenCalledTimes(1);
      live.phase.set('off');
      fixture.componentInstance.text.set('Hola');
      await settle();
      expect(find('vex-live-start')).toBeNull();
    });

    it('siempre dice que el micrófono está abierto, también cuando Vex piensa o habla', async () => {
      live.phase.set('listening');
      await settle();
      expect(label()).toBe('Habla cuando quieras');
      expect(find('vex-live-mic')!.textContent).toContain('Micrófono abierto');
      live.phase.set('hearing');
      await settle();
      expect(label()).toBe('Te escucho, habla');
      expect(hint()).toContain('lo envío solo');
      // La caja no se mueve mientras se habla.
      expect(el.querySelector('textarea')!.classList).not.toContain('hidden');
      live.phase.set('listening');
      state.set('speaking');
      await settle();
      expect(label()).toBe('Hablando');
      expect(hint()).toContain('interrumpirme');
      expect(find('vex-live-mic')!.textContent).toContain('Micrófono abierto');
    });

    it('silenciar se ve y se puede volver a activar', async () => {
      live.phase.set('listening');
      await settle();
      find('vex-live-mute')!.click();
      expect(live.toggleMute).toHaveBeenCalled();
      live.muted.set(true);
      await settle();
      expect(label()).toBe('Micrófono silenciado');
      expect(find('vex-live-mic')!.textContent).toContain('Micrófono silenciado');
      expect(find('vex-live-mute')!.textContent).toContain('Activar micrófono');
    });

    it('muestra por qué se cerró y deja escrito lo que no se envió', async () => {
      live.notice.set({ text: 'Cerré la conversación en vivo', sticky: true });
      live.unsent.set('Crea el producto');
      await settle();
      await settle();
      expect(notice()).toContain('Cerré la conversación en vivo');
      expect(live.notice()).toBeNull();
      expect(el.querySelector('textarea')!.value).toBe('Crea el producto');
    });
  });
});
