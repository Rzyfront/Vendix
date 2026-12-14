import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { CrmAgentStateView, CrmConversation, CrmMessage } from '../crm-inbox.interface';
import { AgentPendingActionsComponent } from './agent-pending-actions.component';
import { ConversationThreadComponent } from './conversation-thread.component';
import { EmailMessageCardComponent } from './email-message-card.component';
import { MessageComposerComponent } from './message-composer.component';

/**
 * QUI-1198 r7 H14: an email message renders the email card in the thread; a
 * WhatsApp message, an internal note or an email without metadata does not.
 */
describe('ConversationThreadComponent email card', () => {
  const conversation: CrmConversation = {
    id: 3,
    channel: 'email',
    contact_address: 'ana@correo.co',
    status: 'open',
    customer: { id: 5, first_name: 'Ana', last_name: 'Ruiz' },
    assigned_user: null,
    social_channel_id: null,
    unread_count: 0,
    last_message_at: null,
    last_inbound_at: null,
    snoozed_until: null,
    closed_at: null,
    created_at: '2026-12-08T15:00:00.000Z',
    window_open: false,
    window_expires_at: null,
  };

  const message = (extra: Partial<CrmMessage>): CrmMessage => ({
    id: 1,
    conversation_id: 3,
    direction: 'outbound',
    channel: 'email',
    status: 'sent',
    body: 'Hola',
    template_name: null,
    template_language: null,
    media: [],
    sent_by: null,
    error_code: null,
    error_message: null,
    created_at: '2026-12-08T15:00:00.000Z',
    sent_at: '2026-12-08T15:00:00.000Z',
    delivered_at: null,
    read_at: null,
    failed_at: null,
    ...extra,
  });

  let fixture: ComponentFixture<ConversationThreadComponent>;
  let host: HTMLElement;

  async function render(messages: CrmMessage[]): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ConversationThreadComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
    // The card and the composer are stubs: the thread only decides which to draw.
    TestBed.overrideComponent(ConversationThreadComponent, {
      remove: { imports: [EmailMessageCardComponent, MessageComposerComponent] },
      add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ConversationThreadComponent);
    fixture.componentRef.setInput('conversation', conversation);
    fixture.componentRef.setInput('messages', messages);
    host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const cards = () => host.querySelectorAll('app-crm-email-message-card');

  it('an email message with a subject renders the email card, not a plain bubble', async () => {
    await render([message({ subject: 'Tu pedido', body: 'Cuerpo del correo' })]);
    expect(cards().length).toBe(1);
    expect(host.textContent).not.toContain('Cuerpo del correo');
  });

  it('an email with only an origin, or only a sender, also renders the card', async () => {
    await render([
      message({ id: 1, subject: null, origin: 'notification' }),
      message({ id: 2, direction: 'inbound', subject: null, from_address: 'ana@correo.co' }),
    ]);
    expect(cards().length).toBe(2);
  });

  it('a WhatsApp message renders a plain bubble, not the email card', async () => {
    await render([message({ channel: 'whatsapp', body: 'Hola por WhatsApp' })]);
    expect(cards().length).toBe(0);
    expect(host.textContent).toContain('Hola por WhatsApp');
  });

  it('an internal note renders the note, not the email card', async () => {
    await render([message({ channel: 'internal_note', body: 'Llamar mañana', subject: 'Nota' })]);
    expect(cards().length).toBe(0);
    expect(host.textContent).toContain('Nota interna');
    expect(host.textContent).toContain('Llamar mañana');
  });

  it('QUI-1218: an automatic note renders the «Pago recibido» system line, not a team note', async () => {
    await render([
      message({ channel: 'internal_note', is_automatic: true, body: 'Pago recibido: $50.000 (pago en línea).' }),
    ]);
    const line = host.querySelector('[data-testid="system-message"]');
    expect(line?.textContent).toContain('Pago recibido: $50.000 (pago en línea).');
    expect(host.textContent).not.toContain('Nota interna');
  });

  it('an email without subject, origin or sender stays a plain bubble', async () => {
    await render([message({ subject: null, origin: null, from_address: null, body: 'Correo antiguo' })]);
    expect(cards().length).toBe(0);
    expect(host.textContent).toContain('Correo antiguo');
  });
});

/** QUI-1215: AI chip, pause/resume, replies counter, «IA» badge and pending card. */
describe('ConversationThreadComponent AI agent', () => {
  const agent = (extra: Partial<CrmAgentStateView> = {}): CrmAgentStateView => ({
    conversation_id: 3,
    status: 'active',
    pause_reason: null,
    paused_by_user_id: null,
    paused_at: null,
    silenced_until: null,
    human_replied_at: null,
    resumed_at: null,
    replies_count: 2,
    replies_cap: 5,
    definition_id: 1,
    last_instance_id: 1,
    handoff_summary: null,
    handoff_to_user_id: null,
    handed_off_at: null,
    ...extra,
  });

  const base: CrmConversation = {
    id: 3,
    channel: 'whatsapp',
    contact_address: '573001112233',
    status: 'open',
    customer: null,
    assigned_user: null,
    social_channel_id: null,
    unread_count: 0,
    last_message_at: null,
    last_inbound_at: null,
    snoozed_until: null,
    closed_at: null,
    created_at: '2026-12-08T15:00:00.000Z',
    window_open: true,
    window_expires_at: '2026-12-09T15:00:00.000Z',
  };

  const aiMessage: CrmMessage = {
    id: 1,
    conversation_id: 3,
    direction: 'outbound',
    channel: 'whatsapp',
    status: 'sent',
    body: 'Hola, soy la IA',
    template_name: null,
    template_language: null,
    media: [],
    sent_by: null,
    error_code: null,
    error_message: null,
    created_at: '2026-12-08T15:00:00.000Z',
    sent_at: null,
    delivered_at: null,
    read_at: null,
    failed_at: null,
    is_ai: true,
  };

  let fixture: ComponentFixture<ConversationThreadComponent>;
  let host: HTMLElement;
  let actions: string[];

  async function render(
    extra: Partial<CrmConversation>,
    messages: CrmMessage[] = [],
    canReply = true,
  ): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ConversationThreadComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
    TestBed.overrideComponent(ConversationThreadComponent, {
      remove: {
        imports: [
          EmailMessageCardComponent,
          MessageComposerComponent,
          AgentPendingActionsComponent,
        ],
      },
      add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ConversationThreadComponent);
    fixture.componentRef.setInput('conversation', { ...base, ...extra });
    fixture.componentRef.setInput('messages', messages);
    fixture.componentRef.setInput('canReply', canReply);
    actions = [];
    fixture.componentInstance.action.subscribe((a) => actions.push(a));
    host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const chip = () => host.querySelector('[data-testid="agent-chip"]')?.textContent?.trim();

  it('shows «IA activa» with the replies counter and a «Pausar IA» button that emits agent-pause', async () => {
    await render({ agent_state: agent() });
    expect(chip()).toContain('IA activa');
    expect(host.querySelector('[data-testid="agent-replies"]')?.textContent).toContain(
      'Respuestas de IA: 2 de 5',
    );
    (host.querySelector('[data-testid="agent-pause"]') as HTMLButtonElement).click();
    expect(actions).toEqual(['agent-pause']);
    expect(host.querySelector('[data-testid="agent-resume"]')).toBeNull();
  });

  it('shows «IA en pausa» and a «Retomar IA» button that emits agent-resume', async () => {
    await render({ agent_state: agent({ status: 'paused' }) });
    expect(chip()).toContain('IA en pausa');
    (host.querySelector('[data-testid="agent-resume"]') as HTMLButtonElement).click();
    expect(actions).toEqual(['agent-resume']);
  });

  it('H8 · «Pausar IA» / «Retomar IA» hide their text on mobile and keep an aria-label', async () => {
    await render({ agent_state: agent() });
    const pause = host.querySelector('[data-testid="agent-pause"]') as HTMLButtonElement;
    expect(pause.getAttribute('aria-label')).toBe('Pausar IA');
    // r4 H11: 40 px touch target on phones, compact from sm up.
    expect(pause.className).toContain('h-10');
    expect(pause.className).toContain('sm:h-8');
    expect(pause.querySelector('span.hidden.sm\\:inline')?.textContent?.trim()).toBe('Pausar IA');
    fixture.componentRef.setInput('conversation', { ...base, agent_state: agent({ status: 'paused' }) });
    await fixture.whenStable();
    fixture.detectChanges();
    const resume = host.querySelector('[data-testid="agent-resume"]') as HTMLButtonElement;
    expect(resume.getAttribute('aria-label')).toBe('Retomar IA');
    expect(resume.querySelector('span.hidden.sm\\:inline')?.textContent?.trim()).toBe('Retomar IA');
  });

  it('shows «Pasó a una persona» with «Retomar IA»', async () => {
    await render({ agent_state: agent({ status: 'handed_off' }) });
    expect(chip()).toContain('Pasó a una persona');
    expect(host.querySelector('[data-testid="agent-resume"]')).not.toBeNull();
  });

  it('shows «IA en silencio» while silenced_until is in the future', async () => {
    await render({
      agent_state: agent({ silenced_until: new Date(Date.now() + 3_600_000).toISOString() }),
    });
    expect(chip()).toContain('IA en silencio');
  });

  it('hides the pause and resume buttons without permission to manage the inbox', async () => {
    await render({ agent_state: agent() }, [], false);
    expect(chip()).toContain('IA activa');
    expect(host.querySelector('[data-testid="agent-pause"]')).toBeNull();
  });

  it('draws no AI chip or buttons when the chat has no agent state', async () => {
    await render({ agent_state: null });
    expect(chip()).toBeUndefined();
    expect(host.querySelector('[data-testid="agent-pause"]')).toBeNull();
  });

  it('a message with is_ai shows the «IA» badge; one without does not', async () => {
    await render({ agent_state: agent() }, [
      aiMessage,
      { ...aiMessage, id: 2, is_ai: false, body: 'Hola, soy una persona' },
    ]);
    expect(host.querySelectorAll('[data-testid="ai-badge"]').length).toBe(1);
  });

  it('renders the pending-actions card only when the chat has pending actions', async () => {
    await render({ agent_state: agent(), pending_actions: 2 });
    expect(host.querySelector('app-crm-agent-pending-actions')).not.toBeNull();
  });

  it('r2 H9 · passes canManage (store:crm_inbox:manage) to the pending-actions card', async () => {
    const canManage = () =>
      (host.querySelector('app-crm-agent-pending-actions') as unknown as { canManage: boolean })
        .canManage;
    await render({ agent_state: agent(), pending_actions: 1 }, [], true);
    expect(canManage()).toBeTrue();
    TestBed.resetTestingModule();
    await render({ agent_state: agent(), pending_actions: 1 }, [], false);
    expect(canManage()).toBeFalse();
  });

  it('does not render the pending-actions card without pending actions', async () => {
    await render({ agent_state: agent(), pending_actions: 0 });
    expect(host.querySelector('app-crm-agent-pending-actions')).toBeNull();
  });
});
