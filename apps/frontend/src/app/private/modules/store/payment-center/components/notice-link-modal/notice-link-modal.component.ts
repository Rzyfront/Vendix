import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { catchError, forkJoin, map, of, Subscription, switchMap } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  EmptyStateComponent,
  IconComponent,
  InputsearchComponent,
  ModalComponent,
  SpinnerComponent,
} from '../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import {
  BAND_LABELS,
  BAND_VARIANTS,
  BankNotice,
  NoticeCandidate,
  PaymentCenterItem,
  bankLabel,
} from '../../interfaces/payment-center.interface';
import { PaymentActionsService } from '../../services/payment-actions.service';
import { PaymentDisclaimerComponent } from '../payment-disclaimer/payment-disclaimer.component';
import { PaymentCenterService } from '../../services/payment-center.service';
import { originLabel } from '../../utils/payment-center-view.util';

interface LinkOption {
  item: PaymentCenterItem;
  candidate: NoticeCandidate | null;
}

/** Assistant candidates whose payment is fetched when it is not in the loaded queue page. */
const MAX_CANDIDATE_PAYMENTS = 10;

/**
 * Enlace manual de un aviso sin asignar a un pago pendiente (ticket 13). Arriba
 * los candidatos del asistente con su puntaje; debajo, la cola completa con
 * búsqueda para elegir cualquier otro pago pendiente.
 */

@Component({
  selector: 'app-notice-link-modal',
  standalone: true,
  imports: [ModalComponent, BadgeComponent, ButtonComponent, IconComponent, InputsearchComponent, SpinnerComponent, EmptyStateComponent, PaymentDisclaimerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [(isOpen)]="isOpen" title="Enlazar aviso a un pago" [subtitle]="subtitle()" size="lg" [fullScreenOnMobile]="true">
      <div class="space-y-4">
        @if (notice(); as n) {
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 rounded-xl border border-border bg-surface">
            <div>
              <span class="block text-[10px] uppercase font-bold tracking-wider text-text-secondary">Valor</span>
              <span class="font-mono font-bold text-text-primary">{{ money(n.amount) }}</span>
            </div>
            <div>
              <span class="block text-[10px] uppercase font-bold tracking-wider text-text-secondary">Fecha</span>
              <span class="text-sm text-text-primary">{{ date(n.occurred_at) }}</span>
            </div>
            <div>
              <span class="block text-[10px] uppercase font-bold tracking-wider text-text-secondary">Pagador</span>
              <span class="text-sm text-text-primary break-words">{{ n.payer_name || 'Sin dato' }}</span>
              @if (n.payer_bank) {
                <span class="block text-xs text-text-secondary break-words">Pagó desde {{ n.payer_bank }}</span>
              }
            </div>
            <div>
              <span class="block text-[10px] uppercase font-bold tracking-wider text-text-secondary">Cuenta</span>
              <span class="text-sm text-text-primary">{{ n.destination_account_last4 ? '···' + n.destination_account_last4 : 'Sin dato' }}</span>
            </div>
          </div>
          @if (n.status === 'untrusted') {
            <p class="flex items-start gap-2 text-xs text-warning" role="note">
              <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0" />
              Aviso no confiable: antes de enlazarlo verifica la transferencia en la app de tu banco.
            </p>
          }
        }

        <app-inputsearch
          size="sm"
          placeholder="Buscar pago pendiente por cliente, orden o valor"
          ariaLabel="Buscar pago pendiente"
          [debounceTime]="400"
          (searchChange)="onSearch($event)"
        />

        @if (loading()) {
          <div class="flex items-center justify-center py-8"><app-spinner size="md" /></div>
        } @else if (error(); as message) {
          <app-empty-state mode="error" size="sm" title="No pudimos cargar los pagos pendientes" [description]="message" [showActionButton]="false" [showRefreshButton]="true" (refreshClick)="load()" />
        } @else if (!options().length) {
          <app-empty-state size="sm" icon="search-x" title="Sin pagos pendientes" description="No hay transferencias por verificar que coincidan con la búsqueda." [showActionButton]="false" />
        } @else {
          @if (candidates().length) {
            <app-payment-disclaimer variant="short" />
          }
          <ul class="space-y-2" role="listbox" aria-label="Pagos pendientes">
            @for (option of options(); track option.item.ref) {
              <li>
                <button
                  type="button"
                  role="option"
                  [attr.aria-selected]="selectedRef() === option.item.ref"
                  class="w-full text-left p-3 rounded-xl border transition-colors flex flex-wrap items-center gap-x-3 gap-y-1"
                  [class]="selectedRef() === option.item.ref ? 'border-primary bg-primary/5' : 'border-border hover:bg-background'"
                  (click)="selectedRef.set(option.item.ref)"
                >
                  <span class="flex-1 min-w-0">
                    <span class="block text-sm font-semibold text-text-primary truncate">{{ option.item.customer?.name || 'Sin cliente' }}</span>
                    <span class="block text-xs text-text-secondary">{{ origin(option.item) }} · {{ date(option.item.registered_at ?? option.item.created_at) }}</span>
                    @if (option.candidate) {
                      <span class="block text-xs text-text-secondary mt-0.5">{{ option.candidate.explanation }}</span>
                    }
                  </span>
                  @if (option.candidate; as c) {
                    <app-badge [variant]="bandVariant(c)" size="sm">{{ bandLabel(c) }} · {{ c.score }}</app-badge>
                  }
                  <span class="font-mono font-bold text-text-primary">{{ money(option.item.amount) }}</span>
                </button>
              </li>
            }
          </ul>
        }
      </div>

      <div slot="footer" class="flex flex-wrap items-center justify-end gap-2">
        <app-button variant="secondary" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button variant="primary" [disabled]="!selected()" [loading]="working()" (clicked)="link()">
          <app-icon slot="icon" name="link" [size]="16" />
          Enlazar y validar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class NoticeLinkModalComponent {
  private loadSub?: Subscription;
  private candidatesSub?: Subscription;
  private readonly api = inject(PaymentCenterService);
  private readonly paymentActions = inject(PaymentActionsService);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model(false);
  readonly notice = input<BankNotice | null>(null);
  /** Se emite tras enlazar y validar, para recargar la bandeja. */
  readonly linked = output<void>();

  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly working = signal(false);
  readonly selectedRef = signal<string | null>(null);
  private readonly search = signal('');
  private readonly pending = signal<PaymentCenterItem[]>([]);
  readonly candidates = signal<NoticeCandidate[]>([]);
  /** Candidate payments that are not in the loaded queue page (fetched one by one). */
  private readonly candidatePayments = signal<PaymentCenterItem[]>([]);

  readonly subtitle = computed(() => {
    const n = this.notice();
    return n ? `${bankLabel(n.bank)} · ${this.money(n.amount)}` : '';
  });

  /** Candidatos del asistente primero (por puntaje), luego el resto de la cola. */
  readonly options = computed<LinkOption[]>(() => {
    const byRef = new Map(this.candidates().map((c) => [c.payment_ref, c]));
    const pending = this.pending();
    const loaded = new Set(pending.map((item) => item.ref));
    const extra = this.candidatePayments().filter((item) => !loaded.has(item.ref));
    return [...extra, ...pending]
      .map((item) => ({ item, candidate: byRef.get(item.ref) ?? null }))
      .sort((a, b) => (b.candidate?.score ?? -1) - (a.candidate?.score ?? -1));
  });

  readonly selected = computed(() => this.options().find((o) => o.item.ref === this.selectedRef()) ?? null);

  constructor() {
    effect(() => {
      const open = this.isOpen();
      const notice = this.notice();
      if (!open || !notice) return;
      untracked(() => {
        this.selectedRef.set(null);
        this.search.set('');
        this.load();
        this.loadCandidates(notice.id);
      });
    });
  }

  onSearch(term: string): void {
    this.search.set(term.trim());
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.error.set(null);
    // A newer load cancels the previous request, so a stale answer never wins.
    this.loadSub?.unsubscribe();
    this.loadSub = this.api
      .queue({ page: 1, limit: 50, search: this.search() || undefined })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (page) => {
          this.pending.set(page.data);
          this.loading.set(false);
        },
        error: (err: unknown) => {
          this.pending.set([]);
          this.loading.set(false);
          this.error.set(extractApiErrorMessage(err) || 'Inténtalo de nuevo.');
        },
      });
  }

  async link(): Promise<void> {
    const notice = this.notice();
    const option = this.selected();
    if (!notice || !option || this.working()) return;
    this.working.set(true);
    const done = await this.paymentActions.linkNotice(notice, option.item);
    this.working.set(false);
    if (done) {
      this.isOpen.set(false);
      this.linked.emit();
    }
  }

  money(value: number | null | undefined): string {
    return this.currency.format(Number(value) || 0);
  }

  date(value: string | null | undefined): string {
    return value ? formatPanelDateTime(value, this.storeSettings.timezone()) : 'Sin dato';
  }

  origin(item: PaymentCenterItem): string {
    return originLabel(item);
  }

  bandLabel(candidate: NoticeCandidate): string {
    return BAND_LABELS[candidate.band];
  }

  bandVariant(candidate: NoticeCandidate) {
    return BAND_VARIANTS[candidate.band];
  }

  /**
   * Assistant candidates for the notice. Their payments may be beyond the first
   * queue page, so each one is fetched (at most MAX_CANDIDATE_PAYMENTS) and
   * shown first even when the list does not include it.
   */
  private loadCandidates(noticeId: number): void {
    this.candidates.set([]);
    this.candidatePayments.set([]);
    this.candidatesSub?.unsubscribe();
    this.candidatesSub = this.api
      .noticeCandidates(noticeId)
      .pipe(
        switchMap((r) => {
          const candidates = r.candidates ?? [];
          this.candidates.set(candidates);
          const refs = candidates.slice(0, MAX_CANDIDATE_PAYMENTS).map((c) => c.payment_ref);
          if (!refs.length) return of([] as PaymentCenterItem[]);
          return forkJoin(
            refs.map((ref) =>
              this.api.detail(ref).pipe(
                map((detail) => detail as PaymentCenterItem | null),
                catchError(() => of(null)),
              ),
            ),
          ).pipe(
            map((items) =>
              items.filter((item): item is PaymentCenterItem => !!item && item.validation_state === 'pending'),
            ),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (items) => this.candidatePayments.set(items),
        error: () => this.candidates.set([]),
      });
  }
}
