import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { Subject, of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CrmInboxService } from './crm-inbox.service';
import { CrmInboxStreamService, CrmStreamSignal } from './crm-inbox-stream.service';
import { CrmConversation } from './crm-inbox.interface';
import { InboxComponent } from './inbox.component';

/**
 * QUI-1198 r7 H14 (ticket points 6 and 8): the customer profile links one
 * email as `?c=<conversation>&m=<message>`; the Bandeja opens that
 * conversation, shows the email detail over it and then drops `m` from the URL.
 */
describe('InboxComponent deep link', () => {
  const conversation: CrmConversation = {
    id: 3,
    channel: 'email',
    contact_address: 'ana@correo.co',
    status: 'open',
    customer: { id: 5, first_name: 'Ana', last_name: 'Ruiz' },
    assigned_user: null,
    social_channel_id: null,
    unread_count: 0,
    last_message_at: null,
    last_inbound_at: null,
    snoozed_until: null,
    closed_at: null,
    created_at: '2026-12-08T15:00:00.000Z',
    window_open: false,
    window_expires_at: null,
  };

  let fixture: ComponentFixture<InboxComponent>;
  let host: HTMLElement;
  let inbox: {
    list: jasmine.Spy;
    stats: jasmine.Spy;
    get: jasmine.Spy;
    messages: jasmine.Spy;
    markRead: jasmine.Spy;
  };
  let router: { navigate: jasmine.Spy; navigateByUrl: jasmine.Spy };

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function setup(query: Record<string, string>): Promise<void> {
    inbox = {
      list: jasmine
        .createSpy('list')
        .and.returnValue(of({ data: [conversation], total: 1, page: 1, totalPages: 1 })),
      stats: jasmine
        .createSpy('stats')
        .and.returnValue(of({ open: 1, unassigned: 0, mine: 0, unread: 0 })),
      get: jasmine.createSpy('get').and.returnValue(of(conversation)),
      messages: jasmine
        .createSpy('messages')
        .and.returnValue(of({ data: [], has_more: false, next_before_id: null })),
      markRead: jasmine.createSpy('markRead').and.returnValue(of({ id: 3, unread_count: 0 })),
    };
    router = {
      navigate: jasmine.createSpy('navigate').and.resolveTo(true),
      navigateByUrl: jasmine.createSpy('navigateByUrl').and.resolveTo(true),
    };
    const stream = {
      state: signal('idle'),
      signals: new Subject<CrmStreamSignal>().asObservable(),
      connect: jasmine.createSpy('connect'),
      disconnect: jasmine.createSpy('disconnect'),
    };
    TestBed.configureTestingModule({
      imports: [InboxComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmInboxService, useValue: inbox },
        { provide: Router, useValue: router },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap(query) } } },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        {
          provide: AuthFacade,
          useValue: {
            hasPermission: () => true,
            isOwner: () => true,
            userId: () => 1,
            userStore: () => ({ id: 9 }),
          },
        },
      ],
    });
    // The stream is provided by the component itself; children are stubs whose
    // inputs land as DOM properties.
    TestBed.overrideComponent(InboxComponent, {
      set: {
        imports: [],
        schemas: [CUSTOM_ELEMENTS_SCHEMA],
        providers: [{ provide: CrmInboxStreamService, useValue: stream }],
      },
    });
    fixture = TestBed.createComponent(InboxComponent);
    host = fixture.nativeElement as HTMLElement;
    await settle();
  }

  const emailModal = () =>
    host.querySelector('app-crm-email-detail-modal') as HTMLElement & {
      isOpen: boolean;
      messageId: number | null;
    };

  it('?c=3&m=7 selects the conversation and opens that email over it', async () => {
    await setup({ c: '3', m: '7' });
    expect(inbox.get).toHaveBeenCalledWith(3);
    expect(host.querySelector('app-crm-conversation-thread')).not.toBeNull();
    expect(emailModal().isOpen).toBeTrue();
    expect(emailModal().messageId).toBe(7);
  });

  it('syncUrl keeps the conversation and drops `m`, so a reload does not reopen the email', async () => {
    await setup({ c: '3', m: '7' });
    expect(router.navigate).toHaveBeenCalledWith(
      [],
      jasmine.objectContaining({
        queryParams: { c: 3, m: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      }),
    );
  });

  it('?c=3 alone opens the conversation and no email', async () => {
    await setup({ c: '3' });
    expect(inbox.get).toHaveBeenCalledWith(3);
    expect(emailModal().isOpen).toBeFalse();
  });

  it('`m` without a conversation is ignored', async () => {
    await setup({ m: '7' });
    expect(inbox.get).not.toHaveBeenCalled();
    expect(emailModal().isOpen).toBeFalse();
  });

  it('a malformed `m` opens no email', async () => {
    await setup({ c: '3', m: 'abc' });
    expect(emailModal().isOpen).toBeFalse();
  });
});
