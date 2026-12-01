import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideHttpClient } from '@angular/common/http';
import { environment } from '../../../environments/environment';
import { NotificationsApiService } from './notifications.service';
import { PushSubscriptionService } from './push-subscription.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { StreamTicketService } from './stream-ticket.service';

/**
 * QUI-658 — the super-admin bell (VENDIX_ADMIN) reads the platform feed;
 * every other app keeps exactly the store feed. The base URL is resolved per
 * call, so switching app type after login switches the feed.
 */
describe('NotificationsApiService / PushSubscriptionService base URL (QUI-658)', () => {
  const appType = signal<string | null>('STORE_ADMIN');
  let api: NotificationsApiService;
  let push: PushSubscriptionService;
  let httpMock: HttpTestingController;
  const streamTicket = {
    streamUrl: jasmine
      .createSpy('streamUrl')
      .and.callFake((url: string) => Promise.resolve(url)),
  };

  beforeEach(() => {
    appType.set('STORE_ADMIN');
    streamTicket.streamUrl.calls.reset();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: { selectedAppType: appType } },
        { provide: StreamTicketService, useValue: streamTicket },
      ],
    });
    api = TestBed.inject(NotificationsApiService);
    push = TestBed.inject(PushSubscriptionService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  it('store apps keep /store/notifications', () => {
    api.getAll({ limit: 15 }).subscribe();
    api.getUnreadCount().subscribe();
    api.markRead(3).subscribe();
    api.markAllRead().subscribe();

    httpMock
      .expectOne((r) => r.url === `${environment.apiUrl}/store/notifications`)
      .flush({});
    httpMock
      .expectOne(`${environment.apiUrl}/store/notifications/unread-count`)
      .flush({});
    httpMock
      .expectOne(`${environment.apiUrl}/store/notifications/3/read`)
      .flush({});
    httpMock
      .expectOne(`${environment.apiUrl}/store/notifications/read-all`)
      .flush({});
  });

  it('VENDIX_ADMIN uses /superadmin/notifications, resolved per call', () => {
    api.getUnreadCount().subscribe();
    httpMock
      .expectOne(`${environment.apiUrl}/store/notifications/unread-count`)
      .flush({});

    appType.set('VENDIX_ADMIN');
    api.getAll({ limit: 15 }).subscribe();
    api.markRead(7).subscribe();
    api.markAllRead().subscribe();

    httpMock
      .expectOne(
        (r) => r.url === `${environment.apiUrl}/superadmin/notifications`,
      )
      .flush({});
    httpMock
      .expectOne(`${environment.apiUrl}/superadmin/notifications/7/read`)
      .flush({});
    httpMock
      .expectOne(`${environment.apiUrl}/superadmin/notifications/read-all`)
      .flush({});
  });

  it('push uses /superadmin/notifications/push only for VENDIX_ADMIN', () => {
    const baseUrlOf = () =>
      (push as unknown as { baseUrl: string }).baseUrl;
    expect(baseUrlOf()).toBe(`${environment.apiUrl}/store/notifications/push`);
    appType.set('VENDIX_ADMIN');
    expect(baseUrlOf()).toBe(
      `${environment.apiUrl}/superadmin/notifications/push`,
    );
  });

  it('SSE stream URL follows the feed: superadmin vs store', async () => {
    expect(await api.getSseUrl()).toBe(
      `${environment.apiUrl}/store/notifications/stream`,
    );
    appType.set('VENDIX_ADMIN');
    expect(await api.getSseUrl()).toBe(
      `${environment.apiUrl}/superadmin/notifications/stream`,
    );
    expect(streamTicket.streamUrl).toHaveBeenCalledTimes(2);
  });
});
