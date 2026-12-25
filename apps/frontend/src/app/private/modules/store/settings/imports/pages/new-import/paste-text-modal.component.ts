import { ChangeDetectionStrategy, Component, computed, model, output } from '@angular/core';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { toSignal } from '@angular/core/rxjs-interop';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { TextareaComponent } from '../../../../../../../shared/components/textarea/textarea.component';
import { IMPORT_ENABLED_SCOPE, IMPORT_LIMITS } from '../../../../../../../shared/constants/import-decisions';
import { IMPORT_UPLOAD_COPY, importThousands as thousands } from '../../constants/copy/common';

/**
 * «Pegar texto» of «Subir» (ODD §14.4): a list or table pasted as text joins
 * the import as one more file. «Agregar texto» is only disabled while the
 * field is empty (it is solved right there).
 */
@Component({
  selector: 'app-import-paste-text-modal',
  standalone: true,
  imports: [ReactiveFormsModule, ModalComponent, TextareaComponent, ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="onOpenChange($event)"
      [title]="copy.pasteModalTitle"
      size="md"
      [fullScreenOnMobile]="true"
    >
      <app-textarea
        [formControl]="text"
        [label]="copy.pasteModalLabel"
        [placeholder]="placeholder"
        [rows]="10"
      />
      <p class="mt-2 text-xs tabular-nums" [class.text-text-secondary]="!overLimit()" [class.text-error]="overLimit()">
        {{ counter() }}
      </p>
      <!-- P7: one announcement when the limit is passed, not one per keystroke. -->
      <p class="sr-only" aria-live="polite">{{ limitAnnouncement() }}</p>
      <div slot="footer" class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" (clicked)="close()">{{ copy.pasteCancel }}</app-button>
        <app-button variant="primary" [disabled]="empty()" (clicked)="add()">{{ copy.pasteAdd }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportPasteTextModalComponent {
  readonly isOpen = model<boolean>(false);
  readonly submitted = output<string>();

  readonly copy = IMPORT_UPLOAD_COPY;
  readonly placeholder = IMPORT_ENABLED_SCOPE.free_text
    ? IMPORT_UPLOAD_COPY.pasteModalPlaceholder
    : IMPORT_UPLOAD_COPY.pasteModalPlaceholderColumns;
  readonly text = new FormControl<string>('', { nonNullable: true });
  private readonly value = toSignal(this.text.valueChanges, {
    initialValue: this.text.value,
  });

  readonly empty = computed(() => this.value().trim().length === 0);
  readonly overLimit = computed(() => this.value().length > IMPORT_LIMITS.freeTextMaxChars);
  /** Stable while typing: it only changes when the text passes the limit or goes back under it. */
  readonly limitAnnouncement = computed(() =>
    this.overLimit() ? this.copy.pasteOverLimit(thousands(IMPORT_LIMITS.freeTextMaxChars)) : '',
  );
  readonly counter = computed(() =>
    this.copy.pasteCounter(thousands(this.value().length), thousands(IMPORT_LIMITS.freeTextMaxChars)),
  );

  onOpenChange(open: boolean): void {
    this.isOpen.set(open);
    if (!open) this.text.setValue('');
  }

  close(): void {
    this.onOpenChange(false);
  }

  add(): void {
    if (this.empty()) return;
    this.submitted.emit(this.value());
    this.close();
  }
}
