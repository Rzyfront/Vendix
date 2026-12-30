import { Component, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { distinctUntilChanged, map, of, switchMap, timer } from 'rxjs';

import { ButtonComponent, IconComponent } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { PanelDatePipe } from '../../../../shared/pipes/panel-date.pipe';
import type {
  LoyaltyPreview,
  LoyaltyPreviewRequest,
  LoyaltyReward,
  LoyaltySaleCustomer,
  LoyaltySaleLine,
} from './loyalty-counter.model';
import { LoyaltyCounterService } from './loyalty-counter.service';
import {
  completesCard,
  isLoyaltyRewardCode,
  prizeText,
  reasonText,
  stampsText,
} from './loyalty-counter.util';

const WAIT_MS = 300;

/**
 * QUI-1492 — los sellos y el premio del cliente en la venta. El mismo bloque en la
 * caja y en la mesa. Sin cliente, sin tarjeta o con la función apagada no pinta nada.
 * El premio de una tarjeta que ya terminó se ofrece aunque no tenga la de hoy.
 */
@Component({
  selector: 'app-loyalty-panel',
  standalone: true,
  imports: [ButtonComponent, IconComponent, PanelDatePipe],
  // Vacío no ocupa lugar: la venta sin tarjeta queda como siempre.
  styles: ':host { display: contents; }',
  template: `
    @if (view(); as loyalty) {
      @if (loyalty.card || applied() || next()) {
        <section
          class="w-full space-y-2 py-2 text-left"
          [class]="compact() ? 'max-h-60 overflow-y-auto' : ''"
          aria-label="Tarjeta de fidelidad"
        >
          @if (loyalty.card; as card) {
            <div class="rounded-2xl border border-success-500/25 bg-success-500/10 p-3" aria-live="polite">
              <p class="truncate text-sm font-semibold text-text-primary">{{ customer()?.name }}</p>
              <p class="text-xs text-text-secondary">
                Tarjeta de fidelidad ·
                <span data-testid="loyalty-progress">{{ balance() }} de {{ card.stamps_required }}</span>
              </p>
              <div class="mt-2 flex flex-wrap gap-1" aria-hidden="true">
                @for (filled of stamps(); track $index) {
                  @if (filled) {
                    <span class="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--color-success-700)] text-[color:var(--vx-on-success,#fff)]">
                      <app-icon name="check" [size]="12"></app-icon>
                    </span>
                  } @else {
                    <span class="h-5 w-5 rounded-full border border-dashed border-border"></span>
                  }
                }
              </div>
              @if (message(); as text) {
                <p
                  class="mt-2 text-xs font-semibold"
                  [class.text-success-700]="loyalty.stamps > 0"
                  [class.text-text-secondary]="loyalty.stamps === 0"
                  data-testid="loyalty-message"
                >{{ text }}</p>
              }
            </div>
          }

          @if (wins(); as prize) {
            <div class="rounded-2xl border border-warning-500/25 bg-warning-500/10 p-3" data-testid="loyalty-wins">
              <p class="text-sm font-semibold text-text-primary">Al cobrar gana su premio</p>
              <p class="text-xs text-text-secondary">{{ prize }}, para la próxima compra</p>
            </div>
          }

          @if (applied()) {
            <div class="flex items-center gap-2 rounded-2xl border border-primary/25 bg-primary/10 p-3" data-testid="loyalty-applied">
              <app-icon name="gift" [size]="16" class="shrink-0 text-primary"></app-icon>
              <p class="min-w-0 flex-1 text-sm font-semibold text-text-primary">Premio aplicado</p>
              @if (canUse() && !split()) {
                <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="remove.emit()">
                  Quitar premio
                </app-button>
              }
            </div>
          } @else if (next(); as reward) {
            <div class="rounded-2xl border border-primary/25 bg-primary/10 p-3" data-testid="loyalty-reward">
              <div class="flex items-center gap-2">
                <app-icon name="gift" [size]="16" class="shrink-0 text-primary"></app-icon>
                <div class="min-w-0 flex-1">
                  <p class="text-sm font-semibold text-text-primary">{{ prize(reward) }}</p>
                  <p class="text-xs text-text-secondary">
                    Premio para usar
                    @if (reward.expires_at) {
                      hasta el {{ reward.expires_at | panelDate: "d 'de' MMMM" }}
                    }
                    @if (usable().length > 1) {
                      · tiene {{ usable().length }}
                    }
                  </p>
                </div>
                @if (canUse() && !split()) {
                  <app-button
                    variant="outline"
                    size="md"
                    [loading]="busy()"
                    [disabled]="busy()"
                    (clicked)="use.emit(reward)"
                  >Usar premio</app-button>
                }
              </div>
              @if (split()) {
                <p class="mt-2 text-xs text-text-secondary">
                  El premio se aplica antes de dividir la cuenta.
                </p>
              } @else if (canUse() && appliedCode()) {
                <p class="mt-2 text-xs text-text-secondary">Al usarlo se quita el código {{ appliedCode() }}.</p>
              }
            </div>
          }
          @if (note()) {
            <p class="text-xs font-semibold text-text-secondary" role="status">{{ note() }}</p>
          }
        </section>
      }
    }
  `,
})
export class LoyaltyPanelComponent {
  private readonly loyalty = inject(LoyaltyCounterService);
  private readonly currency = inject(CurrencyFormatService);

  readonly customer = input<LoyaltySaleCustomer | null>(null);
  readonly lines = input<LoyaltySaleLine[]>([]);
  /** Descuentos de la venta, con impuestos. */
  readonly discounts = input(0);
  readonly orderId = input<number | null>(null);
  /** El cupón puesto en la venta. */
  readonly appliedCode = input<string | null>(null);
  readonly split = input(false);
  readonly busy = input(false);
  /** Quien vende puede poner y quitar premios en esta pantalla. */
  readonly allowUse = input(true);
  readonly note = input('');
  /** Junto al total del carrito no puede dejar sin espacio a los productos. */
  readonly compact = input(false);

  readonly use = output<LoyaltyReward>();
  readonly remove = output<void>();

  private readonly request = computed<LoyaltyPreviewRequest | null>(() => {
    const customer = this.customer();
    if (!this.loyalty.open() || !customer) return null;
    return {
      customer_id: customer.id,
      items: this.lines(),
      discounts: Math.max(0, Math.round(this.discounts() * 100) / 100),
      coupon_code: this.appliedCode() ?? undefined,
      order_id: this.orderId() ?? undefined,
    };
  });
  private readonly answer = signal<{ customer_id: number; preview: LoyaltyPreview | null } | null>(null);

  /** Solo la respuesta de este cliente: al cambiarlo no queda la tarjeta del anterior. */
  protected readonly view = computed(() => {
    const answer = this.answer();
    return this.loyalty.open() && answer && answer.customer_id === this.customer()?.id ? answer.preview : null;
  });
  protected readonly applied = computed(() => isLoyaltyRewardCode(this.appliedCode()));
  protected readonly canUse = computed(() => this.allowUse() && this.loyalty.canRedeem());
  /** El saldo a favor no se usa en la venta: entra a la cuenta del cliente. */
  protected readonly usable = computed(() =>
    (this.view()?.rewards ?? []).filter((reward) => reward.reward_type !== 'store_credit'),
  );
  protected readonly next = computed(() => this.usable()[0] ?? null);
  protected readonly balance = computed(() => Math.max(0, this.view()?.card?.stamps_balance ?? 0));
  protected readonly stamps = computed(() =>
    Array.from({ length: this.view()?.card?.stamps_required ?? 0 }, (_, i) => i < this.balance()),
  );
  protected readonly wins = computed(() => {
    const view = this.view();
    return view?.card && completesCard(view) ? this.prize(view.card.next_reward) : null;
  });
  protected readonly message = computed(() => {
    const view = this.view();
    if (!view || this.lines().length === 0) return null;
    if (completesCard(view)) return 'Con esta compra completa su tarjeta';
    if (view.stamps > 0) return `Con esta compra suma ${stampsText(view.stamps)}`;
    return reasonText(view.reason, view.reason_facts, (value) => this.currency.format(value));
  });
  protected readonly prize = (prize: Parameters<typeof prizeText>[0]): string =>
    prizeText(prize, (value) => this.currency.format(value));

  constructor() {
    // Al confirmar una tarjeta cambia el avance aunque la venta siga igual.
    const asked = computed(() => ({ request: this.request(), changes: this.loyalty.changes() }));
    toObservable(asked)
      .pipe(
        distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        switchMap(({ request }) =>
          request
            ? timer(WAIT_MS).pipe(
                switchMap(() => this.loyalty.preview(request)),
                map((preview) => ({ customer_id: request.customer_id, preview })),
              )
            : of(null),
        ),
        takeUntilDestroyed(),
      )
      .subscribe((answer) => this.answer.set(answer));
  }
}
