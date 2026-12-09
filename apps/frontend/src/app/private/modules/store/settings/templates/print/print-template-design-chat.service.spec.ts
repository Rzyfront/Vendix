import { signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { PrintFormatsFacade } from '../../print-formats/services/print-formats.facade';
import {
  PRINT_TEMPLATE_DESIGN_CHAT_COPY,
  PrintTemplateDesignChatService,
} from './print-template-design-chat.service';

describe('PrintTemplateDesignChatService (QUI-1199 r2 H1)', () => {
  let service: PrintTemplateDesignChatService;
  let http: HttpTestingController;
  const editingTemplate = signal<{ id: number } | null>(null);
  const draft = { definition: {} } as never;

  beforeEach(() => {
    editingTemplate.set(null);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StreamTicketService, useValue: {} },
        { provide: PrintFormatsFacade, useValue: { editingTemplate } },
      ],
    });
    service = TestBed.inject(PrintTemplateDesignChatService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  function intentBody(): Record<string, unknown> {
    service.createStreamIntent('quotation', { content: 'hazlo más grande', draft, conversationId: 4 }).subscribe();
    const request = http.expectOne((req) => req.url.endsWith('/store/templates/print/design-chat/quotation/stream-intent'));
    request.flush({ data: { conversation_id: 4, stream_id: 's' } });
    return request.request.body as Record<string, unknown>;
  }

  it('sends the template id when a library template is open', () => {
    editingTemplate.set({ id: 17 });
    expect(intentBody()).toEqual({ content: 'hazlo más grande', draft, conversation_id: 4, template_id: 17 });
  });

  it('sends no template id when editing the format of the store', () => {
    const body = intentBody();
    expect(body).toEqual({ content: 'hazlo más grande', draft, conversation_id: 4 });
    expect('template_id' in body).toBeFalse();
  });

  it('QUI-1200 · labels the gallery tool and suggests image prompts', () => {
    expect(PRINT_TEMPLATE_DESIGN_CHAT_COPY.toolLabels?.['vex_print_template_list_images']).toBe(
      'Revisando las imágenes de la tienda…',
    );
    expect(PRINT_TEMPLATE_DESIGN_CHAT_COPY.ideas).toContain('Pon la firma al pie');
    expect(PRINT_TEMPLATE_DESIGN_CHAT_COPY.ideas).toContain('Agrega una contramarca con el logo al 10 %');
  });
});
