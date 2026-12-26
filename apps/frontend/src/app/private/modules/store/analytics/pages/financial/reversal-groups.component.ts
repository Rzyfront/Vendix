import { Component, computed, input } from '@angular/core';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import type { ReversalGroup } from '../../services/analytics.service';

/** QUI-1349 — one grouping of the report («Motivo», «Quién canceló»…), biggest first. */
@Component({
  selector: 'vendix-reversal-groups',
  standalone: true,
  imports: [CurrencyPipe],
  template: `
    <section class="h-full rounded-2xl border border-border bg-surface p-4" [attr.aria-label]="heading()">
      <h3 class="text-sm font-bold text-text-primary">{{ heading() }}</h3>
      <ul class="mt-3 max-h-64 space-y-3 overflow-y-auto">
        @for (row of rows(); track row.key) {
          <li>
            <div class="flex items-center justify-between gap-3 text-sm">
              <span class="truncate text-text-primary" [title]="row.label">{{ row.label }}</span>
              <span class="shrink-0 text-text-secondary">
                {{ row.count }} ·
                <span class="font-semibold text-text-primary">{{ row.amount | currency }}</span>
              </span>
            </div>
            <div class="mt-1 h-1.5 overflow-hidden rounded-full bg-border">
              <div class="h-full rounded-full bg-primary" [style.width.%]="row.share"></div>
            </div>
          </li>
        } @empty {
          <li class="text-sm text-text-secondary">Sin datos</li>
        }
      </ul>
    </section>
  `,
})
export class ReversalGroupsComponent {
  readonly heading = input.required<string>();
  readonly groups = input<readonly ReversalGroup[]>([]);

  readonly rows = computed(() => {
    const max = this.groups().reduce((top, g) => Math.max(top, g.amount), 0);
    return this.groups().map((g) => ({
      ...g,
      share: max > 0 ? Math.max(0, (g.amount / max) * 100) : 0,
    }));
  });
}
