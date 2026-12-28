import { Component, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import {
  AgentUsageMeter,
  AiPoolStatusView,
  SubscriptionAccessService,
} from '../../../../../core/services/subscription-access.service';
import { AiPoolMeterComponent } from '../../../../../shared/components/ai-tier-badge/ai-pool-meter.component';
import { AI_USAGE_ROUTE } from '../../../../../shared/components/ai-usage/ai-usage.util';

/**
 * Read-only consumption of the store's AI (cuotas-ia-planes S5): the single
 * AI pool shared by every AI use (5 h, week, month; `ai_pool`), plus the
 * agent's own voice readout bar (`agent_usage`), from
 * `GET /store/subscriptions/usage`. Hidden when the backend sends neither.
 */
@Component({
  selector: 'app-agent-usage-meters',
  standalone: true,
  imports: [RouterLink, AiPoolMeterComponent],
  template: `
    @if (loaded() && (meters().length > 0 || pool()?.tier)) {
      <section
        class="bg-surface rounded-lg shadow-sm border border-[var(--color-border)] p-4 sm:p-6 mt-6"
        [attr.aria-labelledby]="'usage-title-' + agent()"
      >
        <h2
          class="text-lg font-semibold text-[var(--color-text-primary)]"
          [id]="'usage-title-' + agent()"
        >
          Consumo
        </h2>
        <p class="text-sm text-[var(--color-text-secondary)] mb-4">
          Lo que tu tienda ha usado frente al cupo de IA de tu plan.
          @if (pool()?.tier) {
            <a [routerLink]="usageRoute" class="font-semibold text-primary-on-tint hover:underline">Ver detalle</a>
          }
        </p>
        @if (pool()?.tier) {
          <app-ai-pool-meter
            class="mb-6"
            [status]="pool()"
            (topupPurchased)="reload()"
          />
        }
        <ul class="space-y-4">
          @for (meter of meters(); track meter.capability_key) {
            <li>
              <div
                class="flex flex-wrap items-baseline justify-between gap-x-3 text-sm"
              >
                <span class="font-semibold text-[var(--color-text-primary)]">{{
                  meter.label
                }}</span>
                <span class="text-[var(--color-text-secondary)]">
                  @if (!meter.enabled) {
                    No incluido en tu plan
                  } @else if (meter.cap === null) {
                    {{ format(meter, meter.used) }} · Sin límite ·
                    {{ periodLabel(meter) }}
                  } @else if (meter.unit === 'seconds') {
                    {{ format(meter, meter.used) }} usados ·
                    {{ format(meter, remaining(meter)) }} disponibles de
                    {{ format(meter, meter.cap) }} · {{ periodLabel(meter) }}
                  } @else {
                    {{ format(meter, meter.used) }} /
                    {{ format(meter, meter.cap) }} · {{ periodLabel(meter) }}
                  }
                </span>
              </div>
              @if (meter.unit === 'seconds' && meter.enabled) {
                <p class="text-xs text-[var(--color-text-secondary)] mt-0.5">
                  Cupo compartido entre Vex, Vexi y la voz de cocina.
                </p>
              }
              @if (meter.enabled && meter.cap !== null) {
                <div
                  class="mt-2 h-2 rounded-full bg-[var(--color-border)] overflow-hidden"
                  role="progressbar"
                  [attr.aria-label]="meter.label"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  [attr.aria-valuenow]="percent(meter)"
                >
                  <div
                    class="h-full rounded-full transition-all"
                    [class.bg-primary-600]="percent(meter) < 90"
                    [class.bg-[var(--color-warning)]]="percent(meter) >= 90"
                    [style.width.%]="percent(meter)"
                  ></div>
                </div>
              }
            </li>
          }
        </ul>
      </section>
    }
  `,
  styles: [':host { display: block; width: 100%; }'],
})
export class AgentUsageMetersComponent {
  private readonly access = inject(SubscriptionAccessService);

  protected readonly usageRoute = AI_USAGE_ROUTE;

  readonly agent = input.required<'vex' | 'vexi'>();

  private readonly all = signal<
    Record<'vex' | 'vexi', { meters: AgentUsageMeter[] }> | null
  >(null);
  readonly loaded = signal(false);
  readonly pool = signal<AiPoolStatusView | null>(null);

  readonly meters = computed(() => this.all()?.[this.agent()]?.meters ?? []);

  constructor() {
    void this.load();
  }

  reload(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const report = await this.access.getAiUsageReport();
      this.all.set(report.agent_usage ?? null);
      this.pool.set(report.ai_pool ?? null);
    } finally {
      this.loaded.set(true);
    }
  }

  remaining(meter: AgentUsageMeter): number {
    if (meter.cap === null) return 0;
    return Math.max(0, meter.cap - meter.used);
  }

  percent(meter: AgentUsageMeter): number {
    if (meter.cap === null || meter.cap <= 0) return meter.used > 0 ? 100 : 0;
    return Math.min(100, Math.round((meter.used / meter.cap) * 100));
  }

  periodLabel(meter: AgentUsageMeter): string {
    return meter.period === 'daily' ? 'hoy' : 'este mes';
  }

  /** Seconds read as minutes; messages and tokens as plain thousands. */
  format(meter: AgentUsageMeter, value: number): string {
    if (meter.unit === 'seconds') {
      const minutes = value / 60;
      if (value > 0 && minutes < 1) return 'menos de 1 min';
      const shown = minutes < 10 ? Math.round(minutes * 10) / 10 : Math.round(minutes);
      return `${shown.toLocaleString('es-CO', { maximumFractionDigits: 1 })} min`;
    }
    return Math.round(value).toLocaleString('es-CO');
  }
}
