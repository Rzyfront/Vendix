import { ChangeDetectionStrategy, Component, effect, input, model, output, signal, untracked } from '@angular/core';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../../shared/components/modal/modal.component';
import { ImportFieldInputComponent } from '../../../components/import-table-editor/import-field-input.component';
import { IMPORT_REVIEW_COPY } from '../../../constants/copy/review';
import type { ImportReviewField } from '../../../services/review.api';

/** «Precio para 212 filas»: one value for every row with the same problem (ODD §14.4 «Errores»). */
@Component({
  selector: 'app-import-bulk-value-modal',
  standalone: true,
  imports: [ButtonComponent, ImportFieldInputComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [(isOpen)]="isOpen" size="sm" [title]="copy.sameValueTitle(field(), count())">
      <form (submit)="apply($event)">
        @if (isOpen()) {
          <app-import-field-input
            [field]="spec()"
            [label]="field()"
            [error]="empty() ? copy.sameValueEmpty : ''"
            [value]="value()"
            (valueChange)="value.set($event)"
          />
        }
        <button type="submit" class="hidden" tabindex="-1" aria-hidden="true"></button>
      </form>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="ghost" size="sm" (clicked)="isOpen.set(false)">{{ copy.cancel }}</app-button>
        <app-button variant="outline" size="sm" (clicked)="apply()">{{ copy.sameValueApply(count()) }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportBulkValueModalComponent {
  readonly isOpen = model(false);
  readonly field = input.required<string>();
  /** Decides the control: money, a list, an account… */
  readonly spec = input<ImportReviewField | null>(null);
  readonly count = input<number | null>(null);
  readonly applied = output<string>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly value = signal('');
  readonly empty = signal(false);

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        this.value.set('');
        this.empty.set(false);
      });
    });
  }

  apply(event?: Event): void {
    event?.preventDefault();
    const value = this.value().trim();
    this.empty.set(!value);
    if (!value) return;
    this.isOpen.set(false);
    this.applied.emit(value);
  }
}
