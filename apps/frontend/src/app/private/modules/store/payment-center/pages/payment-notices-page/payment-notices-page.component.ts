import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import { Router } from '@angular/router';
import {
  CardComponent,
  EmptyStateComponent,
  InputsearchComponent,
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
import { formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import {
  BankNotice,
  NOTICE_STATUS_LABELS,
  NoticeFilters,
  PAYMENTS_VALIDATE_PERMISSION,
  bankLabel,
  isNoticeLinkable,
  noticeDisplayStatus,
  noticeReasonLabel,
} from '../../interfaces/payment-center.interface';
import { PaymentActionsService } from '../../services/payment-actions.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { NoticeLinkModalComponent } from '../../components/notice-link-modal/notice-link-modal.component';
import { VARIANT_COLOR } from '../../utils/payment-center-view.util';

const PAGE_SIZE = 20;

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
    InputsearchComponent,
    EmptyStateComponent,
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

  readonly filters = signal<NoticeFilters>({ page: 1, limit: PAGE_SIZE });
  readonly filterValues = signal<FilterValues>({});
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
    return !!(f.search || f.status?.length || f.date_from || f.date_to);
  });

  readonly filterConfigs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'multi-select',
      options: Object.entries(NOTICE_STATUS_LABELS).map(([value, label]) => ({ value, label })),
      placeholder: 'Todos',
    },
    { key: 'date', label: 'Recibido', type: 'date-range', startKey: 'date_from', endKey: 'date_to', presetKey: 'date_preset' },
  ];

  readonly columns: TableColumn[] = [
    { key: 'received_at', label: 'Recibido', transform: (v) => this.date(v) },
    { key: 'bank', label: 'Banco', transform: (v, n: BankNotice) => (n.status === 'discarded' ? 'No es un aviso bancario' : bankLabel(v)) },
    { key: 'amount', label: 'Valor', align: 'right', transform: (v) => (v == null ? '—' : this.money(v)) },
    { key: 'occurred_at', label: 'Fecha del movimiento', priority: 2, transform: (v) => this.date(v) },
    { key: 'destination_account_last4', label: 'Cuenta destino', priority: 3, transform: (v) => (v ? `···${v}` : '—') },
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
    titleTransform: (n: BankNotice) => (n.status === 'discarded' ? 'No es un aviso bancario' : bankLabel(n.bank)),
    subtitleTransform: (n: BankNotice) => `Recibido ${this.date(n.received_at)}`,
    noteTransform: (n: BankNotice) => this.usageText(n) || null,
    badgeKey: 'display_status',
    badgeConfig: { type: 'custom', colorFn: (_v, n: BankNotice) => VARIANT_COLOR[noticeDisplayStatus(n).variant] },
    detailKeys: [
      { key: 'payer_name', label: 'Pagador', icon: 'user', transform: (v) => v || '—' },
      { key: 'destination_account_last4', label: 'Cuenta', icon: 'landmark', transform: (v) => (v ? `···${v}` : '—') },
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
    this.load();
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set(values);
    const status = values['status'];
    const one = (key: string) => (typeof values[key] === 'string' && values[key] ? (values[key] as string) : undefined);
    this.filters.update((f) => ({
      ...f,
      page: 1,
      status: Array.isArray(status) && status.length ? status : undefined,
      date_from: one('date_from'),
      date_to: one('date_to'),
    }));
    this.load();
  }

  clearFilters(): void {
    this.filterValues.set({});
    this.filters.set({ page: 1, limit: PAGE_SIZE });
    this.load();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.load();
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

  retry(): void {
    this.load();
  }

  /** «Usado en Orden #123» (ticket 14) o el motivo de un aviso no confiable/descartado. */
  usageText(n: BankNotice): string {
    if (n.used_by) return `Usado en el pago ${refLabel(n.used_by.payment_ref)} · ${this.date(n.used_by.used_at)}`;
    if (n.status === 'untrusted') return noticeReasonLabel(n.trust?.reason) || 'Sin firma del banco o remitente no autorizado';
    if (n.status === 'discarded') return noticeReasonLabel(n.reason) || 'Descartado';
    if (n.suggestion_only) return 'Formato no reconocido: revisa el aviso y enlázalo a mano';
    return '';
  }

  private money(value: unknown): string {
    return this.currency.format(Number(value) || 0);
  }

  private date(value: unknown): string {
    return typeof value === 'string' && value ? formatStoreDateTime(value, this.storeSettings.timezone()) : '—';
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
          // Etiqueta visible del estado («Sin leer · revisar» si no se reconoció el formato).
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
  return `#${id ?? ref}${source === 'order_payment' ? ' de una orden' : ''}`;
}
