import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
  signal,
} from '@angular/core';
import type {
  AiPoolStatusView,
  AiPoolWindowView,
} from '../../../core/services/subscription-access.service';
import { AiTierBadgeComponent, formatAiTokens } from './ai-tier-badge.component';
import { ButtonComponent } from '../button/button.component';
import { AiTopupModalComponent } from '../../../private/modules/store/subscription/components/ai-topup/ai-topup-modal.component';
import { panelHour } from '../../utils/panel-reading.util';

const WINDOW_LABELS: Record<AiPoolWindowView['key'], string> = {
  window: 'Últimas 5 horas',
  week: 'Esta semana',
  month: 'Este mes',
};

/** Order shown: 5 h, week, month (R26, R29). */
const ORDER: AiPoolWindowView['key'][] = ['window', 'week', 'month'];

/**
 * cuotas-ia-planes (S5) — the store's AI pool meter: 5 h, week and month in
 * tokens with their approximate messages, percent and when each one renews;
 * 80 % notice and the 100 % pause with its message (R8, R9, R16, R26, R29).
 * At the pause it offers the paid top-up («Recargar tokens», R18); when the
 * plan is full but a top-up is paying (`source: 'topup'`) it says so instead
 * of the pause (review r2 P2-1, P2-2). Renders nothing for a plan without AI
 * (R33).
 */
@Component({
  selector: 'app-ai-pool-meter',
  standalone: true,
  imports: [AiTierBadgeComponent, ButtonComponent, AiTopupModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (status(); as s) {
      @if (s.tier) {
        <div class="space-y-4" data-testid="ai-pool-meter">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-sm font-semibold text-[var(--color-text-primary)]">
              Cupo de IA de tu tienda
            </span>
            <app-ai-tier-badge [tierOnly]="s.tier" />
          </div>
          <p class="text-xs text-[var(--color-text-secondary)]">
            Lo comparten Vex, Vexi, los flujos y las herramientas de IA.
          </p>

          @if (s.source === 'topup') {
            <div
              class="rounded-md border border-[var(--color-warning)] bg-[var(--color-warning-light,rgba(251,146,60,0.1))] p-3 text-sm text-[var(--color-text-primary)]"
              role="status"
              data-testid="ai-pool-topup"
            >
              Tu plan llegó al tope; la IA sigue con tu recarga ({{ tokens(s.topup_tokens ?? 0) }} tokens)
            </div>
          } @else if (s.level === 'paused') {
            <div
              class="flex flex-col gap-3 rounded-md border border-[var(--color-error)] bg-[var(--color-error-light,rgba(239,68,68,0.08))] p-3 text-sm text-[var(--color-text-primary)] sm:flex-row sm:items-center sm:justify-between"
              role="alert"
              data-testid="ai-pool-paused"
            >
              <span>{{ s.paused_message || 'La IA de tu tienda está en pausa.' }}</span>
              @if (canTopup()) {
                <app-button
                  variant="ai"
                  size="sm"
                  data-testid="ai-pool-topup-button"
                  (clicked)="topupOpen.set(true)"
                >
                  Recargar tokens
                </app-button>
              }
            </div>
          } @else if (s.warning) {
            <div
              class="rounded-md border border-[var(--color-warning)] bg-[var(--color-warning-light,rgba(251,146,60,0.1))] p-3 text-sm text-[var(--color-text-primary)]"
              role="status"
              data-testid="ai-pool-warning"
            >
              {{ s.warning }}
            </div>
          }

          <ul class="space-y-4">
            @for (w of windows(); track w.key) {
              <li [attr.data-window]="w.key">
                <div class="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                  <span class="font-semibold text-[var(--color-text-primary)]">{{ label(w) }}</span>
                  <span class="text-[var(--color-text-secondary)]">
                    {{ tokens(w.tokens_used) }} / {{ tokens(w.tokens_cap) }} tokens · {{ w.percent }} %
                  </span>
                </div>
                <div
                  class="mt-2 h-2 rounded-full bg-[var(--color-border)] overflow-hidden"
                  role="progressbar"
                  [attr.aria-label]="label(w)"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  [attr.aria-valuenow]="w.percent"
                >
                  <div
                    class="h-full rounded-full transition-all"
                    [class.bg-primary-600]="w.level === 'ok'"
                    [class.bg-[var(--color-warning)]]="w.level === 'warning'"
                    [class.bg-[var(--color-error)]]="w.level === 'paused'"
                    [style.width.%]="w.percent"
                  ></div>
                </div>
                <div class="mt-1 flex flex-wrap justify-between gap-x-3 text-xs text-[var(--color-text-secondary)]">
                  <span>~{{ w.approx_messages_used }} de ~{{ w.approx_messages_cap }} mensajes</span>
                  <span>{{ resetsLabel(w) }}</span>
                </div>
              </li>
            }
          </ul>
        </div>
      }
    }
    @if (topupOpen()) {
      <app-ai-topup-modal [(isOpen)]="topupOpen" (purchased)="topupPurchased.emit()" />
    }
  `,
  styles: [':host { display: block; width: 100%; }'],
})
export class AiPoolMeterComponent {
  readonly status = input<AiPoolStatusView | null | undefined>(null);
  /** A top-up was credited: the host reloads the meter. */
  readonly topupPurchased = output<void>();
  readonly topupOpen = signal(false);

  /** A plan with AI (some cap > 0) can buy a top-up; the API plan cannot. */
  readonly canTopup = computed(() =>
    (this.status()?.windows ?? []).some((w) => w.tokens_cap > 0),
  );

  readonly windows = computed(() => {
    const all = this.status()?.windows ?? [];
    return ORDER.map((k) => all.find((w) => w.key === k)).filter(
      (w): w is AiPoolWindowView => !!w,
    );
  });

  label(w: AiPoolWindowView): string {
    return WINDOW_LABELS[w.key];
  }

  tokens(value: number): string {
    return formatAiTokens(value);
  }

  /** «Se libera el 15 dic., 9:00 a. m.»; an unopened 5 h window says so. */
  resetsLabel(w: AiPoolWindowView): string {
    if (!w.resets_at) return 'Empieza con tu próximo uso';
    const date = new Date(w.resets_at);
    if (Number.isNaN(date.getTime())) return '';
    const when = date.toLocaleString('es-CO', panelHour({
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    }));
    return `Se libera el ${when}`;
  }
}
