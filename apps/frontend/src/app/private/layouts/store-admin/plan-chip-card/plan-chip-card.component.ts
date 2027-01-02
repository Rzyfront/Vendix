import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { SubscriptionFacade } from '../../../../core/store/subscription/subscription.facade';
import { AiUsageSummaryComponent } from '../../../../shared/components/ai-usage/ai-usage-summary.component';
import { AI_USAGE_ROUTE, shortDate } from '../../../../shared/components/ai-usage/ai-usage.util';
import { CurrencyPipe } from '../../../../shared/pipes/currency/currency.pipe';

/** QUI-1476 — what the plan chip shows: plan, next charge and AI usage. */
@Component({
  selector: 'app-plan-chip-card',
  standalone: true,
  imports: [RouterLink, AiUsageSummaryComponent, CurrencyPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block w-60 text-xs text-text-primary' },
  template: `
    <div class="flex items-baseline justify-between gap-3">
      <span class="min-w-0 truncate text-sm font-semibold">{{ planName() }}</span>
      @if (cyclePercent() !== null) {
        <span class="shrink-0 text-text-secondary">{{ cyclePercent() }} % del ciclo</span>
      }
    </div>
    @if (billing(); as b) {
      <p class="mt-0.5 text-text-secondary" data-testid="plan-chip-billing">
        {{ b.text }}
        @if (b.price !== null) {
          · {{ b.price | currency }}
        }
      </p>
    }
    @if (gift(); as text) {
      <p class="mt-0.5 font-medium text-primary-on-tint" data-testid="plan-chip-gift">{{ text }}</p>
    }
    <app-ai-usage-summary class="mt-2.5 border-t border-border pt-2.5" [link]="false" />
    <div class="mt-3 flex justify-between gap-3 font-semibold text-primary-on-tint">
      <a [routerLink]="usageRoute" class="hover:underline">Ver uso de IA</a>
      <a routerLink="/admin/subscription" class="hover:underline">Ver plan</a>
    </div>
  `,
})
export class PlanChipCardComponent {
  private readonly subscription = inject(SubscriptionFacade);

  readonly planName = input.required<string>();
  readonly cyclePercent = input<number | null>(null);
  protected readonly usageRoute = AI_USAGE_ROUTE;

  /** Better plan Vendix gave the store, while it is using it. */
  protected readonly gift = computed<string | null>(() => {
    const { reward_plan: plan, reward_plan_until: until } = this.subscription.current() ?? {};
    return plan && until ? `Regalo: plan ${plan.name} hasta el ${shortDate(new Date(until))}` : null;
  });

  /** Only promises a charge that will really happen on that date. */
  protected readonly billing = computed<{ text: string; price: number | null } | null>(() => {
    const sub = this.subscription.current();
    if (!sub) return null;
    const state: string = sub.state;
    if (state === 'trial' || state === 'trialing') {
      return this.line('Prueba hasta el', sub.trial_ends_at);
    }
    const end = sub.current_period_end;
    const price = Number(sub.effective_price) || 0;
    const in_grace = state === 'grace_soft' || state === 'grace_hard';
    if (!in_grace && sub.scheduled_cancel_at) {
      return this.line('Activo hasta el', sub.scheduled_cancel_at);
    }
    // A free plan is never charged.
    if (!end || price <= 0 || (state !== 'active' && !in_grace)) return null;
    return in_grace || new Date(end).getTime() <= Date.now()
      ? this.line('Cobro pendiente desde el', end, price)
      : this.line('Próximo cobro:', end, price);
  });

  private line(text: string, value: string | null | undefined, price = 0) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.getTime())) return null;
    return { text: `${text} ${shortDate(date)}`, price: price > 0 ? price : null };
  }
}
