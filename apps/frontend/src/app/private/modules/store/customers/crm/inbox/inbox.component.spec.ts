import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CrmInboxService } from './crm-inbox.service';
import { CrmInboxStreamService, CrmStreamSignal } from './crm-inbox-stream.service';
import { CrmAgentStateView, CrmConversation } from './crm-inbox.interface';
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

/**
 * QUI-1215 r4 H5: the AI state of each chat (pause/resume and the pending
 * permission count from the SSE) only touches the chat it belongs to.
 */
describe('InboxComponent AI agent state', () => {
  const base: CrmConversation = {
    id: 1,
    channel: 'whatsapp',
    contact_address: '+573000000001',
    status: 'open',
    customer: null,
    assigned_user: null,
    social_channel_id: null,
    unread_count: 0,
    last_message_at: null,
    last_inbound_at: null,
    snoozed_until: null,
    closed_at: null,
    created_at: '2026-12-08T15:00:00.000Z',
    window_open: true,
    window_expires_at: null,
    pending_actions: 0,
  };
  const chatA: CrmConversation = { ...base, id: 1 };
  const chatB: CrmConversation = { ...base, id: 2, contact_address: '+573000000002' };

  const agentState = (conversationId: number, status: CrmAgentStateView['status']): CrmAgentStateView => ({
    conversation_id: conversationId,
    status,
    pause_reason: null,
    paused_by_user_id: null,
    paused_at: null,
    silenced_until: null,
    human_replied_at: null,
    resumed_at: null,
    replies_count: 0,
    replies_cap: null,
    definition_id: 4,
    last_instance_id: null,
    handoff_summary: null,
    handoff_to_user_id: null,
    handed_off_at: null,
  });

  let fixture: ComponentFixture<InboxComponent>;
  let component: InboxComponent;
  let signals: Subject<CrmStreamSignal>;
  let toast: { error: jasmine.Spy; success: jasmine.Spy; info: jasmine.Spy };
  let inbox: Record<string, jasmine.Spy>;

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  beforeEach(async () => {
    signals = new Subject<CrmStreamSignal>();
    toast = {
      error: jasmine.createSpy('error'),
      success: jasmine.createSpy('success'),
      info: jasmine.createSpy('info'),
    };
    inbox = {
      list: jasmine
        .createSpy('list')
        .and.returnValue(of({ data: [chatA, chatB], total: 2, page: 1, totalPages: 1 })),
      stats: jasmine
        .createSpy('stats')
        .and.returnValue(of({ open: 2, unassigned: 0, mine: 0, unread: 0 })),
      get: jasmine
        .createSpy('get')
        .and.callFake((id: number) => of(id === 1 ? chatA : chatB)),
      messages: jasmine
        .createSpy('messages')
        .and.returnValue(of({ data: [], has_more: false, next_before_id: null })),
      markRead: jasmine.createSpy('markRead').and.returnValue(of({ id: 1, unread_count: 0 })),
      pauseAgent: jasmine.createSpy('pauseAgent'),
      resumeAgent: jasmine.createSpy('resumeAgent'),
    };
    TestBed.configureTestingModule({
      imports: [InboxComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CrmInboxService, useValue: inbox },
        {
          provide: Router,
          useValue: {
            navigate: jasmine.createSpy('navigate').and.resolveTo(true),
            navigateByUrl: jasmine.createSpy('navigateByUrl').and.resolveTo(true),
          },
        },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({ c: '1' }) } } },
        { provide: ToastService, useValue: toast },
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
    TestBed.overrideComponent(InboxComponent, {
      set: {
        imports: [],
        schemas: [CUSTOM_ELEMENTS_SCHEMA],
        providers: [
          {
            provide: CrmInboxStreamService,
            useValue: {
              state: signal('idle'),
              signals: signals.asObservable(),
              connect: jasmine.createSpy('connect'),
              disconnect: jasmine.createSpy('disconnect'),
            },
          },
        ],
      },
    });
    fixture = TestBed.createComponent(InboxComponent);
    component = fixture.componentInstance;
    await settle();
  });

  const row = (id: number) => component['conversations']().find((c) => c.id === id);

  it('an SSE with pending_actions for B while A is open only changes the row of B', async () => {
    expect(component['selectedId']()).toBe(1);
    signals.next({
      kind: 'event',
      event: { type: 'crm.conversation', conversation_id: 2, assigned_user_id: null, pending_actions: 3 },
    });
    expect(row(2)?.pending_actions).toBe(3);
    expect(row(1)?.pending_actions).toBe(0);
    expect(component['selected']()?.id).toBe(1);
    expect(component['selected']()?.pending_actions).toBe(0);
  });

  it('an SSE with pending_actions for the open chat updates its card count too', async () => {
    signals.next({
      kind: 'event',
      event: { type: 'crm.conversation', conversation_id: 1, assigned_user_id: null, pending_actions: 2 },
    });
    expect(row(1)?.pending_actions).toBe(2);
    expect(component['selected']()?.pending_actions).toBe(2);
  });

  it('pausing A, switching to B and then getting the answer leaves B untouched', async () => {
    const answer = new Subject<CrmAgentStateView>();
    inbox['pauseAgent'].and.returnValue(answer.asObservable());
    component['onAction']('agent-pause');
    expect(inbox['pauseAgent']).toHaveBeenCalledWith(1);
    await component.openConversation(2);
    answer.next(agentState(1, 'paused'));
    answer.complete();
    await settle();
    expect(component['selected']()?.id).toBe(2);
    expect(component['selected']()?.agent_state).toBeUndefined();
    expect(row(1)?.agent_state?.status).toBe('paused');
    expect(row(2)?.agent_state).toBeUndefined();
    expect(component['busy']()).toBeNull();
  });

  it('a failed pause shows an error toast and frees the buttons', async () => {
    inbox['pauseAgent'].and.returnValue(throwError(() => new Error('boom')));
    component['onAction']('agent-pause');
    expect(component['busy']()).toBe('agent-pause');
    await settle();
    expect(toast.error).toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(component['busy']()).toBeNull();
    expect(component['selected']()?.agent_state).toBeUndefined();
  });
});
