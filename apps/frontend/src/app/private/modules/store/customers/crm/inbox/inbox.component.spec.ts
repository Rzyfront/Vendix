import {
  CUSTOM_ELEMENTS_SCHEMA,
  WritableSignal,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CrmInboxService } from './crm-inbox.service';
import { CrmInboxStreamService, CrmStreamSignal } from './crm-inbox-stream.service';
import { CrmAgentStateView, CrmConversation, CrmMessage } from './crm-inbox.interface';
import { InboxConnection, InboxFigure } from './components/inbox-header.component';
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
  let dialog: { confirm: jasmine.Spy };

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
      markAllRead: jasmine.createSpy('markAllRead').and.returnValue(of({ updated: 2 })),
    };
    dialog = { confirm: jasmine.createSpy('confirm').and.resolveTo(true) };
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
        { provide: DialogService, useValue: dialog },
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

  it('an edit of a message older than the newest page is refreshed in its place (QUI-1517)', async () => {
    const message = (id: number, body: string) => ({ id, body, created_at: '2026-12-23T15:00:00.000Z' }) as CrmMessage;
    component['messages'].set([message(10, 'quiero 2 gaseosas'), message(50, 'gracias')]);
    inbox['messages'].and.callFake((_id: number, before?: number) =>
      of({
        data: before ? [message(10, 'quiero 3 gaseosas'), message(9, 'hola')] : [message(50, 'gracias')],
        has_more: true,
        next_before_id: 9,
      }),
    );
    inbox['messages'].calls.reset();
    component['changedMessages'].add(10);
    await component['refreshThread'](1);
    await settle();
    expect(inbox['messages'].calls.allArgs()).toEqual([[1], [1, 11]]);
    expect(component['messages']().map(({ id, body }) => [id, body])).toEqual([
      [10, 'quiero 3 gaseosas'],
      [50, 'gracias'],
    ]);
  });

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

  it('QUI-1537: marking a row as read clears its badge without blocking the open chat', async () => {
    component['conversations'].set([chatA, { ...chatB, unread_count: 3 }]);
    const done = component['markRead'](2, false, false);
    expect(component['busy']()).toBeNull();
    await done;
    expect(inbox['markRead']).toHaveBeenCalledWith(2);
    expect(row(2)?.unread_count).toBe(0);
    expect(component['selected']()?.id).toBe(1);
  });

  it('QUI-1537: in «No leídas» the chat marked as read leaves the list', async () => {
    const unreadB = { ...chatB, unread_count: 3 };
    inbox['list'].and.returnValue(of({ data: [unreadB], total: 1, page: 1, totalPages: 1 }));
    component['filter'].set('unread');
    await settle();
    expect(inbox['list'].calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ unread: true }));
    expect(row(2)).toBeDefined();
    inbox['list'].and.returnValue(of({ data: [], total: 0, page: 1, totalPages: 1 }));
    await component['markRead'](2, false, false);
    expect(row(2)).toBeUndefined();
  });

  it('QUI-1537: «Marcar todo como leído» tells its scope, uses the filters and re-reads the list', async () => {
    component['filter'].set('mine');
    await settle();
    inbox['list'].calls.reset();
    await component['markAllRead']();
    const message = dialog.confirm.calls.mostRecent().args[0].message as string;
    expect(message).toContain('cumplen los filtros');
    expect(message).toContain('no reciben ningún aviso');
    expect(inbox['markAllRead']).toHaveBeenCalledWith(jasmine.objectContaining({ assigned: 'me' }));
    expect(toast.success).toHaveBeenCalledWith('2 conversaciones marcadas como leídas');
    expect(inbox['list']).toHaveBeenCalledTimes(1);
    expect(component['markingAll']()).toBeFalse();
  });

  it('QUI-1537: without filters it says all of them, and cancelling marks nothing', async () => {
    dialog.confirm.and.resolveTo(false);
    await component['markAllRead']();
    expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('todas las conversaciones de WhatsApp');
    expect(inbox['markAllRead']).not.toHaveBeenCalled();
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

/** QUI-1256: the chat that was just linked shows its customer without a reload. */
describe('InboxComponent customer of the conversation', () => {
  const unknown: CrmConversation = {
    id: 2,
    channel: 'whatsapp',
    contact_address: '+573005551234',
    status: 'open',
    customer: null,
    assigned_user: null,
    social_channel_id: null,
    unread_count: 0,
    last_message_at: null,
    last_inbound_at: null,
    snoozed_until: null,
    closed_at: null,
    created_at: '2026-12-15T15:00:00.000Z',
    window_open: true,
    window_expires_at: null,
    last_message_preview: { text: 'Hola', direction: 'inbound' } as CrmConversation['last_message_preview'],
    attending_user: { id: 5, first_name: 'Rafael', last_name: 'Martínez' },
    order_mark_expires_at: '2099-01-01T00:00:00.000Z',
  };
  const other: CrmConversation = { ...unknown, id: 9, contact_address: '+573009998877' };
  const linked: CrmConversation = {
    ...unknown,
    last_message_preview: undefined,
    attending_user: undefined,
    order_mark_expires_at: undefined,
    customer: { id: 90, first_name: 'Laura', last_name: 'Gómez' },
  };

  let fixture: ComponentFixture<InboxComponent>;
  let component: InboxComponent;
  let list: jasmine.Spy;

  async function setup(permissions: string[], owner = false): Promise<void> {
    list = jasmine
      .createSpy('list')
      .and.returnValue(of({ data: [unknown, other], total: 2, page: 1, totalPages: 1 }));
    TestBed.configureTestingModule({
      imports: [InboxComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CrmInboxService,
          useValue: {
            list,
            stats: () => of({ open: 2, unassigned: 0, mine: 0, unread: 0 }),
            get: () => of(unknown),
            messages: () => of({ data: [], has_more: false, next_before_id: null }),
            markRead: () => of({ id: 2, unread_count: 0 }),
          },
        },
        {
          provide: Router,
          useValue: { navigate: () => Promise.resolve(true), navigateByUrl: () => Promise.resolve(true) },
        },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({ c: '2' }) } } },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        {
          provide: AuthFacade,
          useValue: {
            hasPermission: (permission: string) => permissions.includes(permission),
            isOwner: () => owner,
            userId: () => 1,
            userStore: () => ({ id: 10 }),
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
            useValue: { state: signal('idle'), signals: new Subject().asObservable(), connect: () => undefined },
          },
        ],
      },
    });
    fixture = TestBed.createComponent(InboxComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  const thread = () =>
    (fixture.nativeElement as HTMLElement).querySelector('app-crm-conversation-thread') as HTMLElement & {
      conversation: CrmConversation;
      canCreateCustomer: boolean;
      canCreateOrder: boolean;
    };

  it('«Crear cliente» needs the permissions to create customers and to manage the inbox', async () => {
    await setup(['store:crm_inbox:manage', 'store:customers:create']);
    expect(thread().canCreateCustomer).toBeTrue();
  });

  it('without the permission to create customers the action is not offered', async () => {
    await setup(['store:crm_inbox:manage']);
    expect(thread().canCreateCustomer).toBeFalse();
  });

  it('without managing the inbox the action is not offered either', async () => {
    await setup(['store:crm_inbox:read', 'store:customers:create']);
    expect(thread().canCreateCustomer).toBeFalse();
  });

  it('the owner always has it', async () => {
    await setup([], true);
    expect(thread().canCreateCustomer).toBeTrue();
  });

  it('QUI-1312: «Crear orden» needs the inbox, the POS and creating orders', async () => {
    await setup(['store:crm_inbox:manage', 'store:pos:access', 'store:orders:create']);
    expect(thread().canCreateOrder).toBeTrue();
  });

  it('QUI-1312: without one of those permissions the action is not offered', async () => {
    await setup(['store:crm_inbox:manage', 'store:orders:create']);
    expect(thread().canCreateOrder).toBeFalse();
  });

  it('a linked chat changes in the thread and in its row, and keeps its preview', async () => {
    await setup([], true);
    component['onCustomerChanged'](linked);
    fixture.detectChanges();
    expect(thread().conversation.customer?.id).toBe(90);
    const rows = component['conversations']();
    expect(rows.find((row) => row.id === 2)?.customer?.id).toBe(90);
    expect(rows.find((row) => row.id === 2)?.last_message_preview?.text).toBe('Hola');
    // QUI-1545: the detail does not bring them; the row keeps its own.
    expect(rows.find((row) => row.id === 2)?.attending_user?.id).toBe(5);
    expect(rows.find((row) => row.id === 2)?.order_mark_expires_at).toBe('2099-01-01T00:00:00.000Z');
    expect(rows.find((row) => row.id === 9)?.customer).toBeNull();
  });

  it('a chat linked after leaving it only changes its row', async () => {
    await setup([], true);
    component['onCustomerChanged']({ ...other, customer: linked.customer });
    expect(component['selected']()?.id).toBe(2);
    expect(component['selected']()?.customer).toBeNull();
    expect(component['conversations']().find((row) => row.id === 9)?.customer?.id).toBe(90);
  });
});

/** QUI-1338: the figures live in the header line, not in cards. */
describe('InboxComponent compact header (QUI-1338)', () => {
  type Header = HTMLElement & {
    figures: InboxFigure[];
    connection: InboxConnection | null;
    minimal: boolean;
    summary: string;
  };
  let fixture: ComponentFixture<InboxComponent>;
  let host: HTMLElement;
  let list: jasmine.Spy;
  let stats: jasmine.Spy;
  let state: WritableSignal<string>;
  let signals: Subject<CrmStreamSignal>;

  async function settle(ms = 0): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, ms));
    fixture.detectChanges();
  }

  async function setup(
    options: { canAssign?: boolean; c?: string; statsFail?: boolean } = {},
  ): Promise<void> {
    state = signal('open');
    signals = new Subject<CrmStreamSignal>();
    list = jasmine
      .createSpy('list')
      .and.returnValue(of({ data: [], total: 0, page: 1, totalPages: 1 }));
    stats = jasmine
      .createSpy('stats')
      .and.returnValue(
        options.statsFail
          ? throwError(() => new Error('down'))
          : of({ open: 12, unassigned: 3, mine: 1, unread: 5 }),
      );
    TestBed.configureTestingModule({
      imports: [InboxComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CrmInboxService,
          useValue: {
            list,
            stats,
            get: () => throwError(() => new Error('down')),
            messages: () => of({ data: [], has_more: false, next_before_id: null }),
          },
        },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap(options.c ? { c: options.c } : {}) } },
        },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        {
          provide: AuthFacade,
          useValue: {
            hasPermission: (permission: string) =>
              permission === 'store:crm_inbox:assign' && (options.canAssign ?? true),
            isOwner: () => false,
            userId: () => 1,
            userStore: () => ({ id: 77 }),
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
            useValue: { state, signals: signals.asObservable(), connect: () => undefined },
          },
        ],
      },
    });
    fixture = TestBed.createComponent(InboxComponent);
    host = fixture.nativeElement as HTMLElement;
    await settle();
  }

  const header = () => host.querySelector('app-crm-inbox-header') as Header;
  const texts = () => header().figures.map((figure) => `${figure.value} ${figure.label}`);

  it('has no figure cards: the header line shows them', async () => {
    await setup();
    expect(host.querySelector('app-stats')).toBeNull();
    expect(host.querySelector('.stats-container')).toBeNull();
    expect(texts()).toEqual(['12 abiertas', '3 sin asignar', '1 mía', '5 sin leer']);
  });

  it('«sin asignar» only shows to whoever can assign', async () => {
    await setup({ canAssign: false });
    expect(texts()).toEqual(['12 abiertas', '1 mía', '5 sin leer']);
  });

  it('every figure filters the list, also «sin leer» (QUI-1537)', async () => {
    await setup();
    expect(header().figures.map((figure) => figure.clickable)).toEqual([true, true, true, true]);
    for (const id of ['open', 'unassigned', 'mine', 'unread'] as const) {
      fixture.componentInstance['onFigure'](id);
      await settle();
      expect(fixture.componentInstance['filter']()).toBe(id);
      expect(header().figures.filter((figure) => figure.active).map((figure) => figure.id)).toEqual([id]);
    }
    expect(list).toHaveBeenCalledTimes(5);
  });

  it('the figures follow the live events', async () => {
    await setup();
    stats.and.returnValue(of({ open: 13, unassigned: 4, mine: 1, unread: 6 }));
    signals.next({ kind: 'resync' } as CrmStreamSignal);
    await settle(450);
    expect(texts()).toEqual(['13 abiertas', '4 sin asignar', '1 mía', '6 sin leer']);
  });

  describe('QUI-1545: live rows after the first 50', () => {
    let ordered: Set<number>;
    let down: boolean;
    const limits = () => list.calls.allArgs().map(([q]) => [q.page, q.limit]);
    const marked = () =>
      fixture.componentInstance['conversations']()
        .filter((c) => c.order_mark_expires_at)
        .map((c) => c.id);
    const event = (id: number) =>
      signals.next({ kind: 'event', event: { conversation_id: id } } as unknown as CrmStreamSignal);

    /** 70 chats on the server, 60 loaded with «Cargar más». */
    beforeEach(async () => {
      await setup();
      ordered = new Set();
      down = false;
      list.and.callFake(({ page, limit }: { page: number; limit: number }) => {
        if (down && page > 1) return throwError(() => new Error('down'));
        const all = Array.from(
          { length: 70 },
          (_, i) => ({
            id: i + 1,
            order_mark_expires_at: ordered.has(i + 1) ? '2099-01-01T00:00:00.000Z' : null,
          }) as CrmConversation,
        );
        return of({
          data: all.slice((page - 1) * limit, page * limit),
          total: 70,
          page,
          totalPages: Math.ceil(70 / limit),
        });
      });
      await fixture.componentInstance.reloadList();
      await fixture.componentInstance['loadMore']();
      await fixture.componentInstance['loadMore']();
      list.calls.reset();
    });

    it('an order in chat 55 marks its row without reloading', async () => {
      ordered.add(55);
      event(55);
      await settle(450);
      expect(limits()).toEqual([[1, 50], [2, 50]]);
      expect(marked()).toEqual([55]);
      expect(fixture.componentInstance['conversations']().length).toBe(60);
    });

    it('an event of the first 50 reads one page only, also after a deep refresh', async () => {
      event(55);
      await settle(450);
      list.calls.reset();
      ordered.add(3);
      event(3);
      await settle(450);
      expect(limits()).toEqual([[1, 50]]);
      expect(marked()).toEqual([3]);
    });

    it('after a reconnection every loaded row is read again', async () => {
      ordered.add(58);
      signals.next({ kind: 'resync' });
      await settle(450);
      expect(marked()).toEqual([58]);
    });

    it('if the other pages fail, the next refresh tries again', async () => {
      ordered.add(55);
      down = true;
      event(55);
      await settle(450);
      expect(marked()).toEqual([]);
      down = false;
      event(3);
      await settle(450);
      expect(marked()).toEqual([55]);
    });
  });

  it('figures that did not load read «—», never 0', async () => {
    await setup({ statsFail: true });
    expect(header().figures.map((figure) => figure.value)).toEqual(['—', '—', '—', '—']);
  });

  it('tells the state of the live connection', async () => {
    await setup();
    expect(header().connection).toEqual({ label: 'En vivo', live: true });
    state.set('reconnecting');
    await settle();
    expect(header().connection).toEqual({ label: 'Reconectando…', live: false });
  });

  it('with a chat open the header goes minimal and keeps the unread count', async () => {
    await setup({ c: '3' });
    expect(header().minimal).toBeTrue();
    expect(header().summary).toBe('5 sin leer');
    fixture.componentInstance['deselect']();
    await settle();
    expect(header().minimal).toBeFalse();
  });
});
