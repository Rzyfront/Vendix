import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import type { AiPoolStatusView } from '../../../../../core/services/subscription-access.service';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';

/** Compact reading of the store's AI pool for the panel header. */
export interface VexDesignAiBalance {
  /** Percent used of the most consumed window (5 h, week or month). */
  percent: number;
  /** Percent still available of that window; what the header shows (the ticket says «saldo disponible»). */
  remaining: number;
  level: 'ok' | 'warning' | 'paused';
  /** The plan is full and a paid top-up keeps the AI on. */
  onTopup: boolean;
}

/** Reading of the pool for the meter; null when the plan has no AI windows. */
export function vexDesignAiBalance(pool: AiPoolStatusView | null): VexDesignAiBalance | null {
  if (!pool?.tier || !pool.windows.length) return null;
  const top = pool.windows.reduce((max, w) => (w.percent > max.percent ? w : max));
  const percent = Math.min(100, Math.max(0, Math.round(top.percent)));
  return {
    percent,
    remaining: 100 - percent,
    level: pool.level,
    onTopup: pool.source === 'topup',
  };
}

/** A plan with AI can buy a top-up (same rule as the pool meter). */
export function vexDesignCanTopup(pool: AiPoolStatusView | null): boolean {
  return (pool?.windows ?? []).some((w) => w.tokens_cap > 0);
}

/**
 * QUI-1199 (S9, D15) · «Saldo de IA» meter of the Vex design panel: the same
 * pool every AI use of the store spends.
 */
@Component({
  selector: 'app-vex-design-ai-meter',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="flex items-center gap-2 border-b border-[var(--color-border)] px-3 py-1.5 text-[11px] text-[var(--color-text-secondary)]"
      data-testid="vex-design-ai-balance"
      [attr.data-level]="balance().level"
    >
      <app-icon name="gauge" [size]="12" />
      <span class="shrink-0">Saldo de IA</span>
      @if (balance().onTopup) {
        <span class="truncate font-medium text-[var(--color-text-primary)]">Usando tu recarga</span>
      } @else {
        <div
          class="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--color-border)]"
          role="progressbar"
          aria-label="Saldo de IA disponible"
          aria-valuemin="0"
          aria-valuemax="100"
          [attr.aria-valuenow]="balance().remaining"
        >
          <div
            class="h-full rounded-full transition-all"
            [class.bg-[var(--color-primary)]]="balance().level === 'ok'"
            [class.bg-[var(--color-warning)]]="balance().level === 'warning'"
            [class.bg-[var(--color-error)]]="balance().level === 'paused'"
            [style.width.%]="balance().remaining"
          ></div>
        </div>
        <span class="shrink-0 tabular-nums">{{ balance().remaining }} % disponible</span>
      }
    </div>
  `,
})
export class VexDesignAiMeterComponent {
  readonly balance = input.required<VexDesignAiBalance>();
}

/**
 * QUI-1199 (S9) · «Sin saldo» state of the Vex design panel: Vex stops, the
 * manual editor keeps working, with «Mejorar plan», «Recargar tokens» (when
 * the plan can buy one) and «Reintentar» (when there is a request to resend).
 */
@Component({
  selector: 'app-vex-design-no-balance',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="mx-3 mb-2 rounded-lg border border-[var(--color-error)] bg-[var(--color-background)] p-2.5 text-xs text-[var(--color-text-primary)]"
      role="alert"
      data-testid="vex-design-no-balance"
    >
      <p class="flex items-start gap-1.5 font-semibold">
        <app-icon name="alert-circle" [size]="14" class="mt-0.5 shrink-0 text-[var(--color-error)]" />
        <span>{{ message() }}</span>
      </p>
      <p class="mt-1 text-[var(--color-text-secondary)]">
        Puedes seguir editando a mano mientras tanto.
      </p>
      <div class="mt-2 flex flex-wrap items-center gap-2">
        <app-button variant="ai" size="sm" data-testid="vex-design-upgrade" (clicked)="upgrade.emit()">
          <app-icon slot="icon" name="arrow-up-circle" [size]="13" />
          Mejorar plan
        </app-button>
        @if (canTopup()) {
          <app-button variant="outline" size="sm" data-testid="vex-design-topup" (clicked)="topup.emit()">
            <app-icon slot="icon" name="plus-circle" [size]="13" />
            Recargar tokens
          </app-button>
        }
        @if (canRetry()) {
          <app-button variant="ghost" size="sm" data-testid="vex-design-no-balance-retry" (clicked)="retry.emit()">
            <app-icon slot="icon" name="refresh-cw" [size]="13" />
            Reintentar
          </app-button>
        }
      </div>
    </div>
  `,
})
export class VexDesignNoBalanceComponent {
  readonly message = input.required<string>();
  readonly canTopup = input(false);
  readonly canRetry = input(false);
  readonly upgrade = output<void>();
  readonly topup = output<void>();
  readonly retry = output<void>();
}
