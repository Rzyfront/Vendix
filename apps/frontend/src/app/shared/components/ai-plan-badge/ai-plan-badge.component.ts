import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import { IconName } from '../icon/icons.registry';

/** AI level of a plan as shown to customers (cuotas-ia-planes, R5/R6). */
export type AiPlanBadgeLevel = 'esencial' | 'x5' | 'x10';

/** Backend tier stored in `subscription_plans.ai_tier` (T1). */
type AiPoolTier = 'esencial' | 'potenciada' | 'turbo';

const TIER_TO_LEVEL: Record<AiPoolTier, AiPlanBadgeLevel> = {
  esencial: 'esencial',
  potenciada: 'x5',
  turbo: 'x10',
};

/** Plan fields the level can be read or derived from. */
export interface AiPlanBadgeSource {
  code?: string | null;
  is_api_plan?: boolean | null;
  ai_pool?: { tier?: string | null } | null;
}

/** Same plan codes the T1 migration (20270121090000) assigns to x5 / x10. */
const X5_CODE = /^empresarial-pro(-.*)?$/;
const X5_CODES = new Set(['acceso-exclusivo-annual', 'plan-acceso-especial', 'PLAN-ANUAL-NUEVO']);
const X10_CODE = /^ia-business(-.*)?$/;

/**
 * Badge level for a plan. `null` = no badge (API plan or a plan without AI, R33).
 *
 * Prefers the backend value (`ai_pool.tier`). While the backend does not expose
 * it yet, falls back to the plan code with the same rules the T1 migration uses;
 * every other plan is IA Esencial (the backend default).
 */
export function aiPlanBadgeLevel(
  plan: AiPlanBadgeSource | null | undefined,
): AiPlanBadgeLevel | null {
  if (!plan) return null;
  if (plan.ai_pool !== undefined) {
    const tier = plan.ai_pool?.tier;
    return tier && tier in TIER_TO_LEVEL ? TIER_TO_LEVEL[tier as AiPoolTier] : null;
  }
  if (plan.is_api_plan === true) return null;
  const code = plan.code ?? '';
  if (X10_CODE.test(code)) return 'x10';
  if (X5_CODE.test(code) || X5_CODES.has(code)) return 'x5';
  return 'esencial';
}

interface BadgeView {
  label: string;
  icon: IconName;
  classes: string;
}

const VIEWS: Record<AiPlanBadgeLevel, BadgeView> = {
  esencial: {
    label: 'IA Esencial',
    icon: 'sparkles',
    classes: 'bg-sky-50 text-sky-800 ring-sky-300',
  },
  x5: {
    label: 'IA x5 Potenciada',
    icon: 'zap',
    classes: 'bg-amber-50 text-amber-900 ring-amber-400',
  },
  x10: {
    label: 'IA x10 Turbo',
    icon: 'rocket',
    classes: 'bg-violet-50 text-violet-900 ring-violet-400',
  },
};

/**
 * Highlighted pill with the AI level of a plan. The text always names the
 * level, so it never depends on color alone. Renders nothing for `null`.
 */
@Component({
  selector: 'app-ai-plan-badge',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (view(); as v) {
      <span
        [class]="baseClasses + ' ' + v.classes"
        [attr.data-level]="nivel()"
      >
        <app-icon [name]="v.icon" [size]="14" class="shrink-0" aria-hidden="true" />
        <span>{{ v.label }}</span>
      </span>
    }
  `,
})
export class AiPlanBadgeComponent {
  readonly nivel = input<AiPlanBadgeLevel | null>(null);

  readonly baseClasses =
    'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold leading-none ring-1 ring-inset shadow-sm whitespace-nowrap';

  readonly view = computed<BadgeView | null>(() => {
    const level = this.nivel();
    return level ? VIEWS[level] : null;
  });
}
