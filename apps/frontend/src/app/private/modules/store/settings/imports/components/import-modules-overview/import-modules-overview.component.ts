import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportModuleCard, ImportModuleState } from '../../pages/run/review/review-model';

const STATE_TONES: Readonly<Record<ImportModuleState, 'success' | 'warning' | 'error' | 'neutral'>> = {
  ready: 'success',
  nothing_new: 'neutral',
  question: 'warning',
  errors: 'error',
  column: 'error',
  blocked: 'neutral',
  undecided: 'warning',
};

/**
 * What a file with several kinds of data brings, one card per module, before
 * any table: how many records, how they are and whether they need something.
 * The whole card is a button that opens its table.
 */
@Component({
  selector: 'app-import-modules-overview',
  standalone: true,
  imports: [BadgeComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <p class="mb-3 text-sm text-text-secondary">{{ copy.overview.hint }}</p>
    <ul class="grid gap-3 md:grid-cols-2" [attr.aria-label]="copy.overview.label">
      @for (card of cards(); track card.key) {
        <li class="min-w-0">
          <button
            type="button"
            class="flex h-full w-full items-center gap-3 rounded-2xl border border-border bg-surface p-4 text-left transition-colors hover:border-primary/25 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            [attr.data-module]="card.key"
            (click)="opened.emit(card)"
          >
            <span
              class="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary-on-tint"
              aria-hidden="true"
            >
              <app-icon [name]="card.icon" [size]="20" />
            </span>
            <span class="flex min-w-0 flex-1 flex-col gap-1">
              <span class="break-words text-sm font-bold text-text-primary md:text-base">{{ card.label }}</span>
              <span class="text-sm tabular-nums text-text-secondary">{{ copy.overview.records(card.rows) }}</span>
              @if (copy.overview.parts(card); as parts) {
                <span class="text-xs tabular-nums text-text-secondary">{{ parts }}</span>
              }
              <app-badge class="self-start" size="sm" [variant]="tones[card.state]">{{
                copy.overview.state(card.state, card.errors)
              }}</app-badge>
            </span>
            <app-icon name="chevron-right" [size]="16" class="shrink-0 text-text-secondary" aria-hidden="true" />
          </button>
        </li>
      }
    </ul>
  `,
})
export class ImportModulesOverviewComponent {
  readonly cards = input.required<readonly ImportModuleCard[]>();
  readonly opened = output<ImportModuleCard>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly tones = STATE_TONES;
}
