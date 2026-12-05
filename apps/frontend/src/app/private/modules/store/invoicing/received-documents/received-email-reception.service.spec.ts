import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ReceivedEmailReceptionService } from './received-email-reception.service';

describe('ReceivedEmailReceptionService (store vs organization rail)', () => {
  let service: ReceivedEmailReceptionService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideHttpClient(), provideHttpClientTesting()] });
    service = TestBed.inject(ReceivedEmailReceptionService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('keeps the store endpoints without store_id when no establishment is given', () => {
    service.status().subscribe();
    const req = http.expectOne((r) => r.url.endsWith('/store/invoicing/received-documents/email-reception/status'));
    expect(req.request.params.has('store_id')).toBeFalse();
    req.flush({ data: {} });
    service.messages({ page: 2, view: 'not_processed' }).subscribe();
    const list = http.expectOne((r) => r.url.endsWith('/store/invoicing/received-documents/email-reception/messages'));
    expect(list.request.params.get('view')).toBe('not_processed');
    expect(list.request.params.has('store_id')).toBeFalse();
    list.flush({ data: [], meta: {} });
  });

  it('calls the organization endpoints with store_id for an establishment', () => {
    service.status(21).subscribe();
    const status = http.expectOne((r) => r.url.endsWith('/organization/invoicing/received-documents/email-reception/status'));
    expect(status.request.params.get('store_id')).toBe('21');
    status.flush({ data: {} });
    service.messages({ view: 'history' }, 21).subscribe();
    const list = http.expectOne((r) => r.url.endsWith('/organization/invoicing/received-documents/email-reception/messages'));
    expect(list.request.params.get('store_id')).toBe('21');
    expect(list.request.params.get('view')).toBe('history');
    list.flush({ data: [], meta: {} });
    service.retry(5, 3, 21).subscribe();
    const retry = http.expectOne((r) => r.url.endsWith('/organization/invoicing/received-documents/email-reception/messages/5/retry'));
    expect(retry.request.params.get('store_id')).toBe('21');
    expect(retry.request.body).toEqual({ expected_version: 3 });
    retry.flush({ data: {} });
  });
});
