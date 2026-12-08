import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ToastService } from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CrmEmailsService } from '../crm-emails.service';
import { CrmEmailAttachment, CrmMessage } from '../crm-inbox.interface';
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

  const attachment = (extra: Partial<CrmEmailAttachment> = {}): CrmEmailAttachment => ({
    id: 11,
    filename: 'factura.pdf',
    content_type: 'application/pdf',
    size_bytes: 2048,
    inline: false,
    available: true,
    ...extra,
  });

  let emails: { downloadAttachment: jasmine.Spy };

  function render(message: Partial<CrmMessage>): HTMLElement {
    emails = { downloadAttachment: jasmine.createSpy('downloadAttachment').and.resolveTo() };
    TestBed.configureTestingModule({
      imports: [EmailMessageCardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmEmailsService, useValue: emails },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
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

  it('an automatic email carries the shared «Automático» badge', () => {
    const host = render({ is_automatic: true });
    expect(host.querySelector('app-crm-automatic-badge')).not.toBeNull();
  });

  it('r5 H11: the time is when it left, in the store timezone, like the detail', () => {
    const host = render({
      created_at: '2026-12-08T14:59:00.000Z',
      sent_at: '2026-12-08T15:00:00.000Z',
    });
    expect(host.textContent).toContain('08/12/2026 10:00');
    expect(host.textContent).not.toContain('09:59');
  });

  it('r5 H11: a queued email (no sent_at yet) shows when it was created', () => {
    const host = render({ status: 'queued', created_at: '2026-12-08T15:30:00.000Z', sent_at: null });
    expect(host.textContent).toContain('08/12/2026 10:30');
  });

  it('an email an advisor sent has no «Automático» badge', () => {
    const host = render({ is_automatic: false });
    expect(host.querySelector('app-crm-automatic-badge')).toBeNull();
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

  it('H15: an available attachment downloads through the service', () => {
    const host = render({ attachments: [attachment()] });
    const button = host.querySelector('ul[aria-label="Adjuntos"] button') as HTMLButtonElement;
    expect(button.disabled).toBeFalse();
    button.click();
    expect(emails.downloadAttachment).toHaveBeenCalledOnceWith(1, 11);
  });

  it('H15: an unavailable attachment is disabled, says so and never asks for a link', () => {
    const host = render({ attachments: [attachment({ available: false })] });
    const button = host.querySelector('ul[aria-label="Adjuntos"] button') as HTMLButtonElement;
    expect(button.disabled).toBeTrue();
    expect(button.textContent).toContain('No disponible');
    expect(button.textContent).not.toContain('2');
    button.click();
    expect(emails.downloadAttachment).not.toHaveBeenCalled();
  });
});
