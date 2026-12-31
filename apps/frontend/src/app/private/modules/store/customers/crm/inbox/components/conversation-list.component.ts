import { Component, computed, effect, input, linkedSignal, model, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  BadgeComponent,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  OptionsDropdownComponent,
  ScrollableTabsComponent,
  TooltipComponent,
} from '../../../../../../../shared/components';
import type { ScrollableTab } from '../../../../../../../shared/components';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { AgentStatusChipComponent } from './agent-status-chip.component';
import { adLabel } from '../../shared/crm.utils';
import {
  CrmAdRef,
  CrmChannel,
  CrmConversation,
  InboxAdvancedFilters,
  InboxFilter,
} from '../crm-inbox.interface';
import {
  AI_FILTER_OPTIONS,
  CHANNEL_META,
  CONVERSATION_STATUS_META,
  EMAIL_ORIGIN_OPTIONS,
  EMAIL_STATUS_FILTER_OPTIONS,
  conversationTitle,
  countAdvancedFilters,
  hasEmailFilters,
  initials,
  listTimeLabel,
  personName,
  dateFilterValues,
  toAdvancedFilters,
  withStoreDateFilter,
} from '../crm-inbox.utils';

export type { InboxFilter };

const FILTER_TABS: ScrollableTab[] = [
  { id: 'all', label: 'Todas' },
  { id: 'unread', label: 'No leídas' },
  { id: 'unassigned', label: 'Sin asignar' },
  { id: 'mine', label: 'Mías' },
  { id: 'open', label: 'Abiertas' },
  { id: 'closed', label: 'Cerradas' },
];

/** Origin, delivery and dates only apply to emails (QUI-1198). */
const ADVANCED_FILTERS: FilterConfig[] = [
  {
    key: 'channel',
    label: 'Canal',
    type: 'select',
    placeholder: 'Todos',
    options: (Object.keys(CHANNEL_META) as CrmChannel[]).map((channel) => ({
      label: CHANNEL_META[channel].label,
      value: channel,
    })),
  },
  {
    key: 'ai',
    label: 'Atención de la IA',
    type: 'select',
    placeholder: 'Todos',
    options: AI_FILTER_OPTIONS,
  },
  {
    key: 'origin',
    label: 'Origen del correo',
    type: 'select',
    placeholder: 'Todos',
    options: EMAIL_ORIGIN_OPTIONS,
    helpText: 'Solo correos.',
  },
  {
    key: 'message_status',
    label: 'Estado de entrega',
    type: 'select',
    placeholder: 'Todos',
    options: EMAIL_STATUS_FILTER_OPTIONS,
    helpText: 'Solo correos.',
  },
  {
    key: 'date',
    label: 'Fecha del correo',
    type: 'date-range',
    calendar: true,
    withTime: true,
    emptyWhenUnset: true,
    startKey: 'date_from',
    endKey: 'date_to',
    helpText: 'Solo correos.',
  },
];

/** setTimeout keeps delays up to 2^31-1 ms; the clock is re-checked every hour. */
const MAX_TIMER_MS = 3_600_000;

/** Left pane of the inbox: filters, search and the conversation rows. */
@Component({
  selector: 'app-crm-conversation-list',
  standalone: true,
  imports: [
    FormsModule,
    BadgeComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    ScrollableTabsComponent,
    TooltipComponent,
    AgentStatusChipComponent,
  ],
  template: `
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex flex-col gap-3 border-b border-[var(--color-border)] p-3">
        <div class="flex items-center gap-2">
          <app-inputsearch
            class="min-w-0 flex-1"
            placeholder="Buscar por nombre, teléfono, correo o asunto"
            ariaLabel="Buscar conversaciones"
            [debounceTime]="350"
            [ngModel]="searchText()"
            (searchChange)="search.emit($event)"
          ></app-inputsearch>
          <app-options-dropdown
            title="Filtrar conversaciones"
            triggerLabel="Filtros"
            triggerIcon="filter"
            [adaptive]="true"
            [filters]="advancedFilters()"
            [filterValues]="filterValues()"
            [panelFit]="true"
            (filterChange)="advancedChange.emit(toFilters($event))"
            (clearAllFilters)="advancedChange.emit({})"
          ></app-options-dropdown>
        </div>
        @if (activeAdvanced() > 0) {
          <div class="flex flex-wrap items-center gap-2 text-xs text-[var(--color-text-secondary)]">
            <span>
              {{ activeAdvanced() === 1 ? '1 filtro activo' : activeAdvanced() + ' filtros activos' }}
              @if (emailOnly()) {
                · solo correos
              }
            </span>
            <button
              type="button"
              class="inline-flex h-8 items-center gap-1 rounded-full border border-[var(--color-border)] px-3 font-semibold text-primary hover:bg-primary/5"
              (click)="advancedChange.emit({})"
            >
              <app-icon name="x" [size]="12"></app-icon>
              Limpiar
            </button>
          </div>
        }
        <app-scrollable-tabs
          [tabs]="tabs()"
          [activeTab]="filter()"
          size="sm"
          ariaLabel="Filtrar conversaciones"
          (tabChange)="filter.set($any($event))"
        ></app-scrollable-tabs>
        @if (canMarkAll()) {
          <button
            type="button"
            class="inline-flex h-8 items-center gap-1 self-end rounded-full px-3 text-xs font-semibold text-primary hover:bg-primary/5 disabled:opacity-60"
            data-testid="mark-all-read"
            [disabled]="markingAll()"
            (click)="markAllRead.emit()"
          >
            <app-icon
              [name]="markingAll() ? 'loader-2' : 'check-check'"
              [spin]="markingAll()"
              [size]="14"
            ></app-icon>
            Marcar todo como leído
          </button>
        }
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto" role="list">
        @if (error()) {
          <div class="p-4">
            <app-empty-state
              size="sm"
              icon="triangle-alert"
              iconColor="error"
              title="No pudimos cargar las conversaciones"
              [description]="error() ?? ''"
              [showActionButton]="false"
              [showRefreshButton]="true"
              (refreshClick)="retry.emit()"
            ></app-empty-state>
          </div>
        } @else if (loading() && conversations().length === 0) {
          @for (row of skeletonRows; track row) {
            <div class="flex animate-pulse gap-3 p-3">
              <div class="h-10 w-10 rounded-full bg-[var(--color-surface-muted)]"></div>
              <div class="flex-1 space-y-2 py-1">
                <div class="h-3 w-2/3 rounded-full bg-[var(--color-surface-muted)]"></div>
                <div class="h-3 w-1/2 rounded-full bg-[var(--color-surface-muted)]"></div>
              </div>
            </div>
          }
        } @else if (conversations().length === 0) {
          <div class="p-4">
            <app-empty-state
              size="sm"
              icon="inbox"
              [title]="emptyTitle()"
              [description]="emptyDescription()"
              [showActionButton]="false"
              [showClearFilters]="hasFilters()"
              (clearFiltersClick)="clearFilters.emit()"
            ></app-empty-state>
          </div>
        } @else {
          @for (conversation of conversations(); track conversation.id) {
            <div role="listitem" class="relative">
              <button
                type="button"
                class="flex w-full items-start gap-3 border-b border-[var(--color-border)] px-3 py-3 text-left transition-colors hover:bg-primary/5 focus-visible:bg-primary/10 focus-visible:outline-none"
                [class.bg-primary/10]="conversation.id === selectedId()"
                [attr.aria-current]="conversation.id === selectedId() ? 'true' : null"
                (click)="selected.emit(conversation.id)"
              >
                <div
                  class="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary"
                  aria-hidden="true"
                >
                  {{ avatar(conversation) }}
                  <span
                    class="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full border border-[var(--color-border)] bg-surface text-[var(--color-text-secondary)]"
                  >
                    <app-icon [name]="channelIcon(conversation)" [size]="12"></app-icon>
                  </span>
                </div>
                <div class="min-w-0 flex-1">
                  <div class="flex items-baseline justify-between gap-2">
                    <p
                      class="truncate text-sm text-[var(--color-text-primary)]"
                      [class.font-bold]="conversation.unread_count > 0"
                      [class.font-semibold]="conversation.unread_count === 0"
                    >
                      {{ title(conversation) }}
                    </p>
                    <span class="shrink-0 text-xs text-[var(--color-text-secondary)]">
                      {{ time(conversation) }}
                    </span>
                  </div>
                  <div class="mt-1 flex items-center justify-between gap-2">
                    <p class="truncate text-xs text-[var(--color-text-secondary)]">
                      @if (conversation.last_message_preview?.direction === 'outbound') {
                        <span class="font-semibold">Tú: </span>
                      }
                      {{ conversation.last_message_preview?.text || 'Sin mensajes' }}
                    </p>
                    @if (conversation.unread_count > 0) {
                      <span
                        class="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-xs font-bold text-on-primary"
                        [attr.aria-label]="conversation.unread_count + ' sin leer'"
                      >
                        {{ conversation.unread_count }}
                      </span>
                    }
                  </div>
                  <div
                    class="mt-2 flex flex-wrap items-center gap-2"
                    [class.pr-9]="conversation.unread_count > 0 !== hasOrder(conversation)"
                    [class.pr-16]="conversation.unread_count > 0 && hasOrder(conversation)"
                  >
                    @if (conversation.status === 'closed') {
                      <app-badge variant="neutral" size="xsm">
                        {{ statusLabel(conversation) }}
                      </app-badge>
                    }
                    <span class="truncate text-xs text-[var(--color-text-secondary)]">
                      {{ assigneeLabel(conversation) }}
                    </span>
                    @if (attendingLabel(conversation); as attending) {
                      <span
                        class="min-w-0 max-w-full truncate text-xs text-[var(--color-text-secondary)]"
                        data-testid="row-attending"
                      >
                        {{ attending }}
                      </span>
                    }
                    @if (conversation.agent_state) {
                      <app-crm-agent-status-chip [state]="conversation.agent_state"></app-crm-agent-status-chip>
                    }
                    @if ((conversation.pending_actions ?? 0) > 0) {
                      <app-badge variant="warning" size="xsm" data-testid="pending-badge">
                        <span class="inline-flex items-center gap-1">
                          <span
                            class="inline-flex animate-pulse motion-reduce:animate-none"
                            data-testid="pending-badge-pulse"
                            aria-hidden="true"
                          >
                            <app-icon name="bell" [size]="12"></app-icon>
                          </span>
                          Pide permiso ({{ conversation.pending_actions }})
                        </span>
                      </app-badge>
                    }
                    @if (conversation.ad; as ad) {
                      <span
                        class="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary-on-tint"
                      >
                        <app-icon name="megaphone" [size]="11"></app-icon>
                        <span class="truncate">Llegó por el anuncio {{ adName(ad) }}</span>
                      </span>
                    }
                  </div>
                </div>
              </button>
              @if (hasOrder(conversation)) {
                <!-- Outside the row button: a tap shows the text, it does not open the chat. -->
                <div
                  class="absolute bottom-0"
                  [class.right-1]="conversation.unread_count === 0"
                  [class.right-10]="conversation.unread_count > 0"
                >
                  <app-tooltip content="Orden creada" size="sm" color="default" [openOnTap]="true">
                    <button
                      type="button"
                      class="flex h-9 w-9 items-center justify-center rounded-full text-[var(--vx-success-text)] hover:bg-primary/10 focus-visible:bg-primary/10"
                      [attr.aria-label]="'Orden creada: ' + title(conversation)"
                      data-testid="row-order-created"
                    >
                      <app-icon name="shopping-bag" [size]="16"></app-icon>
                    </button>
                  </app-tooltip>
                </div>
              }
              @if (conversation.unread_count > 0) {
                <button
                  type="button"
                  class="absolute bottom-0 right-1 flex h-9 w-9 items-center justify-center rounded-full text-primary hover:bg-primary/10 focus-visible:bg-primary/10"
                  title="Marcar como leído"
                  [attr.aria-label]="'Marcar como leído: ' + title(conversation)"
                  data-testid="row-mark-read"
                  (click)="markRead.emit(conversation.id)"
                >
                  <app-icon name="check-check" [size]="16"></app-icon>
                </button>
              }
            </div>
          }
          @if (hasMore()) {
            <div class="p-3">
              <button
                type="button"
                class="h-10 w-full rounded-xl border border-[var(--color-border)] text-sm font-semibold text-primary hover:bg-primary/5 disabled:opacity-60"
                [disabled]="loadingMore()"
                (click)="loadMore.emit()"
              >
                {{ loadingMore() ? 'Cargando…' : 'Cargar más' }}
              </button>
            </div>
          }
        }
      </div>
    </div>
  `,
})
export class ConversationListComponent {
  readonly conversations = input.required<CrmConversation[]>();
  readonly selectedId = input<number | null>(null);
  readonly loading = input(false);
  readonly loadingMore = input(false);
  readonly hasMore = input(false);
  readonly error = input<string | null>(null);
  readonly searchText = input('');
  /** Users without `crm_inbox:assign` only see their own: hide "Sin asignar". */
  readonly canSeeAll = input(true);
  readonly filter = model<InboxFilter>('all');
  /** Channel, origin, delivery and date filters (QUI-1198). */
  readonly advanced = input<InboxAdvancedFilters>({});
  /** Store timezone: «Hoy» and «Este mes» of the date filter are store days (r9 H11). */
  readonly timezone = input<string | null>(null);
  /** Unread chats of the whole inbox: some may be in pages not loaded yet. */
  readonly unreadTotal = input(0);
  readonly markingAll = input(false);
  readonly advancedChange = output<InboxAdvancedFilters>();

  readonly selected = output<number>();
  readonly search = output<string>();
  readonly loadMore = output<void>();
  readonly retry = output<void>();
  readonly clearFilters = output<void>();
  readonly markRead = output<number>();
  readonly markAllRead = output<void>();

  protected readonly skeletonRows = [1, 2, 3, 4, 5];
  /**
   * r8 H7: with another channel chosen, the email filters stay visible but
   * disabled and say why, instead of switching the channel to email.
   */
  protected readonly advancedFilters = computed<FilterConfig[]>(() => {
    const channel = this.advanced().channel;
    const configs = withStoreDateFilter(ADVANCED_FILTERS, this.timezone());
    if (!channel) return configs;
    // r4 H11: the AI of the flows answers WhatsApp, never emails.
    if (channel === 'email') {
      return configs.map((config) =>
        config.key === 'ai'
          ? { ...config, disabled: true, helpText: 'La IA de los flujos no atiende correos.' }
          : config,
      );
    }
    return configs.map((config) =>
      config.key === 'channel'
        ? config
        : config.key === 'ai'
          ? config
          : { ...config, disabled: true, helpText: 'Solo correos: elige el canal Correo para usarlo.' },
    );
  });
  protected readonly toFilters = toAdvancedFilters;

  protected readonly filterValues = computed<FilterValues>(() => {
    const a = this.advanced();
    return {
      channel: a.channel ?? null,
      ai: a.ai ?? null,
      origin: a.origin ?? null,
      message_status: a.message_status ?? null,
      ...dateFilterValues(a),
    };
  });
  protected readonly activeAdvanced = computed(() =>
    countAdvancedFilters(this.advanced()),
  );
  protected readonly emailOnly = computed(() => hasEmailFilters(this.advanced()));

  /** QUI-1537 · Only for WhatsApp chats, and only with something to mark. */
  protected readonly canMarkAll = computed(() => {
    const channel = this.advanced().channel;
    if ((channel && channel !== 'whatsapp') || this.emailOnly()) return false;
    return (
      this.conversations().some((c) => c.channel === 'whatsapp' && c.unread_count > 0) ||
      (this.hasMore() && this.unreadTotal() > 0)
    );
  });

  protected readonly tabs = computed(() =>
    this.canSeeAll()
      ? FILTER_TABS
      : FILTER_TABS.filter((tab) => tab.id !== 'unassigned'),
  );

  protected readonly hasFilters = computed(
    () =>
      this.filter() !== 'all' ||
      this.searchText().trim() !== '' ||
      this.activeAdvanced() > 0,
  );

  /** «No leídas» alone and empty is good news, not a search without results. */
  private readonly onlyUnread = computed(
    () =>
      this.filter() === 'unread' &&
      this.searchText().trim() === '' &&
      this.activeAdvanced() === 0,
  );

  protected readonly emptyTitle = computed(() =>
    this.onlyUnread()
      ? 'No tienes conversaciones sin leer'
      : this.hasFilters()
        ? 'Sin resultados'
        : 'Aún no hay conversaciones',
  );

  protected readonly emptyDescription = computed(() =>
    this.onlyUnread()
      ? 'Las conversaciones con mensajes nuevos aparecerán aquí.'
      : this.hasFilters()
        ? 'Ninguna conversación coincide con los filtros o la búsqueda.'
        : this.canSeeAll()
          ? 'Cuando un cliente te escriba por WhatsApp, SMS o correo, la conversación aparecerá aquí.'
          : 'Aquí verás las conversaciones que te asignen.',
  );

  /** QUI-1545 · Clock of «Orden creada»: re-read with the list and when a window closes. */
  private readonly now = linkedSignal({
    source: this.conversations,
    computation: () => Date.now(),
  });

  constructor() {
    effect((onCleanup) => {
      const now = this.now();
      const closings = this.conversations()
        .filter((c) => this.hasOrder(c))
        .map((c) => Date.parse(c.window_expires_at!));
      if (closings.length === 0) return;
      const wait = Math.min(Math.min(...closings) - now, MAX_TIMER_MS);
      const timer = setTimeout(() => this.now.set(Date.now()), wait);
      onCleanup(() => clearTimeout(timer));
    });
  }

  /** The order mark lasts what the 24 h window lasts, also without news from the server. */
  protected hasOrder(conversation: CrmConversation): boolean {
    return (
      !!conversation.order_in_window &&
      !!conversation.window_expires_at &&
      Date.parse(conversation.window_expires_at) > this.now()
    );
  }

  protected attendingLabel(conversation: CrmConversation): string {
    const name = personName(conversation.attending_user);
    return name ? `Atendiendo: ${name}` : '';
  }

  protected adName(ad: CrmAdRef): string {
    return adLabel(ad);
  }

  protected title(conversation: CrmConversation): string {
    return conversationTitle(conversation);
  }

  protected avatar(conversation: CrmConversation): string {
    return initials(conversationTitle(conversation));
  }

  protected channelIcon(conversation: CrmConversation): string {
    return CHANNEL_META[conversation.channel]?.icon ?? 'message-circle';
  }

  protected time(conversation: CrmConversation): string {
    return listTimeLabel(conversation.last_message_at ?? conversation.created_at);
  }

  protected statusLabel(conversation: CrmConversation): string {
    return CONVERSATION_STATUS_META[conversation.status]?.label ?? conversation.status;
  }

  protected assigneeLabel(conversation: CrmConversation): string {
    const name = personName(conversation.assigned_user);
    return name ? `Responsable: ${name}` : 'Sin asignar';
  }
}
