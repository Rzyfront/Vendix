import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportRowChoice, ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportReviewColumns, ImportReviewRow } from '../../services/review.api';
import { importRowChoices } from './existing-choice';
import { ImportChoicePillsComponent, importChoiceLabel } from './import-choice-pills.component';

/**
 * What to do with ONE repeated row (ODD §18.4.3). «Crear aparte» needs a code
 * nobody uses: while it is missing, it takes the person to its cell.
 */
@Component({
  selector: 'app-import-row-choice',
  standalone: true,
  imports: [IconComponent, ImportChoicePillsComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (readOnly()) {
      <p data-testid="row-choice">{{ current() }}</p>
    } @else {
      <app-import-choice-pills
        [choices]="choices()"
        [value]="row().existing_choice ?? 'keep'"
        [label]="copy.ofRow(row().row_number)"
        [otherStore]="otherStore()"
        [inGrid]="inGrid()"
        (chosen)="chosen.emit($event)"
      />
      @if (missingKey(); as key) {
        @if (key.writable) {
          <button
            type="button"
            class="mt-1 inline-flex min-h-8 items-center gap-1 rounded-md text-xs font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            data-testid="write-key"
            [attr.tabindex]="inGrid() ? -1 : null"
            (click)="writeKey.emit(key.field)"
          >
            <app-icon name="pencil" [size]="12" aria-hidden="true" />
            {{ copy.writeKey(key.label) }}
          </button>
        } @else {
          <p class="mt-1 text-xs text-text-secondary" data-testid="no-key-column">{{ copy.noKeyColumn(key.label) }}</p>
        }
      }
    }
  `,
})
export class ImportRowChoiceComponent {
  readonly row = input.required<ImportReviewRow>();
  readonly target = input.required<ImportTargetKey | null>();
  readonly columns = input<ImportReviewColumns | null>(null);
  readonly readOnly = input(false);
  readonly inGrid = input(false);
  readonly chosen = output<ImportRowChoice>();
  /** Field whose cell has to be written. */
  readonly writeKey = output<string>();

  readonly copy = IMPORT_REVIEW_COPY.choice;
  readonly choices = computed(() => importRowChoices(this.row(), this.target()));
  readonly otherStore = computed(() => !!this.row().match?.other_store);
  readonly current = computed(() => importChoiceLabel(this.row().existing_choice ?? 'keep', this.otherStore()));

  /** The code «Crear aparte» waits for. */
  readonly missingKey = computed<{ field: string; label: string; writable: boolean } | null>(() => {
    const issue = this.row().issues.find(({ code }) => code === 'separate_key_in_use' || code === 'separate_key_required');
    // Repeated through another row of its product: it is changed there, and the message says so.
    if (!issue?.field || issue.message.includes('de otra fila')) return null;
    const columns = this.columns();
    const mapped = new Set([...(columns?.columns ?? []), ...(columns?.derived_columns ?? [])].map((column) => column.field));
    // A person is told apart by the document or by the email.
    const wanted = issue.field === 'document_number' ? ['document_number', 'email'] : [issue.field];
    const field = wanted.find((key) => mapped.has(key));
    const key = field ?? issue.field;
    return { field: key, label: columns?.fields.find((entry) => entry.key === key)?.label ?? key, writable: !!field };
  });
}
