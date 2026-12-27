import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import { ConfirmationModalComponent } from '../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportRereadPreview } from '../../services/review.api';

export type ImportRereadKind = 'improve' | 'retry';

const ENTITIES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
/** The confirmation paints its message as HTML. */
const escaped = (text: string): string => text.replace(/[&<>"]/g, (char) => ENTITIES[char]);

/** The part of the balance a reading takes; `null` when the balance is not known. */
export function importRereadPercent(tokens: number, available: number | null | undefined): string | null {
  return available && available > 0 ? percentText((tokens / available) * 100) : null;
}

const percentText = (percent: number): string => {
  const { reread } = IMPORT_REVIEW_COPY;
  return percent < 1 ? reread.lessThanOne : reread.percent(Math.ceil(percent));
};

/**
 * The ONE confirmation before reading pages again with AI (ODD §14.4
 * «Relectura con IA», D14): what it costs in all, what is replaced and lost,
 * and the privacy note of the server word for word.
 */
@Component({
  selector: 'app-import-reread-confirm',
  standalone: true,
  imports: [ConfirmationModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-confirmation-modal
      [isOpen]="true"
      size="md"
      [title]="kind() === 'improve' ? copy.improveTitle : copy.retryTitle"
      [message]="message()"
      [confirmText]="copy.confirm"
      [cancelText]="cancel"
      confirmVariant="primary"
      (confirm)="confirmed.emit()"
      (cancel)="closed.emit()"
      (dismissed)="closed.emit()"
    />
  `,
})
export class ImportRereadConfirmComponent {
  readonly preview = input.required<ImportRereadPreview>();
  readonly kind = input.required<ImportRereadKind>();
  /** Balance left, as the import knows it. */
  readonly available = input<number | null>(null);
  readonly confirmed = output<void>();
  readonly closed = output<void>();

  readonly copy = IMPORT_REVIEW_COPY.reread;
  readonly cancel = IMPORT_REVIEW_COPY.cancel;

  readonly message = computed(() => {
    const { pages, estimate, rows_replaced, edits_lost, pages_left, provider_note } = this.preview();
    const percent = importRereadPercent(estimate.tokens_with_margin, this.available());
    // A document never read with AI has no balance in the view: the estimate says its part of the month.
    const month = estimate.plan_month_percent;
    const cost = [
      percent === null && month !== null
        ? this.copy.ofMonth(this.kind(), pages.length, percentText(month))
        : this.copy.text(this.kind(), pages.length, percent),
      this.copy.replaced(rows_replaced, edits_lost),
      pages_left > 0 ? this.copy.left(pages_left) : '',
    ];
    return [cost.filter(Boolean).join('. '), provider_note]
      .filter((line): line is string => !!line)
      .map(escaped)
      .join('<br><br>');
  });
}
