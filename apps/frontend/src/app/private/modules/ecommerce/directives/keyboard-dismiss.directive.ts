import { Directive, ElementRef, inject, output } from '@angular/core';

const TEXT_INPUT_TYPES = ['text', 'search', 'tel', 'email', 'number', 'password', 'url'];

/** Celular colombiano completo: 10 dígitos que empiezan por 3, con o sin 57. */
const FULL_MOBILE = /^(57)?3\d{9}$/;

/** Campos donde escribir abre el teclado del celular. */
export function isTextField(el: EventTarget | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el instanceof HTMLTextAreaElement) return true;
  return el instanceof HTMLInputElement && TEXT_INPUT_TYPES.includes(el.type);
}

/**
 * QUI-1543 · El teclado del celular se esconde solo dentro del elemento:
 * con «Listo»/Enter (sin enviar el formulario), al completar un celular y al
 * tocar por fuera del campo o cualquier opción. Un `<textarea>` conserva Enter
 * para el salto de línea y las búsquedas de los selectores, el suyo.
 */
@Directive({
  selector: '[appKeyboardDismiss]',
  standalone: true,
  host: {
    '(focusin)': 'onFocusIn($event)',
    '(keydown.enter)': 'onEnter($event)',
    '(input)': 'onInput($event)',
    '(pointerdown)': 'onPointerDown()',
    '(click)': 'onClick($event)',
  },
})
export class KeyboardDismissDirective {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** El comprador terminó un campo (Enter/«Listo» o celular completo). */
  readonly fieldDone = output<void>();

  /** Campo enfocado al empezar el toque: si el toque enfoca otro, ese se respeta. */
  private fieldAtPress: HTMLElement | null = null;

  /** Suelta el campo enfocado, si es de este elemento. */
  dismiss(): void {
    this.activeField()?.blur();
  }

  onFocusIn(event: Event): void {
    this.fieldAtPress = null;
    const field = event.target;
    if (field instanceof HTMLInputElement && isTextField(field) && !field.enterKeyHint) {
      field.enterKeyHint = 'done';
    }
  }

  onEnter(event: Event): void {
    const field = event.target;
    if (
      !(field instanceof HTMLInputElement) ||
      !isTextField(field) ||
      event.defaultPrevented ||
      (event as KeyboardEvent).isComposing
    ) {
      return;
    }
    event.preventDefault();
    field.blur();
    this.fieldDone.emit();
  }

  onInput(event: Event): void {
    const field = event.target;
    if (!(field instanceof HTMLInputElement) || field.type !== 'tel') return;
    // Borrar nunca cierra: el comprador está corrigiendo.
    if ((event as InputEvent).inputType?.startsWith('delete')) return;
    if (!FULL_MOBILE.test(field.value.replace(/\D/g, ''))) return;
    field.blur();
    this.fieldDone.emit();
  }

  onPointerDown(): void {
    this.fieldAtPress = this.activeField();
  }

  onClick(event: Event): void {
    const field = this.fieldAtPress;
    this.fieldAtPress = null;
    if (!field || document.activeElement !== field) return;
    const target = event.target;
    // Otro campo, el mismo o su etiqueta: el comprador sigue escribiendo.
    if (isTextField(target) || (target instanceof Element && target.closest('label'))) return;
    field.blur();
  }

  private activeField(): HTMLElement | null {
    const active = document.activeElement;
    return isTextField(active) && this.host.nativeElement.contains(active) ? active : null;
  }
}
