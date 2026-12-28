import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, output } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import type { ImportExtractedBy } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportHeaderChange, ImportReviewField, ImportReviewTable } from '../../services/review.api';
import { ImportFieldInputComponent } from '../import-table-editor/import-field-input.component';

const ORIGIN_ICONS: Readonly<Record<ImportExtractedBy, string>> = {
  sheet: 'file-spreadsheet',
  pdf_text: 'file-text',
  ai: 'sparkles',
  manual: 'pencil',
};

/** The control of each data of the document. */
const TYPES: Readonly<Record<string, ImportReviewField['type']>> = { date: 'date', total: 'money' };

/** Doubt of the server about a total it could not compare. */
const UNCHECKED_TOTAL = 'document_total_unchecked';

/** Data of the document that must be there and is not. */
export const importMissingHeader = (table: Pick<ImportReviewTable, 'document_header'>): string[] =>
  (table.document_header?.fields ?? []).filter((field) => field.required && !field.value.trim()).map((field) => field.label);

/**
 * «Datos de la factura» (ODD §14.4): what the document says outside of its
 * lines, where each data came from and what does not add up. A total that was
 * not compared is always said.
 */
@Component({
  selector: 'app-import-document-header',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ImportFieldInputComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section
      class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4"
      [attr.aria-labelledby]="titleId"
    >
      <h2 class="text-sm font-semibold text-text-primary" [id]="titleId">{{ title() }}</h2>

      @if (fields().length > 0) {
        <form class="flex flex-col gap-3" (submit)="save($event)">
          <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            @for (field of fields(); track field.key) {
              <div class="flex min-w-0 flex-col gap-1" [attr.data-header]="field.key">
                <app-import-field-input
                  [field]="field.spec"
                  [label]="field.label"
                  [value]="drafts()[field.key] ?? field.value"
                  [error]="field.error"
                  [readOnly]="readOnly()"
                  (valueChange)="write(field.key, $event)"
                />
                <p class="flex items-center gap-1 text-xs text-text-secondary" data-testid="header-origin">
                  <app-icon [name]="field.icon" [size]="12" aria-hidden="true" />
                  {{ field.origin }}
                </p>
                @if (field.key === 'supplier' && match(); as name) {
                  <p class="text-xs text-text-secondary" data-testid="header-match">{{ copy.matches(name) }}</p>
                } @else if (field.key === 'supplier' && createsSupplier() && field.value.trim()) {
                  <p class="text-xs text-text-secondary" data-testid="header-match">{{ copy.willCreate }}</p>
                }
                @for (doubt of field.doubts; track doubt) {
                  <p class="flex items-start gap-1 text-xs text-text-primary" data-testid="header-doubt">
                    <app-icon name="alert-triangle" [size]="12" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
                    {{ doubt }}
                  </p>
                }
              </div>
            }
          </div>
          @if (changed() && !readOnly()) {
            <div class="flex justify-end">
              <app-button type="submit" variant="outline" size="sm" [loading]="busy()">{{ copy.save }}</app-button>
            </div>
          }
        </form>
      }

      @for (warning of warnings(); track warning) {
        <p class="flex items-start gap-1.5 text-sm text-text-primary" data-testid="header-warning">
          <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          {{ warning }}
        </p>
      }
    </section>
  `,
})
export class ImportDocumentHeaderComponent {
  readonly table = input.required<ImportReviewTable>();
  readonly busy = input(false);
  readonly readOnly = input(false);
  /** The person chose to create the supplier of this document. */
  readonly createsSupplier = input(false);
  /** Only the data that changed. */
  readonly saved = output<Record<string, ImportHeaderChange>>();

  readonly copy = IMPORT_REVIEW_COPY.document;
  readonly titleId = 'import-document-title';

  private readonly header = computed(() => this.table().document_header?.fields ?? []);
  private readonly check = computed(() => this.table().document_check);

  /** What was written and not saved; another table, or its new data, starts over. */
  readonly drafts = linkedSignal<string, Readonly<Record<string, string>>>({
    source: () => JSON.stringify([this.table().table_id, this.header()]),
    computation: () => ({}),
  });
  readonly changed = computed(() => Object.keys(this.changes()).length > 0);

  readonly title = computed(() =>
    this.header().some((field) => field.key === 'invoice_number') ? this.copy.invoiceTitle : this.copy.title,
  );
  readonly match = computed(() => this.table().document_header?.match?.label ?? null);

  readonly fields = computed(() => {
    const doubts = this.check()?.header_doubts ?? [];
    return this.header().map((field) => ({
      ...field,
      spec: { key: field.key, label: field.label, required: field.required, type: TYPES[field.key] } as ImportReviewField,
      icon: ORIGIN_ICONS[field.extracted_by],
      origin: this.copy.origin[field.extracted_by],
      error: field.required && !field.value.trim() ? this.copy.missing(field.key, field.label) : '',
      doubts: doubts.filter((doubt) => doubt.key === field.key).map((doubt) => doubt.message || this.copy.doubt),
    }));
  });

  readonly warnings = computed(() => {
    const check = this.check();
    if (!check) return [];
    const known = new Set(this.header().map((field) => field.key));
    const lines = check.header_doubts.filter((doubt) => !known.has(doubt.key)).map((doubt) => doubt.message || this.copy.doubt);
    if (!check.total) {
      // Without a printed total there is nothing to compare; the server may have said it already beside its data.
      const printed = this.header().some((field) => field.key === 'total' && !!field.value.trim());
      if (printed && !check.header_doubts.some((doubt) => doubt.code === UNCHECKED_TOTAL)) lines.push(this.copy.totalUnchecked);
    } else if (!check.total.balanced && check.total.message) lines.push(check.total.message);
    if (check.debit_credit && !check.debit_credit.balanced && check.debit_credit.message) {
      lines.push(check.debit_credit.message);
    }
    return lines;
  });

  private readonly changes = computed(() =>
    Object.fromEntries(
      Object.entries(this.drafts())
        .map(([key, value]) => [key, value.trim()] as const)
        .filter(([key, value]) => value !== (this.header().find((field) => field.key === key)?.value ?? '')),
    ),
  );

  write(key: string, value: string): void {
    this.drafts.update((drafts) => ({ ...drafts, [key]: value }));
  }

  save(event?: Event): void {
    event?.preventDefault();
    if (this.readOnly() || this.busy() || !this.changed()) return;
    this.saved.emit(
      // An empty data goes back to nothing instead of being an empty text.
      Object.fromEntries(Object.entries(this.changes()).map(([key, value]) => [key, value ? { value } : null])),
    );
  }
}
