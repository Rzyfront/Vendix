import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import type { IconName } from '../icon/icons.registry';

/** AI level of a plan (cuotas-ia-planes). `null` = plan without AI (API plan). */
export type AiTier = 'esencial' | 'potenciada' | 'turbo';

/** AI pool of a plan as the backend sends it (`ai_pool`). */
export interface AiPoolLimitsView {
  tier: AiTier | null;
  monthly_tokens: number;
  weekly_tokens: number;
  window_tokens: number;
  approx_monthly_messages: number;
}

/** Badge texts approved by Rafael (R6). Icons from the app icon system (R25, R30). */
export const AI_TIER_BADGES: Record<AiTier, { label: string; icon: IconName }> = {
  esencial: { label: 'IA Esencial', icon: 'sparkles' as IconName },
  potenciada: { label: 'IA x5 Potenciada', icon: 'zap' as IconName },
  turbo: { label: 'IA x10 Turbo', icon: 'rocket' as IconName },
};

/** 50000000 → «50 M», 17500000 → «17,5 M» (presentation only). */
export function formatAiTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) {
    const millions = Math.floor(tokens / 100_000) / 10;
    return `${millions.toLocaleString('es-CO', { maximumFractionDigits: 1 })} M`;
  }
  if (tokens >= 1_000) {
    return `${Math.floor(tokens / 1_000).toLocaleString('es-CO')} mil`;
  }
  return Math.floor(tokens).toLocaleString('es-CO');
}

/** Presentation only: tokens one message is worth (R26: 50 M ≈ 250). */
export const AI_TOKENS_PER_MESSAGE = 200_000;

export function approxAiMessages(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.floor(tokens / AI_TOKENS_PER_MESSAGE);
}

/**
 * cuotas-ia-planes (S4) — eye-catching AI level badge of a plan: «IA
 * Esencial», «IA x5 Potenciada» or «IA x10 Turbo» with a system icon (no
 * emojis), and optionally its limits in plain words (tokens + approximate
 * messages). Never says «ilimitado» (R7). Renders nothing for a plan without
 * AI (API plan, R33).
 *
 * Usage: `<app-ai-tier-badge [pool]="plan.ai_pool" [showLimits]="true" />`
 */
@Component({
  selector: 'app-ai-tier-badge',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (badge(); as b) {
      <div class="inline-flex flex-col gap-1">
        <span
          class="ai-tier-badge inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold text-white shadow-sm"
          [class.ai-tier-esencial]="tier() === 'esencial'"
          [class.ai-tier-potenciada]="tier() === 'potenciada'"
          [class.ai-tier-turbo]="tier() === 'turbo'"
          [attr.aria-label]="b.label"
          data-testid="ai-tier-badge"
        >
          <app-icon [name]="b.icon" [size]="14" />
          <span>{{ b.label }}</span>
        </span>
        @if (showLimits() && limits(); as l) {
          <span class="text-xs text-text-secondary" data-testid="ai-tier-limits">
            {{ l.month }} tokens al mes (~{{ l.messages }} mensajes)
          </span>
          <span class="text-[11px] text-text-secondary">
            Hasta {{ l.week }} por semana y {{ l.window }} cada 5 horas
          </span>
        }
      </div>
    }
  `,
  styles: [
    `
      .ai-tier-badge {
        letter-spacing: 0.01em;
        white-space: nowrap;
      }
      .ai-tier-esencial {
        background: linear-gradient(135deg, var(--color-primary, #2563eb), #7c3aed);
      }
      .ai-tier-potenciada {
        background: linear-gradient(135deg, #7c3aed, #db2777);
      }
      .ai-tier-turbo {
        background: linear-gradient(135deg, #ea580c, #db2777 55%, #7c3aed);
        box-shadow: 0 0 0 2px rgba(234, 88, 12, 0.18);
      }
    `,
  ],
})
export class AiTierBadgeComponent {
  /** The plan's `ai_pool` (preferred) — or only the tier via `tierOnly`. */
  readonly pool = input<AiPoolLimitsView | null | undefined>(null);
  /** Tier without limits (e.g. a list that has no `ai_pool`). */
  readonly tierOnly = input<AiTier | null | undefined>(null);
  /** Show «50 M tokens al mes (~250 mensajes)» under the badge. */
  readonly showLimits = input<boolean>(false);

  readonly tier = computed<AiTier | null>(
    () => this.pool()?.tier ?? this.tierOnly() ?? null,
  );

  readonly badge = computed(() => {
    const tier = this.tier();
    return tier ? AI_TIER_BADGES[tier] : null;
  });

  readonly limits = computed(() => {
    const pool = this.pool();
    if (!pool || !pool.tier) return null;
    return {
      month: formatAiTokens(pool.monthly_tokens),
      week: formatAiTokens(pool.weekly_tokens),
      window: formatAiTokens(pool.window_tokens),
      messages: (pool.approx_monthly_messages ?? approxAiMessages(pool.monthly_tokens)).toLocaleString('es-CO'),
    };
  });
}
