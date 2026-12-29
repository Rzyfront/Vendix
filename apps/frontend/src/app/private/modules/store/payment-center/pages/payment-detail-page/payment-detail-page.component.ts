import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { catchError, forkJoin, map, of, Subscription, switchMap } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  SpinnerComponent,
  StickyHeaderComponent,
} from '../../../../../../shared/components';
import type { StickyHeaderActionButton } from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import {
  BAND_LABELS,
  BAND_VARIANTS,
  BankNotice,
  NoticeCandidate,
  PAYMENTS_VALIDATE_PERMISSION,
  PaymentCenterDetail,
  PaymentHistoryItem,
  ScoreItemState,
  UNTRUSTED_WHY,
  VALIDATION_VARIANTS,
  bankLabel,
  historyLabel,
  isVerifiable,
  originLabel,
  orderStateLabel,
  originRoute,
  scorePointsText,
} from '../../interfaces/payment-center.interface';
import { PaymentActionsService } from '../../services/payment-actions.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { ReceiptViewerComponent } from '../../components/receipt-viewer/receipt-viewer.component';
import { PaymentReceiptUploadComponent } from '../../components/payment-receipt-upload/payment-receipt-upload.component';
import { PaymentDisclaimerComponent } from '../../components/payment-disclaimer/payment-disclaimer.component';
import { ReceiptAiReadingComponent } from '../../components/receipt-ai-reading/receipt-ai-reading.component';
import { bankAccountLabel, channelLabel, methodLabel, stateLabel, stateVariant, validationLabel } from '../../utils/payment-center-view.util';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';
import { ListUrlStateService } from '../../../../../../shared/services/list-url-state.service';

interface CandidateView {
  candidate: NoticeCandidate;
  notice: BankNotice | null;
}

/** Roles que pueden revertir una validación (E7, igual que «Anular pago»). */
const REVERT_ROLES = ['owner', 'admin', 'OWNER', 'ADMIN'];

/** Tabs of the module a detail can return to. */
const BACK_ROUTES = ['/admin/payments/list', '/admin/payments/queue', '/admin/payments/notices', '/admin/payments/protected'];

/** `history.state.from` set by the tab that opened the detail; anything else goes to the list. */
export function backRouteFromState(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  return typeof from === 'string' && BACK_ROUTES.includes(from) ? from : BACK_ROUTES[0];
}

/** Payment states from which «Revertir validación» can run (see the revert service). */
/** Order states where `cancelPayment` may void a paid leg (same list as the order flow). */
const PAYMENT_CANCELABLE_ORDER_STATES = ['pending_payment', 'processing', 'shipped', 'delivered'];

/**
 * «Revertir validación» applies to a paid payment whose order still lets its
 * payment be voided, or to a payment already voided (the revert only releases
 * the notice and closes the record, so the order state does not matter).
 */
export function isRevertible(paymentState: string, orderState: string | null | undefined): boolean {
  if (paymentState === 'cancelled') return true;
  return paymentState === 'succeeded' && PAYMENT_CANCELABLE_ORDER_STATES.includes(orderState ?? '');
}

/**
 * Detalle de un pago (QUI-1197, ticket 7-8): datos, cliente, origen enlazado,
 * comprobante con zoom, historial, avisos candidatos con puntaje y banda, y
 * las acciones Verificar, Rechazar y Revertir validación.
 */

@Component({
  selector: 'app-payment-detail-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    CardComponent,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    SpinnerComponent,
    EmptyStateComponent,
    RouterLink,
    ReceiptViewerComponent,
    ReceiptAiReadingComponent,
    PaymentReceiptUploadComponent,
    PaymentDisclaimerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payment-detail-page.component.html',
})
export class PaymentDetailPageComponent implements OnInit {
  private readonly panelHistory = inject(PanelHistoryService);
  private readonly api = inject(PaymentCenterService);
  private readonly listUrl = inject(ListUrlStateService);
  private readonly paymentActions = inject(PaymentActionsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly authFacade = inject(AuthFacade);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);

  readonly ref = signal('');
  readonly detail = signal<PaymentCenterDetail | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly candidates = signal<CandidateView[]>([]);
  readonly assistantEnabled = signal(false);
  readonly candidatesLoading = signal(false);
  private loadSub?: Subscription;
  private candidatesSub?: Subscription;
  readonly working = signal(false);

  readonly canValidate = computed(
    () => this.authFacade.isOwner() || this.authFacade.hasPermission(PAYMENTS_VALIDATE_PERMISSION),
  );
  readonly isAdmin = computed(
    () => this.authFacade.isOwner() || REVERT_ROLES.some((role) => this.authFacade.userRoles().includes(role)),
  );

  readonly isPending = computed(() => this.detail()?.validation_state === 'pending');
  /**
   * QUI-1197: subir/reemplazar el comprobante — permiso de verificar y solo
   * pagos de orden no anulados (los cobros por enlace los sube el cliente).
   */
  readonly canUploadReceipt = computed(() => {
    const d = this.detail();
    return !!d && this.canValidate() && d.source_type === 'order_payment' && !['cancelled', 'failed'].includes(d.state);
  });
  /** Órdenes, anticipos y cualquier transferencia ya cobrada (QUI-1488). */
  readonly isValidatableSource = computed(() => {
    const d = this.detail();
    return !!d && isVerifiable(d);
  });
  /** Solo las órdenes y los anticipos guardan comprobante. */
  readonly hasReceiptFlow = computed(() => ['order_payment', 'payment_request'].includes(this.detail()?.source_type ?? ''));
  /** Cobrado, y la tienda marcó que el dinero no está en el banco. */
  readonly notArrived = computed(() => {
    const d = this.detail();
    return !!d?.collected && d.validation_state === 'rejected';
  });
  /** Revertir (E6): lo verificado desde Pagos, solo administradores. Si anula el pago, solo órdenes. */
  readonly canRevert = computed(() => {
    const d = this.detail();
    return (
      !!d &&
      this.isAdmin() &&
      this.canValidate() &&
      d.validation_state === 'validated' &&
      !!d.validation.validated_at &&
      (d.revert_voids_payment === false ||
        (d.source_type === 'order_payment' && isRevertible(d.state, d.order_state)))
    );
  });

  readonly title = computed(() => {
    const d = this.detail();
    return d ? `Pago · ${originLabel(d)}` : 'Detalle del pago';
  });
  readonly subtitle = computed(() => {
    const d = this.detail();
    return d ? `${d.customer?.name || 'Sin cliente'} · ${this.money(d.amount)}` : '';
  });
  readonly validationLabel = computed(() => {
    const d = this.detail();
    return d ? validationLabel(d) : '';
  });
  readonly validationVariant = computed(() => {
    const d = this.detail();
    return d ? VALIDATION_VARIANTS[d.validation_state] : null;
  });
  readonly originLink = computed(() => {
    const d = this.detail();
    return d ? originRoute(d) : null;
  });
  readonly history = computed<PaymentHistoryItem[]>(() => [...(this.detail()?.history ?? [])].reverse());

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const pendingActions = this.isPending() && this.canValidate() && this.isValidatableSource();
    return [
      { id: 'reject', label: this.detail()?.collected ? 'No llegó' : 'Rechazar', variant: 'outline-danger', icon: 'x-circle', visible: pendingActions, disabled: this.working() },
      { id: 'validate', label: 'Verificar', variant: 'primary', icon: 'check-circle', visible: pendingActions || (this.notArrived() && this.canValidate()), loading: this.working(), disabled: this.working() },
      { id: 'revert', label: 'Revertir verificación', variant: 'outline-danger', icon: 'undo-2', visible: this.canRevert(), loading: this.working(), disabled: this.working() },
    ];
  });

  ngOnInit(): void {
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      this.ref.set(params.get('ref') ?? '');
      this.load();
    });
  }

  onHeaderAction(id: string): void {
    if (id === 'validate') void this.validate();
    else if (id === 'reject') void this.reject();
    else if (id === 'revert') void this.revert();
  }

  async validate(noticeId?: number): Promise<void> {
    const d = this.detail();
    if (!d || this.working()) return;
    this.working.set(true);
    const done = await this.paymentActions.validate(d, noticeId);
    this.working.set(false);
    if (done) this.load();
  }

  async reject(): Promise<void> {
    const d = this.detail();
    if (!d || this.working()) return;
    this.working.set(true);
    const done = await this.paymentActions.reject(d);
    this.working.set(false);
    if (done) this.load();
  }

  async revert(): Promise<void> {
    const d = this.detail();
    if (!d || this.working()) return;
    this.working.set(true);
    const done = await this.paymentActions.revert(d);
    this.working.set(false);
    if (done) this.load();
  }

  /** Tab the person came from (list, queue or inbox), so «Volver» does not lose it. */
  readonly backRoute = backRouteFromState(
    this.router.getCurrentNavigation()?.extras.state ?? (typeof history !== 'undefined' ? history.state : null),
  );

  back(): void {
    this.panelHistory.back(this.backRoute, {
      queryParams: this.listUrl.returnParams(this.backRoute),
    });
  }

  load(): void {
    const ref = this.ref();
    this.loading.set(true);
    this.loadError.set(null);
    this.loadSub?.unsubscribe();
    this.loadSub = this.api
      .detail(ref)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          this.detail.set(detail);
          this.loading.set(false);
          this.loadCandidates(detail);
        },
        error: (error: unknown) => {
          this.detail.set(null);
          this.loading.set(false);
          this.loadError.set(extractApiErrorMessage(error) || 'No fue posible cargar el pago.');
        },
      });
  }

  // ------------------------------------------------------------- vista

  readonly orderStateLabel = orderStateLabel;

  money(value: number | null | undefined): string {
    return this.currency.format(Number(value) || 0);
  }

  date(value: string | null | undefined): string {
    return value ? formatPanelDateTime(value, this.storeSettings.timezone()) : '—';
  }

  state(value: string): string {
    return stateLabel(value);
  }

  stateVariant(value: string) {
    return stateVariant(value);
  }

  method(d: PaymentCenterDetail): string {
    return methodLabel(d);
  }

  account(d: PaymentCenterDetail): string {
    return bankAccountLabel(d);
  }

  channel(value: string | null): string {
    return channelLabel(value);
  }

  origin(d: PaymentCenterDetail): string {
    return originLabel(d);
  }

  bank(value: string | null | undefined): string {
    return bankLabel(value);
  }

  historyText(action: string): string {
    return historyLabel(action);
  }

  bandLabel(candidate: NoticeCandidate): string {
    return BAND_LABELS[candidate.band];
  }

  bandVariant(candidate: NoticeCandidate) {
    return BAND_VARIANTS[candidate.band];
  }

  bandIcon(candidate: NoticeCandidate): string {
    switch (candidate.band) {
      case 'verified':
        return 'shield-check';
      case 'review':
        return 'alert-circle';
      case 'alert':
        return 'shield-alert';
      default:
        return 'circle-minus';
    }
  }

  readonly scorePoints = scorePointsText;

  /** Fraud is subtracted after the 100 cap, so the list may add up to more than the score. */
  hasFraud(why: NonNullable<NoticeCandidate['breakdown']>): boolean {
    return why.items.some((item) => item.key === 'fraud');
  }

  scoreIcon(state: ScoreItemState): string {
    switch (state) {
      case 'ok':
        return 'check-circle';
      case 'against':
        return 'x-circle';
      case 'neutral':
        return 'minus';
      default:
        return 'alert-circle';
    }
  }

  scoreClass(state: ScoreItemState): string {
    switch (state) {
      case 'ok':
        return 'text-success';
      case 'against':
        return 'text-error';
      case 'neutral':
        return 'text-text-secondary';
      default:
        return 'text-warning';
    }
  }

  /** Plain reason of an untrusted notice; empty when the notice detail did not load. */
  untrustedWhy(view: CandidateView): string {
    return UNTRUSTED_WHY[view.notice?.trust?.reason ?? ''] ?? '';
  }

  private loadCandidates(detail: PaymentCenterDetail): void {
    // A newer load (e.g. after validating) cancels candidates still in flight.
    this.candidatesSub?.unsubscribe();
    this.candidates.set([]);
    this.candidatesLoading.set(false);
    if (detail.validation_state !== 'pending' || !this.isValidatableSource()) {
      this.assistantEnabled.set(false);
      return;
    }
    this.candidatesLoading.set(true);
    this.candidatesSub = this.api
      .paymentCandidates(detail.ref)
      .pipe(
        switchMap((result) => {
          this.assistantEnabled.set(result.assistant_enabled);
          const list = result.candidates ?? [];
          if (!list.length) return of([] as CandidateView[]);
          // E5: el detalle de cada aviso (banco, valor, fecha, pagador) viene de `notices/:id`.
          return forkJoin(
            list.map((candidate) =>
              this.api.notice(candidate.notice_id).pipe(
                map((notice) => ({ candidate, notice }) as CandidateView),
                catchError(() => of({ candidate, notice: null } as CandidateView)),
              ),
            ),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (views) => {
          this.candidates.set(views);
          this.candidatesLoading.set(false);
        },
        error: () => {
          this.candidates.set([]);
          this.candidatesLoading.set(false);
        },
      });
  }
}
