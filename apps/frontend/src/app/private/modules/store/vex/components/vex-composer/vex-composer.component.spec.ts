import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { VexiRealtimeService } from '../../../../../../core/services/vexi-realtime.service';
import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import type { AiPoolStatusView } from '../../../../../../core/services/subscription-access.service';
import { aiPool, aiWindow } from '../../../../../../shared/components/ai-usage/ai-usage.fixtures';
import { VexiVoicePipelineService } from '../../../../../../core/services/vexi-voice-pipeline.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { VexConversation, VexMessage } from '../../models/vex.models';
import { VexApiService } from '../../services/vex-api.service';
import { VexChatStore } from '../../state/vex-chat.store';
import { VexPresenceStore } from '../../state/vex-presence.store';
import { VexPresenceState } from '../../state/vex-presence.state';
import { VexComposerComponent } from './vex-composer.component';

function msg(partial: Partial<VexMessage> & Pick<VexMessage, 'id' | 'role'>): VexMessage {
  return { content: '', created_at: new Date('2026-12-01T12:00:00Z'), ...partial };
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
    cancelRecording: () => undefined,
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
        { provide: VexiVoicePipelineService, useValue: pipeline },
        { provide: VexiRealtimeService, useValue: { voiceConsentEnabled: () => Promise.resolve(false) } },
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
