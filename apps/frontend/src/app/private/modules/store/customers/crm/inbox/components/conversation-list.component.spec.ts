import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { CrmConversation, InboxAdvancedFilters } from '../crm-inbox.interface';
import { ConversationListComponent } from './conversation-list.component';

/**
 * QUI-1198 r7 H14: the advanced filter dropdown reports the chosen filters
 * (email-only filters force the email channel) and the «solo correos» chip
 * appears only while an email filter is active.
 */
describe('ConversationListComponent advanced filters', () => {
  let fixture: ComponentFixture<ConversationListComponent>;
  let host: HTMLElement;
  let emitted: InboxAdvancedFilters[];

  async function render(advanced: InboxAdvancedFilters = {}): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ConversationListComponent],
      providers: [provideZonelessChangeDetection()],
    });
    // Shared building blocks are stubs: inputs land as DOM properties and the
    // dropdown's outputs are triggered through its Angular listeners.
    TestBed.overrideComponent(ConversationListComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ConversationListComponent);
    fixture.componentRef.setInput('conversations', []);
    fixture.componentRef.setInput('advanced', advanced);
    emitted = [];
    fixture.componentInstance.advancedChange.subscribe((value) => emitted.push(value));
    host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const dropdown = () => fixture.debugElement.query(By.css('app-options-dropdown'));
  const clearButton = () =>
    Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Limpiar'));

  it('a campaign origin is an email-only filter: it is emitted with the email channel', async () => {
    await render();
    dropdown().triggerEventHandler('filterChange', { origin: 'campaign' });
    expect(emitted).toEqual([{ origin: 'campaign', channel: 'email' }]);
  });

  it('a channel alone is emitted as chosen, without forcing email', async () => {
    await render();
    dropdown().triggerEventHandler('filterChange', { channel: 'whatsapp' });
    expect(emitted).toEqual([{ channel: 'whatsapp' }]);
  });

  it('unknown values and a reversed date range are normalised before they are emitted', async () => {
    await render();
    dropdown().triggerEventHandler('filterChange', {
      origin: 'nope',
      date_from: '2026-12-10',
      date_to: '2026-12-01',
    });
    expect(emitted).toEqual([
      { date_from: '2026-12-01', date_to: '2026-12-10', channel: 'email' },
    ]);
  });

  it('«Limpiar todo» of the dropdown emits no filters', async () => {
    await render({ origin: 'campaign', channel: 'email' });
    dropdown().triggerEventHandler('clearAllFilters', undefined);
    expect(emitted).toEqual([{}]);
  });

  it('feeds the dropdown with the current values', async () => {
    await render({ origin: 'campaign', channel: 'email' });
    const values = (dropdown().nativeElement as HTMLElement & { filterValues: Record<string, unknown> })
      .filterValues;
    expect(values['origin']).toBe('campaign');
    expect(values['channel']).toBe('email');
    expect(values['message_status']).toBeNull();
  });

  it('shows «solo correos» while an email filter is active', async () => {
    await render({ origin: 'campaign', channel: 'email' });
    expect(host.textContent).toContain('2 filtros activos');
    expect(host.textContent).toContain('solo correos');
  });

  it('a channel filter alone is not «solo correos»', async () => {
    await render({ channel: 'whatsapp' });
    expect(host.textContent).toContain('1 filtro activo');
    expect(host.textContent).not.toContain('solo correos');
  });

  it('without advanced filters there is no chip nor «Limpiar»', async () => {
    await render();
    expect(host.textContent).not.toContain('filtro');
    expect(host.textContent).not.toContain('solo correos');
    expect(clearButton()).toBeUndefined();
  });

  it('«Limpiar» of the chip emits no filters', async () => {
    await render({ origin: 'campaign', channel: 'email' });
    clearButton()!.click();
    expect(emitted).toEqual([{}]);
  });

  it('r8 H7: with WhatsApp chosen, email-only filters are disabled and explain why, never flipping to email', async () => {
    await render({ channel: 'whatsapp' });
    const filters = (
      dropdown().nativeElement as HTMLElement & {
        filters: Array<{ key: string; disabled?: boolean; helpText?: string }>;
      }
    ).filters;
    const channel = filters.find((item) => item.key === 'channel');
    const emailOnly = filters.filter((item) => item.key !== 'channel' && item.key !== 'ai');
    expect(channel?.disabled).toBeFalsy();
    expect(emailOnly.map((item) => item.key)).toEqual(['origin', 'message_status', 'date']);
    expect(emailOnly.every((item) => item.disabled === true)).toBeTrue();
    expect(emailOnly.every((item) => item.helpText?.includes('Correo'))).toBeTrue();

    dropdown().triggerEventHandler('filterChange', {
      channel: 'whatsapp',
      origin: 'campaign',
      date_from: '2026-12-01',
    });
    expect(emitted).toEqual([{ channel: 'whatsapp' }]);
  });

  it('r8 H7: with email or no channel chosen, all email filters stay enabled', async () => {
    await render({ channel: 'email' });
    const filters = (
      dropdown().nativeElement as HTMLElement & {
        filters: Array<{ key: string; disabled?: boolean }>;
      }
    ).filters;
    expect(filters.filter((item) => item.key !== 'ai').every((item) => !item.disabled)).toBeTrue();
  });

  it('r4 H11: with the email channel, «Atención de la IA» is disabled and says why', async () => {
    await render({ channel: 'email' });
    const filters = (
      dropdown().nativeElement as HTMLElement & {
        filters: Array<{ key: string; disabled?: boolean; helpText?: string }>;
      }
    ).filters;
    const ai = filters.find((item) => item.key === 'ai');
    expect(ai?.disabled).toBeTrue();
    expect(ai?.helpText).toContain('no atiende correos');
  });

  it('r4 H11: with WhatsApp or no channel, «Atención de la IA» stays enabled', async () => {
    await render({ channel: 'whatsapp' });
    const filters = (
      dropdown().nativeElement as HTMLElement & {
        filters: Array<{ key: string; disabled?: boolean }>;
      }
    ).filters;
    expect(filters.find((item) => item.key === 'ai')?.disabled).toBeFalsy();
  });
});

/** QUI-1215: AI filter, AI chip and blinking «Pide permiso» badge in the list. */
describe('ConversationListComponent AI agent', () => {
  let fixture: ComponentFixture<ConversationListComponent>;
  let host: HTMLElement;
  let emitted: InboxAdvancedFilters[];

  const row = (extra: Partial<CrmConversation>): CrmConversation => ({
    id: 1,
    channel: 'whatsapp',
    contact_address: '573001112233',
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
    ...extra,
  });

  async function render(
    conversations: CrmConversation[],
    advanced: InboxAdvancedFilters = {},
  ): Promise<void> {
    TestBed.configureTestingModule({
      imports: [ConversationListComponent],
      providers: [provideZonelessChangeDetection()],
    });
    TestBed.overrideComponent(ConversationListComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    fixture = TestBed.createComponent(ConversationListComponent);
    fixture.componentRef.setInput('conversations', conversations);
    fixture.componentRef.setInput('advanced', advanced);
    emitted = [];
    fixture.componentInstance.advancedChange.subscribe((value) => emitted.push(value));
    host = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const dropdown = () => fixture.debugElement.query(By.css('app-options-dropdown'));

  it('offers the «Atención de la IA» select with its four options', async () => {
    await render([]);
    const filters = (
      dropdown().nativeElement as HTMLElement & {
        filters: Array<{ key: string; options?: Array<{ label: string; value: string }> }>;
      }
    ).filters;
    const ai = filters.find((item) => item.key === 'ai');
    expect(ai?.options?.map((o) => o.label)).toEqual([
      'Atendidos por IA',
      'IA activa',
      'IA en pausa',
      'Pasó a una persona',
    ]);
  });

  it('choosing «Atendidos por IA» emits ai=attended; an unknown value is dropped', async () => {
    await render([]);
    dropdown().triggerEventHandler('filterChange', { ai: 'attended' });
    dropdown().triggerEventHandler('filterChange', { ai: 'nope' });
    expect(emitted).toEqual([{ ai: 'attended' }, {}]);
  });

  it('a row with an AI state shows the chip; one without does not', async () => {
    await render([
      row({
        id: 1,
        agent_state: {
          conversation_id: 1,
          status: 'active',
          pause_reason: null,
          paused_by_user_id: null,
          paused_at: null,
          silenced_until: null,
          human_replied_at: null,
          resumed_at: null,
          replies_count: 0,
          replies_cap: null,
          definition_id: 1,
          last_instance_id: null,
          handoff_summary: null,
          handoff_to_user_id: null,
          handed_off_at: null,
        },
      }),
      row({ id: 2, agent_state: null }),
    ]);
    expect(host.querySelectorAll('app-crm-agent-status-chip').length).toBe(1);
  });

  describe('QUI-1537 · mark as read', () => {
    const markAll = () => host.querySelector<HTMLButtonElement>('[data-testid="mark-all-read"]');

    it('only an unread row offers «Marcar como leído», and it does not open the chat', async () => {
      await render([row({ id: 1, unread_count: 3 }), row({ id: 2 })]);
      const marked: number[] = [];
      const opened: number[] = [];
      fixture.componentInstance.markRead.subscribe((id) => marked.push(id));
      fixture.componentInstance.selected.subscribe((id) => opened.push(id));
      const buttons = host.querySelectorAll<HTMLButtonElement>('[data-testid="row-mark-read"]');
      expect(buttons.length).toBe(1);
      expect(buttons[0].getAttribute('aria-label')).toContain('Marcar como leído');
      buttons[0].click();
      expect(marked).toEqual([1]);
      expect(opened).toEqual([]);
    });

    it('«Marcar todo como leído» shows only with WhatsApp chats to mark', async () => {
      await render([row({ id: 1, unread_count: 3 })]);
      let asked = 0;
      fixture.componentInstance.markAllRead.subscribe(() => asked++);
      markAll()!.click();
      expect(asked).toBe(1);

      fixture.componentRef.setInput('conversations', [
        row({ id: 1 }),
        row({ id: 2, channel: 'email', unread_count: 1 }),
      ]);
      fixture.componentRef.setInput('unreadTotal', 1);
      await fixture.whenStable();
      expect(markAll()).toBeNull();

      // The unread ones may be in the pages not loaded yet.
      fixture.componentRef.setInput('hasMore', true);
      await fixture.whenStable();
      expect(markAll()).not.toBeNull();

      fixture.componentRef.setInput('advanced', { channel: 'email' });
      await fixture.whenStable();
      expect(markAll()).toBeNull();
    });
  });

  describe('QUI-1545 · «Atendiendo» and «Orden creada»', () => {
    const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const orders = () => host.querySelectorAll<HTMLButtonElement>('[data-testid="row-order-created"]');

    it('«Atendiendo» adds the full name next to the assignee, only when someone answered', async () => {
      const rafael = { id: 5, first_name: 'Rafael', last_name: 'Martínez' };
      await render([row({ id: 1, attending_user: rafael }), row({ id: 2, attending_user: null })]);
      const labels = host.querySelectorAll('[data-testid="row-attending"]');
      expect(labels.length).toBe(1);
      expect(labels[0].textContent?.trim()).toBe('Atendiendo: Rafael Martínez');
      expect(host.textContent?.match(/Sin asignar/g)?.length).toBe(2);
    });

    it('the order icon is named for screen readers and does not open the chat', async () => {
      await render([
        row({ id: 1, order_mark_expires_at: inHours(5), unread_count: 2 }),
        row({ id: 2, order_mark_expires_at: null, window_expires_at: inHours(5) }),
      ]);
      const opened: number[] = [];
      fixture.componentInstance.selected.subscribe((id) => opened.push(id));
      expect(orders().length).toBe(1);
      expect(orders()[0].getAttribute('aria-label')).toContain('Orden creada');
      expect(orders()[0].closest('app-tooltip')?.getAttribute('content')).toBe('Orden creada');
      orders()[0].click();
      expect(opened).toEqual([]);
    });

    it('the order icon leaves on its own when its time ends, with the 24 h window still open', async () => {
      jasmine.clock().install();
      try {
        jasmine.clock().mockDate(new Date('2026-12-31T15:00:00.000Z'));
        TestBed.configureTestingModule({
          imports: [ConversationListComponent],
          providers: [provideZonelessChangeDetection()],
        });
        TestBed.overrideComponent(ConversationListComponent, {
          set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
        });
        fixture = TestBed.createComponent(ConversationListComponent);
        fixture.componentRef.setInput('conversations', [
          row({ id: 1, order_mark_expires_at: inHours(2), window_expires_at: inHours(18) }),
        ]);
        host = fixture.nativeElement as HTMLElement;
        fixture.detectChanges();
        expect(orders().length).toBe(1);
        // The clock wakes up every hour at most.
        for (const minutes of [60, 59]) {
          jasmine.clock().tick(minutes * 60_000);
          fixture.detectChanges();
          expect(orders().length).toBe(1);
        }
        jasmine.clock().tick(60_000);
        fixture.detectChanges();
        expect(orders().length).toBe(0);
      } finally {
        jasmine.clock().uninstall();
      }
    });
  });

  it('a row with pending_actions shows the pulsing «Pide permiso (n)» badge', async () => {
    await render([row({ id: 1, pending_actions: 2 }), row({ id: 2, pending_actions: 0 })]);
    const badges = host.querySelectorAll('[data-testid="pending-badge"]');
    expect(badges.length).toBe(1);
    expect(badges[0].textContent).toContain('Pide permiso (2)');
    // r2 H13: an app-badge «warning»; only the icon blinks; no arbitrary sizes.
    expect(badges[0].tagName).toBe('APP-BADGE');
    expect(badges[0].getAttribute('variant')).toBe('warning');
    expect(badges[0].querySelectorAll('.animate-pulse').length).toBe(1);
    const pulse = badges[0].querySelector('[data-testid="pending-badge-pulse"]')!;
    expect(pulse.className).toContain('animate-pulse');
    expect(pulse.className).toContain('motion-reduce:animate-none');
    expect(badges[0].innerHTML).not.toContain('text-[11px]');
  });
});
