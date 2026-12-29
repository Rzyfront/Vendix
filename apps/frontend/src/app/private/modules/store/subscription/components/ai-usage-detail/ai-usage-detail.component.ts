import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import { AiUsageTrackComponent } from '../../../../../../shared/components/ai-usage/ai-usage-track.component';
import {
  AI_PAUSED_TEXT,
  AI_STILL_ON_TEXT,
  orderedAiWindows,
  renewsLabel,
} from '../../../../../../shared/components/ai-usage/ai-usage.util';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AiTopupModalComponent } from '../ai-topup/ai-topup-modal.component';
import { AiTopupService, AiTopupSummary, approxAiMessages } from '../../services/ai-topup.service';
import { AiUsageDetail, AiUsageDetailService } from '../../services/ai-usage-detail.service';
import { dayBars, lowestTopupPrice, percentLabel, usageRows } from './ai-usage-detail.util';

const WINDOW_LABELS = { window: 'Estas 5 horas', week: 'Esta semana', month: 'Este mes' } as const;

/**
 * QUI-1476 — «Uso de IA» in full: the three windows, what the month went on,
 * by day, by person and the top-up. Used by its own page and, with `embedded`,
 * inside the plan page (no cards of its own). Prices, top-ups and people only
 * show to whoever manages the plan.
 */
@Component({
  selector: 'app-ai-usage-detail',
  standalone: true,
  imports: [AiUsageTrackComponent, ButtonComponent, CurrencyPipe, AiTopupModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './ai-usage-detail.component.html',
  styleUrl: './ai-usage-detail.component.scss',
  host: { '[class.embedded]': 'embedded()' },
})
export class AiUsageDetailComponent {
  private readonly detailApi = inject(AiUsageDetailService);
  private readonly topups = inject(AiTopupService);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly status = inject(AiUsageStatusService);

  readonly embedded = input(false);

  protected readonly detail = signal<AiUsageDetail | null>(null);
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);
  private readonly topup = signal<AiTopupSummary | null>(null);
  protected readonly topupOpen = signal(false);
  private readonly picked_day = signal<number | null>(null);

  protected readonly percentLabel = percentLabel;

  protected readonly windows = computed(() =>
    orderedAiWindows(this.detail()?.windows ?? this.status.pool()?.windows).map((w) => ({
      key: w.key,
      label: WINDOW_LABELS[w.key],
      percent: Math.round(w.percent),
      level: w.level,
      messages: `${this.number(w.approx_messages_used)} de ${this.number(w.approx_messages_cap)}`,
      renews: renewsLabel(w, true),
    })),
  );
  /** A plan without AI has nothing to show or to top up. */
  protected readonly noAi = computed(() => this.status.loaded() && !this.status.pool());

  protected readonly notice = computed(() => {
    const pool = this.status.pool();
    const manages = this.status.canManagePlan();
    if (pool?.source === 'topup') {
      return manages ? 'Lo de tu plan se acabó. Estás usando tu recarga.' : AI_STILL_ON_TEXT;
    }
    if (pool?.level === 'paused') {
      // The server's message offers a top-up: only for whoever can buy it.
      return (manages && pool.paused_message) || AI_PAUSED_TEXT;
    }
    return pool?.warning ?? null;
  });

  protected readonly rows = computed(() => {
    const detail = this.detail();
    return detail ? usageRows(detail.month.items, detail.rates) : [];
  });
  protected readonly days = computed(() => dayBars(this.detail()?.month.days ?? []));
  protected readonly day = computed(() =>
    Math.min(this.picked_day() ?? Infinity, this.days().length - 1),
  );
  protected readonly people = computed(() =>
    this.status.canManagePlan() ? (this.detail()?.month.people ?? []) : [],
  );
  protected readonly canTopup = computed(
    () =>
      this.status.canManagePlan() &&
      (this.status.pool()?.windows ?? []).some((w) => w.tokens_cap > 0),
  );
  protected readonly topupPrice = computed(() => lowestTopupPrice(this.topup()));
  protected readonly topupBalance = computed(() => {
    const tokens = this.topup()?.balance.tokens ?? 0;
    return tokens > 0 ? approxAiMessages(tokens) : null;
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.failed.set(false);
    void this.status.refresh();
    this.detailApi
      .get()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          this.detail.set(detail);
          this.loading.set(false);
        },
        error: () => {
          this.failed.set(true);
          this.loading.set(false);
        },
      });
    if (!this.status.canManagePlan()) return;
    this.topups
      .getSummary()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.topup.set(res.data),
        // Without the price the button still works.
        error: () => undefined,
      });
  }

  protected pickDay(index: number): void {
    this.picked_day.set(index);
  }

  protected onDaysKey(event: KeyboardEvent): void {
    const last = this.days().length - 1;
    const target = {
      ArrowLeft: this.day() - 1,
      ArrowDown: this.day() - 1,
      ArrowRight: this.day() + 1,
      ArrowUp: this.day() + 1,
      Home: 0,
      End: last,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    this.pickDay(Math.max(0, Math.min(last, target)));
  }

  private number(value: number): string {
    return value.toLocaleString('es-CO');
  }
}
