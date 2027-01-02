import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import {
  DialogService,
  EmptyStateComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { StickyHeaderActionButton } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmInboxService } from './crm-inbox.service';
import { CrmInboxStreamService, CrmStreamSignal } from './crm-inbox-stream.service';
import {
  CrmAgentStateView,
  CrmConversation,
  CrmConversationStats,
  CrmConversationsQuery,
  CrmEmailResendResult,
  CrmMessage,
} from './crm-inbox.interface';
import { figureLabel, inboxQuery, mergeMessages } from './crm-inbox.utils';
import { CrmInboxFiltersState } from './crm-inbox-filters.state';
import {
  ConversationListComponent,
  InboxFilter,
} from './components/conversation-list.component';
import {
  ConversationThreadComponent,
  ThreadAction,
} from './components/conversation-thread.component';
import {
  InboxConnection,
  InboxFigure,
  InboxHeaderComponent,
} from './components/inbox-header.component';
import { FillScreenDirective } from './fill-screen.directive';
import { AssignConversationModalComponent } from './components/assign-conversation-modal.component';
import { EmailDetailModalComponent } from './components/email-detail-modal.component';
import { EmailChannelSettingsModalComponent } from './components/email-channel-settings-modal.component';
import { QuickRepliesManagerModalComponent } from './components/quick-replies-manager-modal.component';

const PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const REFRESH_DEBOUNCE_MS = 400;

/**
 * Clientes → Bandeja (PLAN-CRM §7). Two panes on desktop; on mobile the list
 * and the thread alternate, with Back on the thread.
 *
 * Real time: the SSE only carries ids and states, so every event re-reads the
 * list (debounced) and, when it touches the open conversation, its detail and
 * newest messages.
 */
@Component({
  selector: 'app-crm-inbox',
  standalone: true,
  providers: [CrmInboxStreamService],
  hostDirectives: [FillScreenDirective],
  host: { class: 'block w-full overflow-hidden' },
  imports: [
    EmptyStateComponent,
    InboxHeaderComponent,
    ConversationListComponent,
    ConversationThreadComponent,
    AssignConversationModalComponent,
    EmailDetailModalComponent,
    EmailChannelSettingsModalComponent,
    QuickRepliesManagerModalComponent,
  ],
  template: `
    <section class="flex h-full min-h-0 w-full flex-col pb-1 md:pb-2">
      <app-crm-inbox-header
        view="conversations"
        [figures]="figures()"
        [actions]="headerActions()"
        [connection]="connection()"
        [minimal]="showThread()"
        [summary]="unreadSummary()"
        (figureClicked)="onFigure($event)"
        (actionClicked)="onHeaderAction($event)"
      ></app-crm-inbox-header>

      <div
        class="flex min-h-0 flex-1 overflow-hidden rounded-2xl border border-[var(--color-border)] bg-surface"
      >
        <aside
          class="min-h-0 w-full flex-col border-[var(--color-border)] lg:flex lg:w-96 lg:shrink-0 lg:border-r"
          [class.flex]="!showThread()"
          [class.hidden]="showThread()"
          aria-label="Conversaciones"
        >
          <app-crm-conversation-list
            class="block h-full min-h-0"
            [conversations]="conversations()"
            [selectedId]="selectedId()"
            [loading]="listLoading()"
            [loadingMore]="loadingMore()"
            [hasMore]="page() < totalPages()"
            [error]="listError()"
            [searchText]="search()"
            [canSeeAll]="canAssign()"
            [(filter)]="filter"
            [advanced]="advanced()"
            [timezone]="timezone()"
            (advancedChange)="advanced.set($event)"
            (search)="search.set($event)"
            (selected)="select($event)"
            (loadMore)="loadMore()"
            (retry)="reloadList()"
            (clearFilters)="clearFilters()"
            [unreadTotal]="stats()?.unread ?? 0"
            [markingAll]="markingAll()"
            (markRead)="markRead($event, false, false)"
            (markAllRead)="markAllRead()"
          ></app-crm-conversation-list>
        </aside>

        <main
          class="min-h-0 min-w-0 flex-1 flex-col lg:flex"
          [class.flex]="showThread()"
          [class.hidden]="!showThread()"
        >
          @if (selected(); as conversation) {
            <app-crm-conversation-thread
              class="block h-full min-h-0"
              [conversation]="conversation"
              [messages]="messages()"
              [loading]="messagesLoading()"
              [loadingOlder]="loadingOlder()"
              [hasMore]="hasOlder()"
              [error]="messagesError()"
              [canReply]="canReply()"
              [canAssign]="canAssign()"
              [canCreateCustomer]="canCreateCustomer()"
              [canCreateOrder]="canCreateOrder()"
              [busy]="busy()"
              [condensed]="keyboardOpen()"
              (back)="deselect()"
              (retry)="openConversation(conversation.id)"
              (loadOlder)="loadOlder()"
              (action)="onAction($event)"
              (sent)="onSent($event)"
              (agentChanged)="onAgentChanged()"
              (customerChanged)="onCustomerChanged($event)"
              (orderCreated)="onAgentChanged()"
              (openEmail)="openEmail($event)"
            ></app-crm-conversation-thread>
          } @else if (selectedId() !== null && detailError()) {
            <div class="m-auto max-w-md p-6">
              <app-empty-state
                icon="alert-triangle"
                iconColor="error"
                title="No pudimos abrir la conversación"
                [description]="detailError() ?? ''"
                [showActionButton]="false"
                [showRefreshButton]="true"
                (refreshClick)="openConversation(selectedId()!)"
              ></app-empty-state>
            </div>
          } @else if (selectedId() !== null) {
            <div class="m-auto text-sm text-[var(--color-text-secondary)]">
              Cargando conversación…
            </div>
          } @else {
            <div class="m-auto max-w-md p-6">
              <app-empty-state
                icon="message-circle"
                title="Elige una conversación"
                description="Selecciona una conversación de la lista para leerla y responder."
                [showActionButton]="false"
              ></app-empty-state>
            </div>
          }
        </main>
      </div>
    </section>

    <app-crm-assign-conversation-modal
      [(isOpen)]="assignOpen"
      [assignedUserId]="selected()?.assigned_user?.id ?? null"
      [currentUserId]="auth.userId()"
      [saving]="busy() === 'assign'"
      (assign)="assign($event)"
    ></app-crm-assign-conversation-modal>

    <app-crm-email-detail-modal
      [(isOpen)]="emailOpen"
      [messageId]="emailId()"
      [canResend]="canReply()"
      (resent)="onResent($event)"
    ></app-crm-email-detail-modal>

    @if (canConfigureEmail()) {
      <app-crm-email-channel-settings-modal
        [(isOpen)]="emailSettingsOpen"
      ></app-crm-email-channel-settings-modal>
      <app-crm-quick-replies-manager-modal
        [(isOpen)]="quickRepliesOpen"
      ></app-crm-quick-replies-manager-modal>
    }
  `,
})
export class InboxComponent {
  private readonly inbox = inject(CrmInboxService);
  private readonly stream = inject(CrmInboxStreamService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  protected readonly keyboardOpen = inject(FillScreenDirective).keyboardOpen;
  /** Days of the date filter are store days, like the API reads them (r9 H11). */
  protected readonly timezone = computed(() => this.settings.timezone());

  // List
  protected readonly filter = signal<InboxFilter>('all');
  private readonly filtersState = inject(CrmInboxFiltersState);
  /** Kept across the Bandeja tabs, per store and user (r6 H8, H13). */
  protected readonly search = this.filtersState.inboxSearch;
  /** Channel, origin, delivery and dates (QUI-1198), kept like the search (r5 H20). */
  protected readonly advanced = this.filtersState.inboxAdvanced;
  protected readonly conversations = signal<CrmConversation[]>([]);
  protected readonly listLoading = signal(false);
  protected readonly loadingMore = signal(false);
  protected readonly markingAll = signal(false);
  protected readonly listError = signal<string | null>(null);
  protected readonly page = signal(1);
  protected readonly totalPages = signal(1);
  protected readonly stats = signal<CrmConversationStats | null>(null);
  protected readonly statsLoading = signal(false);

  // Thread
  protected readonly selectedId = signal<number | null>(null);
  protected readonly selected = signal<CrmConversation | null>(null);
  protected readonly detailError = signal<string | null>(null);
  protected readonly messages = signal<CrmMessage[]>([]);
  protected readonly messagesLoading = signal(false);
  protected readonly messagesError = signal<string | null>(null);
  protected readonly hasOlder = signal(false);
  protected readonly loadingOlder = signal(false);
  protected readonly busy = signal<ThreadAction | null>(null);
  protected readonly assignOpen = signal(false);
  // Email detail (QUI-1198)
  protected readonly emailOpen = signal(false);
  protected readonly emailId = signal<number | null>(null);
  protected readonly emailSettingsOpen = signal(false);
  /** QUI-1218: quick replies manager (the inbox's settings). */
  protected readonly quickRepliesOpen = signal(false);
  private olderCursor: number | null = null;

  /** Ignore responses of superseded requests. */
  private listSeq = 0;
  private threadSeq = 0;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingThreadRefresh = false;
  /** Messages the stream named since the last refresh of the thread. */
  private readonly changedMessages = new Set<number>();
  /** Chats the stream named, with the `listSeq` of that moment, until re-read. */
  private readonly changedChats = new Map<number, number>();

  protected readonly canReply = computed(
    () =>
      this.auth.hasPermission('store:crm_inbox:manage') || this.auth.isOwner(),
  );
  protected readonly canAssign = computed(
    () =>
      this.auth.hasPermission('store:crm_inbox:assign') || this.auth.isOwner(),
  );
  /** QUI-1256 · «Crear cliente» needs both permissions, like the API. */
  protected readonly canCreateCustomer = computed(
    () =>
      this.canReply() &&
      (this.auth.hasPermission('store:customers:create') || this.auth.isOwner()),
  );
  /** QUI-1312 · «Crear orden» from the chat needs what the API asks for. */
  protected readonly canCreateOrder = computed(
    () =>
      this.auth.isOwner() ||
      (this.canReply() &&
        this.auth.hasPermission('store:pos:access') &&
        this.auth.hasPermission('store:orders:create')),
  );
  protected readonly showThread = computed(() => this.selectedId() !== null);
  /** The reply-to-inbox switch is a store setting (D45). */
  protected readonly canConfigureEmail = computed(
    () =>
      this.auth.hasPermission('store:settings:update') || this.auth.isOwner(),
  );

  protected readonly connection = computed<InboxConnection | null>(() => {
    switch (this.stream.state()) {
      case 'open':
        return { label: 'En vivo', live: true };
      case 'reconnecting':
        return { label: 'Reconectando…', live: false };
      case 'connecting':
        return { label: 'Conectando…', live: false };
      default:
        return null;
    }
  });

  /** QUI-1338 · The figures of the header line; the same ones filter as before. */
  protected readonly figures = computed<InboxFigure[]>(() => {
    const stats = this.stats();
    const figure = (
      id: keyof CrmConversationStats,
      one: string,
      many: string,
      hint = '',
    ): InboxFigure => {
      // Not loaded is «—», never a 0 that reads as «none».
      const value = stats?.[id] ?? (this.statsLoading() ? '…' : '—');
      return {
        id,
        value,
        label: figureLabel(value, one, many),
        clickable: hint !== '',
        active: this.filter() === id,
        hint,
      };
    };
    return [
      figure('open', 'abierta', 'abiertas', 'Ver las conversaciones abiertas'),
      ...(this.canAssign()
        ? [figure('unassigned', 'sin asignar', 'sin asignar', 'Ver las conversaciones sin asignar')]
        : []),
      figure('mine', 'mía', 'mías', 'Ver mis conversaciones'),
      figure('unread', 'sin leer', 'sin leer', 'Ver las conversaciones sin leer'),
    ];
  });
  protected readonly unreadSummary = computed(() => {
    const unread = this.stats()?.unread ?? 0;
    return unread > 0 ? `${unread} sin leer` : '';
  });

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    ...(this.canReply()
      ? [
          {
            id: 'quick-replies',
            label: 'Respuestas rápidas',
            variant: 'outline' as const,
            icon: 'message-square',
          },
        ]
      : []),
    ...(this.canConfigureEmail()
      ? [
          {
            id: 'email-settings',
            label: 'Ajustes de correo',
            variant: 'outline' as const,
            icon: 'settings',
          },
        ]
      : []),
    {
      id: 'refresh',
      label: 'Actualizar',
      variant: 'outline',
      icon: 'refresh-cw',
      loading: this.listLoading(),
    },
  ]);

  constructor() {
    const initial = Number(this.route.snapshot.queryParamMap.get('c'));
    if (Number.isInteger(initial) && initial > 0) {
      void this.openConversation(initial);
      // r6 H12: the customer profile links one email (`?c=<conversation>&m=<message>`):
      // its detail opens over the thread. `syncUrl` then drops `m`, so a reload
      // or the back button does not open it again.
      const email = Number(this.route.snapshot.queryParamMap.get('m'));
      if (Number.isInteger(email) && email > 0) this.openEmail(email);
    }

    // Filters and search drive the list.
    effect(() => {
      this.filter();
      this.search();
      this.advanced();
      untracked(() => void this.reloadList());
    });

    void this.loadStats();

    this.stream.signals
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((signal) => this.onStream(signal));
    this.stream.connect();
    // Messages that arrived while the tab was hidden are marked read on return.
    const onVisible = () => {
      const current = this.selected();
      if (document.visibilityState === 'visible' && current?.unread_count) {
        void this.markRead(current.id, true);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    this.destroyRef.onDestroy(() => {
      document.removeEventListener('visibilitychange', onVisible);
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
    });
  }

  protected onFigure(id: string): void {
    if (id === 'open' || id === 'unassigned' || id === 'mine' || id === 'unread') {
      this.filter.set(id);
    }
  }

  protected onHeaderAction(id: string): void {
    if (id === 'email-settings') {
      this.emailSettingsOpen.set(true);
      return;
    }
    if (id === 'quick-replies') {
      this.quickRepliesOpen.set(true);
      return;
    }
    if (id !== 'refresh') return;
    void this.reloadList();
    void this.loadStats();
    const current = this.selectedId();
    if (current !== null) void this.refreshThread(current);
  }

  protected clearFilters(): void {
    this.filter.set('all');
    this.search.set('');
    this.advanced.set({});
  }

  // ─── List ──────────────────────────────────────────────────────────────

  async reloadList(silent = false): Promise<void> {
    const seq = ++this.listSeq;
    if (!silent) {
      this.listLoading.set(true);
      this.listError.set(null);
    }
    // A silent refresh re-reads the pages already loaded (up to the API max)
    // and keeps `page`, so "Cargar más" continues where it was.
    const limit = silent
      ? Math.min(MAX_PAGE_SIZE, this.page() * PAGE_SIZE)
      : PAGE_SIZE;
    try {
      const result = await firstValueFrom(
        this.inbox.list({ ...this.query(), page: 1, limit }),
      );
      if (seq !== this.listSeq) return;
      if (silent) {
        const fresh = new Set(result.data.map((c) => c.id));
        const beyond = this.conversations()
          .slice(limit)
          .filter((c) => !fresh.has(c.id));
        this.conversations.set([...result.data, ...beyond]);
        this.totalPages.set(Math.ceil(result.total / PAGE_SIZE) || 1);
      } else {
        this.conversations.set(result.data);
        this.page.set(1);
        this.totalPages.set(result.totalPages);
      }
      this.listError.set(null);
      if (silent) await this.refreshBeyond(seq, result);
    } catch (error) {
      if (seq !== this.listSeq) return;
      if (!silent) this.listError.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.listSeq) this.listLoading.set(false);
    }
  }

  /**
   * QUI-1545 · A refresh reads one page of MAX_PAGE_SIZE. When the stream named
   * a loaded chat that is not in it (an order does not move the chat up), the
   * other loaded pages are read too and their rows updated in place.
   */
  private async refreshBeyond(
    seq: number,
    first: { data: CrmConversation[]; total: number },
  ): Promise<void> {
    const read = new Set(first.data.map((c) => c.id));
    const loaded = this.conversations();
    if (loaded.some((c) => this.changedChats.has(c.id) && !read.has(c.id))) {
      const pages = Math.ceil(Math.min(loaded.length, first.total) / MAX_PAGE_SIZE);
      const results = await Promise.all(
        Array.from({ length: Math.max(0, pages - 1) }, (_, index) =>
          firstValueFrom(
            this.inbox.list({ ...this.query(), page: index + 2, limit: MAX_PAGE_SIZE }),
          ),
        ),
      );
      if (seq !== this.listSeq) return;
      const rows = new Map(results.flatMap(({ data }) => data.map((c) => [c.id, c] as const)));
      this.conversations.update((list) => list.map((c) => rows.get(c.id) ?? c));
    }
    // A chat named while this refresh was running waits for the next one.
    for (const [id, namedAt] of this.changedChats) {
      if (namedAt < seq) this.changedChats.delete(id);
    }
  }

  protected async loadMore(): Promise<void> {
    if (this.loadingMore()) return;
    const seq = this.listSeq;
    const next = this.page() + 1;
    this.loadingMore.set(true);
    try {
      const result = await firstValueFrom(
        this.inbox.list({ ...this.query(), page: next, limit: PAGE_SIZE }),
      );
      if (seq !== this.listSeq) return;
      const known = new Set(this.conversations().map((c) => c.id));
      this.conversations.update((list) => [
        ...list,
        ...result.data.filter((c) => !known.has(c.id)),
      ]);
      this.page.set(next);
      this.totalPages.set(result.totalPages);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.loadingMore.set(false);
    }
  }

  private async loadStats(): Promise<void> {
    this.statsLoading.set(this.stats() === null);
    try {
      this.stats.set(await firstValueFrom(this.inbox.stats()));
    } catch {
      // Counters are secondary: the list shows its own error.
    } finally {
      this.statsLoading.set(false);
    }
  }

  private query(): CrmConversationsQuery {
    return inboxQuery(this.filter(), this.search(), this.advanced());
  }

  // ─── Thread ────────────────────────────────────────────────────────────

  protected select(id: number): void {
    if (id === this.selectedId() && this.selected()) return;
    void this.openConversation(id);
  }

  protected deselect(): void {
    this.threadSeq++;
    this.selectedId.set(null);
    this.selected.set(null);
    this.messages.set([]);
    this.detailError.set(null);
    this.syncUrl(null);
  }

  async openConversation(id: number): Promise<void> {
    const seq = ++this.threadSeq;
    this.selectedId.set(id);
    this.syncUrl(id);
    // Show the row we already have while the detail loads.
    this.selected.set(this.conversations().find((c) => c.id === id) ?? null);
    this.detailError.set(null);
    this.messages.set([]);
    this.messagesError.set(null);
    this.messagesLoading.set(true);
    this.hasOlder.set(false);
    this.olderCursor = null;
    this.changedMessages.clear();
    try {
      const [conversation, page] = await Promise.all([
        firstValueFrom(this.inbox.get(id)),
        firstValueFrom(this.inbox.messages(id)),
      ]);
      if (seq !== this.threadSeq) return;
      this.selected.set(conversation);
      this.messages.set([...page.data].reverse());
      this.hasOlder.set(page.has_more);
      this.olderCursor = page.next_before_id;
      if (conversation.unread_count > 0) void this.markRead(id, true);
    } catch (error) {
      if (seq !== this.threadSeq) return;
      const message = parseApiError(error).userMessage;
      if (this.selected()) {
        this.messagesError.set(message);
      } else {
        this.detailError.set(message);
      }
    } finally {
      if (seq === this.threadSeq) this.messagesLoading.set(false);
    }
  }

  protected async loadOlder(): Promise<void> {
    const id = this.selectedId();
    if (id === null || this.loadingOlder() || !this.olderCursor) return;
    const seq = this.threadSeq;
    this.loadingOlder.set(true);
    try {
      const page = await firstValueFrom(this.inbox.messages(id, this.olderCursor));
      if (seq !== this.threadSeq) return;
      this.messages.update((list) => mergeMessages(list, page.data));
      this.hasOlder.set(page.has_more);
      this.olderCursor = page.next_before_id;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.loadingOlder.set(false);
    }
  }

  /** Re-read detail and newest messages of the open conversation. */
  private async refreshThread(id: number): Promise<void> {
    const seq = this.threadSeq;
    const changed = [...this.changedMessages];
    this.changedMessages.clear();
    try {
      const [conversation, page] = await Promise.all([
        firstValueFrom(this.inbox.get(id)),
        firstValueFrom(this.inbox.messages(id)),
      ]);
      if (seq !== this.threadSeq || this.selectedId() !== id) return;
      this.selected.set(conversation);
      this.messages.update((list) => mergeMessages(list, page.data));
      void this.refreshOlder(id, changed, page.data);
      if (conversation.unread_count > 0 && document.visibilityState === 'visible') {
        void this.markRead(id, true);
      }
    } catch (error) {
      if (seq !== this.threadSeq) return;
      // Reassigned away or deleted: it is no longer visible to this user.
      if (error instanceof HttpErrorResponse && error.status === 404) {
        this.toast.info('Ya no tienes acceso a esta conversación.');
        this.deselect();
      }
    }
  }

  /** QUI-1517: a message on screen can be edited after leaving the newest page. */
  private async refreshOlder(id: number, changed: number[], newest: CrmMessage[]): Promise<void> {
    const seq = this.threadSeq;
    const read = new Set(newest.map((message) => message.id));
    const last = Math.max(
      ...this.messages()
        .map((message) => message.id)
        .filter((messageId) => changed.includes(messageId) && !read.has(messageId)),
    );
    if (!Number.isFinite(last)) return;
    try {
      const page = await firstValueFrom(this.inbox.messages(id, last + 1));
      if (seq !== this.threadSeq) return;
      const shown = new Set(this.messages().map((message) => message.id));
      // Only what is on screen: the rest comes with «cargar anteriores».
      this.messages.update((list) =>
        mergeMessages(list, page.data.filter((message) => shown.has(message.id))),
      );
    } catch {
      // The thread stays as it was; opening the chat again reads everything.
    }
  }

  protected onSent(message: CrmMessage): void {
    this.messages.update((list) => mergeMessages(list, [message]));
    // Replying reopens a closed conversation on the server.
    const current = this.selected();
    if (current && current.status === 'closed' && message.channel !== 'internal_note') {
      this.selected.set({ ...current, status: 'open', closed_at: null });
    }
    this.scheduleRefresh();
  }

  protected openEmail(messageId: number): void {
    this.emailId.set(messageId);
    this.emailOpen.set(true);
  }

  /** The resend is a new message of the same conversation. */
  protected onResent(result: CrmEmailResendResult): void {
    if (result.conversation_id === this.selectedId()) {
      this.pendingThreadRefresh = true;
    }
    this.scheduleRefresh();
  }

  protected onAction(action: ThreadAction): void {
    const id = this.selectedId();
    if (id === null) return;
    switch (action) {
      case 'assign':
        this.assignOpen.set(true);
        return;
      case 'read':
        void this.markRead(id, false);
        return;
      case 'close':
        void this.runAction('close', () => firstValueFrom(this.inbox.close(id)), 'Conversación cerrada');
        return;
      case 'agent-pause':
        void this.runAgentAction(
          'agent-pause',
          () => firstValueFrom(this.inbox.pauseAgent(id)),
          'IA en pausa en este chat',
        );
        return;
      case 'agent-resume':
        void this.runAgentAction(
          'agent-resume',
          () => firstValueFrom(this.inbox.resumeAgent(id)),
          'IA retomada en este chat',
        );
        return;
      case 'reopen':
        void this.runAction('reopen', () => firstValueFrom(this.inbox.reopen(id)), 'Conversación reabierta');
        return;
    }
  }

  protected async assign(userId: number | null): Promise<void> {
    const id = this.selectedId();
    if (id === null) return;
    const done = await this.runAction(
      'assign',
      () => firstValueFrom(this.inbox.assign(id, userId)),
      userId === null ? 'Conversación sin responsable' : 'Conversación asignada',
    );
    if (done) this.assignOpen.set(false);
  }

  private async runAction(
    action: ThreadAction,
    request: () => Promise<CrmConversation>,
    success: string,
  ): Promise<boolean> {
    this.busy.set(action);
    try {
      const conversation = await request();
      if (this.selectedId() === conversation.id) this.selected.set(conversation);
      this.patchRow(conversation);
      this.toast.success(success);
      this.scheduleRefresh();
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.busy.set(null);
    }
  }

  /** QUI-1215 · Pause or resume the AI of the chat, then refresh its state. */
  private async runAgentAction(
    action: ThreadAction,
    request: () => Promise<CrmAgentStateView>,
    success: string,
  ): Promise<void> {
    this.busy.set(action);
    try {
      const state = await request();
      this.patchAgentState(state);
      this.toast.success(success);
      this.scheduleRefresh();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.busy.set(null);
    }
  }

  private patchAgentState(state: CrmAgentStateView): void {
    const id = state.conversation_id;
    const current = this.selected();
    if (current?.id === id) this.selected.set({ ...current, agent_state: state });
    this.conversations.update((list) =>
      list.map((c) => (c.id === id ? { ...c, agent_state: state } : c)),
    );
  }

  /** An AI action was approved or rejected: re-read the chat and the list. */
  protected onAgentChanged(): void {
    this.pendingThreadRefresh = true;
    this.scheduleRefresh();
  }

  /** QUI-1256 · The chat has a customer now: name and profile link, no reload. */
  protected onCustomerChanged(conversation: CrmConversation): void {
    if (this.selectedId() === conversation.id) this.selected.set(conversation);
    this.patchRow(conversation);
    this.scheduleRefresh();
  }

  private patchPending(id: number, count: number): void {
    const current = this.selected();
    if (current?.id === id) this.selected.set({ ...current, pending_actions: count });
    this.conversations.update((list) =>
      list.map((c) => (c.id === id ? { ...c, pending_actions: count } : c)),
    );
  }

  /** `quiet`: nobody asked for it. `inThread`: asked from the open chat. */
  protected async markRead(id: number, quiet: boolean, inThread = !quiet): Promise<void> {
    if (inThread) this.busy.set('read');
    try {
      await firstValueFrom(this.inbox.markRead(id));
      const current = this.selected();
      if (current?.id === id) this.selected.set({ ...current, unread_count: 0 });
      this.conversations.update((list) =>
        this.filter() === 'unread'
          ? list.filter((c) => c.id !== id)
          : list.map((c) => (c.id === id ? { ...c, unread_count: 0 } : c)),
      );
      // The rows that left «No leídas» make room for the next ones.
      if (this.filter() === 'unread') void this.reloadList(true);
      void this.loadStats();
    } catch (error) {
      if (!quiet) this.toast.error(parseApiError(error).userMessage);
    } finally {
      if (inThread) this.busy.set(null);
    }
  }

  /** QUI-1537 · The scope is told before: the list may hold more than it shows. */
  protected async markAllRead(): Promise<void> {
    if (this.markingAll()) return;
    const query = this.query();
    const filtered = Object.values(query).some((value) => value !== undefined);
    const confirmed = await this.dialog.confirm({
      title: 'Marcar todo como leído',
      message:
        (filtered
          ? 'Se marcarán como leídas las conversaciones de WhatsApp sin leer que cumplen los filtros y la búsqueda actuales, también las que aún no se han cargado en la lista.'
          : 'Se marcarán como leídas todas las conversaciones de WhatsApp sin leer, también las que aún no se han cargado en la lista.') +
        ' Los correos y SMS no cambian. Tus clientes no reciben ningún aviso.',
      confirmText: 'Marcar como leído',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    this.markingAll.set(true);
    try {
      const { updated } = await firstValueFrom(this.inbox.markAllRead(query));
      this.toast.success(
        updated === 0
          ? 'No había conversaciones de WhatsApp sin leer'
          : updated === 1
            ? '1 conversación marcada como leída'
            : `${updated} conversaciones marcadas como leídas`,
      );
      await Promise.all([this.reloadList(), this.loadStats()]);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.markingAll.set(false);
    }
  }

  private patchRow(conversation: CrmConversation): void {
    this.conversations.update((list) =>
      list.map((c) =>
        c.id === conversation.id
          ? {
              ...conversation,
              last_message_preview: c.last_message_preview,
              attending_user: c.attending_user,
              order_mark_expires_at: c.order_mark_expires_at,
            }
          : c,
      ),
    );
  }

  // ─── Real time ─────────────────────────────────────────────────────────

  private onStream(signal: CrmStreamSignal): void {
    if (signal.kind === 'resync') {
      this.pendingThreadRefresh = true;
      // Any loaded chat may have changed while the connection was down.
      for (const { id } of this.conversations()) this.changedChats.set(id, this.listSeq);
    } else {
      const event = signal.event;
      this.changedChats.set(event.conversation_id, this.listSeq);
      if (typeof event.pending_actions === 'number') {
        this.patchPending(event.conversation_id, event.pending_actions);
      }
      if (event.conversation_id === this.selectedId()) {
        this.pendingThreadRefresh = true;
        if (event.message_id) this.changedMessages.add(event.message_id);
      }
    }
    this.scheduleRefresh();
  }

  /** Coalesce bursts of events (status updates arrive in quick succession). */
  private scheduleRefresh(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.reloadList(true);
      void this.loadStats();
      const id = this.selectedId();
      if (this.pendingThreadRefresh && id !== null) void this.refreshThread(id);
      this.pendingThreadRefresh = false;
    }, REFRESH_DEBOUNCE_MS);
  }

  private syncUrl(id: number | null): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { c: id, m: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }
}
