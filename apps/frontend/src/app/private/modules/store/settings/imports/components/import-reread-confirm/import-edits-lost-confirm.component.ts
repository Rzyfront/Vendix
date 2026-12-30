import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import { ConfirmationModalComponent } from '../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';

/** What would take the corrections away. */
export type ImportEditsLostBy = 'exclude' | 'skip_ai';

/**
 * Before leaving pages out, or going on without AI, when that takes away what
 * the person corrected in rows already read: how many go, with the words of
 * «Volver a leer». Without corrections nobody opens it.
 */
@Component({
  selector: 'app-import-edits-lost-confirm',
  standalone: true,
  imports: [ConfirmationModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-confirmation-modal
      [isOpen]="true"
      [title]="texts().title"
      [message]="message()"
      [confirmText]="texts().confirm"
      [cancelText]="cancel"
      confirmVariant="danger"
      (confirm)="confirmed.emit()"
      (cancel)="closed.emit()"
      (dismissed)="closed.emit()"
    />
  `,
})
export class ImportEditsLostConfirmComponent {
  readonly by = input.required<ImportEditsLostBy>();
  readonly edits = input.required<number>();
  readonly confirmed = output<void>();
  readonly closed = output<void>();

  readonly cancel = IMPORT_REVIEW_COPY.cancel;
  readonly texts = computed(() => IMPORT_REVIEW_COPY.editsLost[this.by()]);
  readonly message = computed(() => `${IMPORT_REVIEW_COPY.reread.replaced(0, this.edits())}.`);
}
