import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { EMPTY, catchError, distinctUntilChanged, switchMap } from 'rxjs';

import { ButtonComponent, IconComponent, ModalComponent } from '../../../../../../shared/components/index';
import { StoreReward, StoreRewardsService, rewardDate } from '../../services/store-rewards.service';

const ICONS: Record<StoreReward['kind'], string> = {
  ai_topup: 'sparkles',
  plan_days: 'calendar',
  plan_upgrade: 'crown',
};

/**
 * Tells the owner, once, what Vendix gave to the store. Closing it in any way
 * counts as seen on every device; the gift stays in «Mi Suscripción».
 */
@Component({
  selector: 'app-gift-notice',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ModalComponent],
  template: `
    <app-modal [isOpen]="isOpen()" title="¡Tienes un regalo!" size="sm" (cancel)="dismiss()">
      <div class="space-y-4 text-center">
        <div
          class="relative overflow-hidden rounded-2xl bg-gradient-to-br from-primary/25 via-warning/20 to-primary/10 px-4 py-6"
        >
          @for (dot of confetti; track $index) {
            <span
              class="absolute h-2 w-2 rounded-full motion-safe:animate-pulse"
              [class]="dot"
              aria-hidden="true"
            ></span>
          }
          <div
            class="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-surface text-primary-on-tint shadow-lg motion-safe:animate-bounce"
          >
            <app-icon name="gift" [size]="40"></app-icon>
          </div>
          <p class="mt-4 text-xl font-extrabold leading-tight text-text-primary">
            Vendix te hizo {{ gifts().length > 1 ? 'unos regalos' : 'un regalo' }}
          </p>
          <p class="mt-1 text-sm text-text-primary">Sin costo para tu tienda</p>
        </div>

        @for (gift of cards(); track gift.id) {
          <div
            class="flex items-start gap-3 rounded-2xl border border-border p-3 text-left"
            data-testid="gift"
          >
            <span
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary-on-tint"
            >
              <app-icon [name]="gift.icon" [size]="20"></app-icon>
            </span>
            <div class="min-w-0">
              <p class="text-base font-bold leading-snug text-text-primary">{{ gift.summary }}</p>
              <p class="mt-0.5 text-sm text-text-secondary">{{ gift.when }}</p>
              <p class="mt-1 break-words text-xs text-text-secondary">Por: {{ gift.reason }}</p>
            </div>
          </div>
        }

        @if (pausesPlan()) {
          <p class="text-sm text-text-secondary">
            Los días de tu plan se guardan: los sigues usando cuando termine el regalo.
          </p>
        }
      </div>
      <div slot="footer" class="flex w-full justify-end gap-3">
        <app-button variant="outline" (clicked)="dismiss()">Entendido</app-button>
        <app-button variant="primary" (clicked)="openPlan()">Ver mi plan</app-button>
      </div>
    </app-modal>
  `,
})
export class GiftNoticeComponent {
  private readonly api = inject(StoreRewardsService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly storeId = input.required<number>();
  /** Something else has the screen (a sale, another notice): it waits. */
  readonly paused = input(false);

  protected readonly confetti = [
    'left-6 top-5 bg-primary',
    'left-12 bottom-8 bg-warning',
    'left-1/4 top-10 bg-success',
    'right-6 top-8 bg-warning',
    'right-12 bottom-6 bg-primary',
    'right-1/4 top-4 bg-success',
  ];

  protected readonly gifts = signal<StoreReward[]>([]);
  private readonly planEnd = signal<string | null>(null);
  protected readonly isOpen = computed(() => this.gifts().length > 0 && !this.paused());
  protected readonly pausesPlan = computed(() =>
    this.gifts().some(({ pauses_plan }) => pauses_plan),
  );
  protected readonly cards = computed(() =>
    this.gifts().map((gift) => ({
      id: gift.id,
      icon: ICONS[gift.kind],
      summary: gift.summary,
      reason: gift.reason,
      when: this.when(gift),
    })),
  );

  constructor() {
    toObservable(this.storeId)
      .pipe(
        distinctUntilChanged(),
        switchMap(() => {
          this.gifts.set([]);
          // Only a notice: without it the panel works the same.
          return this.api.list().pipe(catchError(() => EMPTY));
        }),
        takeUntilDestroyed(),
      )
      .subscribe(({ rewards, current_period_end }) => {
        this.planEnd.set(current_period_end);
        this.gifts.set(rewards.filter(({ seen, status }) => !seen && status !== 'ended'));
      });
  }

  private when(gift: StoreReward): string {
    const planEnd = this.planEnd();
    // Days of its own plan: the same date as the email, the end of the plan.
    if (gift.kind === 'plan_days' && planEnd) {
      return `Tu plan ahora va hasta el ${rewardDate(planEnd)}`;
    }
    if (gift.status === 'waiting') return 'Lo usas cuando termine tu otro regalo';
    const from = `Desde el ${rewardDate(gift.from)}`;
    return gift.until ? `${from} hasta el ${rewardDate(gift.until)}` : from;
  }

  protected dismiss(): void {
    const ids = this.gifts().map(({ id }) => id);
    if (!ids.length) return;
    this.gifts.set([]);
    // If it fails, it is shown again next time.
    this.api
      .markSeen(ids)
      .pipe(
        catchError(() => EMPTY),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();
  }

  protected openPlan(): void {
    this.dismiss();
    void this.router.navigateByUrl('/admin/subscription');
  }
}
