import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import {
  AiPlanBadgeComponent,
  aiPlanBadgeLevel,
} from '../ai-plan-badge/ai-plan-badge.component';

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

/** 350000 → «unos 2 mensajes», 320000 → «1 mensaje y medio» (same text as the API). */
export function approxAiMessagesText(tokens: number): string {
  const halves = Math.round((Math.max(0, tokens) / AI_TOKENS_PER_MESSAGE) * 2);
  if (halves < 1) return 'menos de medio mensaje';
  if (halves === 1) return 'medio mensaje';
  const whole = Math.floor(halves / 2);
  const half = halves % 2 === 1 ? ' y medio' : '';
  return whole === 1 ? `1 mensaje${half}` : `unos ${whole} mensajes${half}`;
}

export function approxAiMessages(tokens: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.floor(tokens / AI_TOKENS_PER_MESSAGE);
}

/**
 * cuotas-ia-planes (S4) — AI level badge of a plan plus, optionally, its
 * limits in plain words (tokens + approximate messages). The pill itself is
 * `app-ai-plan-badge` (the single source of the level texts and icons, R6,
 * R25, R30; review r2 P2-4): this component only maps the tier and adds the
 * limits. Never says «ilimitado» (R7). Renders nothing for a plan without AI
 * (API plan, R33).
 *
 * Usage: `<app-ai-tier-badge [pool]="plan.ai_pool" [showLimits]="true" />`
 */
@Component({
  selector: 'app-ai-tier-badge',
  standalone: true,
  imports: [AiPlanBadgeComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (level(); as nivel) {
      <div class="inline-flex flex-col gap-1">
        <app-ai-plan-badge [nivel]="nivel" data-testid="ai-tier-badge" />
        @if (showLimits() && limits(); as l) {
          <span class="text-xs text-text-secondary" data-testid="ai-tier-limits">
            {{ l.month }} tokens al mes (~{{ l.messages }} mensajes)
          </span>
          <span class="text-[11px] text-text-secondary">
            Hasta {{ l.week }} por semana y {{ l.window }} cada 5 horas
          </span>
          <span class="text-[11px] text-text-secondary" data-testid="ai-tier-single-balance">
            {{
              includesVoice()
                ? 'Un solo saldo para texto, imágenes y voz'
                : 'Un solo saldo para texto e imágenes'
            }}
          </span>
        }
      </div>
    }
  `,
})
export class AiTierBadgeComponent {
  /** The plan's `ai_pool` (preferred) — or only the tier via `tierOnly`. */
  readonly pool = input<AiPoolLimitsView | null | undefined>(null);
  /** Tier without limits (e.g. a list that has no `ai_pool`). */
  readonly tierOnly = input<AiTier | null | undefined>(null);
  /** Show «50 M tokens al mes (~250 mensajes)» under the badge. */
  readonly showLimits = input<boolean>(false);
  /** QUI-1477: el plan trae voz; gasta el mismo saldo de IA. */
  readonly includesVoice = input<boolean>(false);

  readonly tier = computed<AiTier | null>(
    () => this.pool()?.tier ?? this.tierOnly() ?? null,
  );

  /** Same mapping as the develop badge (`ai_pool.tier` → level). */
  readonly level = computed(() =>
    aiPlanBadgeLevel({ ai_pool: { tier: this.tier() } }),
  );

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
