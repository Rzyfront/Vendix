import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ToastService } from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CrmEmailsService } from '../crm-emails.service';
import { CrmEmailAttachment, CrmMessage } from '../crm-inbox.interface';
import { EmailMessageCardComponent, isLongEmailBody } from './email-message-card.component';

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
  let fixture: ComponentFixture<EmailMessageCardComponent>;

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
    fixture = TestBed.createComponent(EmailMessageCardComponent);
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

  const longReply = ['Hola,', 'gracias por el pedido.', 'Tengo una duda', 'sobre la talla', 'y el envío.'].join('\n');

  it('r9 H1: a long customer reply starts clamped and «Ver más» shows all of it', () => {
    const host = render({ direction: 'inbound', status: 'received', body: longReply });
    const body = host.querySelector('[data-testid="email-card-body"]') as HTMLElement;
    const toggle = host.querySelector('[data-testid="email-card-toggle"]') as HTMLButtonElement;
    expect(body.classList).toContain('line-clamp-3');
    expect(toggle.textContent).toContain('Ver más');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    toggle.click();
    fixture.detectChanges();
    expect(body.classList).not.toContain('line-clamp-3');
    expect(body.textContent).toContain('y el envío.');
    expect(toggle.textContent).toContain('Ver menos');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    toggle.click();
    fixture.detectChanges();
    expect(body.classList).toContain('line-clamp-3');
  });

  it('r9 H1: a short reply has no toggle', () => {
    const host = render({ direction: 'inbound', status: 'received', body: 'Gracias' });
    expect(host.querySelector('[data-testid="email-card-toggle"]')).toBeNull();
  });

  it('r9 H1: an outbound email keeps the preview clamped and opens with «Ver correo»', () => {
    const host = render({ body: longReply });
    expect(host.querySelector('[data-testid="email-card-toggle"]')).toBeNull();
    expect(host.querySelector('[data-testid="email-card-body"]')?.classList).toContain('line-clamp-3');
    expect(host.textContent).toContain('Ver correo');
  });

  it('r9 H1: isLongEmailBody counts lines and length', () => {
    expect(isLongEmailBody(null)).toBeFalse();
    expect(isLongEmailBody('a\nb\nc')).toBeFalse();
    expect(isLongEmailBody('a\nb\nc\nd')).toBeTrue();
    expect(isLongEmailBody('x'.repeat(181))).toBeTrue();
  });

  it('r9 H13: the DIAN ZIP of an invoice says it carries the PDF and the XML', () => {
    const description = 'Factura electrónica (ZIP con el PDF y el XML de la DIAN)';
    const host = render({
      attachments: [attachment({ filename: 'z0900.zip', content_type: 'application/zip', description })],
    });
    expect(host.querySelector('[data-testid="email-attachment-description"]')?.textContent).toContain(description);
    expect(host.querySelector('ul[aria-label="Adjuntos"] button')?.getAttribute('aria-label')).toContain(description);
  });

  it('r9 H13: an attachment without a description shows only its name', () => {
    const host = render({ attachments: [attachment()] });
    expect(host.querySelector('[data-testid="email-attachment-description"]')).toBeNull();
  });
});
