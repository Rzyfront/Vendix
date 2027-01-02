import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import { IMPORT_SEPARATOR_MAX, importSplitPreview } from '../../pages/run/review/layout-ops';
import type { ImportLayoutSeparator } from '../../services/review.api';

type SeparatorKey = keyof typeof IMPORT_REVIEW_COPY.layout.separators;

const FIXED: Readonly<Record<Exclude<SeparatorKey, 'text'>, ImportLayoutSeparator>> = {
  spaces: '  ',
  semicolon: ';',
  pipe: '|',
  tab: '\t',
};

/** «Partir…»: one column in two, seen on its 3 values before saving (ODD §14.4 «Columnas»). */
@Component({
  selector: 'app-import-column-split',
  standalone: true,
  imports: [ButtonComponent, FormsModule, InputComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div class="flex flex-col gap-3 rounded-xl border border-border bg-background p-3">
      <div class="grid gap-3 sm:grid-cols-2">
        <app-selector
          size="sm"
          [label]="copy.separator"
          [options]="options"
          [value]="key()"
          (valueChange)="onKey($event)"
        />
        @if (key() === 'text') {
          <app-input
            size="sm"
            [label]="copy.separatorText"
            [helperText]="copy.separatorHelp"
            [error]="missing() ? copy.separatorMissing : undefined"
            [ngModel]="text()"
            (ngModelChange)="onText($event)"
          />
        }
      </div>
      <div class="text-xs text-text-primary" data-testid="split-preview" aria-live="polite">
        <p class="font-semibold text-text-secondary">{{ copy.preview }}</p>
        @if (parts()) {
          <ul class="flex flex-col gap-1">
            @for (sample of preview(); track $index) {
              <li class="flex flex-wrap gap-1">
                @for (part of sample; track $index) {
                  <span class="rounded-md border border-border bg-surface px-2 py-0.5">{{ part || empty }}</span>
                }
              </li>
            }
          </ul>
        } @else {
          <p>{{ copy.previewSame }}</p>
        }
      </div>
      <div class="flex flex-wrap justify-end gap-2">
        <app-button variant="ghost" size="sm" (clicked)="closed.emit()">{{ cancel }}</app-button>
        <app-button variant="outline" size="sm" [loading]="busy()" (clicked)="apply()">{{ copy.apply }}</app-button>
      </div>
    </div>
  `,
})
export class ImportColumnSplitComponent {
  readonly samples = input.required<readonly string[]>();
  readonly busy = input(false);
  readonly applied = output<ImportLayoutSeparator>();
  readonly closed = output<void>();

  readonly copy = IMPORT_REVIEW_COPY.layout;
  readonly cancel = IMPORT_REVIEW_COPY.cancel;
  readonly empty = IMPORT_REVIEW_COPY.emptyCell;
  readonly options: SelectorOption[] = Object.entries(this.copy.separators).map(([value, label]) => ({ value, label }));
  readonly key = signal<SeparatorKey>('spaces');
  readonly text = signal('');
  readonly missing = signal(false);

  private readonly separator = computed<ImportLayoutSeparator | null>(() => {
    const key = this.key();
    if (key !== 'text') return FIXED[key];
    const text = this.text();
    return text.trim() && text.length <= IMPORT_SEPARATOR_MAX ? { text } : null;
  });
  readonly preview = computed(() => {
    const separator = this.separator();
    return this.samples().map((sample) => (separator ? importSplitPreview(sample, separator) : [sample]));
  });
  readonly parts = computed(() => this.preview().some((sample) => sample.length > 1));

  onKey(value: string | number | null): void {
    if (typeof value === 'string' && value in this.copy.separators) this.key.set(value as SeparatorKey);
    this.missing.set(false);
  }

  onText(value: string | null): void {
    this.text.set(value ?? '');
    this.missing.set(false);
  }

  apply(): void {
    const separator = this.separator();
    this.missing.set(!separator);
    if (separator && !this.busy()) this.applied.emit(separator);
  }
}
