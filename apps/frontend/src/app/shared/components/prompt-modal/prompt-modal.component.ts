import { Component, OnInit, computed, model, input, output, signal } from '@angular/core';

import { FormsModule } from '@angular/forms';
import { ModalComponent } from '../modal/modal.component';
import { ButtonComponent } from '../button/button.component';
import { InputComponent } from '../input/input.component';
import { ReasonChipsComponent } from '../reason-chips/reason-chips.component';
import {
  applyReason,
  OTHER_REASON,
  OTHER_REASON_HINT,
  reasonNeedsDetail,
} from '../../constants/cancel-reasons.constant';

@Component({
  selector: 'app-prompt-modal',
  standalone: true,
  imports: [FormsModule, ModalComponent, ButtonComponent, InputComponent, ReasonChipsComponent],
  templateUrl: './prompt-modal.component.html',
  styleUrl: './prompt-modal.component.scss',
})
export class PromptModalComponent implements OnInit {
  readonly title = input('Ingresar valor');
  readonly message = input('');
  readonly placeholder = input('');
  readonly defaultValue = input('');
  readonly confirmText = input('Aceptar');
  readonly cancelText = input('Cancelar');
  readonly size = input<'sm' | 'md' | 'lg'>('sm');
  readonly showCloseButton = input(true);
  readonly customClasses = input('');
  readonly inputType = input<'text' | 'number'>('text');
  readonly label = input('');
  readonly helperText = input('');
  /** Optional live helper computed from the typed value; wins over `helperText`. */
  readonly helperFor = input<((value: string) => string) | null>(null);
  readonly maxLength = input<number | null>(null);
  readonly confirmVariant = input<'primary' | 'danger'>('primary');
  /**
   * QUI-1308 — motivos rápidos sobre el campo: tocar uno lo escribe en el
   * campo (editable). Vacío = sin pastillas (comportamiento de siempre).
   */
  readonly suggestions = input<readonly string[]>([]);
  readonly isOpen = model(true);

  readonly confirm = output<string>();
  readonly cancel = output<void>();

  inputValue = '';
  /** Typed value as a signal, so the live helper follows it (zoneless). */
  readonly typedValue = signal('');
  readonly shownHelperText = computed(() => {
    const helperFor = this.helperFor();
    return helperFor ? helperFor(this.typedValue()) : this.helperText();
  });

  ngOnInit(): void {
    // Prefill con defaultValue (lo setea DialogService.prompt vía setInput antes
    // del primer change detection). El template usa [(ngModel)]="inputValue", que
    // antes ignoraba defaultValue y dejaba el campo siempre vacío.
    this.inputValue = this.defaultValue();
    this.typedValue.set(this.inputValue);
  }

  onValueChange(value: string): void {
    this.inputValue = value;
    this.typedValue.set(String(value ?? ''));
  }

  /** «Otro» de la lista sin explicación: no se confirma todavía. */
  readonly needsDetail = computed(
    () => this.suggestions().includes(OTHER_REASON) && reasonNeedsDetail(this.typedValue()),
  );
  readonly detailHint = OTHER_REASON_HINT;

  pickSuggestion(value: string): void {
    this.onValueChange(applyReason(this.inputValue, value, this.suggestions()));
  }

  onConfirm(): void {
    if (this.needsDetail()) return;
    this.confirm.emit(this.inputValue);
    this.isOpen.set(false);
  }

  onCancel(): void {
    this.cancel.emit();
    this.isOpen.set(false);
  }
}
