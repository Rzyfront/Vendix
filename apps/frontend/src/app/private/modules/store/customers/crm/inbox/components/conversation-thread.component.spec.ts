import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { CrmConversation, CrmMessage } from '../crm-inbox.interface';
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
