import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { CrmInboxService } from './crm-inbox.service';

describe('CrmInboxService · nota interna (QUI-1254 r1 H2)', () => {
  let service: CrmInboxService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(CrmInboxService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('sends the note with its client_request_id so a retry is not saved twice', async () => {
    const saved = firstValueFrom(service.addNote(5, 'Pidió envío a Medellín', 'req-note-0001'));

    const request = http.expectOne(`${service.baseUrl}/5/notes`);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({
      body: 'Pidió envío a Medellín',
      client_request_id: 'req-note-0001',
    });
    request.flush({ success: true, data: { id: 801, channel: 'internal_note' } });

    expect(await saved).toEqual(jasmine.objectContaining({ id: 801 }));
  });

  it('QUI-1537 · marks all as read with the filters of the list', async () => {
    const done = firstValueFrom(service.markAllRead({ assigned: 'me', unread: true, q: undefined }));
    const request = http.expectOne(`${service.baseUrl}/read-all?assigned=me&unread=true`);
    expect(request.request.method).toBe('POST');
    request.flush({ success: true, data: { updated: 2 } });
    expect(await done).toEqual({ updated: 2 });
  });

  it('QUI-1524 · uploads the file of a message as a form', async () => {
    const file = new File(['%PDF-1.7'], 'a.pdf', { type: 'application/pdf' });
    const saved = firstValueFrom(service.uploadAttachment(5, 'document', file));
    const request = http.expectOne(`${service.baseUrl}/5/attachments`);
    const form = request.request.body as FormData;
    expect(form.get('type')).toBe('document');
    expect((form.get('file') as File).name).toBe('a.pdf');
    request.flush({ success: true, data: { key: 'k/a.pdf' } });
    expect((await saved).key).toBe('k/a.pdf');
  });
});

describe('CrmInboxService · cliente de la conversación (QUI-1256)', () => {
  let service: CrmInboxService;
  let http: HttpTestingController;
  const conversation = { id: 2, customer: { id: 90, first_name: 'Laura', last_name: 'Gómez' } };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(CrmInboxService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('detects, links and creates through the endpoints of the conversation', async () => {
    const detected = firstValueFrom(service.detectCustomer(2));
    const detect = http.expectOne(`${service.baseUrl}/2/customer/detect`);
    expect(detect.request.method).toBe('POST');
    detect.flush({ success: true, data: { conversation, matches: [] } });
    expect((await detected).matches).toEqual([]);

    const linked = firstValueFrom(service.linkCustomer(2, 90));
    const link = http.expectOne(`${service.baseUrl}/2/customer/link`);
    expect(link.request.method).toBe('POST');
    expect(link.request.body).toEqual({ customer_id: 90 });
    link.flush({ success: true, data: conversation });
    expect((await linked).customer?.id).toBe(90);

    const data = { first_name: 'Laura', last_name: 'Gómez', phone: '+573005551234', email: '' };
    const created = firstValueFrom(service.createCustomer(2, data));
    const create = http.expectOne(`${service.baseUrl}/2/customer`);
    expect(create.request.method).toBe('POST');
    expect(create.request.body).toEqual(data);
    create.flush({ success: true, data: conversation });
    expect((await created).customer?.id).toBe(90);
  });
});

describe('CrmInboxService · orden desde el chat (QUI-1312)', () => {
  it('sends only the chosen messages to read and the reviewed order to create', async () => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    const service = TestBed.inject(CrmInboxService);
    const http = TestBed.inject(HttpTestingController);

    const read = firstValueFrom(service.orderDraft(2, [10, 11]));
    const draft = http.expectOne(`${service.baseUrl}/2/order-draft`);
    expect(draft.request.method).toBe('POST');
    expect(draft.request.body).toEqual({ message_ids: [10, 11] });
    draft.flush({ success: true, data: { ai_status: 'ok', lines: [] } });
    expect((await read).ai_status).toBe('ok');

    // QUI-1529: the notes travel apart, and only when there are some.
    const withNotes = firstValueFrom(service.orderDraft(2, [10], [12]));
    const noted = http.expectOne(`${service.baseUrl}/2/order-draft`);
    expect(noted.request.body).toEqual({ message_ids: [10], note_ids: [12] });
    noted.flush({ success: true, data: { ai_status: 'ok', lines: [] } });
    await withNotes;

    const body = { message_ids: [10], client_request_id: 'req-0001', sale: { items: [] } };
    const made = firstValueFrom(service.createOrder(2, body as never));
    const create = http.expectOne(`${service.baseUrl}/2/orders`);
    expect(create.request.method).toBe('POST');
    expect(create.request.body).toEqual(body);
    create.flush({ success: true, data: { order_id: 90, order_number: 'ORD90', replayed: false } });
    expect((await made).order_id).toBe(90);
    http.verify();
  });
});

describe('CrmInboxService · ticket al aprobar un cobro de la IA', () => {
  it('pide el ticket aunque se salga antes de la respuesta', async () => {
    let done!: () => void;
    const printed = new Promise<void>((resolve) => (done = resolve));
    const afterCharge = jasmine.createSpy('afterCharge').and.callFake(async () => done());
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge } },
      ],
    });
    const service = TestBed.inject(CrmInboxService);
    const http = TestBed.inject(HttpTestingController);

    service.confirmPendingAction(2, 8, 'ai_tool:8:3:abc').subscribe().unsubscribe();
    http
      .expectOne(`${service.baseUrl}/2/agent/pending-actions/8/ai_tool%3A8%3A3%3Aabc/confirm`)
      .flush({ success: true, data: { status: 'done', ticket_cobro: { order_id: 7 } } });
    await printed;
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: undefined });
    http.verify();
  });
});
