import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom, Subscription } from 'rxjs';
import {
  ButtonComponent,
  CardComponent,
  DialogService,
  EmptyStateComponent,
  IconComponent,
  ListSearchBarComponent,
  PaginationComponent,
  ResponsiveDataViewComponent,
  StatsComponent,
  ToastService,
} from '../../../../../../shared/components';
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
  BAND_LABELS,
  BAND_VARIANTS,
  PAYMENTS_VALIDATE_PERMISSION,
  PaymentCenterFilters,
  PaymentCenterItem,
  rowNoticeId,
} from '../../interfaces/payment-center.interface';
import { ReportedPaymentsQueueComponent } from '../../../reported-payments/components/reported-payments-queue.component';
import { PaymentActionsService } from '../../services/payment-actions.service';
import { PaymentDisclaimerComponent } from '../../components/payment-disclaimer/payment-disclaimer.component';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { bankAccountLabel, methodLabel, originLabel, VARIANT_COLOR } from '../../utils/payment-center-view.util';
import { ListUrlConfig, ListUrlStateService, lastPageIfEmptied } from '../../../../../../shared/services/list-url-state.service';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

const PAGE_SIZE = 20;

const LIST_URL: ListUrlConfig = { path: '/admin/payments/queue', rules: {} };

/** Verde del asistente: verificado, sin ambigüedad y con aviso confiable (ticket 10, 32). */
export function isBatchValidatable(item: PaymentCenterItem): boolean {
  const match = item.match;
  return !!match && match.band === 'verified' && !match.ambiguous && match.trusted;
}

/**
 * Pestaña «Por verificar» (QUI-1197, ticket 10): transferencias pendientes, las
 * más antiguas primero, con su mejor aviso candidato si el asistente está
 * activo. Verificar y rechazar desde la fila; validación en lote solo para las
 * que el asistente marcó en verde.
 */
@Component({
  selector: 'app-payments-queue-page',
  standalone: true,
  imports: [
    StatsComponent,
    CardComponent,
    ResponsiveDataViewComponent,
    PaginationComponent,
    ListSearchBarComponent,
    ButtonComponent,
    EmptyStateComponent,
    IconComponent,
    PaymentDisclaimerComponent,
    ReportedPaymentsQueueComponent,
    RouterLink,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payments-queue-page.component.html',
})
export class PaymentsQueuePageComponent implements OnInit {
  private loadSub?: Subscription;
  private readonly api = inject(PaymentCenterService);
  private readonly assistant = inject(PaymentAssistantService);
  private readonly paymentActions = inject(PaymentActionsService);
  private readonly dialog = inject(DialogService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly authFacade = inject(AuthFacade);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);

  private readonly listUrl = inject(ListUrlStateService);
  private readonly restored = this.listUrl.read(LIST_URL);
  /** Sólo pinta el texto con el que se abrió; lo que se escribe llega por `searchChange`. */
  readonly initialSearch = this.restored.search;

  readonly filters = signal<PaymentCenterFilters>({
    page: this.restored.page,
    limit: initialPageSize(PAGE_SIZE),
    search: this.restored.search || undefined,
  });
  readonly rows = signal<PaymentCenterItem[]>([]);
  readonly total = signal(0);
  readonly totalPages = signal(1);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly working = signal(false);

  readonly canValidate = computed(
    () => this.authFacade.isOwner() || this.authFacade.hasPermission(PAYMENTS_VALIDATE_PERMISSION),
  );
  readonly pageAmount = computed(() => this.rows().reduce((sum, r) => sum + (Number(r.amount) || 0), 0));
  readonly verified = computed(() => (this.assistantOn() ? this.rows().filter(isBatchValidatable) : []));

  private readonly allColumns: TableColumn[] = [
    { key: 'registered_at', label: 'Registrado', transform: (v, item: PaymentCenterItem) => this.formatDate(v ?? item.created_at) },
    { key: 'customer', label: 'Cliente', transform: (_v, item: PaymentCenterItem) => item.customer?.name || 'Sin cliente' },
    { key: 'origin', label: 'Origen', transform: (_v, item: PaymentCenterItem) => originLabel(item) },
    { key: 'method', label: 'Método', priority: 3, transform: (_v, item: PaymentCenterItem) => methodLabel(item) },
    { key: 'bank_account', label: 'Cuenta', priority: 3, transform: (_v, item: PaymentCenterItem) => bankAccountLabel(item) },
    { key: 'amount', label: 'Valor', align: 'right', transform: (v) => this.money(v) },
    {
      key: 'match',
      label: 'Asistente',
      badge: true,
      badgeConfig: { type: 'custom', colorFn: (_v, item: PaymentCenterItem) => this.matchColor(item) },
      badgeTransform: (v) => this.matchText(v as PaymentCenterItem['match']),
      transform: (v) => this.matchText(v as PaymentCenterItem['match']),
    },
    { key: 'has_receipt', label: 'Comprobante', align: 'center', priority: 2, transform: (v) => (v ? 'Sí' : 'No') },
  ];

  private readonly fullCardConfig: ItemListCardConfig = {
    titleKey: 'customer',
    titleTransform: (item: PaymentCenterItem) => item.customer?.name || 'Sin cliente',
    subtitleTransform: (item: PaymentCenterItem) =>
      `${originLabel(item)} · ${this.formatDate(item.registered_at ?? item.created_at)}`,
    noteTransform: (item: PaymentCenterItem) => item.match?.explanation ?? null,
    badgeKey: 'match',
    badgeConfig: { type: 'custom', colorFn: (_v, item: PaymentCenterItem) => this.matchColor(item) },
    badgeTransform: (v) => this.matchText(v as PaymentCenterItem['match']),
    detailKeys: [
      { key: 'method', label: 'Método', icon: 'credit-card', transform: (_v, item: PaymentCenterItem) => methodLabel(item) },
      { key: 'has_receipt', label: 'Comprobante', icon: 'receipt', transform: (v) => (v ? 'Sí' : 'No') },
    ],
    footerKey: 'amount',
    footerLabel: 'Valor',
    footerTransform: (v) => this.money(v),
    footerStyle: 'prominent',
  };

  readonly actions: TableAction[] = [
    {
      label: (item: PaymentCenterItem) => (rowNoticeId(item.match) ? 'Verificar con aviso' : 'Verificar'),
      icon: 'check-circle',
      variant: 'success',
      show: () => this.canValidate(),
      disabled: () => this.working(),
      action: (item: PaymentCenterItem) => void this.validate(item),
    },
    {
      label: (item: PaymentCenterItem) => (item.collected ? 'No llegó' : 'Rechazar'),
      icon: 'x-circle',
      variant: 'danger',
      show: () => this.canValidate(),
      disabled: () => this.working(),
      action: (item: PaymentCenterItem) => void this.reject(item),
    },
    { label: 'Ver detalle', icon: 'eye', variant: 'primary', action: (item: PaymentCenterItem) => this.open(item) },
  ];

  /** Suggestions (column, badge, batch) only make sense with the assistant on. */
  readonly assistantOn = signal(false);
  /** Avisos que esperan que esta persona diga de qué tienda son (QUI-1467). */
  readonly heldCount = signal(0);
  readonly hasSearch = computed(() => !!this.filters().search);
  readonly columns = computed(() =>
    this.assistantOn() ? this.allColumns : this.allColumns.filter((c) => c.key !== 'match'),
  );
  readonly cardConfig = computed<ItemListCardConfig>(() => {
    if (this.assistantOn()) return this.fullCardConfig;
    const { badgeKey: _b, badgeConfig: _c, badgeTransform: _t, noteTransform: _n, ...rest } = this.fullCardConfig;
    return rest;
  });

  ngOnInit(): void {
    this.load();
    this.api
      .assistantEnabled()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((on) => this.assistantOn.set(on));
    // El mismo permiso que pide la Bandeja para mostrar la pregunta.
    if (this.authFacade.hasPermission(PAYMENTS_VALIDATE_PERMISSION)) {
      this.assistant
        .heldNotices()
        .pipe(takeUntilDestroyed(this.destroyRef))
        // Sin esta señal la lista funciona igual: se vuelve a mirar en la próxima visita.
        .subscribe({ next: (held) => this.heldCount.set(held.length), error: () => this.heldCount.set(0) });
    }
  }

  onSearch(term: string): void {
    this.filters.update((f) => ({ ...f, search: term.trim() || undefined, page: 1 }));
    this.saveAndLoad();
  }

  onPageChange(page: number): void {
    this.filters.update((f) => ({ ...f, page }));
    this.saveAndLoad();
  }

  open(item: PaymentCenterItem): void {
    void this.router.navigate(['/admin/payments/detail', item.ref], { state: { from: '/admin/payments/queue' } });
  }

  retry(): void {
    this.load();
  }

  money(value: unknown): string {
    return this.currency.format(Number(value) || 0);
  }

  async validate(item: PaymentCenterItem): Promise<void> {
    if (this.working()) return;
    this.working.set(true);
    // Solo una sugerencia Verificado/Revisar sin ambigüedad se usa desde la fila.
    const noticeId = rowNoticeId(item.match);
    const done = await this.paymentActions.validate(item, noticeId, noticeId ? this.matchText(item.match) : undefined);
    this.working.set(false);
    if (done) this.load();
  }

  async reject(item: PaymentCenterItem): Promise<void> {
    if (this.working()) return;
    this.working.set(true);
    const done = await this.paymentActions.reject(item);
    this.working.set(false);
    if (done) this.load();
  }

  /** Lote (ticket 10): solo verificados, sin ambigüedad y con aviso confiable. */
  async validateVerified(): Promise<void> {
    const items = this.verified();
    if (!items.length || this.working()) return;
    const total = items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    const ok = await this.dialog.confirm({
      title: 'Verificar con aviso',
      message: `Vas a verificar ${items.length} ${items.length === 1 ? 'pago' : 'pagos'} por ${this.money(total)}, cada uno con el aviso del banco que el asistente marcó como Verificado.`,
      confirmText: 'Verificar todos',
    });
    if (!ok) return;
    this.working.set(true);
    let validated = 0;
    let withWarning = 0;
    const failures: string[] = [];
    for (const item of items) {
      const since = Date.now();
      try {
        const result = await firstValueFrom(this.api.validate(item.ref, { notice_id: item.match!.notice_id }));
        this.paymentActions.ticketAfterValidate(item, result);
        validated += 1;
        if (result?.warning) withWarning += 1;
      } catch (error) {
        this.paymentActions.recoverLostValidation(item, error, since);
        failures.push(`${originLabel(item)}: ${extractApiErrorMessage(error) || 'no se pudo verificar'}`);
      }
    }
    this.working.set(false);
    if (validated) this.toast.success(`${validated} ${validated === 1 ? 'pago verificado' : 'pagos verificados'}`);
    if (withWarning) {
      this.toast.warning(
        `${withWarning} ${withWarning === 1 ? 'pago quedó verificado' : 'pagos quedaron verificados'}, pero un efecto posterior no se completó. Revisa sus órdenes.`,
      );
    }
    if (failures.length) this.toast.error(failures.slice(0, 3).join(' · '), 'Algunos pagos no se verificaron', 6000);
    this.load();
  }

  matchText(match: PaymentCenterItem['match']): string {
    if (!match) return 'Sin aviso';
    return `${BAND_LABELS[match.band]} · ${match.score}`;
  }

  private matchColor(item: PaymentCenterItem): string {
    return VARIANT_COLOR[item.match ? BAND_VARIANTS[item.match.band] : 'neutral'];
  }

  private formatDate(value: unknown): string {
    return typeof value === 'string' && value ? formatPanelDateTime(value, this.storeSettings.timezone()) : '—';
  }

  private saveAndLoad(): void {
    const { search, page } = this.filters();
    this.listUrl.write(LIST_URL, { search: search ?? '', page: page ?? 1, values: {} });
    this.load();
  }

  private load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    // A newer load cancels the previous request, so a stale answer never wins.
    this.loadSub?.unsubscribe();
    this.loadSub = this.api
      .queue(this.filters())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          const last = lastPageIfEmptied(result.data.length, result.total, this.filters().page, this.filters().limit);
          if (last) {
            this.onPageChange(last);
            return;
          }
          this.rows.set(result.data);
          this.total.set(result.total);
          this.totalPages.set(result.totalPages);
          this.loading.set(false);
        },
        error: (error: unknown) => {
          this.rows.set([]);
          this.total.set(0);
          this.loading.set(false);
          this.loadError.set(extractApiErrorMessage(error) || 'No fue posible cargar los pagos por verificar.');
        },
      });
  }
}
