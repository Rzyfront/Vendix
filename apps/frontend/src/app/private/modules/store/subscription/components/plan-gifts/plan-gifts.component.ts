import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ButtonComponent, CardComponent, IconComponent } from '../../../../../../shared/components/index';
import {
  StoreReward,
  StoreRewards,
  StoreRewardsService,
  rewardDate,
  rewardLeft,
} from '../../services/store-rewards.service';

/** What Vendix gave to the store and how much is left. Nothing without gifts. */
@Component({
  selector: 'app-plan-gifts',
  standalone: true,
  imports: [ButtonComponent, CardComponent, IconComponent],
  template: `
    @if (failed()) {
      <div class="flex flex-wrap items-center gap-2 text-sm text-text-secondary" role="alert">
        No pudimos revisar si tienes regalos.
        <app-button variant="ghost" size="sm" (clicked)="load()">Reintentar</app-button>
      </div>
    }
    @if (rows().length) {
      <app-card>
        <div class="space-y-4 p-2 md:p-4" data-testid="plan-gifts">
          <div class="flex items-center gap-2">
            <app-icon name="gift" [size]="20" class="text-primary-on-tint"></app-icon>
            <h3 class="text-base font-bold text-text-primary">Regalos de Vendix</h3>
          </div>
          <ul class="space-y-4">
            @for (row of rows(); track row.id) {
              <li class="space-y-1.5" [class.opacity-70]="row.ended">
                <p class="text-sm text-text-primary">
                  <span class="font-semibold">Regalo: {{ row.summary }}</span>
                  · {{ row.left }}
                </p>
                @if (!row.ended) {
                  <div
                    class="h-1.5 w-full overflow-hidden rounded-full bg-primary/15"
                    role="progressbar"
                    aria-valuemin="0"
                    aria-valuemax="100"
                    [attr.aria-valuenow]="row.percent"
                    [attr.aria-label]="'Usado de ' + row.summary"
                  >
                    <div class="h-full rounded-full bg-primary" [style.width.%]="row.percent"></div>
                  </div>
                }
                <p class="text-xs text-text-secondary">{{ row.detail }}</p>
              </li>
            }
          </ul>
          @if (ownDays(); as text) {
            <p class="border-t border-border pt-3 text-xs text-text-secondary">{{ text }}</p>
          }
        </div>
      </app-card>
    }
  `,
})
export class PlanGiftsComponent {
  private readonly api = inject(StoreRewardsService);
  private readonly destroyRef = inject(DestroyRef);

  private readonly data = signal<StoreRewards | null>(null);
  protected readonly failed = signal(false);

  protected readonly rows = computed(() =>
    (this.data()?.rewards ?? []).map((reward) => ({
      id: reward.id,
      summary: reward.summary,
      left: rewardLeft(reward),
      percent: reward.percent_used,
      ended: reward.status === 'ended',
      detail: this.detail(reward),
    })),
  );

  /** What comes after the gift: its own days were waiting. */
  protected readonly ownDays = computed(() => {
    const data = this.data();
    const inUse = (data?.rewards ?? []).filter(
      ({ kind, status }) => kind !== 'ai_topup' && status !== 'ended',
    );
    // With an older gift of a better plan, the own days did not wait.
    const waits = inUse.every(({ kind, pauses_plan }) => kind === 'plan_days' || pauses_plan);
    if (!inUse.length || !waits || !data?.plan_name || !data.current_period_end) return null;
    return `Primero usas el regalo. Después sigues con tu plan ${data.plan_name} hasta el ${rewardDate(data.current_period_end)}.`;
  });

  constructor() {
    this.load();
  }

  protected load(): void {
    this.failed.set(false);
    this.api
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => this.data.set(data),
        error: () => this.failed.set(true),
      });
  }

  private detail(reward: StoreReward): string {
    if (reward.status === 'waiting') return 'Lo usas cuando termine tu otro regalo.';
    // The plan itself goes further: `ownDays` says until when.
    const from =
      reward.kind === 'plan_days'
        ? `Usas estos días desde el ${rewardDate(reward.from)}`
        : `Desde el ${rewardDate(reward.from)}`;
    return reward.until ? `${from} hasta el ${rewardDate(reward.until)}` : from;
  }
}
