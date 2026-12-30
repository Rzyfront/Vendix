import { Directive, ElementRef, effect, inject, input, output } from '@angular/core';

/**
 * Texto que se escribe sobre el lienzo. Siempre texto plano: nunca entra HTML,
 * tampoco al pegar. El texto de afuera solo se escribe si es distinto, para no
 * mover el cursor de quien está escribiendo.
 */
@Directive({
  selector: '[appInlineText]',
  standalone: true,
  host: {
    '[attr.contenteditable]': "editable() ? mode : null",
    '[attr.role]': "editable() ? 'textbox' : null",
    '[attr.aria-label]': 'editable() ? label() : null',
    '[attr.aria-multiline]': "editable() && multiline() ? 'true' : null",
    '[attr.spellcheck]': "editable() ? 'true' : null",
    '(input)': 'onInput()',
    '(paste)': 'onPaste($event)',
    '(drop)': '$event.preventDefault()',
    '(keydown.enter)': 'onEnter($event)',
  },
})
export class InlineTextDirective {
  readonly appInlineText = input.required<string>();
  readonly editable = input(false);
  readonly multiline = input(true);
  readonly maxLength = input(1200);
  readonly label = input('Texto');
  readonly textChange = output<string>();
  /** Enter en un texto de una sola línea. */
  readonly enter = output<void>();

  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  protected readonly mode = supportsPlaintext() ? 'plaintext-only' : 'true';

  constructor() {
    effect(() => {
      const text = this.appInlineText();
      if (this.read() !== text) this.element.textContent = text;
    });
  }

  protected onInput(): void {
    if (!this.editable()) return;
    let text = this.read();
    if (text.length > this.maxLength()) {
      text = text.slice(0, this.maxLength());
      this.element.textContent = text;
      this.caretToEnd();
    }
    this.textChange.emit(text);
  }

  protected onPaste(event: ClipboardEvent): void {
    if (!this.editable()) return;
    event.preventDefault();
    const raw = event.clipboardData?.getData('text/plain') ?? '';
    const text = this.multiline() ? raw.replace(/\r\n?/g, '\n') : raw.replace(/\s+/g, ' ');
    // `execCommand` respeta el cursor y la selección, y dispara `input`.
    document.execCommand('insertText', false, text);
  }

  protected onEnter(event: Event): void {
    if (!this.editable() || (event as KeyboardEvent).isComposing) return;
    if (this.multiline()) return;
    event.preventDefault();
    this.enter.emit();
  }

  /**
   * No usa `innerText`: aplicaría las mayúsculas del estilo al texto guardado.
   * El navegador agrega un salto final para pintar una línea vacía; ese no cuenta.
   */
  private read(): string {
    return plainText(this.element).replace(/\u00a0/g, ' ').replace(/\n$/, '');
  }

  private caretToEnd(): void {
    const selection = window.getSelection();
    selection?.selectAllChildren(this.element);
    selection?.collapseToEnd();
  }
}

function plainText(node: Node): string {
  return Array.from(node.childNodes)
    .map((child, index) => {
      if (child.nodeName === 'BR') return '\n';
      if (child.nodeType === Node.TEXT_NODE) return child.nodeValue ?? '';
      return (index && child.nodeName === 'DIV' ? '\n' : '') + plainText(child);
    })
    .join('');
}

function supportsPlaintext(): boolean {
  const probe = document.createElement('div');
  probe.setAttribute('contenteditable', 'plaintext-only');
  return probe.contentEditable === 'plaintext-only';
}
