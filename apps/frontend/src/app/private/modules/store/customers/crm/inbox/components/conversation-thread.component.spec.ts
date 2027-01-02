import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { CrmAgentStateView, CrmConversation, CrmMessage } from '../crm-inbox.interface';
import { ChatOrderModalComponent } from '../chat-order/chat-order-modal.component';
import { AgentPendingActionsComponent } from './agent-pending-actions.component';
import { ConversationCustomerComponent } from './conversation-customer.component';
import { ConversationThreadComponent, ThreadAction } from './conversation-thread.component';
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
      remove: {
        imports: [EmailMessageCardComponent, MessageComposerComponent, ConversationCustomerComponent],
      },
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

  it('QUI-1517: an edited message shows its last text, «editado» and, on tap, what it said before', async () => {
    await render([
      message({
        channel: 'whatsapp',
        direction: 'inbound',
        body: 'quiero 3 gaseosas',
        edited_at: '2026-12-08T15:02:00.000Z',
        body_before_edit: 'quiero 2 gaseosas',
      }),
    ]);
    expect(host.textContent).toContain('quiero 3 gaseosas');
    expect(host.textContent).not.toContain('quiero 2 gaseosas');

    const mark = host.querySelector('[data-testid="edited"]') as HTMLButtonElement;
    expect(mark.textContent?.trim()).toBe('editado');
    expect(mark.getAttribute('aria-expanded')).toBe('false');
    mark.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="before-edit"]')?.textContent).toBe(
      'Antes decía: quiero 2 gaseosas',
    );
    expect(mark.getAttribute('aria-expanded')).toBe('true');
    mark.click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="before-edit"]')).toBeNull();
  });

  it('QUI-1517: without a previous text «editado» is only a mark; an unedited message has none', async () => {
    await render([
      message({ id: 1, channel: 'whatsapp', edited_at: '2026-12-08T15:02:00.000Z', body_before_edit: null }),
      message({ id: 2, channel: 'whatsapp' }),
    ]);
    const marks = host.querySelectorAll('[data-testid="edited"]');
    expect(marks.length).toBe(1);
    expect(marks[0].tagName).toBe('SPAN');
  });

  it('QUI-1337: a failed WhatsApp shows the Spanish reason, not the text of Meta', async () => {
    await render([
      message({
        channel: 'whatsapp',
        status: 'failed',
        template_name: 'promo',
        error_message: '[132001] template name does not exist in es',
        status_reason: 'WhatsApp no encontró esa plantilla aprobada en ese idioma.',
      }),
    ]);
    expect(host.querySelector('[data-testid="failure-reason"]')?.textContent).toBe(
      'WhatsApp no encontró esa plantilla aprobada en ese idioma.',
    );
    expect(host.textContent).not.toContain('does not exist');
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

  it('QUI-1558: the AI handoff summary renders as a note-like box with its title and line breaks', async () => {
    const summary = 'Cliente pide factura.\nPrefiere que le escriban en la tarde.';
    await render([
      message({
        channel: 'internal_note',
        is_automatic: true,
        body: `La IA pasó el chat al equipo. Resumen:\n${summary}`,
      }),
    ]);
    const notice = host.querySelector('[data-testid="system-message"]');
    expect(notice?.querySelector('.rounded-full')).toBeNull();
    expect(notice?.querySelector('.rounded-2xl.border-dashed.max-w-xl')).not.toBeNull();
    expect(notice?.querySelector('[data-testid="system-label"]')?.textContent).toBe('Aviso automático');
    expect(notice?.querySelector('[data-testid="system-title"]')?.textContent).toBe('La IA pasó el chat al equipo');
    const text = notice?.querySelector('[data-testid="system-text"]');
    expect(text?.textContent).toBe(summary);
    expect(text?.classList).toContain('whitespace-pre-wrap');
    expect(host.textContent).not.toContain('Nota interna');
  });

  it('QUI-1558: a short automatic notice keeps its whole text and has no title', async () => {
    await render([
      message({ channel: 'internal_note', is_automatic: true, body: 'La IA pasó el chat a Ana Ruiz.' }),
    ]);
    expect(host.querySelector('[data-testid="system-title"]')).toBeNull();
    expect(host.querySelector('[data-testid="system-text"]')?.textContent).toBe('La IA pasó el chat a Ana Ruiz.');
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
          ConversationCustomerComponent,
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

  /** The AI state is one of the data the «Ver más» badge unfolds. */
  async function openInfo(): Promise<void> {
    (host.querySelector('[data-testid="thread-info"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('shows «IA activa» with the replies counter and a «Pausar IA» button that emits agent-pause', async () => {
    await render({ agent_state: agent() });
    await openInfo();
    expect(chip()).toContain('IA activa');
    expect(host.querySelector('[data-testid="agent-replies"]')?.textContent?.trim()).toMatch(
      /^Respuestas de IA\s*2 de 5$/,
    );
    (host.querySelector('[data-testid="agent-pause"]') as HTMLButtonElement).click();
    expect(actions).toEqual(['agent-pause']);
    expect(host.querySelector('[data-testid="agent-resume"]')).toBeNull();
  });

  it('shows «IA en pausa» and a «Retomar IA» button that emits agent-resume', async () => {
    await render({ agent_state: agent({ status: 'paused' }) });
    await openInfo();
    expect(chip()).toContain('IA en pausa');
    (host.querySelector('[data-testid="agent-resume"]') as HTMLButtonElement).click();
    expect(actions).toEqual(['agent-resume']);
  });

  it('H8 · «Pausar IA» / «Retomar IA» keep their text and aria-label (QUI-1251: phones use the «⋯» menu)', async () => {
    await render({ agent_state: agent() });
    const pause = host.querySelector('[data-testid="agent-pause"]') as HTMLButtonElement;
    expect(pause.getAttribute('aria-label')).toBe('Pausar IA');
    expect(pause.textContent?.trim()).toBe('Pausar IA');
    fixture.componentRef.setInput('conversation', { ...base, agent_state: agent({ status: 'paused' }) });
    await fixture.whenStable();
    fixture.detectChanges();
    const resume = host.querySelector('[data-testid="agent-resume"]') as HTMLButtonElement;
    expect(resume.getAttribute('aria-label')).toBe('Retomar IA');
    expect(resume.textContent?.trim()).toBe('Retomar IA');
  });

  it('shows «Pasó a una persona» with «Retomar IA»', async () => {
    await render({ agent_state: agent({ status: 'handed_off' }) });
    await openInfo();
    expect(chip()).toContain('Pasó a una persona');
    expect(host.querySelector('[data-testid="agent-resume"]')).not.toBeNull();
  });

  it('shows «IA en silencio» while silenced_until is in the future', async () => {
    await render({
      agent_state: agent({ silenced_until: new Date(Date.now() + 3_600_000).toISOString() }),
    });
    await openInfo();
    expect(chip()).toContain('IA en silencio');
  });

  it('hides the pause and resume buttons without permission to manage the inbox', async () => {
    await render({ agent_state: agent() }, [], false);
    await openInfo();
    expect(chip()).toContain('IA activa');
    expect(host.querySelector('[data-testid="agent-pause"]')).toBeNull();
  });

  it('draws no AI chip or buttons when the chat has no agent state', async () => {
    await render({ agent_state: null });
    await openInfo();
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

/**
 * QUI-1251: on a phone the header was squeezed into a narrow column beside the
 * action buttons («Mateo Ra…», «Ventana abierta hasta 8:11 a. m.» in 4 lines).
 * It now lays out by the width of its pane: a narrow pane folds the actions into
 * a «⋯» menu; a wide pane shows the labelled buttons. At every width the header
 * is one row, with the name and a single «Ver más» badge that unfolds the data.
 */
describe('ConversationThreadComponent header layout (QUI-1251)', () => {
  /** The thread pane on a 390 px phone (the card is 380 px wide). */
  const PHONE = 380;
  /**
   * A wide thread pane (desktop): the 822 px of a 1440 px screen plus room for
   * the back arrow, which shows here because Karma's viewport is below lg.
   */
  const DESKTOP = 900;

  // Karma loads as global the unscoped sheet of the organization orders list
  // (`.bg-surface { width: 100% }`, `* { overflow-x: hidden }`); the store panel
  // does not have it and it would distort the measures.
  let foreign: CSSStyleSheet[] = [];
  const isForeign = (sheet: CSSStyleSheet): boolean =>
    Array.from(sheet.cssRules).some(
      (rule) =>
        rule instanceof CSSStyleRule &&
        rule.selectorText === '.bg-surface' &&
        rule.style.width === '100%',
    );
  beforeEach(() => {
    foreign = Array.from(document.styleSheets).filter(isForeign);
    for (const sheet of foreign) sheet.disabled = true;
  });
  afterEach(() => {
    for (const sheet of foreign) sheet.disabled = false;
  });

  const base: CrmConversation = {
    id: 1,
    channel: 'whatsapp',
    contact_address: '+573000000000',
    status: 'open',
    customer: { id: 285, first_name: 'Mateo', last_name: 'Ramírez Gutiérrez' },
    assigned_user: null,
    social_channel_id: null,
    unread_count: 0,
    last_message_at: null,
    last_inbound_at: null,
    snoozed_until: null,
    closed_at: null,
    created_at: '2026-12-14T15:00:00.000Z',
    window_open: true,
    window_expires_at: '2026-12-15T13:11:00.000Z',
    agent_state: {
      conversation_id: 1,
      status: 'active',
      pause_reason: null,
      paused_by_user_id: null,
      paused_at: null,
      silenced_until: null,
      human_replied_at: null,
      resumed_at: null,
      replies_count: 3,
      replies_cap: 10,
      definition_id: 2,
      last_instance_id: null,
      handoff_summary: null,
      handoff_to_user_id: null,
      handed_off_at: null,
    },
  };

  let fixture: ComponentFixture<ConversationThreadComponent>;
  let host: HTMLElement;
  let actions: ThreadAction[];

  async function render(
    width: number,
    extra: Partial<CrmConversation> = {},
    options: { canReply?: boolean; canAssign?: boolean; busy?: ThreadAction | null } = {},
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
          ConversationCustomerComponent,
        ],
      },
      add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ConversationThreadComponent);
    host = fixture.nativeElement as HTMLElement;
    host.style.display = 'block';
    host.style.width = `${width}px`;
    host.style.maxWidth = 'none';
    fixture.componentRef.setInput('conversation', { ...base, ...extra });
    fixture.componentRef.setInput('messages', []);
    fixture.componentRef.setInput('canReply', options.canReply ?? true);
    fixture.componentRef.setInput('canAssign', options.canAssign ?? true);
    fixture.componentRef.setInput('busy', options.busy ?? null);
    actions = [];
    fixture.componentInstance.action.subscribe((a) => actions.push(a));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const el = (testId: string) =>
    host.querySelector(`[data-testid="${testId}"]`) as HTMLElement | null;
  const box = (testId: string) => el(testId)!.getBoundingClientRect();
  /** The name itself (on a wide pane its wrapper has no box of its own). */
  const nameBox = () => el('thread-name')!.firstElementChild!.getBoundingClientRect();
  const middle = (rect: DOMRect) => rect.top + rect.height / 2;
  const shown = (testId: string) => {
    const element = el(testId);
    return !!element && getComputedStyle(element).display !== 'none';
  };
  const trigger = () =>
    el('thread-actions-menu')?.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement;
  const items = () =>
    Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="thread-actions-menu"] [role="menuitem"]'));
  const labels = () => items().map((item) => item.textContent?.trim());
  const item = (label: string) => items().find((i) => i.textContent?.trim() === label)!;

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const infoButton = () => el('thread-info') as HTMLButtonElement;
  const panel = () => el('thread-info-panel');
  const rows = (testId: string) =>
    Array.from(el(testId)!.querySelectorAll('dt')).map((term) => [
      term.textContent?.trim(),
      term.nextElementSibling?.textContent?.trim(),
    ]);

  async function openInfo(): Promise<void> {
    infoButton().click();
    await settle();
  }

  async function openMenu(): Promise<void> {
    trigger().click();
    await settle();
  }

  it('phone: the name gets the first row beside the avatar and a «⋯» menu; the buttons fold away', async () => {
    await render(PHONE);
    expect(shown('thread-actions-menu')).toBeTrue();
    expect(shown('thread-actions')).toBeFalse();
    const name = box('thread-name');
    const menu = trigger().getBoundingClientRect();
    // Same row: the name sits beside the menu, above the «Ver más» badge.
    expect(name.right).toBeLessThanOrEqual(menu.left);
    expect(middle(name)).toBeGreaterThan(menu.top);
    expect(middle(name)).toBeLessThan(menu.bottom);
    // It was a ~70 px column («Mateo Ra…»): now the row is the name's.
    expect(name.width).toBeGreaterThanOrEqual(180);
    expect(trigger().textContent?.trim()).toBe('Acciones de la conversación');
    expect(menu.height).toBeGreaterThanOrEqual(40);
    expect(menu.width).toBeGreaterThanOrEqual(40);
  });

  it('QUI-1338 · writing with the on-screen keyboard leaves only the name row', async () => {
    await render(PHONE);
    expect(shown('thread-info')).toBeTrue();
    const before = box('thread-header').height;
    fixture.componentRef.setInput('condensed', true);
    await settle();
    expect(infoButton().getBoundingClientRect().height).toBe(0);
    expect(nameBox().width).toBeGreaterThan(0);
    expect(box('thread-header').height).toBeLessThanOrEqual(before);
  });

  it('QUI-1338 · the last message stays in view when the keyboard shortens the list', async () => {
    await render(PHONE);
    host.style.height = '600px';
    fixture.componentRef.setInput(
      'messages',
      Array.from({ length: 30 }, (_, i) => ({
        id: i + 1,
        channel: 'whatsapp',
        direction: 'inbound',
        status: 'delivered',
        body: `Mensaje ${i + 1}`,
        media: [],
        created_at: '2026-12-15T15:00:00.000Z',
      })),
    );
    await settle();
    const frame = () => new Promise((resolve) => setTimeout(resolve, 80));
    // The scroll event of a programmatic scroll arrives on the next painted frame.
    // Resizing before it arrives reads as «was not at the end», so wait for real
    // frames: 80 ms may hold none on a busy machine.
    const painted = () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    await painted();
    const list = host.querySelector('[aria-label="Mensajes"]') as HTMLElement;
    const fromEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight;
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    expect(fromEnd()).toBeLessThan(2);
    host.style.height = '350px';
    // The resize is told on the next painted frame, which a busy machine delays.
    for (let i = 0; i < 25 && fromEnd() >= 2; i++) await frame();
    expect(fromEnd()).toBeLessThan(2);
    // Whoever reads older messages is not moved.
    list.scrollTop = 0;
    await painted();
    host.style.height = '300px';
    await painted();
    expect(list.scrollTop).toBe(0);
  });

  for (const [pane, width] of [
    ['phone', PHONE],
    ['desktop', DESKTOP],
  ] as const) {
    it(`${pane}: one compact row with the name and a single badge; the data stays folded`, async () => {
      await render(width, { window_open: false });
      expect(box('thread-header').height).toBeLessThanOrEqual(64);
      expect(box('thread-info').top).toBeGreaterThanOrEqual(nameBox().bottom - 1);
      expect(infoButton().textContent?.trim()).toBe('Ver más');
      expect(infoButton().getAttribute('aria-expanded')).toBe('false');
      expect(el('thread-channel')).not.toBeNull();
      for (const id of ['thread-status', 'thread-meta', 'agent-chip', 'agent-replies']) {
        expect(el(id)).withContext(id).toBeNull();
      }
    });

    it(`${pane}: the badge unfolds all the data inside the pane without growing the header`, async () => {
      await render(width);
      const before = box('thread-header').height;
      await openInfo();
      expect(infoButton().getAttribute('aria-expanded')).toBe('true');
      expect(infoButton().getAttribute('aria-controls')).toBe(panel()!.id);
      expect(rows('thread-status')).toEqual([
        ['Estado', 'Abierta'],
        ['Atención de IA', 'IA activa'],
        ['Respuestas de IA', '3 de 10'],
      ]);
      expect(rows('thread-meta')).toEqual([
        ['Canal', 'WhatsApp'],
        ['Teléfono', '+573000000000'],
        ['Asignada a', 'Sin asignar'],
        ['Ventana de 24 h', jasmine.stringMatching(/^Abierta hasta /)],
      ]);
      const rect = box('thread-info-panel');
      const header = box('thread-header');
      expect(header.height).toBe(before);
      expect(rect.top).toBeGreaterThanOrEqual(box('thread-info').bottom);
      expect(rect.left).toBeGreaterThanOrEqual(header.left);
      expect(rect.right).toBeLessThanOrEqual(header.right);
      expect(rect.width).toBeGreaterThanOrEqual(300);
    });
  }

  it('the badge also shows who attends, the closed window and the ad as a link', async () => {
    await render(PHONE, {
      status: 'pending',
      agent_state: null,
      assigned_user: { id: 9, first_name: 'Laura', last_name: 'Prueba' },
      window_open: false,
      ad: { id: 1, source_id: 'a1', headline: 'Promo', source_url: 'https://fb.me/promo' },
    });
    await openInfo();
    expect(rows('thread-status')).toEqual([['Estado', 'Pendiente']]);
    expect(rows('thread-meta').slice(2)).toEqual([
      ['Asignada a', 'Laura Prueba'],
      ['Ventana de 24 h', 'Cerrada'],
      ['Llegó por el anuncio', jasmine.stringContaining('Promo')],
    ]);
    expect(panel()!.querySelector('a')!.getAttribute('href')).toBe('https://fb.me/promo');
  });

  it('a WhatsApp contact that hides the number never shows the internal id', async () => {
    await render(PHONE, {
      contact_address: 'CO.0000000000',
      contact_hidden_phone: true,
      contact_username: 'cliente.prueba',
    });
    await openInfo();
    expect(rows('thread-meta')[1]).toEqual(['Contacto', '@cliente.prueba']);
    expect(panel()!.textContent).not.toContain('CO.0000000000');
  });

  it('the data closes with the badge, a click outside or Escape, which returns the focus', async () => {
    await render(PHONE);
    await openInfo();
    await openInfo();
    expect(panel()).withContext('second click on the badge').toBeNull();

    await openInfo();
    (panel()!.querySelector('dd') as HTMLElement).click();
    await settle();
    expect(panel()).withContext('a click inside keeps it').not.toBeNull();
    (host.querySelector('[aria-label="Mensajes"]') as HTMLElement).click();
    await settle();
    expect(panel()).withContext('click outside').toBeNull();

    await openInfo();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
    expect(panel()).withContext('Escape').toBeNull();
    expect(infoButton().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(infoButton());
  });

  it('opening the «⋯» menu or leaving with Tab closes the data', async () => {
    await render(PHONE);
    await openInfo();
    await openMenu();
    expect(panel()).toBeNull();
    expect(items().length).toBeGreaterThan(0);

    await openInfo();
    expect(items().length).withContext('and the badge closes the menu').toBe(0);
    infoButton().dispatchEvent(
      new FocusEvent('focusout', { bubbles: true, relatedTarget: trigger() }),
    );
    await settle();
    expect(panel()).toBeNull();
  });

  it('a refresh of the chat keeps the data open; another chat starts folded', async () => {
    await render(PHONE);
    await openInfo();
    fixture.componentRef.setInput('conversation', { ...base, status: 'pending' });
    await settle();
    expect(rows('thread-status')[0]).toEqual(['Estado', 'Pendiente']);
    fixture.componentRef.setInput('conversation', { ...base, id: 2 });
    await settle();
    expect(panel()).toBeNull();
  });

  it('a 480 px pane shows the full name «Mateo Ramírez Gutiérrez» with no ellipsis', async () => {
    await render(480);
    const link = el('thread-name')!.querySelector('a')!;
    expect(link.textContent?.trim()).toBe('Mateo Ramírez Gutiérrez');
    expect(link.getAttribute('title')).toBe('Mateo Ramírez Gutiérrez');
    expect(link.scrollWidth).toBeLessThanOrEqual(link.clientWidth);
  });

  it('desktop: the labelled buttons stay beside the name; no «⋯» menu', async () => {
    await render(DESKTOP);
    expect(shown('thread-actions')).toBeTrue();
    expect(shown('thread-actions-menu')).toBeFalse();
    expect(box('thread-actions').left).toBeGreaterThanOrEqual(nameBox().right);
    const buttons = Array.from(el('thread-actions')!.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['Pausar IA', 'Asignar', 'Cerrar']);
  });

  it('the «⋯» menu offers the same actions and each emits the same event as its button', async () => {
    await render(PHONE, { unread_count: 2 });
    await openMenu();
    expect(labels()).toEqual(['Marcar como leído', 'Pausar IA', 'Asignar', 'Cerrar']);
    for (const [label, event] of [
      ['Pausar IA', 'agent-pause'],
      ['Asignar', 'assign'],
      ['Cerrar', 'close'],
      ['Marcar como leído', 'read'],
    ] as const) {
      if (!items().length) await openMenu();
      item(label).click();
      await settle();
      expect(actions[actions.length - 1]).toBe(event);
      expect(items().length).withContext(`the menu closes after «${label}»`).toBe(0);
    }
    expect(actions).toEqual(['agent-pause', 'assign', 'close', 'read']);
  });

  it('a paused AI and a closed chat offer «Retomar IA» and «Reabrir» in the menu', async () => {
    await render(PHONE, {
      status: 'closed',
      agent_state: { ...base.agent_state!, status: 'paused' },
    });
    await openMenu();
    expect(labels()).toEqual(['Retomar IA', 'Asignar', 'Reabrir']);
    item('Retomar IA').click();
    await settle();
    await openMenu();
    item('Reabrir').click();
    await settle();
    expect(actions).toEqual(['agent-resume', 'reopen']);
  });

  it('while an action runs the menu items are disabled and the «⋯» spins', async () => {
    await render(PHONE, {}, { busy: 'close' });
    await openMenu();
    expect(items().length).toBe(3);
    expect(items().every((i) => i.disabled)).toBeTrue();
    const icon = trigger().querySelector('i-lucide') as HTMLElement;
    expect(icon.style.animation).toContain('spin');
  });

  it('with only permission to assign the menu offers «Asignar»; with no action there is no menu', async () => {
    await render(PHONE, {}, { canReply: false, canAssign: true });
    await openMenu();
    expect(labels()).toEqual(['Asignar']);
    TestBed.resetTestingModule();
    await render(PHONE, {}, { canReply: false, canAssign: false });
    expect(el('thread-actions-menu')).toBeNull();
    expect(el('thread-actions')).toBeNull();
    expect(box('thread-name').width).toBeGreaterThanOrEqual(180);
  });
});

/** QUI-1256: who is writing, under the header. */
describe('ConversationThreadComponent customer', () => {
  it('hands the permissions down and tells the page when the chat was linked', async () => {
    TestBed.configureTestingModule({
      imports: [ConversationThreadComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
    TestBed.overrideComponent(ConversationThreadComponent, {
      remove: { imports: [MessageComposerComponent, ConversationCustomerComponent] },
      add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    const conversation: CrmConversation = {
      id: 2,
      channel: 'whatsapp',
      contact_address: '+573005551234',
      status: 'open',
      customer: null,
      assigned_user: null,
      social_channel_id: null,
      unread_count: 0,
      last_message_at: null,
      last_inbound_at: null,
      snoozed_until: null,
      closed_at: null,
      created_at: '2026-12-15T15:00:00.000Z',
      window_open: true,
      window_expires_at: null,
    };
    const fixture = TestBed.createComponent(ConversationThreadComponent);
    const host = fixture.nativeElement as HTMLElement;
    const changed: CrmConversation[] = [];
    fixture.componentInstance.customerChanged.subscribe((value) => changed.push(value));
    fixture.componentRef.setInput('conversation', conversation);
    fixture.componentRef.setInput('messages', []);
    fixture.componentRef.setInput('canReply', true);
    fixture.componentRef.setInput('canCreateCustomer', true);
    fixture.detectChanges();
    await fixture.whenStable();

    const child = host.querySelector('app-crm-conversation-customer') as HTMLElement & {
      conversation: CrmConversation;
      canLink: boolean;
      canCreate: boolean;
    };
    expect(child.conversation).toBe(conversation);
    expect(child.canLink).toBeTrue();
    expect(child.canCreate).toBeTrue();
    expect(host.querySelector('[data-testid="thread-name"]')?.textContent?.trim()).toBe('+573005551234');

    // A company only has its legal name.
    const linked: CrmConversation = {
      ...conversation,
      customer: { id: 8, first_name: null, last_name: null, legal_name: 'Óptica Panorama SAS' },
    };
    child.dispatchEvent(Object.assign(new Event('changed'), { linked }));
    expect(changed.length).toBe(1);
    fixture.componentRef.setInput('conversation', linked);
    fixture.detectChanges();
    const name = host.querySelector('[data-testid="thread-name"] a');
    expect(name?.textContent?.trim()).toBe('Óptica Panorama SAS');
    expect(name?.getAttribute('href')).toBe('/admin/customers/8');
  });
});

/** QUI-1312: choosing messages to create an order. */
describe('ConversationThreadComponent order from messages', () => {
  const conversation = {
    id: 3,
    channel: 'whatsapp',
    contact_address: '+573005551234',
    status: 'open',
    customer: { id: 5, first_name: 'Ana', last_name: 'Ruiz' },
    created_at: '2026-12-23T15:00:00.000Z',
    window_open: true,
  } as unknown as CrmConversation;
  const message = (id: number, extra: Partial<CrmMessage> = {}): CrmMessage =>
    ({
      id,
      conversation_id: 3,
      direction: 'inbound',
      channel: 'whatsapp',
      status: 'received',
      body: `Mensaje ${id}`,
      media: [],
      created_at: '2026-12-23T15:00:00.000Z',
      ...extra,
    }) as unknown as CrmMessage;

  let fixture: ComponentFixture<ConversationThreadComponent>;
  let host: HTMLElement;

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function render(allowed = true): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ConversationThreadComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
    TestBed.overrideComponent(ConversationThreadComponent, {
      remove: {
        imports: [
          EmailMessageCardComponent,
          MessageComposerComponent,
          ConversationCustomerComponent,
          ChatOrderModalComponent,
        ],
      },
      add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ConversationThreadComponent);
    fixture.componentRef.setInput('conversation', conversation);
    fixture.componentRef.setInput('messages', [
      message(1),
      message(2),
      message(3, { channel: 'internal_note', body: 'Nota del equipo' }),
      message(4, {
        channel: 'internal_note',
        is_automatic: true,
        body: 'Orden ORD90 creada',
        order_id: 90,
      }),
    ]);
    fixture.componentRef.setInput('canCreateOrder', allowed);
    host = fixture.nativeElement as HTMLElement;
    await settle();
  }

  const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const boxes = () => host.querySelectorAll<HTMLInputElement>('[data-testid="select-message"]');
  const row = (id: number) => host.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
  const pointer = (type: string, x = 0) =>
    new PointerEvent(type, { pointerType: 'touch', clientX: x, bubbles: true, cancelable: true });

  it('without the permission nothing can be selected', async () => {
    await render(false);
    expect(boxes().length).toBe(0);
  });

  it('the boxes select messages, count them and hand them to the window', async () => {
    await render();
    expect(boxes().length).toBe(2);
    expect(find('selection-bar')).toBeNull();
    boxes()[0].click();
    boxes()[1].click();
    await settle();
    expect(find('selection-count')?.textContent?.trim()).toBe('2 mensajes');
    find('create-order-from-chat')!.click();
    await settle();
    await new Promise((resolve) => setTimeout(resolve));
    await settle();
    const modal = host.querySelector('app-crm-chat-order-modal') as HTMLElement & {
      initialIds: number[];
    };
    expect(modal.initialIds).toEqual([1, 2]);
  });

  it('an internal note is chosen as context, but alone it is not an order (QUI-1529)', async () => {
    await render();
    const notes = host.querySelectorAll<HTMLInputElement>('[data-testid="select-note"]');
    const create = () => find('create-order-from-chat') as HTMLButtonElement;
    // The automatic line «Orden ORD90 creada» is not a note of a person.
    expect(notes.length).toBe(1);
    notes[0].click();
    await settle();
    expect(find('selection-count')?.textContent).toContain('1 nota interna');
    expect(find('only-notes')).not.toBeNull();
    expect(create().disabled).toBeTrue();
    boxes()[0].click();
    await settle();
    expect(find('selection-count')?.textContent?.trim()).toBe('1 mensaje y 1 nota interna');
    expect(create().disabled).toBeFalse();
    create().click();
    await settle();
    await new Promise((resolve) => setTimeout(resolve));
    await settle();
    const modal = host.querySelector('app-crm-chat-order-modal') as HTMLElement & { initialIds: number[] };
    expect(modal.initialIds).toEqual([3, 1]);
  });

  it('on a phone, holding selects and then a tap adds or removes', async () => {
    await render();
    row(1).dispatchEvent(pointer('pointerdown'));
    await new Promise((resolve) => setTimeout(resolve, 500));
    row(1).dispatchEvent(pointer('pointerup'));
    row(1).click();
    await settle();
    expect(find('selection-count')?.textContent?.trim()).toBe('1 mensaje');
    row(2).click();
    await settle();
    expect(find('selection-count')?.textContent?.trim()).toBe('2 mensajes');
    row(1).click();
    row(2).click();
    await settle();
    expect(find('selection-bar')).toBeNull();
  });

  it('scrolling or a plain tap selects nothing', async () => {
    await render();
    row(1).click();
    row(1).dispatchEvent(pointer('pointerdown'));
    row(1).dispatchEvent(pointer('pointermove', 40));
    await new Promise((resolve) => setTimeout(resolve, 500));
    await settle();
    expect(find('selection-bar')).toBeNull();
  });

  it('another chat starts without selection', async () => {
    await render();
    boxes()[0].click();
    await settle();
    fixture.componentRef.setInput('conversation', { ...conversation, id: 4 });
    await settle();
    expect(find('selection-bar')).toBeNull();
  });

  it('the note of the created order links to it', async () => {
    await render();
    expect(find('order-link')?.getAttribute('href')).toBe('/admin/orders/90');
  });
});

/** QUI-1524: photos, stickers, audio and documents inside the thread. */
describe('ConversationThreadComponent media', () => {
  const PIXEL =
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const conversation = {
    id: 3,
    channel: 'whatsapp',
    contact_address: '+573005551234',
    status: 'open',
    customer: null,
    created_at: '2026-12-29T15:00:00.000Z',
    window_open: true,
  } as unknown as CrmConversation;
  const message = (id: number, type: string, extra: Partial<CrmMessage> = {}): CrmMessage =>
    ({
      id,
      conversation_id: 3,
      direction: 'inbound',
      channel: 'whatsapp',
      status: 'received',
      body: null,
      media: [{ type, mime: null, filename: null, url: PIXEL, error: null }],
      created_at: '2026-12-29T15:00:00.000Z',
      ...extra,
    }) as unknown as CrmMessage;

  let fixture: ComponentFixture<ConversationThreadComponent>;
  let host: HTMLElement;

  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function render(messages: CrmMessage[]): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ConversationThreadComponent],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    });
    TestBed.overrideComponent(ConversationThreadComponent, {
      remove: { imports: [MessageComposerComponent, ConversationCustomerComponent] },
      add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ConversationThreadComponent);
    fixture.componentRef.setInput('conversation', conversation);
    fixture.componentRef.setInput('messages', messages);
    fixture.componentRef.setInput('canCreateOrder', true);
    host = fixture.nativeElement as HTMLElement;
    document.body.appendChild(host);
    fixture.detectChanges();
    await settle();
  }

  const row = (id: number) => host.querySelector(`[data-message-id="${id}"]`) as HTMLElement;
  const find = (id: number, testid: string) =>
    row(id).querySelector<HTMLElement>(`[data-testid="${testid}"]`);
  const viewer = () => host.querySelector('[data-testid="media-viewer"]');

  it('shows each type its own way and an unavailable file does not break the bubble', async () => {
    await render([
      message(1, 'image', { body: 'Este es el que quiero' }),
      message(2, 'audio'),
      message(3, 'document'),
      message(4, 'video', {
        media: [{ type: 'video', mime: null, filename: null, url: null, error: 'download_failed' }],
      }),
    ]);
    expect(find(1, 'media-image')).not.toBeNull();
    expect(row(1).textContent).toContain('Este es el que quiero');
    expect(find(2, 'media-audio') ?? find(2, 'media-failed')).not.toBeNull();
    expect(find(3, 'media-document')).not.toBeNull();
    expect(find(4, 'media-unavailable')?.textContent).toContain('Video no disponible');
  });

  it('a sticker goes without a bubble; one with text or not available keeps it', async () => {
    await render([
      message(1, 'sticker'),
      message(2, 'sticker', { body: 'Hola' }),
      message(3, 'sticker', {
        media: [{ type: 'sticker', mime: null, filename: null, url: null, error: 'download_failed' }],
      }),
    ]);
    expect(find(1, 'message-bubble')?.classList).not.toContain('border');
    expect(find(2, 'message-bubble')?.classList).toContain('border');
    expect(find(3, 'message-bubble')?.classList).toContain('border');
  });

  it('a photo opens the viewer, and another chat closes it', async () => {
    await render([message(1, 'image')]);
    find(1, 'media-image')?.click();
    await settle();
    expect(viewer()).not.toBeNull();
    fixture.componentRef.setInput('conversation', { ...conversation, id: 4 });
    await settle();
    expect(viewer()).toBeNull();
  });

  it('while choosing messages for an order the photo does not react: the tap goes to the message', async () => {
    await render([message(1, 'image'), message(2, 'image', { direction: 'outbound' })]);
    const media = (id: number) => row(id).querySelector('app-crm-message-media') as HTMLElement;
    expect(media(1).inert).toBeFalse();
    find(1, 'select-message')?.click();
    await settle();
    expect(media(1).inert).toBeTrue();
    // Ours cannot be chosen, so it still opens.
    expect(media(2).inert).toBeFalse();
    find(1, 'message-bubble')?.click();
    await settle();
    expect(media(1).inert).toBeFalse();
    expect(viewer()).toBeNull();
  });
});
