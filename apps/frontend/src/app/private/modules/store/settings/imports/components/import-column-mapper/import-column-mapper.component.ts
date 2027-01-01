import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import type { ImportDecisionView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY, importDecisionText } from '../../constants/copy/review';
import type { ImportReviewColumns } from '../../services/review.api';
import {
  ImportDecisionCardComponent,
  type ImportDecisionAnswer,
} from '../import-decision-card/import-decision-card.component';

type ColumnState = 'open' | 'used' | 'out';

const STATE_ICONS: Readonly<Record<ColumnState, { name: string; css: string }>> = {
  open: { name: 'alert-triangle', css: 'text-warning' },
  used: { name: 'check-circle', css: 'text-success' },
  out: { name: 'minus', css: 'text-text-secondary' },
};

/** Value of «No importar esta columna» in the selector. */
export const IMPORT_NO_FIELD = 'ignore';

export interface ImportColumnChoice {
  column: string;
  /** `null`: «No importar esta columna». */
  field: string | null;
}

/**
 * «Columnas» (ODD §14.4, D20): every column of the file with 3 values and the
 * data it goes to, by hand and without AI. How a column is read (dates,
 * decimals) and what its quantity is are answered in its own line. Splitting
 * and joining columns of a PDF joins this list in u5-03.
 */
@Component({
  selector: 'app-import-column-mapper',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ImportDecisionCardComponent, ModalComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      size="lg"
      [fullScreenOnMobile]="true"
      [title]="copy.columnsModalTitle"
      [subtitle]="subtitle()"
    >
      <div class="flex flex-col gap-3">
        @for (field of missing(); track field.key) {
          <p class="flex items-center gap-1.5 text-sm text-error" data-testid="missing-field">
            <app-icon name="alert-circle" [size]="14" aria-hidden="true" />
            {{ copy.missingColumn(field.label) }}
          </p>
        }
        @if (moved(); as field) {
          <p class="text-xs text-text-secondary" role="status">{{ copy.columnDuplicate(field) }}</p>
        }
        <!-- Without «overflow-hidden»: it would cut the list of each selector in the last rows. -->
        <div class="rounded-2xl border border-border">
          <div
            class="columns-row hidden rounded-t-2xl bg-surface-secondary px-4 py-2 text-xs font-semibold text-text-secondary md:grid"
            aria-hidden="true"
          >
            <span>{{ copy.columnsHead.file }}</span>
            <span>{{ copy.columnsHead.sample }}</span>
            <span></span>
            <span>{{ copy.columnsHead.field }}</span>
            <span></span>
          </div>
          <ul class="divide-y divide-border">
            @for (line of lines(); track line.key) {
              <li class="px-3 py-2.5 last:rounded-b-2xl md:px-4" [class.bg-warning/5]="line.state === 'open'" [attr.data-column]="line.column">
                <div class="columns-row grid items-center gap-x-3 gap-y-1">
                  <p class="truncate text-sm font-semibold text-text-primary" [attr.title]="line.header">
                    {{ line.header }}
                  </p>
                  <p
                    class="columns-sample truncate text-xs text-text-secondary md:text-sm"
                    [attr.title]="copy.columnSamples(line.samples)"
                  >
                    {{ copy.columnSamples(line.samples) }}
                  </p>
                  <app-icon
                    name="arrow-right"
                    [size]="14"
                    class="hidden text-text-secondary md:block"
                    aria-hidden="true"
                  />
                  <app-selector
                    class="columns-select min-w-0"
                    size="sm"
                    [searchable]="true"
                    [ariaLabel]="copy.columnSelect(line.header)"
                    [placeholder]="copy.columnPlaceholder"
                    [options]="options()"
                    [value]="line.value"
                    [disabled]="readOnly() || busy()"
                    (valueChange)="choose(line.column, line.value, $event)"
                  />
                  <span class="columns-state inline-flex justify-end" [attr.data-state]="line.state">
                    <app-icon
                      [name]="STATE_ICONS[line.state].name"
                      [size]="16"
                      [class]="STATE_ICONS[line.state].css"
                      aria-hidden="true"
                    />
                    <span class="sr-only">{{ copy.columnState[line.state] }}</span>
                  </span>
                </div>
                @for (question of line.questions; track question.decision.id) {
                  <app-import-decision-card
                    class="mt-3"
                    [decision]="question.decision"
                    [title]="question.title"
                    [busy]="busy()"
                    [readOnly]="readOnly()"
                    (answer)="decide.emit({ decision: question.decision, answer: $event })"
                  />
                }
              </li>
            }
          </ul>
        </div>
      </div>
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" size="sm" (clicked)="isOpen.set(false)">{{ copy.close }}</app-button>
      </div>
    </app-modal>
  `,
  styles: `
    /* On a phone the data goes under the column, with its state beside the name. */
    .columns-row {
      grid-template-columns: minmax(0, 1fr) auto;
    }

    .columns-sample {
      grid-column: 1 / -1;
      grid-row: 2;
    }

    .columns-select {
      grid-column: 1 / -1;
      grid-row: 3;
    }

    @media (min-width: 768px) {
      .columns-row {
        grid-template-columns: minmax(0, 3fr) minmax(0, 4fr) 1rem minmax(0, 4fr) 1.25rem;
      }

      .columns-sample,
      .columns-select {
        grid-column: auto;
        grid-row: auto;
      }
    }
  `,
})
export class ImportColumnMapperComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  readonly isOpen = model(false);
  readonly columns = input.required<ImportReviewColumns | null>();
  /** Cards of this table; only the ones about a column are shown. */
  readonly decisions = input<readonly ImportDecisionView[]>([]);
  readonly focusColumn = input<string | null>(null);
  readonly busy = input(false);
  readonly readOnly = input(false);
  /** Changes when the server refused a choice: the selectors show again what is saved. */
  readonly resetKey = input(0);
  readonly fieldChange = output<ImportColumnChoice>();
  readonly decide = output<{ decision: ImportDecisionView; answer: ImportDecisionAnswer }>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly STATE_ICONS = STATE_ICONS;
  /** Name of the data that another column had until now. */
  readonly moved = signal<string | null>(null);

  readonly missing = computed(() => {
    const columns = this.columns();
    return (columns?.fields ?? []).filter((field) => columns?.required_missing.includes(field.key));
  });

  readonly options = computed<SelectorOption[]>(() => [
    ...(this.columns()?.fields ?? []).map((field) => ({
      value: field.key,
      label: field.label,
      ...(field.required ? { description: this.copy.required } : {}),
    })),
    { value: IMPORT_NO_FIELD, label: this.copy.ignoreColumn },
  ]);

  readonly lines = computed(() => {
    const decisions = this.decisions();
    return (this.columns()?.columns ?? []).map((column, index) => {
      const header = column.header || this.copy.columnUnnamed(index + 1);
      const mine = decisions.filter((decision) => decision.column === column.column && decision.status !== 'obsolete');
      const open = mine.some((decision) => decision.kind === 'column' && decision.status === 'open');
      return {
        key: `${column.column}:${this.resetKey()}`,
        column: column.column,
        header,
        samples: column.samples,
        state: (open ? 'open' : column.field ? 'used' : 'out') as ColumnState,
        value: column.field ?? (open ? null : IMPORT_NO_FIELD),
        questions: mine
          .filter((decision) => decision.kind === 'format' || decision.kind === 'column_movement')
          .map((decision) => ({ decision, title: importDecisionText(decision, { sheet: '', column: header }).title })),
      };
    });
  });

  readonly subtitle = computed(() => {
    const lines = this.lines();
    return this.copy.columnsModalSubtitle(lines.filter((line) => line.state === 'used').length, lines.length);
  });

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => this.moved.set(null));
      const column = this.focusColumn();
      if (column === null) return;
      afterNextRender(
        // The dialog takes the focus as it opens; the column asked for goes after it.
        () => setTimeout(() => {
          const line = Array.from(this.host.nativeElement.querySelectorAll<HTMLElement>('[data-column]')).find(
            (entry) => entry.dataset['column'] === column,
          );
          line?.querySelector<HTMLElement>('app-selector button, app-selector select')?.focus();
        }),
        { injector: this.injector },
      );
    });
  }

  choose(column: string, before: string | null, value: string | number | null): void {
    if (value === null || value === before) return;
    const field = value === IMPORT_NO_FIELD ? null : String(value);
    const taken = field !== null && this.columns()?.columns.some((other) => other.field === field && other.column !== column);
    this.moved.set(taken ? (this.columns()?.fields.find((entry) => entry.key === field)?.label ?? null) : null);
    this.fieldChange.emit({ column, field });
  }
}
