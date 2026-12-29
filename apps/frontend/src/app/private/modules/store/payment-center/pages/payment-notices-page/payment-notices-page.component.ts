import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import { Router } from '@angular/router';
import {
  CardComponent,
  EmptyStateComponent,
  ListSearchBarComponent,
  OptionsDropdownComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
} from '../../../../../../shared/components';
import type {
  FilterConfig,
  FilterValues,
} from '../../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import type {
  ItemListCardConfig,
  TableAction,
  TableColumn,
} from '../../../../../../shared/components/responsive-data-view/responsive-data-view.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import {
  ListUrlConfig,
  ListUrlStateService,
  lastPageIfEmptied,
  urlDate,
  urlOneOf,
} from '../../../../../../shared/services/list-url-state.service';
import {
  BankNotice,
  NOTICE_STATUS_LABELS,
  NoticeFilters,
  PAYMENTS_VALIDATE_PERMISSION,
  PaymentListSource,
  SOURCE_LABELS,
  bankLabel,
  NEEDS_REVIEW_LABEL,
  isNoticeLinkable,
  isSourceCopy,
  WAITING_STORE_TEXT,
  noticeDisplayStatus,
  noticeNeedsReview,
  noticeReasonLabel,
} from '../../interfaces/payment-center.interface';
import { PaymentActionsService } from '../../services/payment-actions.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { HeldNoticesComponent } from '../../components/held-notices/held-notices.component';
import { NoticeLinkModalComponent } from '../../components/notice-link-modal/notice-link-modal.component';
import { VARIANT_COLOR } from '../../utils/payment-center-view.util';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { downloadBlob } from '../../../../../../shared/utils/download-blob.util';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

const PAGE_SIZE = 20;
/** Status filter option that maps to `needs_review` instead of a notice status. */
export const NEEDS_REVIEW_FILTER = 'needs_review';

/** QUI-1331 — filtros que se conservan al abrir el pago de un aviso y volver. */
const LIST_URL: ListUrlConfig = {
  path: '/admin/payments/notices',
  rules: {
    status: urlOneOf([...Object.keys(NOTICE_STATUS_LABELS), NEEDS_REVIEW_FILTER], true),
    date_from: urlDate(),
    date_to: urlDate(),
  },
};

/** The copy that came through another mail is a real notice; the rest of the discarded ones are not. */
const isNotBankNotice = (n: BankNotice): boolean => n.status === 'discarded' && !isSourceCopy(n);

/** Filter values → API filters: «Sin leer / revisar» travels as `needs_review`. */
export function noticeFiltersFromValues(values: FilterValues): Pick<NoticeFilters, 'status' | 'needs_review' | 'date_from' | 'date_to'> {
  const raw = Array.isArray(values['status']) ? (values['status'] as string[]) : [];
  const status = raw.filter((s) => s !== NEEDS_REVIEW_FILTER);
  const one = (key: string) => (typeof values[key] === 'string' && values[key] ? (values[key] as string) : undefined);
  return {
    status: status.length ? status : undefined,
    needs_review: raw.includes(NEEDS_REVIEW_FILTER) ? true : undefined,
    date_from: one('date_from'),
    date_to: one('date_to'),
  };
}

/**
 * «Bandeja de avisos» (QUI-1197, ticket 12-14): avisos del banco recibidos por
 * el asistente con su estado. Un aviso sin asignar se enlaza a mano a un pago
 * pendiente; uno ya usado muestra con qué pago se usó (un aviso, un uso).
 */
@Component({
  selector: 'app-payment-notices-page',
  standalone: true,
  imports: [
    CardComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    OptionsDropdownComponent,
    ListSearchBarComponent,
    EmptyStateComponent,
    HeldNoticesComponent,
    NoticeLinkModalComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payment-notices-page.component.html',
})
export class PaymentNoticesPageComponent implements OnInit {
  private loadSub?: Subscription;
  private readonly api = inject(PaymentCenterService);
  private readonly paymentActions = inject(PaymentActionsService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly authFacade = inject(AuthFacade);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly toast = inject(ToastService);

  private readonly listUrl = inject(ListUrlStateService);
  private readonly restored = this.listUrl.read(LIST_URL);
  /** Búsqueda con la que se vuelve del detalle; después manda lo que se teclee. */
  readonly initialSearch = this.restored.search;

  readonly filters = signal<NoticeFilters>({
    ...noticeFiltersFromValues(this.restored.values),
    search: this.restored.search || undefined,
    page: this.restored.page,
    limit: initialPageSize(PAGE_SIZE),
  });
  readonly filterValues = signal<FilterValues>(this.restored.values);
  readonly rows = signal<Array<BankNotice & { display_status: string }>>([]);
  readonly total = signal(0);
  readonly totalPages = signal(1);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly linkTarget = signal<BankNotice | null>(null);
  readonly showLink = signal(false);
  readonly working = signal(false);

  readonly canValidate = computed(
    () => this.authFacade.isOwner() || this.authFacade.hasPermission(PAYMENTS_VALIDATE_PERMISSION),
  );
  readonly hasActiveFilters = computed(() => {
    const f = this.filters();
    return !!(f.search || f.status?.length || f.needs_review || f.date_from || f.date_to);
  });

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'multi-select',
      options: [
        ...Object.entries(NOTICE_STATUS_LABELS).map(([value, label]) => ({ value, label })),
        { value: NEEDS_REVIEW_FILTER, label: NEEDS_REVIEW_LABEL },
      ],
      placeholder: 'Todos',
    },
    { key: 'date', label: 'Recibido', type: 'date-range', calendar: true, withTime: true, emptyWhenUnset: true, startKey: 'date_from', endKey: 'date_to', presetKey: 'date_preset' },
  ];

  readonly columns: TableColumn[] = [
    { key: 'received_at', label: 'Recibido', transform: (v) => this.date(v) },
    { key: 'bank', label: 'Banco', transform: (v, n: BankNotice) => (isNotBankNotice(n) ? 'No es un aviso bancario' : bankLabel(v)) },
    { key: 'amount', label: 'Valor', align: 'right', transform: (v) => (v == null ? '—' : this.money(v)) },
    { key: 'occurred_at', label: 'Fecha del movimiento', priority: 2, transform: (v) => this.date(v) },
    { key: 'destination_account_last4', label: 'Cuenta destino', priority: 3, transform: (v) => (v ? `···${v}` : '—') },
    { key: 'source', label: 'Llegó por', priority: 3, transform: (_v, n: BankNotice) => n.source?.name ?? '—' },
    { key: 'payer_name', label: 'Pagador', priority: 2, transform: (v) => v || '—' },
    {
      key: 'display_status',
      label: 'Estado',
      badge: true,
      badgeConfig: { type: 'custom', colorFn: (_v, n: BankNotice) => VARIANT_COLOR[noticeDisplayStatus(n).variant] },
    },
    { key: 'used_by', label: 'Uso', priority: 2, transform: (_v, n: BankNotice) => this.usageText(n) },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'bank',
    titleTransform: (n: BankNotice) => (isNotBankNotice(n) ? 'No es un aviso bancario' : bankLabel(n.bank)),
    subtitleTransform: (n: BankNotice) => `Recibido ${this.date(n.received_at)}`,
    noteTransform: (n: BankNotice) => this.usageText(n) || null,
    badgeKey: 'display_status',
    badgeConfig: { type: 'custom', colorFn: (_v, n: BankNotice) => VARIANT_COLOR[noticeDisplayStatus(n).variant] },
    detailKeys: [
      { key: 'payer_name', label: 'Pagador', icon: 'user', transform: (v) => v || '—' },
      { key: 'destination_account_last4', label: 'Cuenta', icon: 'landmark', transform: (v) => (v ? `···${v}` : '—') },
      { key: 'source', label: 'Llegó por', icon: 'mail', transform: (_v, n: BankNotice) => n.source?.name ?? '—' },
      { key: 'occurred_at', label: 'Movimiento', icon: 'clock', transform: (v) => this.date(v) },
    ],
    footerKey: 'amount',
    footerLabel: 'Valor',
    footerTransform: (v) => (v == null ? '—' : this.money(v)),
    footerStyle: 'prominent',
  };

  readonly actions: TableAction[] = [
    {
      label: 'Enlazar a un pago',
      icon: 'link',
      variant: 'primary',
      show: (n: BankNotice) => this.canValidate() && isNoticeLinkable(n),
      action: (n: BankNotice) => this.openLink(n),
    },
    {
      label: 'Ver pago',
      icon: 'eye',
      variant: 'secondary',
      show: (n: BankNotice) => !!n.used_by,
      action: (n: BankNotice) => this.openPayment(n),
    },
    {
      label: 'Descargar original',
      icon: 'download',
      variant: 'secondary',
      show: (n: BankNotice) => this.canValidate() && !!n.raw?.available,
      disabled: () => this.working(),
      action: (n: BankNotice) => this.downloadRaw(n),
    },
    {
      label: 'Descartar',
      icon: 'x-circle',
      variant: 'danger',
      show: (n: BankNotice) => this.canValidate() && (n.status === 'unassigned' || n.status === 'untrusted') && !n.used_by,
      disabled: () => this.working(),
      action: (n: BankNotice) => void this.discard(n),
    },
  ];

  ngOnInit(): void {
    this.load();
  }

  onSearch(term: string): void {
    this.filters.update((f) => ({ ...f, search: term.trim() || undefined, page: 1 }));
    this.saveUrl();
    this.load();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set(values);
    this.filters.update((f) => ({ ...f, page: 1, ...noticeFiltersFromValues(values) }));
    this.saveUrl();
    this.load();
  }

  clearFilters(): void {
    this.filterValues.set({});
    this.filters.set({ page: 1, limit: initialPageSize(PAGE_SIZE) });
    this.saveUrl();
    this.load();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveUrl();
    this.load();
  }

  private saveUrl(): void {
    const { search, page } = this.filters();
    this.listUrl.write(LIST_URL, { search: search ?? '', page: page ?? 1, values: this.filterValues() });
  }

  onRowClick(notice: BankNotice): void {
    if (notice.used_by) this.openPayment(notice);
    else if (this.canValidate() && isNoticeLinkable(notice)) this.openLink(notice);
  }

  openLink(notice: BankNotice): void {
    this.linkTarget.set(notice);
    this.showLink.set(true);
  }

  openPayment(notice: BankNotice): void {
    if (notice.used_by) void this.router.navigate(['/admin/payments/detail', notice.used_by.payment_ref], { state: { from: '/admin/payments/notices' } });
  }

  async discard(notice: BankNotice): Promise<void> {
    if (this.working()) return;
    this.working.set(true);
    const done = await this.paymentActions.discardNotice(notice);
    this.working.set(false);
    if (done) this.load();
  }

  /** Original email (.eml) to check the reading by hand; the API audits it. */
  downloadRaw(notice: BankNotice): void {
    if (this.working()) return;
    this.working.set(true);
    this.api
      .noticeRaw(notice.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          downloadBlob(blob, `aviso-${notice.id}.eml`);
          this.working.set(false);
        },
        error: (error: unknown) => {
          this.working.set(false);
          this.toast.error(extractApiErrorMessage(error) || 'No fue posible descargar el correo original.');
        },
      });
  }

  retry(): void {
    this.load();
  }

  /** «Usado en Orden #123» (ticket 14) o el motivo de un aviso no confiable/descartado. */
  usageText(n: BankNotice): string {
    if (n.used_by) return `Usado en el pago ${refLabel(n.used_by.payment_ref)} · ${this.date(n.used_by.used_at)}`;
    if (n.status === 'untrusted') return noticeReasonLabel(n.trust?.reason) || 'Sin firma del banco o remitente no autorizado';
    if (isSourceCopy(n) && n.duplicate_of_notice_id === null) return WAITING_STORE_TEXT;
    if (n.status === 'discarded') return noticeReasonLabel(n.reason ?? n.trust?.reason) || 'Descartado';
    if (noticeNeedsReview(n)) return `${n.review?.reason || 'Formato no reconocido'}: revisa el aviso y enlázalo a mano`;
    return '';
  }

  private money(value: unknown): string {
    return this.currency.format(Number(value) || 0);
  }

  private date(value: unknown): string {
    return typeof value === 'string' && value ? formatPanelDateTime(value, this.storeSettings.timezone()) : '—';
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    // A newer load cancels the previous request, so a stale answer never wins.
    this.loadSub?.unsubscribe();
    this.loadSub = this.api
      .notices(this.filters())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          const last = lastPageIfEmptied(result.data.length, result.total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          // Etiqueta visible del estado («Sin leer / revisar» si no se leyó con seguridad).
          this.rows.set(result.data.map((n) => ({ ...n, display_status: noticeDisplayStatus(n).label })));
          this.total.set(result.total);
          this.totalPages.set(result.totalPages);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.rows.set([]);
          this.total.set(0);
          this.loading.set(false);
          this.loadError.set(extractApiErrorMessage(error) || 'No fue posible cargar los avisos del banco.');
        },
      });
  }
}

/** `order_payment:12` → «#12 (orden)»; legible sin exponer el formato interno. */
export function refLabel(ref: string): string {
  const [source, id] = ref.split(':');
  if (source === 'payment_request') return `anticipo #${id}`;
  if (source !== 'order_payment' && source in SOURCE_LABELS) {
    return `${SOURCE_LABELS[source as PaymentListSource].toLowerCase()} #${id}`;
  }
  return `#${id ?? ref}${source === 'order_payment' ? ' de una orden' : ''}`;
}
