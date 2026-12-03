import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { VexConversation, VexMessage } from '../../models/vex.models';
import { VexChatStore } from '../../state/vex-chat.store';
import { VexPresenceStore } from '../../state/vex-presence.store';
import { VexThreadComponent } from './vex-thread.component';

function msg(partial: Partial<VexMessage> & Pick<VexMessage, 'id' | 'role'>): VexMessage {
  return { content: '', created_at: new Date('2026-12-01T12:00:00Z'), ...partial };
}

describe('VexThreadComponent (no repeated state indicators)', () => {
  const conversation = signal<VexConversation | null>(null);
  const store = {
    active_conversation: conversation,
    loading_thread: signal(false),
    active_compaction: signal(null),
    followups_muted: signal(false),
    is_agent_typing: signal(false),
    speaking_message_id: signal<string | null>(null),
    loading_audio_message_id: signal<string | null>(null),
    busy_plan_id: signal<string | null>(null),
    busy_followup_ids: signal<ReadonlySet<string>>(new Set()),
    activeNumericId: signal<number | null>(1),
    active_objective: signal(null),
    toggleListenMessage: jasmine.createSpy('toggleListenMessage'),
    stopAudio: jasmine.createSpy('stopAudio'),
  };
  const presence = { speaking_message_id: signal<string | null>(null) };
  let fixture: ComponentFixture<VexThreadComponent>;

  async function show(messages: VexMessage[]): Promise<HTMLElement> {
    const at = new Date('2026-12-01T12:00:00Z');
    conversation.set({ id: '1', title: 'Chat', messages, created_at: at, updated_at: at });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const avatars = (el: HTMLElement) =>
    el.querySelectorAll('img[src="assets/vex/vexicon-96.webp"]').length;

  beforeEach(() => {
    store.speaking_message_id.set(null);
    presence.speaking_message_id.set(null);
    store.toggleListenMessage.calls.reset();
    store.stopAudio.calls.reset();
    TestBed.configureTestingModule({
      imports: [VexThreadComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: VexChatStore, useValue: store },
        { provide: VexPresenceStore, useValue: presence },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    fixture = TestBed.createComponent(VexThreadComponent);
  });

  it('while Vex thinks, the empty answer draws no avatar and no loader (the status line has the only one)', async () => {
    const el = await show([
      msg({ id: 'u1', role: 'user', content: '¿Cuánto vendí hoy?' }),
      msg({ id: 'a1', role: 'agent', streaming: true }),
    ]);
    expect(avatars(el)).toBe(0);
    expect(el.querySelector('app-spinner')).toBeNull();
  });

  it('while the answer streams, no «Vex sigue escribiendo» next to the status line «Respondiendo»', async () => {
    const el = await show([
      msg({ id: 'u1', role: 'user', content: 'Hola' }),
      msg({ id: 'a1', role: 'agent', content: 'Hoy vendiste', streaming: true }),
    ]);
    expect(avatars(el)).toBe(1);
    expect(el.textContent).not.toContain('sigue escribiendo');
    expect(el.querySelector('app-spinner')).toBeNull();
  });

  it('one avatar per Vex message, nothing more', async () => {
    const el = await show([
      msg({ id: 'a0', role: 'agent', content: 'Hola, soy Vex.' }),
      msg({ id: 'u1', role: 'user', content: 'creo que me equivoque' }),
      msg({ id: 'a1', role: 'agent', content: 'Cuéntame en una frase qué querías corregir.' }),
    ]);
    expect(avatars(el)).toBe(2);
  });

  it('the message read aloud by a voice receipt offers the only «Detener», and it stops the audio', async () => {
    presence.speaking_message_id.set('a1');
    const el = await show([msg({ id: 'a1', role: 'agent', content: 'Listo, quedó creado.' })]);
    const listen = el.querySelector('[data-testid="vex-message-listen"]') as HTMLButtonElement;
    expect(listen.textContent).toContain('Detener');
    expect(listen.getAttribute('aria-pressed')).toBe('true');
    expect(el.textContent).not.toContain('Vex está leyendo este mensaje');

    listen.click();
    expect(store.stopAudio).toHaveBeenCalledTimes(1);
    expect(store.toggleListenMessage).not.toHaveBeenCalled();
  });

  it('«Escuchar» / «Detener» of a message played by its own button still toggles through the store', async () => {
    store.speaking_message_id.set('a1');
    presence.speaking_message_id.set('a1');
    const el = await show([msg({ id: 'a1', role: 'agent', content: 'Hoy vendiste 3.' })]);
    const listen = el.querySelector('[data-testid="vex-message-listen"]') as HTMLButtonElement;
    expect(listen.textContent).toContain('Detener');
    listen.click();
    expect(store.toggleListenMessage).toHaveBeenCalledTimes(1);
    expect(store.stopAudio).not.toHaveBeenCalled();
  });
});
