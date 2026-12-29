import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import { importThousands } from '../../constants/copy/common';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';

/** Pills that filter the rows of a table, each with how many it leaves (ODD §14.4 «Filtros»). */
@Component({
  selector: 'app-import-filter-pills',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (pills().length > 0) {
      <div class="flex flex-wrap gap-2" role="group" [attr.aria-label]="copy.filtersLabel">
        @for (pill of pills(); track pill.id) {
          <button
            type="button"
            class="inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            [class]="
              pill.id === active()
                ? 'border-primary/25 bg-primary/15 text-primary-on-tint'
                : pill.id === 'error'
                  ? 'border-error/25 bg-error/5 text-error hover:bg-error/10'
                  : 'border-border bg-surface text-text-secondary hover:bg-primary/10'
            "
            [attr.aria-pressed]="pill.id === active()"
            [attr.data-filter]="pill.id"
            (click)="activeChange.emit(pill.id)"
          >
            {{ pill.label }}
            <span class="font-bold">{{ thousands(pill.count) }}</span>
          </button>
        }
      </div>
    }
  `,
})
export class ImportFilterPillsComponent<T extends string> {
  readonly pills = input.required<readonly { id: T; label: string; count: number }[]>();
  readonly active = input.required<T>();
  readonly activeChange = output<T>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly thousands = importThousands;
}
