import { Component, computed, input, output } from '@angular/core';
import { CurrencyPipe } from '@angular/common';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import {
  AiPlanBadgeComponent,
  AiPlanBadgeLevel,
} from '../ai-plan-badge/ai-plan-badge.component';

export interface PricingCardFeature {
  key: string;
  label: string;
  enabled: boolean;
  limit?: number | null;
  unit?: string | null;
  /** Texto corto que el super-admin escribe junto al ítem («Ilimitados»,
   *  «1 usuario»). Cuando existe, sustituye al badge derivado de `limit`. */
  value?: string | null;
  /** Estado intermedio: incluido pero con tope. Distinto del check y de la X. */
  is_limited?: boolean;
}

export interface PricingCardPlan {
  id: number | string;
  name: string;
  code: string;
  description?: string | null;
  base_price: number | string;
  currency: string;
  billing_cycle: 'monthly' | 'yearly' | 'quarterly' | 'semiannual' | 'annual' | 'lifetime' | string;
  features: PricingCardFeature[];
  is_current?: boolean;
  is_popular?: boolean;
  is_ai_plan?: boolean;
}

/** Emitted on CTA click. `retry=true` indicates the user clicked the
 * "Completar pago" CTA on a card flagged as the current plan but with a
 * `pending_payment` subscription status. Consumers should route to the
 * retry-payment flow instead of the regular checkout. */
export interface PricingCardSelectEvent {
  plan: PricingCardPlan;
  retry: boolean;
}

@Component({
  selector: 'app-pricing-card',
  standalone: true,
  imports: [ButtonComponent, IconComponent, CurrencyPipe, AiPlanBadgeComponent],
  template: `
    <article
      class="relative flex flex-col h-full min-w-0 rounded-2xl overflow-hidden transition-all duration-300"
      [class.shadow-sm]="!isPopular()"
      [class.shadow-2xl]="isPopular()"
      [class.bg-surface]="!isPopular() && !loading()"
      [class.text-text-primary]="!isPopular()"
      [class.text-white]="isPopular()"
      [class.border]="!isPopular()"
      [class.border-border]="!isPopular() && !isCurrent()"
      [class.border-primary-600]="isCurrent() && !isPopular()"
      [class.ring-2]="isPopular() || isCurrent()"
      [class.ring-primary-500]="isPopular()"
      [class.ring-primary-600]="isCurrent() && !isPopular()"
      [class.ring-offset-2]="isPopular()"
      [class.lg:scale-105]="isPopular()"
      [class.ai-plan-card]="isAiPlan()"
      [class.hover:-translate-y-1]="!loading()"
      [class.hover:shadow-lg]="!isPopular() && !loading()"
      [class.hover:shadow-2xl]="isPopular() && !loading()"
      [style.background]="isPopular() ? popularGradient : null"
    >
      <!-- Loading skeleton -->
      @if (loading()) {
        <div class="p-4 md:p-6 space-y-3 animate-pulse">
          <div class="h-5 w-1/2 bg-gray-200 rounded"></div>
          <div class="h-3 w-3/4 bg-gray-200 rounded"></div>
          <div class="h-8 w-2/3 bg-gray-200 rounded mt-4"></div>
          <div class="space-y-2 mt-3">
            <div class="h-3 bg-gray-200 rounded"></div>
            <div class="h-3 bg-gray-200 rounded"></div>
            <div class="h-3 w-5/6 bg-gray-200 rounded"></div>
            <div class="h-3 w-4/6 bg-gray-200 rounded"></div>
          </div>
          <div class="h-9 bg-gray-200 rounded mt-4"></div>
        </div>
      } @else {
        <!-- Ribbon for popular -->
        @if (isPopular()) {
          <span class="absolute top-2 right-4 md:top-3 md:right-6 z-10 bg-amber-400 text-amber-900 text-[9px] md:text-[10px] uppercase tracking-wide font-bold px-2 md:px-3 py-0.5 md:py-1 rounded-full shadow-md">
            Recomendado
          </span>
        }

        <!-- Header -->
        <div class="p-4 md:p-6 pb-3 md:pb-4 pt-8 md:pt-10 space-y-1.5 md:space-y-2">
          <!-- R25/R30: la insignia de IA del sistema reemplaza la etiqueta
               «✦ Plan IA», que usaba un símbolo por defecto (prohibido). -->
          @if (aiBadgeLevel()) {
            <div class="flex">
              <app-ai-plan-badge [nivel]="aiBadgeLevel()" />
            </div>
          }
          <div class="flex items-center gap-1.5 md:gap-2 flex-wrap min-w-0">
            <h3
              class="text-base md:text-xl font-extrabold truncate min-w-0"
              [class.text-text-primary]="!isPopular()"
              [class.text-white]="isPopular()"
              [class.ai-plan-card__name]="isAiPlan()"
            >
              {{ plan().name }}
            </h3>
            @if (isCurrent()) {
              <span
                class="text-[9px] md:text-[10px] uppercase tracking-wide font-bold px-1.5 md:px-2 py-0.5 rounded-full shrink-0"
                [class.bg-primary-100]="!isPopular()"
                [class.text-primary-700]="!isPopular()"
                [class.bg-white\\/20]="isPopular()"
                [class.text-white]="isPopular()"
              >
                Plan actual
              </span>
            }
          </div>
          @if (plan().description) {
            <p
              class="text-xs md:text-sm leading-relaxed line-clamp-2"
              [class.text-text-secondary]="!isPopular()"
              [class.text-white\\/85]="isPopular()"
            >
              {{ plan().description }}
            </p>
          }
        </div>

        <!-- Price -->
        <div class="px-4 md:px-6 py-1.5 md:py-2">
          <div class="flex items-baseline gap-1.5 md:gap-2 min-w-0">
            <span
              class="text-2xl md:text-4xl font-extrabold leading-none truncate"
              [class.text-text-primary]="!isPopular()"
              [class.text-white]="isPopular()"
            >
              {{ asNumber(plan().base_price) | currency:plan().currency:'symbol-narrow':'1.0-0':'es-CO' }}
            </span>
            <span
              class="text-xs md:text-sm shrink-0"
              [class.text-text-secondary]="!isPopular()"
              [class.text-white\\/80]="isPopular()"
            >
              /{{ cycleSuffix() }}
            </span>
          </div>
        </div>

        <!-- Features -->
        <ul class="px-4 md:px-6 py-3 md:py-4 space-y-2 md:space-y-2.5 flex-1">
          @for (f of plan().features; track f.key) {
            <li class="flex items-start gap-1.5 md:gap-2 text-xs md:text-sm min-w-0">
              <app-icon
                [name]="!f.enabled ? 'minus' : f.is_limited ? 'minus-circle' : 'check'"
                [size]="14"
                [class.text-primary-on-tint]="f.enabled && !isPopular()"
                [class.text-white]="f.enabled && isPopular()"
                [class.opacity-40]="!f.enabled"
                class="mt-0.5 shrink-0"
              ></app-icon>
              <span
                class="flex-1 min-w-0 truncate"
                [class.text-text-primary]="f.enabled && !isPopular()"
                [class.text-white]="f.enabled && isPopular()"
                [class.text-text-secondary]="!f.enabled && !isPopular()"
                [class.text-white\\/60]="!f.enabled && isPopular()"
              >
                {{ f.label }}
              </span>
              @if (f.value) {
                <span
                  class="text-[10px] md:text-[11px] px-1.5 md:px-2 py-0.5 rounded-md font-medium shrink-0"
                  [class.bg-gray-100]="!isPopular()"
                  [class.text-gray-700]="!isPopular()"
                  [class.bg-white\\/20]="isPopular()"
                  [class.text-white]="isPopular()"
                >
                  {{ f.value }}
                </span>
              } @else if (f.limit !== null && f.limit !== undefined) {
                <span
                  class="text-[10px] md:text-[11px] px-1.5 md:px-2 py-0.5 rounded-md font-medium shrink-0"
                  [class.bg-gray-100]="!isPopular()"
                  [class.text-gray-700]="!isPopular()"
                  [class.bg-white\\/20]="isPopular()"
                  [class.text-white]="isPopular()"
                >
                  {{ f.limit }}{{ f.unit ? ' ' + f.unit : '' }}
                </span>
              }
            </li>
          }
        </ul>

        <!-- CTA -->
        <div class="p-4 md:p-6 md:pt-2 pt-2">
          <app-button
            [variant]="isPopular() ? 'secondary' : isPendingRetry() ? 'primary' : isCurrent() ? 'outline' : 'primary'"
            [disabled]="isCurrent() && !isPendingRetry()"
            [fullWidth]="true"
            [customClasses]="isPopular() ? 'bg-white text-primary-900 hover:bg-gray-50' : ''"
            (clicked)="onSelect()"
          >
            {{ effectiveCtaLabel() }}
          </app-button>
        </div>
      }
    </article>
  `,
})
export class PricingCardComponent {
  readonly plan = input.required<PricingCardPlan>();
  readonly loading = input<boolean>(false);
  readonly ctaLabel = input<string>('Seleccionar');
  /** cuotas-ia-planes (R5/R6): AI level badge. `null` (default) = no badge. */
  readonly aiBadgeLevel = input<AiPlanBadgeLevel | null>(null);
  /**
   * Phase 4 — Status of the currently active subscription, propagated from
   * the parent (typically `plan-catalog`). Combined with `is_current=true`
   * to surface a "Completar pago" CTA when the user landed on
   * `pending_payment` after a Wompi-aborted commit.
   */
  readonly subscriptionStatus = input<string | undefined>(undefined);

  readonly select = output<PricingCardSelectEvent>();

  readonly popularGradient =
    'linear-gradient(135deg, color-mix(in srgb, #7ED7A5 var(--dark-fill-share, 100%), #0f172a) 0%, color-mix(in srgb, #2F6F4E var(--dark-fill-share, 100%), #0f172a) 60%, color-mix(in srgb, #1f4f37 var(--dark-fill-share, 100%), #0f172a) 100%)';

  readonly isPopular = computed(() => this.plan().is_popular === true);
  readonly isAiPlan = computed(() => this.plan().is_ai_plan === true);
  readonly isCurrent = computed(() => this.plan().is_current === true);

  /**
   * True when this card represents the current plan and the subscription is
   * stuck in `pending_payment`. Drives the CTA to "Completar pago" instead
   * of the disabled "Plan actual" label.
   */
  readonly isPendingRetry = computed(
    () => this.isCurrent() && this.subscriptionStatus() === 'pending_payment',
  );

  /** Effective CTA label; falls back to "Seleccionar" via the input. */
  readonly effectiveCtaLabel = computed(() => {
    if (this.isPendingRetry()) return 'Completar pago';
    if (this.isCurrent()) return 'Plan actual';
    return this.ctaLabel();
  });

  readonly cycleSuffix = computed(() => {
    const cycle = this.plan().billing_cycle;
    switch (cycle) {
      case 'monthly': return 'mes';
      case 'quarterly': return 'trimestre';
      case 'semiannual': return 'semestre';
      case 'annual':
      case 'yearly':
        return 'año';
      case 'lifetime': return 'pago único';
      default: return cycle;
    }
  });

  asNumber(value: number | string): number {
    if (typeof value === 'number') return value;
    const n = parseFloat(value);
    return isNaN(n) ? 0 : n;
  }

  onSelect(): void {
    if (this.loading()) return;
    if (this.isCurrent() && !this.isPendingRetry()) return;
    this.select.emit({ plan: this.plan(), retry: this.isPendingRetry() });
  }
}
