import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';

import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import { AiUsageSummaryComponent } from '../../../../../../shared/components/ai-usage/ai-usage-summary.component';
import { AiUsageTrackComponent } from '../../../../../../shared/components/ai-usage/ai-usage-track.component';
import {
  AI_WINDOW_SHORT_LABELS,
  mainAiWindow,
  renewsLabel,
} from '../../../../../../shared/components/ai-usage/ai-usage.util';
import { HoverCardComponent } from '../../../../../../shared/components/hover-card/hover-card.component';
import { VexChatStore } from '../../state/vex-chat.store';

const MIN_RENEWAL_WAIT_MS = 60_000;
const MAX_RENEWAL_WAIT_MS = 6 * 60 * 60_000;

/**
 * QUI-1476 — the tiny AI usage bar on the status line above the composer. It
 * says when the AI renews only once it is close to its cap; the rest is in the
 * card. Draws nothing until the usage is known.
 */
@Component({
  selector: 'vendix-vex-usage-bar',
  standalone: true,
  imports: [HoverCardComponent, AiUsageSummaryComponent, AiUsageTrackComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block shrink-0' },
  template: `
    @if (usage(); as u) {
      <app-hover-card #hover label="Uso de IA" placement="above-end">
        <button
          type="button"
          class="relative flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-md text-xs text-text-secondary hover:text-text-primary after:absolute after:-inset-x-2 after:-inset-y-1.5"
          [attr.aria-label]="u.label"
          aria-haspopup="dialog"
          [attr.aria-expanded]="hover.open()"
          data-testid="vex-usage-bar"
          (click)="hover.toggle()"
        >
          <app-ai-usage-track class="w-10 sm:w-16" [percent]="u.percent" [level]="u.level" />
          <!-- Phones share the line with the Vex status: only the hour or the day. -->
          <span
            >{{ u.text }}
            @if (u.extra; as extra) {
              · <span class="hidden sm:inline" data-testid="vex-usage-bar-words">{{ extra.words }} </span>{{ extra.value }}
            }
          </span>
        </button>
        <ng-template #card>
          <app-ai-usage-summary class="w-52" />
        </ng-template>
      </app-hover-card>
    }
  `,
})
export class VexUsageBarComponent {
  private readonly status = inject(AiUsageStatusService);
  private readonly store = inject(VexChatStore);
  /** Changes after each scheduled read, whether it worked or not. */
  private readonly reread = signal(0);

  protected readonly usage = computed(() => {
    const pool = this.status.pool();
    const main = mainAiWindow(pool);
    if (!pool || !main) return null;
    const percent = Math.round(main.percent);
    const renews = renewsLabel(main);
    const name = AI_WINDOW_SHORT_LABELS[main.key];
    const topup = pool.source === 'topup';
    const alert = main.level !== 'ok';
    let extra: { words: string; value: string } | null = null;
    // Whoever cannot top up only reads when it renews.
    const says_topup = topup && this.status.canManagePlan();
    if (alert && says_topup) extra = { words: 'con tu', value: 'recarga' };
    else if (alert && renews) extra = { words: 'se renueva', value: renews };
    return {
      percent,
      level: main.level === 'paused' && topup ? ('warning' as const) : main.level,
      // The bar is the 5 h one; the week or the month say their name.
      text: alert && main.key !== 'window' ? `${name} ${percent} %` : `${percent} %`,
      extra,
      label:
        `Uso de IA, ${name}: ${percent} %` +
        (renews ? `, se renueva ${renews}` : '') +
        (says_topup ? ', usando tu recarga' : ''),
    };
  });

  constructor() {
    void this.status.ensure();

    // Every answer spends: read it again when Vex finishes one.
    let was_typing = false;
    effect(() => {
      const typing = this.store.is_agent_typing();
      if (was_typing && !typing) untracked(() => void this.status.refresh());
      was_typing = typing;
    });

    // With the page left open, the bar empties by itself when it renews.
    effect((onCleanup) => {
      this.reread();
      const main = mainAiWindow(this.status.pool());
      if (!main) return;
      const until = main.resets_at ? new Date(main.resets_at).getTime() - Date.now() : NaN;
      const wait = Number.isNaN(until) ? MAX_RENEWAL_WAIT_MS : until;
      const timer = setTimeout(
        // A failed read leaves the usage as it was: schedule the next one anyway.
        () => void this.status.refresh().finally(() => this.reread.update((n) => n + 1)),
        Math.min(MAX_RENEWAL_WAIT_MS, Math.max(MIN_RENEWAL_WAIT_MS, wait)),
      );
      onCleanup(() => clearTimeout(timer));
    });
  }
}
