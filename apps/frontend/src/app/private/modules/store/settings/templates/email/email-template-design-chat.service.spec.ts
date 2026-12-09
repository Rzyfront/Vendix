import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { firstValueFrom, toArray } from 'rxjs';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { environment } from '../../../../../../../environments/environment';
import type { VexDesignStreamChunk } from '../../../apps/services/vex-design-chat.service';
import { EmailTemplateDesignChatService, emailTemplateDesignKind } from './email-template-design-chat.service';

/**
 * QUI-1199 (P13) · El diseñador de correo usa el mismo panel de Vex que
 * impresión y WhatsApp: el transporte traduce el contrato de QUI-1131.
 */
describe('EmailTemplateDesignChatService (QUI-1199 P13)', () => {
  const base = `${environment.apiUrl}/store/marketing/email-templates/vex-design`;
  let service: EmailTemplateDesignChatService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StreamTicketService, useValue: { streamUrl: () => Promise.resolve('https://sse.test/stream'), isAuthError: () => false } },
      ],
    });
    service = TestBed.inject(EmailTemplateDesignChatService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('el hilo es el id de la plantilla, o «new» antes del primer guardado', () => {
    expect(emailTemplateDesignKind(12)).toBe('12');
    expect(emailTemplateDesignKind(null)).toBe('new');
  });

  it('el handshake manda asunto y MJML con conversationId (contrato de QUI-1131)', async () => {
    const draft = { subject: 'Hola', mjml: '<mjml></mjml>' };
    const pending = firstValueFrom(service.createStreamIntent('12', { content: 'Rediseña', draft, conversationId: 4 }));
    const req = http.expectOne(`${base}/12/stream-intent`);
    expect(req.request.body).toEqual({ content: 'Rediseña', draft, conversationId: 4 });
    req.flush({ data: { conversation_id: 4, stream_id: 's', history_depth: 0, can_discard: false } });
    expect(await pending).toEqual(jasmine.objectContaining({ conversation_id: 4, stream_id: 's', draft }));
  });

  it('el frame design_draft {subject, mjml} llega al panel como documento', async () => {
    const listeners: Record<string, (event: MessageEvent) => void> = {};
    const source = {
      addEventListener: (type: string, fn: (event: MessageEvent) => void) => (listeners[type] = fn),
      close: jasmine.createSpy('close'),
      onerror: null,
    } as unknown as EventSource;

    const chunks = firstValueFrom(service.streamDesign('12', 4, 's', () => source).pipe(toArray()));
    await Promise.resolve();
    await Promise.resolve();
    listeners['ai-chunk']({ data: JSON.stringify({ type: 'design_draft', subject: 'Nuevo', mjml: '<mjml>x</mjml>', summary: 'Colores' }) } as MessageEvent);
    listeners['ai-chunk']({ data: JSON.stringify({ type: 'done' }) } as MessageEvent);

    const [draft] = (await chunks) as VexDesignStreamChunk[];
    expect(draft.document).toEqual({ subject: 'Nuevo', mjml: '<mjml>x</mjml>' });
    expect(draft.summary).toBe('Colores');
  });

  it('descartar y reiniciar usan las rutas del diseñador de correo', () => {
    service.discardLast('12', 4).subscribe();
    const discard = http.expectOne(`${base}/12/discard`);
    expect(discard.request.body).toEqual({ conversationId: 4 });
    discard.flush({ data: {} });

    service.resetConversation('new', 4).subscribe();
    const reset = http.expectOne(`${base}/new/reset`);
    expect(reset.request.body).toEqual({ conversationId: 4 });
    reset.flush({ data: {} });
  });
});
