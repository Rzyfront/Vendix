import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { TRASH_CONFIRMATION } from './trash.api';

/** Asks to type «ELIMINAR» before something that cannot be undone. */
@Component({
  selector: 'app-trash-confirm-modal',
  standalone: true,
  imports: [ButtonComponent, FormsModule, InputComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="true"
      [title]="title()"
      size="sm"
      describedBy="trash-confirm-text"
      [showCloseButton]="!busy()"
      [closeOnEscape]="!busy()"
      (isOpenChange)="onOpenChange($event)"
    >
      <form id="trash-confirm-form" class="flex flex-col gap-4" (ngSubmit)="confirm()">
        <div id="trash-confirm-text" class="flex flex-col gap-2 text-sm text-text-primary">
          <p class="break-words">{{ message() }}</p>
          @if (details().length) {
            <ul class="list-disc pl-5">
              @for (detail of details(); track detail) {
                <li>{{ detail }}</li>
              }
            </ul>
          }
          <p class="font-semibold">Esta acción no se puede deshacer.</p>
        </div>
        <app-input
          name="confirmation"
          [label]="'Escribe ' + word + ' para confirmar'"
          [disabled]="busy()"
          [ngModel]="typed()"
          (ngModelChange)="typed.set($event ?? '')"
        />
        @if (busy() && progress()) {
          <p class="text-sm text-text-secondary" role="status">{{ progress() }}</p>
        }
      </form>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" [disabled]="busy()" (clicked)="closed.emit()">Cancelar</app-button>
        <app-button
          variant="danger"
          type="submit"
          form="trash-confirm-form"
          [disabled]="!ready()"
          [loading]="busy()"
        >
          {{ actionText() }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class TrashConfirmModalComponent {
  readonly title = input.required<string>();
  readonly message = input.required<string>();
  /** What is affected, one line each. */
  readonly details = input<readonly string[]>([]);
  readonly actionText = input.required<string>();
  readonly busy = input(false);
  readonly progress = input('');
  readonly confirmed = output<void>();
  readonly closed = output<void>();

  readonly word = TRASH_CONFIRMATION;
  readonly typed = signal('');
  /** Phone keyboards write in lower case: the word counts, not the capitals. */
  readonly ready = computed(() => !this.busy() && this.typed().trim().toUpperCase() === TRASH_CONFIRMATION);

  confirm(): void {
    if (this.ready()) this.confirmed.emit();
  }

  onOpenChange(open: boolean): void {
    if (!open && !this.busy()) this.closed.emit();
  }
}
