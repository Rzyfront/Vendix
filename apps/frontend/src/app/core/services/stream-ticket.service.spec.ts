import { TestBed } from '@angular/core/testing';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { environment } from '../../../environments/environment';
import { StreamTicketService } from './stream-ticket.service';

describe('StreamTicketService (QUI-1040)', () => {
  let service: StreamTicketService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(StreamTicketService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('requests POST /auth/stream-ticket and appends stream_ticket to relative path with extra params', async () => {
    const promise = service.streamUrl('/store/kitchen-fire/stream', {
      windowMinutes: 120,
      empty: undefined,
    });

    const req = httpMock.expectOne(`${environment.apiUrl}/auth/stream-ticket`);
    expect(req.request.method).toBe('POST');
    req.flush({
      success: true,
      data: { ticket: 'ticket-abc-123', expires_in: 60 },
    });

    const url = await promise;
    expect(url).toBe(
      `${environment.apiUrl}/store/kitchen-fire/stream?windowMinutes=120&stream_ticket=ticket-abc-123`,
    );
    expect(url).not.toContain('token=');
  });

  it('preserves absolute URLs and existing query params while adding stream_ticket', async () => {
    const promise = service.streamUrl(
      'https://api.test/store/ai-chat/conversations/9/stream?stream_id=s-1',
    );

    const req = httpMock.expectOne(`${environment.apiUrl}/auth/stream-ticket`);
    req.flush({
      success: true,
      data: { ticket: 'ticket-xyz', expires_in: 60 },
    });

    const url = await promise;
    expect(url).toBe(
      'https://api.test/store/ai-chat/conversations/9/stream?stream_id=s-1&stream_ticket=ticket-xyz',
    );
  });

  it('propagates 401/403 errors and identifies them via isAuthError', async () => {
    const promise = service.streamUrl('/store/notifications/stream');

    const req = httpMock.expectOne(`${environment.apiUrl}/auth/stream-ticket`);
    req.flush(
      { message: 'Unauthorized' },
      { status: 401, statusText: 'Unauthorized' },
    );

    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HttpErrorResponse);
    expect(service.isAuthError(caught)).toBeTrue();
    expect(service.isAuthError({ status: 403 })).toBeTrue();
    expect(service.isAuthError({ status: 503 })).toBeFalse();
    expect(service.isAuthError(new Error('network'))).toBeFalse();
  });

  it('rejects when response omits ticket', async () => {
    const promise = service.streamUrl('/store/notifications/stream');

    const req = httpMock.expectOne(`${environment.apiUrl}/auth/stream-ticket`);
    req.flush({ success: true, data: {} });

    await expectAsync(promise).toBeRejected();
  });
});
