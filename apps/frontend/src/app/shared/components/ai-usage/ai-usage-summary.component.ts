import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AiUsageStatusService } from '../../../core/services/ai-usage-status.service';
import { AiUsageTrackComponent } from './ai-usage-track.component';
import {
  AI_PAUSED_TEXT,
  AI_STILL_ON_TEXT,
  AI_USAGE_ROUTE,
  AI_WINDOW_SHORT_LABELS,
  mainAiWindow,
  orderedAiWindows,
  renewsLabel,
} from './ai-usage.util';

/**
 * QUI-1476 — the AI usage inside a popover or a menu. `full`: 5 h, week and
 * month; `mini`: only the window that matters now. Reads it when it is shown.
 */
@Component({
  selector: 'app-ai-usage-summary',
  standalone: true,
  imports: [RouterLink, AiUsageTrackComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block text-xs text-text-primary' },
  template: `
    <div class="flex items-baseline justify-between gap-3">
      <span class="font-semibold">Uso de IA</span>
      @if (mode() === 'mini') {
        <a [routerLink]="route" class="font-semibold text-primary-on-tint hover:underline">Ver detalle</a>
      }
    </div>
    @for (row of rows(); track row.key) {
      <div class="mt-2" [attr.data-window]="row.key">
        <div class="flex items-baseline justify-between gap-3">
          <span>
            {{ row.label }}
            @if (row.renews) {
              <span class="text-text-secondary"
                ><span aria-hidden="true">· </span><span class="sr-only">se renueva </span>{{ row.renews }}</span
              >
            }
          </span>
          <span class="font-semibold">{{ row.percent }} %</span>
        </div>
        <app-ai-usage-track class="mt-1" [percent]="row.percent" [level]="row.level" />
      </div>
    } @empty {
      <p class="mt-2 text-text-secondary" role="status">{{ emptyText() }}</p>
    }
    @if (notice(); as text) {
      <p class="mt-2 text-text-secondary" role="status" data-testid="ai-usage-notice">{{ text }}</p>
    }
    @if (mode() === 'full' && link()) {
      <a [routerLink]="route" class="mt-3 inline-block font-semibold text-primary-on-tint hover:underline"
        >Ver detalle</a
      >
    }
  `,
})
export class AiUsageSummaryComponent {
  protected readonly status = inject(AiUsageStatusService);
  protected readonly route = AI_USAGE_ROUTE;

  readonly mode = input<'full' | 'mini'>('full');
  /** Off when the host already has its own links. */
  readonly link = input(true);

  protected readonly rows = computed(() => {
    const pool = this.status.pool();
    const main = mainAiWindow(pool);
    const windows = this.mode() === 'full' ? orderedAiWindows(pool?.windows) : main ? [main] : [];
    return windows.map((w) => ({
      key: w.key,
      label: AI_WINDOW_SHORT_LABELS[w.key],
      renews: renewsLabel(w),
      percent: Math.round(w.percent),
      level: w.level,
    }));
  });

  protected readonly notice = computed(() => {
    const pool = this.status.pool();
    if (pool?.source === 'topup') {
      return this.status.canManagePlan() ? 'Estás usando tu recarga.' : AI_STILL_ON_TEXT;
    }
    return pool?.level === 'paused' ? AI_PAUSED_TEXT : null;
  });

  protected readonly emptyText = computed(() => {
    if (this.status.failed()) return 'No pudimos leer tu uso de IA.';
    return this.status.loaded() ? 'Tu plan no incluye IA.' : 'Cargando…';
  });

  constructor() {
    void this.status.ensure();
  }
}
