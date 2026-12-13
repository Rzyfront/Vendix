import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { CrmEmailsService } from '../crm-emails.service';
import { CrmEmailDetail, CrmEmailResendResult } from '../crm-inbox.interface';
import { EmailDetailModalComponent } from './email-detail-modal.component';

/**
 * QUI-1198 r5 H15: the email detail owns the sensitive steps of the flow —
 * load, error, the resend confirmation, closing after a resend, why a resend
 * is blocked and attachment downloads.
 */
describe('EmailDetailModalComponent', () => {
  const detail = (extra: Partial<CrmEmailDetail> = {}): CrmEmailDetail => ({
    id: 7,
    conversation_id: 3,
    conversation: {
      id: 3,
      contact_address: 'ana@correo.co',
      customer: { id: 5, first_name: 'Ana', last_name: 'Ruiz' } as CrmEmailDetail['conversation']['customer'],
    },
    to_address: 'ana@correo.co',
    subject: 'Tu factura',
    status: 'delivered',
    status_reason_code: null,
    status_reason: null,
    origin: 'notification',
    origin_key: 'invoice_delivery',
    notice_label: 'Factura electrónica',
    origin_name: null,
    template_key: null,
    is_automatic: true,
    sent_by: null,
    business_ref: null,
    content_protected: false,
    preview_available: true,
    created_at: '2026-12-08T14:59:00.000Z',
    sent_at: '2026-12-08T15:00:00.000Z',
    delivered_at: '2026-12-08T15:00:05.000Z',
    read_at: null,
    failed_at: null,
    bounced_at: null,
    attachments: [
      {
        id: 11,
        filename: 'factura.pdf',
        content_type: 'application/pdf',
        size_bytes: 2048,
        inline: false,
        available: true,
      } as CrmEmailDetail['attachments'][number],
    ],
    events: [],
    can_resend: true,
    resend_blocked_reason: null,
    resent_from: null,
    ...extra,
  });

  interface Api {
    detail: jasmine.Spy<(id: number) => Observable<CrmEmailDetail>>;
    resend: jasmine.Spy<(id: number) => Observable<CrmEmailResendResult>>;
    downloadAttachment: jasmine.Spy;
  }

  let fixture: ComponentFixture<EmailDetailModalComponent>;
  let api: Api;
  let toast: { success: jasmine.Spy; error: jasmine.Spy };
  let host: HTMLElement;

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function setup(
    response: Observable<CrmEmailDetail>,
    inputs: { messageId?: number | null; canResend?: boolean } = {},
  ): Promise<void> {
    api = {
      detail: jasmine.createSpy('detail').and.returnValue(response),
      resend: jasmine.createSpy('resend'),
      downloadAttachment: jasmine.createSpy('downloadAttachment'),
    };
    toast = { success: jasmine.createSpy('success'), error: jasmine.createSpy('error') };
    TestBed.configureTestingModule({
      imports: [EmailDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmEmailsService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
      ],
    });
    // Shared building blocks are stubs: inputs land as DOM properties and
    // outputs are dispatched as DOM events.
    TestBed.overrideComponent(EmailDetailModalComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(EmailDetailModalComponent);
    fixture.componentRef.setInput('messageId', inputs.messageId === undefined ? 7 : inputs.messageId);
    fixture.componentRef.setInput('canResend', inputs.canResend ?? true);
    fixture.componentRef.setInput('isOpen', true);
    host = fixture.nativeElement as HTMLElement;
    await settle();
  }

  const modal = () =>
    host.querySelector('app-modal') as HTMLElement & { subtitle: string; title: string };
  const confirmation = () =>
    host.querySelector('app-confirmation-modal') as HTMLElement & { isOpen: boolean; message: string };
  const buttonWith = (text: string) =>
    Array.from(host.querySelectorAll('app-button')).find((b) => b.textContent?.includes(text)) as
      | HTMLElement
      | undefined;

  it('loads the email and shows who it went to, when (store time) and the template', async () => {
    await setup(of(detail()));
    expect(api.detail).toHaveBeenCalledWith(7);
    const text = host.textContent ?? '';
    expect(text).toContain('Ana Ruiz <ana@correo.co>');
    expect(text).toContain('08/12/2026 10:00');
    expect(text).toContain('Aviso: Factura electrónica');
    expect(host.querySelector('app-crm-automatic-badge')).not.toBeNull();
    expect(modal().subtitle).toBe('Así lo recibió tu cliente.');
    expect(host.querySelector('app-crm-email-preview-frame')).not.toBeNull();
  });

  it('N3: the title is the subject, or «Sin asunto» when it has none', async () => {
    await setup(of(detail()));
    expect(modal().title).toBe('Tu factura');
    TestBed.resetTestingModule();
    await setup(of(detail({ subject: '  ' })));
    expect(modal().title).toBe('Sin asunto');
  });

  it('shows a loading skeleton while the detail is on its way', async () => {
    const pending = new Subject<CrmEmailDetail>();
    await setup(pending.asObservable());
    expect(host.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Cargando correo');
    pending.next(detail());
    pending.complete();
    await settle();
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it('a failed load shows the error with a retry and no «Así lo recibió» subtitle (r5 H20)', async () => {
    await setup(throwError(() => new Error('down')));
    const empty = host.querySelector('app-empty-state') as HTMLElement;
    expect(empty.getAttribute('title')).toBe('No pudimos abrir el correo');
    expect(modal().subtitle).toBe('');

    api.detail.and.returnValue(of(detail()));
    empty.dispatchEvent(new CustomEvent('refreshClick'));
    await settle();
    expect(api.detail).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('Ana Ruiz');
  });

  it('without a message id it shows an empty state, never an endless skeleton (r5 H20)', async () => {
    await setup(of(detail()), { messageId: null });
    expect(api.detail).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')).toBeNull();
    const empty = host.querySelector('app-empty-state') as HTMLElement;
    expect(empty.getAttribute('title')).toBe('No hay un correo seleccionado');
  });

  it('«Reenviar» asks first; confirming resends, tells the result and closes', async () => {
    await setup(of(detail()));
    const result: CrmEmailResendResult = { resent: true, to_address: 'ana@correo.co', conversation_id: 3 };
    api.resend.and.returnValue(of(result));
    const emitted: CrmEmailResendResult[] = [];
    fixture.componentInstance.resent.subscribe((value) => emitted.push(value));

    buttonWith('Reenviar')!.dispatchEvent(new CustomEvent('clicked'));
    await settle();
    expect(api.resend).not.toHaveBeenCalled();
    expect(confirmation().isOpen).toBeTrue();
    expect(confirmation().message).toContain('ana@correo.co');

    confirmation().dispatchEvent(new CustomEvent('confirm'));
    await settle();
    expect(api.resend).toHaveBeenCalledOnceWith(7);
    expect(toast.success).toHaveBeenCalledWith('Correo reenviado a ana@correo.co');
    expect(emitted).toEqual([result]);
    expect(fixture.componentInstance.isOpen()).toBeFalse();
  });

  it('cancelling the confirmation sends nothing', async () => {
    await setup(of(detail()));
    buttonWith('Reenviar')!.dispatchEvent(new CustomEvent('clicked'));
    await settle();
    confirmation().dispatchEvent(new CustomEvent('cancel'));
    await settle();
    expect(confirmation().isOpen).toBeFalse();
    expect(api.resend).not.toHaveBeenCalled();
  });

  it('a rejected resend shows the API message and keeps the detail open', async () => {
    await setup(of(detail()));
    api.resend.and.returnValue(
      throwError(() => ({ error: { message: 'Ya reenviaste este correo hace un momento.' }, status: 429 })),
    );
    buttonWith('Reenviar')!.dispatchEvent(new CustomEvent('clicked'));
    await settle();
    confirmation().dispatchEvent(new CustomEvent('confirm'));
    await settle();
    expect(toast.error).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(fixture.componentInstance.isOpen()).toBeTrue();
  });

  it('without the manage permission there is no «Reenviar» and no block notice', async () => {
    await setup(of(detail({ can_resend: false, resend_blocked_reason: 'bounced_permanent' })), {
      canResend: false,
    });
    expect(buttonWith('Reenviar')).toBeUndefined();
    expect(host.textContent).not.toContain('Esta dirección no existe');
  });

  const blocked: [CrmEmailDetail['resend_blocked_reason'], string][] = [
    ['bounced_permanent', 'Esta dirección no existe o rechaza los correos'],
    ['complained', 'marcó un correo de la tienda como no deseado'],
    ['in_progress', 'Este correo todavía se está enviando. Podrás reenviarlo cuando termine.'],
    ['content_unavailable', 'no quedó guardado, así que no se puede reenviar'],
  ];
  for (const [reason, text] of blocked) {
    it(`a blocked resend (${reason}) hides «Reenviar» and says why in plain words`, async () => {
      await setup(of(detail({ can_resend: false, resend_blocked_reason: reason })));
      expect(buttonWith('Reenviar')).toBeUndefined();
      expect(host.textContent).toContain(text);
    });
  }

  it('a protected email explains itself in the preview and adds no second notice', async () => {
    await setup(
      of(detail({ can_resend: false, resend_blocked_reason: 'protected', content_protected: true })),
    );
    expect(host.textContent).toContain('Contenido protegido.');
    expect(host.querySelector('app-crm-email-preview-frame')).toBeNull();
    expect(host.textContent).not.toContain('no se guarda su contenido ni se puede reenviar');
  });

  it('«Descargar» asks for a signed link of that attachment; a failure says so', async () => {
    await setup(of(detail()));
    api.downloadAttachment.and.rejectWith(new Error('expired'));
    buttonWith('Descargar')!.dispatchEvent(new CustomEvent('clicked'));
    await settle();
    expect(api.downloadAttachment).toHaveBeenCalledOnceWith(7, 11);
    expect(toast.error).toHaveBeenCalled();
    // The button is usable again after the failure.
    expect((buttonWith('Descargar') as HTMLElement & { loading: boolean }).loading).toBeFalse();
  });

  it('r9 H13: the DIAN ZIP of an invoice is described as the electronic invoice with its PDF and XML', async () => {
    const description = 'Factura electrónica (ZIP con el PDF y el XML de la DIAN)';
    await setup(
      of(
        detail({
          attachments: [
            { id: 11, filename: 'z0900.zip', content_type: 'application/zip', size_bytes: 2048, inline: false, description, available: true },
          ],
        }),
      ),
    );
    expect(host.querySelector('[data-testid="email-attachment-description"]')?.textContent).toContain(description);
  });
});
