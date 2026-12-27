import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import type { ImportRowChoice } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';

/** «Actualizar · Reemplazar · Crear aparte · Dejar como está»: saves on choosing, for a row or for a group. */
@Component({
  selector: 'app-import-choice-pills',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div role="group" class="flex flex-wrap gap-1" [attr.aria-label]="label()" [attr.aria-labelledby]="labelledby()">
      @for (option of options(); track option.value) {
        <!-- While it saves it stays focusable: a disabled button would drop the focus. -->
        <button
          type="button"
          class="inline-flex min-h-8 items-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 aria-disabled:opacity-60"
          [class]="
            option.value === value()
              ? 'border-primary/25 bg-primary/15 text-primary-on-tint'
              : 'border-border bg-surface text-text-primary hover:bg-primary/10'
          "
          [attr.data-choice-value]="option.value"
          [attr.aria-pressed]="option.value === value()"
          [attr.aria-disabled]="busy() ? 'true' : null"
          [attr.tabindex]="inGrid() ? -1 : null"
          (click)="choose(option.value)"
        >
          {{ option.label }}
        </button>
      }
    </div>
  `,
})
export class ImportChoicePillsComponent {
  readonly choices = input.required<readonly ImportRowChoice[]>();
  readonly value = input<ImportRowChoice | null>(null);
  readonly label = input<string | null>(null);
  readonly labelledby = input<string | null>(null);
  /** Customers of another store: «Actualizar» only adds them to this one. */
  readonly otherStore = input(false);
  readonly busy = input(false);
  /** Inside the grid the options are reached with Enter and the arrows. */
  readonly inGrid = input(false);
  readonly chosen = output<ImportRowChoice>();

  readonly options = computed(() =>
    this.choices().map((value) => ({
      value,
      label: importChoiceLabel(value, this.otherStore()),
    })),
  );

  choose(value: ImportRowChoice): void {
    if (!this.busy() && value !== this.value()) this.chosen.emit(value);
  }
}

export const importChoiceLabel = (choice: ImportRowChoice, otherStore: boolean): string =>
  otherStore && choice === 'update' ? IMPORT_REVIEW_COPY.choice.link : IMPORT_REVIEW_COPY.choice.labels[choice];
