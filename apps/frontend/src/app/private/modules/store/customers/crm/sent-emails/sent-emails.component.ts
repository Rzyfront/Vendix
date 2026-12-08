import {
  Component,
  TemplateRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom, map } from 'rxjs';
import {
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  OptionsDropdownComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  StickyHeaderComponent,
  ToastService,
} from '../../../../../../shared/components';
import type {
  ItemListCardConfig,
  StickyHeaderActionButton,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  parseApiError,
  parseApiErrorAsync,
} from '../../../../../../core/utils/parse-api-error';
import { downloadBlob } from '../../../../../../shared/utils/download-blob.util';
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { CrmEmailsService } from '../inbox/crm-emails.service';
import { CustomersService } from '../../services/customers.service';
import {
  CrmEmailListItem,
  CrmEmailStats,
  SentEmailsFilters,
} from '../inbox/crm-inbox.interface';
import {
  EMAIL_ORIGIN_OPTIONS,
  EMAIL_STATUS_BADGE_COLOR,
  EMAIL_STATUS_FILTER_OPTIONS,
  INBOX_ROUTE,
  INBOX_TABS,
  countSentEmailFilters,
  emailOriginLabel,
  emailRecipientLabel,
  emailStatusMeta,
  emailSubjectLabel,
  emailTemplateLabel,
  parseCustomerParam,
  personName,
  sentEmailsQuery,
  toSentEmailFilters,
} from '../inbox/crm-inbox.utils';
import { EmailDetailModalComponent } from '../inbox/components/email-detail-modal.component';
import { CrmInboxFiltersState } from '../inbox/crm-inbox-filters.state';

const PAGE_SIZE = 25;
/** Rows one export may hold (`MAX_EXPORT_ROWS` of the API, r6 H13). */
export const SENT_EMAILS_EXPORT_MAX = 10_000;

const FILTERS: FilterConfig[] = [
  {
    key: 'origin',
    label: 'Origen',
    type: 'select',
    placeholder: 'Todos',
    options: EMAIL_ORIGIN_OPTIONS,
  },
  {
    key: 'status',
    label: 'Estado de entrega',
    type: 'select',
    placeholder: 'Todos',
    options: EMAIL_STATUS_FILTER_OPTIONS,
  },
  {
    key: 'date',
    label: 'Fecha de envío',
    type: 'date-range',
    startKey: 'date_from',
    endKey: 'date_to',
  },
];

/**
 * Clientes → Bandeja → «Correos enviados» (QUI-1198, plan S11): every email
 * the store sent to its customers, flat and newest first, to audit automatic
 * and bulk sends. Same layout as Reseñas (standard module).
 */
@Component({
  selector: 'app-crm-sent-emails',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    PaginationComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    StickyHeaderComponent,
    EmailDetailModalComponent,
  ],
  styles: [
    `
      :host {
        display: block;
        width: 100%;
      }
    `,
  ],
  template: `
    <app-sticky-header
      title="Bandeja"
      subtitle="Correos que tu tienda envió a sus clientes."
      icon="inbox"
      [tabs]="tabs"
      activeTab="emails"
      tabsAriaLabel="Vista de la Bandeja"
      [actions]="headerActions()"
      (tabChanged)="onTab($event)"
      (actionClicked)="onHeaderAction($event)"
    ></app-sticky-header>

    <div
      class="stats-container sticky top-header-tabs z-20 bg-background md:static md:bg-transparent"
    >
      <app-stats
        title="Enviados"
        [value]="statValue('sent')"
        [smallText]="statsError() ? statsErrorText : 'Aceptados para entrega'"
        iconName="send"
        [loading]="statsLoading()"
      ></app-stats>
      <app-stats
        title="Entregados"
        [value]="statValue('delivered')"
        [smallText]="statsError() ? statsErrorText : 'Llegaron al buzón'"
        iconName="mail-check"
        iconBgColor="bg-success/10"
        iconColor="text-success"
        [loading]="statsLoading()"
      ></app-stats>
      <app-stats
        title="Fallidos o rebotados"
        [value]="statValue('failed_or_bounced')"
        [smallText]="statsError() ? statsErrorText : 'Toca para verlos'"
        iconName="alert-triangle"
        iconBgColor="bg-error/10"
        iconColor="text-error"
        [loading]="statsLoading()"
        [clickable]="true"
        role="button"
        tabindex="0"
        aria-label="Ver los correos fallidos o rebotados"
        (click)="setStatus('failed_or_bounced')"
        (keydown.enter)="setStatus('failed_or_bounced')"
        (keydown.space)="$event.preventDefault(); setStatus('failed_or_bounced')"
      ></app-stats>
      <app-stats
        title="Abiertos"
        [value]="statValue('opened')"
        [smallText]="statsError() ? statsErrorText : openedHint()"
        iconName="eye"
        [loading]="statsLoading()"
        [clickable]="true"
        role="button"
        tabindex="0"
        aria-label="Ver los correos abiertos de campañas"
        (click)="setStatus('read')"
        (keydown.enter)="setStatus('read')"
        (keydown.space)="$event.preventDefault(); setStatus('read')"
      ></app-stats>
    </div>
    @if (statsError()) {
      <div
        class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-error/25 px-4 py-2 text-sm text-error"
        role="alert"
      >
        <span>No pudimos cargar los conteos; la lista de abajo sí está al día.</span>
        <app-button variant="outline" size="sm" (clicked)="retryStats()">
          <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
          Reintentar
        </app-button>
      </div>
    }

    <app-card [responsive]="true" [padding]="false">
      <div
        class="sticky top-header-tabs-search z-10 bg-background px-2 py-1.5 -mt-1
               md:mt-0 md:static md:bg-transparent md:px-6 md:py-4 md:border-b md:border-border"
      >
        <div
          class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4"
        >
          <h2
            class="text-sm font-bold tracking-wide text-text-secondary
                   md:text-lg md:font-semibold md:text-text-primary"
          >
            Correos enviados ({{ total() }})
          </h2>
          <div class="flex w-full items-center gap-2 md:w-auto">
            <app-inputsearch
              class="flex-1 rounded-xl shadow-2xs md:w-72 md:shadow-none"
              placeholder="Buscar por asunto o destinatario"
              ariaLabel="Buscar correos enviados"
              [debounceTime]="350"
              [ngModel]="search()"
              (searchChange)="search.set($event)"
            ></app-inputsearch>
            <app-options-dropdown
              class="rounded-xl shadow-2xs md:shadow-none"
              title="Filtrar correos"
              triggerLabel="Filtros"
              triggerIcon="filter"
              [filters]="filterConfigs"
              [filterValues]="filterValues()"
              [panelFit]="true"
              (filterChange)="filters.set(toFilters($event))"
              (clearAllFilters)="filters.set({})"
            ></app-options-dropdown>
          </div>
        </div>

        @if (activeFilters() > 0 || customerId() !== null) {
          <div
            class="mt-2 flex flex-wrap items-center gap-2 text-xs text-text-secondary"
          >
            @if (customerId() !== null) {
              <span
                class="inline-flex h-8 items-center gap-1 rounded-full border border-border px-3"
              >
                <app-icon name="user" [size]="14"></app-icon>
                {{ customerLabel() }}
                <button
                  type="button"
                  class="ml-1 inline-flex h-6 w-6 items-center justify-center rounded-full hover:bg-border"
                  aria-label="Ver los correos de todos los clientes"
                  (click)="clearCustomer()"
                >
                  <app-icon name="x" [size]="14"></app-icon>
                </button>
              </span>
            }
            @if (activeFilters() > 0) {
              <span>
                {{
                  activeFilters() === 1
                    ? '1 filtro activo'
                    : activeFilters() + ' filtros activos'
                }}
              </span>
              <button
                type="button"
                class="inline-flex h-8 items-center gap-1 rounded-full border border-border px-3 font-semibold text-primary hover:bg-primary/5"
                (click)="filters.set({})"
              >
                <app-icon name="x" [size]="14"></app-icon>
                Limpiar
              </button>
            }
          </div>
        }
      </div>

      <div class="px-2 pb-2 pt-3 md:p-4">
        @if (error(); as message) {
          <div class="mx-auto max-w-md py-6">
            <app-empty-state
              icon="triangle-alert"
              iconColor="error"
              title="No pudimos cargar los correos"
              [description]="message"
              [showActionButton]="false"
              [showRefreshButton]="true"
              (refreshClick)="reload()"
            ></app-empty-state>
          </div>
        } @else {
          <app-responsive-data-view
            [data]="emails()"
            [columns]="columns()"
            [cardConfig]="cardConfig"
            [actions]="actions"
            [loading]="loading()"
            rowLabelKey="subject"
            emptyIcon="mail"
            [emptyTitle]="emptyTitle()"
            [emptyDescription]="emptyDescription()"
            [showEmptyClearFilters]="hasFilters()"
            (emptyClearFiltersClick)="clearAll()"
            (rowClick)="openEmail($event)"
          ></app-responsive-data-view>
          @if (totalPages() > 1) {
            <app-pagination
              [currentPage]="page()"
              [totalPages]="totalPages()"
              [total]="total()"
              [limit]="pageSize"
              (pageChange)="onPage($event)"
            ></app-pagination>
          }
        }
      </div>
    </app-card>

    <app-crm-email-detail-modal
      [(isOpen)]="detailOpen"
      [messageId]="detailId()"
      [canResend]="canResend()"
      [showConversationLink]="true"
      (resent)="refresh()"
      (openConversation)="goToConversation($event)"
    ></app-crm-email-detail-modal>

    <ng-template #originCell let-item>
      <div class="flex min-w-0 flex-col gap-0.5" data-testid="sent-email-origin">
        <div class="flex flex-wrap items-center gap-1">
          @if (item.is_automatic) {
            <span
              class="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-xs font-semibold text-text-secondary"
              data-testid="sent-email-automatic"
            >
              <app-icon name="bot" [size]="12"></app-icon>
              Automático
            </span>
          }
          <span class="truncate">{{ originText(item) }}</span>
        </div>
        @if (templateText(item); as template) {
          <span
            class="truncate text-xs text-text-secondary"
            data-testid="sent-email-template"
          >
            {{ template }}
          </span>
        }
      </div>
    </ng-template>
  `,
})
export class SentEmailsComponent {
  private readonly emailsApi = inject(CrmEmailsService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly customers = inject(CustomersService);

  protected readonly tabs = INBOX_TABS;
  protected readonly filterConfigs = FILTERS;
  protected readonly toFilters = toSentEmailFilters;
  protected readonly pageSize = PAGE_SIZE;

  private readonly filtersState = inject(CrmInboxFiltersState);
  /** Kept across the Bandeja tabs, per store and user (r5 H20, r6 H8, H13). */
  protected readonly search = this.filtersState.sentEmailsSearch;
  protected readonly filters = this.filtersState.sentEmails;
  /** Customer profile → «Ver todos»: `?customer=<id>`. */
  protected readonly customerId = toSignal(
    this.route.queryParamMap.pipe(
      map((params) => parseCustomerParam(params.get('customer'))),
    ),
    { initialValue: parseCustomerParam(this.route.snapshot.queryParamMap.get('customer')) },
  );

  protected readonly emails = signal<CrmEmailListItem[]>([]);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly totalPages = signal(1);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly stats = signal<CrmEmailStats | null>(null);
  protected readonly statsLoading = signal(false);
  /** The counters failed: the cards show «—», never a 0 that reads as «none» (r4 H7). */
  protected readonly statsError = signal(false);
  protected readonly statsErrorText = 'No se pudo cargar';
  /** Name of the `?customer=` filter when the list has no row to read it from (r4 H9). */
  private readonly customerName = signal('');
  protected readonly exporting = signal(false);
  protected readonly detailOpen = signal(false);
  protected readonly detailId = signal<number | null>(null);

  /** Ignore responses of superseded requests. */
  private listSeq = 0;
  private statsSeq = 0;
  private customerSeq = 0;

  protected readonly canResend = computed(
    () =>
      this.auth.hasPermission('store:crm_inbox:manage') || this.auth.isOwner(),
  );
  /**
   * r6 H1: «Abierto» is only measured for campaigns (their pixel); SES open
   * tracking stays off because it would rewrite the HTML the customer gets
   * (plan D7, D113). With another origin selected the card says so.
   */
  protected readonly openedHint = computed(() => {
    const origin = this.filters().origin;
    if (origin && origin !== 'campaign') return 'No se mide en este origen';
    return 'Solo campañas · toca para verlos';
  });
  protected readonly activeFilters = computed(() =>
    countSentEmailFilters(this.filters()),
  );
  protected readonly hasFilters = computed(
    () =>
      this.activeFilters() > 0 ||
      this.search().trim() !== '' ||
      this.customerId() !== null,
  );
  protected readonly filterValues = computed<FilterValues>(() => {
    const f = this.filters();
    return {
      origin: f.origin ?? null,
      status: f.status ?? null,
      date_from: f.date_from ?? null,
      date_to: f.date_to ?? null,
    };
  });
  private readonly query = computed(() =>
    sentEmailsQuery(this.filters(), this.search(), this.customerId()),
  );

  protected readonly customerLabel = computed(() => {
    const customer = this.emails()[0]?.customer;
    const name = (customer ? personName(customer) : '') || this.customerName();
    return name ? `Cliente: ${name}` : 'Un cliente';
  });
  protected readonly emptyTitle = computed(() =>
    this.hasFilters() ? 'Sin resultados' : 'Aún no hay correos enviados',
  );
  protected readonly emptyDescription = computed(() =>
    this.hasFilters()
      ? 'Ningún correo coincide con los filtros o la búsqueda.'
      : 'Cuando tu tienda envíe un correo a un cliente (confirmaciones, facturas, campañas o mensajes), aparecerá aquí.',
  );

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'export',
      label: 'Exportar a Excel',
      variant: 'outline',
      icon: 'file-spreadsheet',
      loading: this.exporting(),
      disabled: this.total() === 0 || this.total() > SENT_EMAILS_EXPORT_MAX || this.loading(),
      title:
        this.total() === 0
          ? 'No hay correos para exportar'
          : this.total() > SENT_EMAILS_EXPORT_MAX
            ? 'Hay más de 10.000 correos: acota las fechas o los filtros para exportar'
            : undefined,
    },
    {
      id: 'refresh',
      label: 'Actualizar',
      variant: 'outline',
      icon: 'refresh-cw',
      loading: this.loading(),
    },
  ]);

  /** Origin cell: «Automático» badge, origin and template (r5 H10). */
  private readonly originCell = viewChild<TemplateRef<unknown>>('originCell');

  protected readonly columns = computed<TableColumn[]>(() => [
    {
      key: 'to_address',
      label: 'Destinatario',
      transform: (_value: string, item?: CrmEmailListItem) =>
        item ? emailRecipientLabel(item) : '',
    },
    {
      key: 'subject',
      label: 'Asunto',
      transform: (value: string | null) => emailSubjectLabel(value),
    },
    {
      key: 'origin',
      label: 'Origen',
      priority: 2,
      template: this.originCell(),
      transform: (_value: string | null, item?: CrmEmailListItem) =>
        item ? this.originText(item) : '',
    },
    {
      key: 'status',
      label: 'Estado',
      badge: true,
      badgeConfig: { type: 'custom', colorMap: EMAIL_STATUS_BADGE_COLOR },
      transform: (value: CrmEmailListItem['status']) => emailStatusMeta(value).label,
    },
    {
      key: 'created_at',
      label: 'Fecha',
      priority: 1,
      transform: (_value: string, item?: CrmEmailListItem) =>
        item ? this.dateTime(item) : '',
    },
  ]);

  protected readonly cardConfig: ItemListCardConfig = {
    titleKey: 'subject',
    titleTransform: (item: CrmEmailListItem) => emailSubjectLabel(item.subject),
    subtitleKey: 'to_address',
    subtitleTransform: (item: CrmEmailListItem) => emailRecipientLabel(item),
    noteTransform: (item: CrmEmailListItem) => item.status_reason,
    avatarFallbackIcon: 'mail',
    badgeKey: 'status',
    badgeConfig: { type: 'custom', size: 'sm', colorMap: EMAIL_STATUS_BADGE_COLOR },
    badgeTransform: (value: CrmEmailListItem['status']) => emailStatusMeta(value).label,
    detailKeys: [
      {
        key: 'origin',
        label: 'Origen',
        transform: (_value: string | null, item?: CrmEmailListItem) =>
          item
            ? item.is_automatic
              ? `Automático · ${this.originText(item)}`
              : this.originText(item)
            : '',
        infoIconTransform: (_value: string | null, item?: CrmEmailListItem) =>
          item?.is_automatic ? 'bot' : undefined,
      },
      {
        key: 'template_key',
        label: 'Plantilla',
        transform: (_value: string | null, item?: CrmEmailListItem) =>
          (item && this.templateText(item)) || 'Sin plantilla',
      },
    ],
    footerKey: 'created_at',
    footerLabel: 'Fecha',
    footerTransform: (_value: string, item?: CrmEmailListItem) =>
      item ? this.dateTime(item) : '',
  };

  protected readonly actions: TableAction[] = [
    {
      label: 'Ver correo',
      icon: 'eye',
      variant: 'ghost',
      action: (item: CrmEmailListItem) => this.openEmail(item),
    },
    {
      label: 'Ver conversación',
      icon: 'message-circle',
      variant: 'ghost',
      action: (item: CrmEmailListItem) => this.goToConversation(item.conversation_id),
    },
  ];

  constructor() {
    // Filters, search and the customer restart from the first page.
    effect(() => {
      this.query();
      untracked(() => {
        this.page.set(1);
        void this.loadList();
        void this.loadStats();
      });
    });
    effect(() => {
      const id = this.customerId();
      untracked(() => void this.loadCustomerName(id));
    });
  }

  protected statValue(key: keyof CrmEmailStats): number | string {
    const stats = this.stats();
    if (stats) return stats[key];
    return this.statsError() ? '—' : 0;
  }

  protected retryStats(): void {
    void this.loadStats();
  }

  protected onTab(id: string): void {
    if (id === 'conversations') void this.router.navigateByUrl(INBOX_ROUTE);
  }

  protected onHeaderAction(id: string): void {
    if (id === 'export') void this.exportExcel();
    if (id === 'refresh') this.refresh();
  }

  protected setStatus(status: SentEmailsFilters['status']): void {
    this.filters.update((current) => ({ ...current, status }));
  }

  protected clearCustomer(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { customer: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  protected clearAll(): void {
    this.filters.set({});
    this.search.set('');
    if (this.customerId() !== null) this.clearCustomer();
  }

  protected onPage(page: number): void {
    this.page.set(page);
    void this.loadList();
  }

  protected reload(): void {
    void this.loadList();
  }

  protected refresh(): void {
    void this.loadList();
    void this.loadStats();
  }

  protected openEmail(item: CrmEmailListItem): void {
    this.detailId.set(item.id);
    this.detailOpen.set(true);
  }

  protected goToConversation(conversationId: number): void {
    this.detailOpen.set(false);
    void this.router.navigate([INBOX_ROUTE], { queryParams: { c: conversationId } });
  }

  protected originText(item: CrmEmailListItem): string {
    return emailOriginLabel(item.origin, item.origin_name) || 'Sin origen';
  }

  protected templateText(item: CrmEmailListItem): string {
    return emailTemplateLabel(item.template_key, item.notice_label ?? null);
  }

  private dateTime(item: CrmEmailListItem): string {
    return formatStoreDateTime(item.sent_at ?? item.created_at, this.settings.timezone());
  }

  private async loadList(): Promise<void> {
    const seq = ++this.listSeq;
    this.loading.set(true);
    this.error.set(null);
    try {
      const result = await firstValueFrom(
        this.emailsApi.list({ ...this.query(), page: this.page(), limit: PAGE_SIZE }),
      );
      if (seq !== this.listSeq) return;
      this.emails.set(result.data);
      this.total.set(result.total);
      this.totalPages.set(Math.max(result.totalPages, 1));
    } catch (error) {
      if (seq !== this.listSeq) return;
      this.emails.set([]);
      this.error.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.listSeq) this.loading.set(false);
    }
  }

  private async loadStats(): Promise<void> {
    const seq = ++this.statsSeq;
    this.statsLoading.set(true);
    try {
      const stats = await firstValueFrom(this.emailsApi.stats(this.query()));
      if (seq !== this.statsSeq) return;
      this.stats.set(stats);
      this.statsError.set(!stats);
    } catch {
      // Counters are secondary: the list shows its own error.
      if (seq !== this.statsSeq) return;
      this.stats.set(null);
      this.statsError.set(true);
    } finally {
      if (seq === this.statsSeq) this.statsLoading.set(false);
    }
  }

  /** Best effort: without the name (or without access to customers) the chip says «Un cliente». */
  private async loadCustomerName(id: number | null): Promise<void> {
    const seq = ++this.customerSeq;
    this.customerName.set('');
    if (id === null) return;
    try {
      const customer = await firstValueFrom(this.customers.getCustomer(id));
      if (seq === this.customerSeq) this.customerName.set(personName(customer));
    } catch {
      // Keep the generic label.
    }
  }

  private async exportExcel(): Promise<void> {
    if (this.exporting()) return;
    this.exporting.set(true);
    try {
      const { blob, filename } = await firstValueFrom(
        this.emailsApi.exportExcel(this.query()),
      );
      downloadBlob(blob, filename);
      this.toast.success('Excel descargado');
    } catch (error) {
      this.toast.error((await parseApiErrorAsync(error)).userMessage);
    } finally {
      this.exporting.set(false);
    }
  }
}
