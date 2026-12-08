import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ToastService } from '../../../../../../../shared/components';
import { CrmEmailsService } from '../crm-emails.service';
import { CrmMessage } from '../crm-inbox.interface';
import { EmailMessageCardComponent } from './email-message-card.component';

/** QUI-1198 r2 H7: «Automático» badge and the unverified-sender warning (r2 H1). */
describe('EmailMessageCardComponent', () => {
  const base: CrmMessage = {
    id: 1,
    conversation_id: 2,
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
    subject: 'Tu pedido',
    origin: 'notification',
    is_automatic: false,
  };

  function render(message: Partial<CrmMessage>): HTMLElement {
    TestBed.configureTestingModule({
      imports: [EmailMessageCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmEmailsService, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined } },
      ],
    });
    TestBed.overrideComponent(EmailMessageCardComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(EmailMessageCardComponent);
    fixture.componentRef.setInput('message', { ...base, ...message });
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('an automatic email carries the «Automático» badge with the bot icon', () => {
    const host = render({ is_automatic: true });
    const badge = host.querySelector('app-icon[name="bot"]')?.parentElement as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.textContent?.trim()).toBe('Automático');
  });

  it('an email an advisor sent has no «Automático» badge', () => {
    const host = render({ is_automatic: false });
    expect(host.querySelector('app-icon[name="bot"]')).toBeNull();
    expect(host.textContent).not.toContain('Automático');
  });

  it('a reply whose sender could not be verified says so (r2 H1)', () => {
    const host = render({ direction: 'inbound', status: 'received', from_address: 'ana@correo.co', sender_verified: false });
    expect(host.querySelector('[role="note"]')?.textContent).toContain('Remitente no verificado');
    expect(host.querySelector('app-icon[name="shield-alert"]')).not.toBeNull();
  });

  it('a verified reply, or one stored before the check (null), has no warning', () => {
    for (const sender_verified of [true, null]) {
      TestBed.resetTestingModule();
      const host = render({ direction: 'inbound', status: 'received', sender_verified });
      expect(host.textContent).not.toContain('Remitente no verificado');
    }
  });
});
