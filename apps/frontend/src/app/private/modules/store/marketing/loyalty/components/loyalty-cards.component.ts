import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  EmptyStateComponent,
  InputsearchComponent,
  ModalComponent,
  PaginationComponent,
  SelectorComponent,
  TextareaComponent,
  ToastService,
  type SelectorOption,
} from '../../../../../../shared/components';
import { formatPanelDateTime, formatStoreDate } from '../../../../../../shared/utils/date.util';
import {
  LoyaltyService,
  type LoyaltyCard,
  type LoyaltyCardDetail,
  type LoyaltyCardFilter,
  type LoyaltyMove,
  type LoyaltyReward,
} from '../services/loyalty.service';
import { debtText, progressText, tooLong } from '../utils/loyalty-card.util';

const PAGE_SIZE = 20;
const MIN_REASON = 10;
/** The server takes no more. */
const MAX_REASON = 200;

const FILTERS: ReadonlyArray<{ value: LoyaltyCardFilter; label: string }> = [
  { value: 'all', label: 'Todas' },
  { value: 'in_progress', label: 'Con avance' },
  { value: 'with_reward', label: 'Con premio' },
  { value: 'owes', label: 'Deben sellos' },
];
const PAST: (typeof FILTERS)[number] = { value: 'past', label: 'Tarjeta anterior' };

const MOVES: Record<string, string> = {
  welcome: 'Sello de regalo',
  purchase: 'Compra',
  reversal: 'Devolución',
  complete: 'Tarjeta completa',
  reward_void: 'Premio anulado',
  manual: 'Ajuste a mano',
  expire: 'Sellos vencidos',
  campaign_close: 'Cierre de campaña',
};

const REWARDS: Record<string, string> = {
  available: 'Sin reclamar',
  reserved: 'Apartado en una cuenta',
  used: 'Entregado',
  expired: 'Venció',
  voided: 'Anulado',
  credited: 'Abonado al saldo',
};

const signed = (stamps: number) => (stamps > 0 ? `+${stamps}` : `−${Math.abs(stamps)}`);

/** Tab «Clientes»: each card, its book and the correction with a reason. */
@Component({
  selector: 'app-loyalty-cards',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    EmptyStateComponent,
    InputsearchComponent,
    ModalComponent,
    PaginationComponent,
    ReactiveFormsModule,
    SelectorComponent,
    TextareaComponent,
  ],
  host: { class: 'block' },
  template: `
    <section class="rounded-2xl border border-border bg-surface" aria-label="Clientes con tarjeta">
      <div class="flex flex-col gap-3 border-b border-border p-4 md:flex-row md:items-center">
        <div class="flex flex-1 flex-wrap gap-2" role="group" aria-label="Filtrar tarjetas">
          @for (option of filters(); track option.value) {
            <button
              type="button"
              class="min-h-11 rounded-full border px-4 text-xs font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              [class]="
                filter() === option.value
                  ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                  : 'border-border text-text-secondary hover:bg-primary/5'
              "
              [attr.aria-pressed]="filter() === option.value"
              (click)="choose(option.value)"
            >
              {{ option.label }}
            </button>
          }
        </div>
        <app-inputsearch
          class="w-full md:w-72"
          placeholder="Buscar por nombre o celular"
          ariaLabel="Buscar por nombre o celular"
          (searchChange)="find($event)"
        />
      </div>

      @if (error()) {
        <div class="flex flex-wrap items-center gap-3 p-4" role="alert">
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else if (cards(); as list) {
        @if (list.length) {
          <ul class="divide-y divide-border">
            @for (card of list; track card.id) {
              <li>
                <button
                  type="button"
                  class="flex min-h-11 w-full items-center gap-3 p-4 text-left hover:bg-primary/5 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
                  data-testid="loyalty-card"
                  (click)="open(card)"
                >
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-sm font-semibold text-text-primary">
                      {{ card.customer_name }}
                    </span>
                    <span class="block truncate text-xs text-text-secondary">
                      {{ about(card) }}
                    </span>
                    @if (debt(card.stamps); as owed) {
                      <span class="block text-xs text-text-primary">{{ owed }}</span>
                    }
                  </span>
                  @if (card.rewards) {
                    <app-badge variant="success" badgeStyle="outline">
                      {{ card.rewards === 1 ? '1 premio' : card.rewards + ' premios' }}
                    </app-badge>
                  }
                  <span class="shrink-0 text-sm font-bold text-text-primary">
                    {{ progress(card) }}
                  </span>
                </button>
              </li>
            }
          </ul>
          @if (pages() > 1) {
            <div class="border-t border-border p-4">
              <app-pagination
                [currentPage]="page()"
                [totalPages]="pages()"
                [total]="total()"
                [limit]="pageSize"
                (pageChange)="go($event)"
              />
            </div>
          }
        } @else {
          <app-empty-state
            icon="users"
            size="sm"
            [title]="filtered() ? 'Sin resultados' : 'Todavía no hay clientes con tarjeta'"
            [showActionButton]="false"
          />
        }
      } @else {
        <p class="p-4 text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </section>

    <app-modal
      [isOpen]="selected() !== null"
      (isOpenChange)="$event || close()"
      [title]="selected()?.customer_name ?? ''"
      size="lg"
      [fullScreenOnMobile]="true"
    >
      @if (detailError()) {
        <app-alert-banner variant="danger" tone="token" icon="alert-triangle">
          {{ detailError() }}
          <app-button bannerActions variant="outline" size="sm" (clicked)="loadDetail()">
            Reintentar
          </app-button>
        </app-alert-banner>
      } @else if (detail(); as card) {
        <div class="space-y-6">
          <div>
            <p class="text-xl font-bold text-text-primary">{{ progress(card) }} sellos</p>
            @if (debt(card.stamps); as owed) {
              <p class="text-sm text-text-primary">{{ owed }}</p>
            }
            <p class="text-xs text-text-secondary">
              Tarjeta desde el {{ day(card.enrolled_at) }} en {{ card.enrolled_store }}
            </p>
          </div>

          @if (canAdjust()) {
            <section class="rounded-xl border border-border p-4" aria-labelledby="loyalty-adjust">
              <h3 id="loyalty-adjust" class="text-sm font-bold text-text-primary">
                Corregir sellos
              </h3>
              <div class="mt-3 grid gap-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
                <app-selector
                  label="Cambio"
                  placeholder="Escoge"
                  [options]="steps"
                  [formControl]="stampsControl"
                />
                <app-textarea
                  label="Motivo"
                  helperText="Entre 10 y 200 letras. Queda en el historial con tu nombre."
                  [error]="reasonError()"
                  [rows]="2"
                  [formControl]="reasonControl"
                />
              </div>
              @if (consequence(); as text) {
                <p class="mt-3 text-sm text-text-primary" role="status">{{ text }}</p>
              }
              <app-button
                class="mt-3 block"
                [disabled]="!ready()"
                [loading]="saving()"
                (clicked)="adjust()"
              >
                Guardar corrección
              </app-button>
            </section>
          }

          @if (card.reward_history.length) {
            <section aria-labelledby="loyalty-rewards">
              <h3 id="loyalty-rewards" class="text-sm font-bold text-text-primary">Premios</h3>
              <ul class="divide-y divide-border">
                @for (reward of card.reward_history; track reward.id) {
                  <li class="py-3">
                    <p class="text-sm font-semibold text-text-primary">{{ reward.label }}</p>
                    <p class="text-xs text-text-secondary">{{ rewardStatus(reward) }}</p>
                  </li>
                }
              </ul>
            </section>
          }

          <section aria-labelledby="loyalty-ledger">
            <h3 id="loyalty-ledger" class="text-sm font-bold text-text-primary">Movimientos</h3>
            <ul class="divide-y divide-border">
              @for (move of card.ledger; track move.id) {
                <li class="flex items-start gap-3 py-3" data-testid="loyalty-move">
                  <div class="min-w-0 flex-1">
                    <p class="text-sm font-semibold text-text-primary">{{ moveTitle(move) }}</p>
                    <p class="text-xs text-text-secondary">{{ moveAbout(move) }}</p>
                    @if (move.reason) {
                      <p class="break-words text-xs text-text-primary">{{ move.reason }}</p>
                    }
                  </div>
                  <span class="shrink-0 text-sm font-bold text-text-primary">
                    {{ signed(move.stamps) }}
                  </span>
                </li>
              } @empty {
                <li class="py-3 text-sm text-text-secondary">Sin movimientos.</li>
              }
            </ul>
            @if (card.ledger_truncated) {
              <p class="text-xs text-text-secondary">Se muestran los movimientos más recientes.</p>
            }
          </section>
        </div>
      } @else {
        <p class="text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </app-modal>
  `,
})
export class LoyaltyCardsComponent {
  private readonly api = inject(LoyaltyService);
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly timezone = input.required<string>();

  /** An ended card that a newer one replaced still has customers and rewards. */
  readonly hasPast = input(false);

  readonly filters = computed(() => (this.hasPast() ? [...FILTERS, PAST] : FILTERS));
  protected readonly pageSize = PAGE_SIZE;
  protected readonly steps: SelectorOption[] = [3, 2, 1, -1, -2, -3].map((value) => ({
    value,
    label: `${value > 0 ? 'Sumar' : 'Quitar'} ${Math.abs(value)}`,
  }));
  protected readonly signed = signed;
  protected readonly debt = debtText;

  readonly cards = signal<LoyaltyCard[] | null>(null);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly filter = signal<LoyaltyCardFilter>('all');
  protected readonly search = signal('');
  readonly error = signal('');
  protected readonly pages = computed(() => Math.ceil(this.total() / PAGE_SIZE));
  protected readonly filtered = computed(() => this.search() !== '' || this.filter() !== 'all');
  private run = 0;

  protected readonly selected = signal<LoyaltyCard | null>(null);
  readonly detail = signal<LoyaltyCardDetail | null>(null);
  protected readonly detailError = signal('');

  readonly canAdjust = computed(() => this.auth.hasPermission('store:loyalty:adjust'));
  readonly stampsControl = new FormControl<number | string | null>(null);
  readonly reasonControl = new FormControl('', { nonNullable: true });
  private readonly stampsValue = toSignal(this.stampsControl.valueChanges, { initialValue: null });
  private readonly reasonValue = toSignal(this.reasonControl.valueChanges, { initialValue: '' });
  private readonly stamps = computed(() => Number(this.stampsValue()) || 0);
  private readonly reason = computed(() => this.reasonValue().trim());
  readonly reasonError = computed(() => tooLong(this.reason(), MAX_REASON));
  protected readonly saving = signal(false);
  /** Taking away more than there is only works by voiding a reward; the server refuses the rest. */
  private readonly tooMany = computed(() => {
    const card = this.detail();
    return !!card && this.stamps() < 0 && card.stamps + this.stamps() < 0 && !card.voidable_rewards;
  });
  readonly ready = computed(
    () =>
      this.stamps() !== 0 &&
      this.reason().length >= MIN_REASON &&
      !this.reasonError() &&
      !this.tooMany(),
  );
  /** The same correction keeps its key: pressing twice or retrying writes it once. */
  private attempt: { of: string; key: string } | null = null;

  readonly consequence = computed(() => {
    const card = this.detail();
    if (!card || !this.stamps()) return null;
    const next = card.stamps + this.stamps();
    if (next >= card.stamps_required) return 'Con este cambio completa la tarjeta y gana su premio.';
    if (next < 0 && this.stamps() < 0) {
      return card.voidable_rewards
        ? 'No le alcanzan los sellos: se anulará un premio sin reclamar.'
        : 'La tarjeta no tiene tantos sellos para quitar.';
    }
    return null;
  });

  constructor() {
    this.load();
  }

  load(): void {
    const run = ++this.run;
    this.error.set('');
    this.api
      .cards(this.page(), PAGE_SIZE, this.filter(), this.search())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ cards, total }) => {
          if (run !== this.run) return;
          this.cards.set(cards);
          this.total.set(total);
        },
        error: (error: unknown) => {
          if (run === this.run) this.error.set(parseApiError(error).userMessage);
        },
      });
  }

  find(text: string): void {
    if (text.trim() === this.search()) return;
    this.search.set(text.trim());
    this.go(1);
  }

  choose(filter: LoyaltyCardFilter): void {
    if (filter === this.filter()) return;
    this.filter.set(filter);
    this.go(1);
  }

  go(page: number): void {
    this.page.set(page);
    this.load();
  }

  open(card: LoyaltyCard): void {
    this.selected.set(card);
    this.clearAdjustment();
    this.loadDetail();
  }

  close(): void {
    this.selected.set(null);
    this.detail.set(null);
  }

  loadDetail(): void {
    const card = this.selected();
    if (!card) return;
    this.detail.set(null);
    this.detailError.set('');
    this.api
      .card(card.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          if (this.selected()?.id === detail.id) this.detail.set(detail);
        },
        error: (error: unknown) => {
          if (this.selected()?.id === card.id) this.detailError.set(parseApiError(error).userMessage);
        },
      });
  }

  adjust(): void {
    const card = this.detail();
    if (!card || !this.ready() || this.saving()) return;
    const [stamps, reason] = [this.stamps(), this.reason()];
    const of = JSON.stringify([card.id, stamps, reason]);
    if (this.attempt?.of !== of) this.attempt = { of, key: crypto.randomUUID() };
    this.saving.set(true);
    this.api
      .adjust(card.id, { stamps, reason, idempotency_key: this.attempt.key })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          this.saving.set(false);
          this.toast.success('Sellos corregidos');
          if (this.selected()?.id === detail.id) {
            this.detail.set(detail);
            this.clearAdjustment();
          }
          this.load();
        },
        error: (error: unknown) => {
          this.saving.set(false);
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }

  protected progress(card: LoyaltyCard): string {
    return progressText(card.stamps, card.stamps_required);
  }

  protected day(value: string): string {
    return formatStoreDate(value, this.timezone());
  }

  protected about(card: LoyaltyCard): string {
    const last = card.last_earned_at
      ? `Último sello: ${this.day(card.last_earned_at)}`
      : 'Sin compras todavía';
    return [card.phone, last].filter(Boolean).join(' · ');
  }

  protected moveTitle({ kind, source_number }: LoyaltyMove): string {
    return [MOVES[kind] ?? 'Movimiento', source_number].filter(Boolean).join(' · ');
  }

  protected moveAbout({ created_at, store, actor }: LoyaltyMove): string {
    return [formatPanelDateTime(created_at, this.timezone()), store, actor]
      .filter(Boolean)
      .join(' · ');
  }

  protected rewardStatus(reward: LoyaltyReward): string {
    const status = REWARDS[reward.status] ?? '';
    if (reward.status === 'used' && reward.used_at) {
      return [`${status} el ${this.day(reward.used_at)}`, reward.used_store].filter(Boolean).join(' · ');
    }
    if (!reward.expires_at) return status;
    if (reward.status === 'expired') return `${status} el ${this.day(reward.expires_at)}`;
    return ['available', 'reserved'].includes(reward.status)
      ? `${status} · vale hasta el ${this.day(reward.expires_at)}`
      : status;
  }

  private clearAdjustment(): void {
    this.attempt = null;
    this.stampsControl.reset();
    this.reasonControl.reset();
  }
}
