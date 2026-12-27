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
      [subtitle]="copy.columnsModalSubtitle"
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
        <ul class="flex flex-col gap-3">
          @for (line of lines(); track line.key) {
            <li
              class="grid gap-2 rounded-2xl border border-border p-3 md:grid-cols-2"
              [attr.data-column]="line.column"
            >
              <div class="min-w-0">
                <p class="flex items-center gap-1.5 text-sm font-semibold text-text-primary">
                  @if (line.open) {
                    <app-icon name="alert-triangle" [size]="14" class="text-warning" aria-hidden="true" />
                  }
                  <span class="truncate">{{ line.header }}</span>
                </p>
                <p class="break-words text-xs text-text-secondary">{{ copy.columnSamples(line.samples) }}</p>
              </div>
              <app-selector
                size="sm"
                [searchable]="true"
                [label]="copy.columnSelect(line.header)"
                [placeholder]="copy.columnPlaceholder"
                [options]="options()"
                [value]="line.value"
                [disabled]="readOnly() || busy()"
                (valueChange)="choose(line.column, line.value, $event)"
              />
              @for (question of line.questions; track question.decision.id) {
                <app-import-decision-card
                  class="md:col-span-2"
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
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" size="sm" (clicked)="isOpen.set(false)">{{ copy.close }}</app-button>
      </div>
    </app-modal>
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
        open,
        value: column.field ?? (open ? null : IMPORT_NO_FIELD),
        questions: mine
          .filter((decision) => decision.kind === 'format' || decision.kind === 'column_movement')
          .map((decision) => ({ decision, title: importDecisionText(decision, { sheet: '', column: header }).title })),
      };
    });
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
