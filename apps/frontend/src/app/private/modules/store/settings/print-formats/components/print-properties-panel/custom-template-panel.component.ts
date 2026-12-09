import {
  Component,
  ElementRef,
  computed,
  input,
  output,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { DialogService } from '../../../../../../../shared/components/dialog/dialog.service';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TemplateVariableTargetDirective } from '../../../templates/shared/template-variable-target';
import {
  PrintFormatDefinition,
  PrintTokenDefinition,
} from '../../../../../../../core/models/print-formats.model';

/**
 * [print-editor-dsk P5.8] — Custom template panel.
 *
 * Textarea bound to `definition.custom_template`. Provides token
 * autocomplete: when the user types `{{` we surface suggestions pulled
 * from `available_tokens` (read from the parent format detail) and
 * clicking a suggestion inserts the compact `{{path}}` token at the
 * cursor position, replacing the `{{` prefix already typed.
 */
@Component({
  selector: 'app-print-custom-template-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, TemplateVariableTargetDirective],
  template: `
    <section class="vendix-subpanel">
      <h4 class="text-xs font-bold uppercase tracking-wider text-text-secondary mb-2">
        Plantilla Personalizada
      </h4>

      <div class="space-y-2">
        <p class="text-[11px] text-text-tertiary">
          Escribe HTML/CSS libre. Inserta tokens escribiendo <code class="font-mono">{{ '{{' }}</code> y eligiendo de la lista.
        </p>

        <!-- Token autocomplete -->
        @if (showSuggestions()) {
          <div
            #suggestions
            class="rounded-lg border border-primary-500/40 bg-surface shadow-sm p-1.5 max-h-40 overflow-y-auto"
            (focusout)="closeSuggestions($event)"
          >
            @if (filteredTokens().length === 0) {
              <p class="text-[11px] text-text-tertiary py-2 text-center">
                Sin coincidencias.
              </p>
            } @else {
              @for (t of filteredTokens(); track t.path) {
                <button
                  type="button"
                  class="block w-full text-left px-2 py-1 rounded hover:bg-surface-hover transition"
                  (mousedown)="$event.preventDefault()"
                  (click)="insertToken(t)"
                >
                  <code class="text-[11px] font-mono text-primary-500">{{ t.token }}</code>
                  <span class="text-[10px] text-text-tertiary ml-2">{{ t.path }}</span>
                </button>
              }
            }
          </div>
        }

        <!-- Textarea -->
        <textarea
          #editor
          appTemplateVariableTarget
          aria-label="Plantilla personalizada"
          rows="10"
          [ngModel]="template()"
          (ngModelChange)="onInput($event)"
          (keyup)="onKeyUp()"
          (blur)="closeSuggestions($event)"
          placeholder="{{ '{{path.to.field}}' }}"
          class="w-full p-3 font-mono text-xs bg-surface-secondary text-text-primary border border-border rounded-lg focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 leading-relaxed"
        ></textarea>

        <!-- Footer -->
        <div class="flex items-center justify-between text-[10px] text-text-tertiary">
          <span>{{ template().length }} caracteres</span>
          @if (template()) {
            <button
              type="button"
              (click)="clearTemplate()"
              class="text-error hover:opacity-80 underline"
            >
              Volver a modo estructurado
            </button>
          }
        </div>
      </div>
    </section>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .vendix-subpanel {
        padding: 0.625rem;
        border: 1px solid var(--color-border, #e5e7eb);
        border-radius: 0.5rem;
        background: var(--color-surface, #ffffff);
      }
    `,
  ],
})
export class PrintCustomTemplatePanelComponent {
  readonly definition = input.required<PrintFormatDefinition>();
  /**
   * Variables del formato (`detail.available_tokens`). QUI-1199: antes se
   * leían de `definition.available_tokens`, que no existe, y el
   * autocompletado nunca tenía sugerencias.
   */
  readonly availableTokens = input<PrintTokenDefinition[]>([]);
  readonly definitionChanged = output<PrintFormatDefinition>();

  private readonly dialog = inject(DialogService);
  private readonly editorRef = viewChild<ElementRef<HTMLTextAreaElement>>('editor');
  private readonly suggestionsRef = viewChild<ElementRef<HTMLElement>>('suggestions');

  readonly template = computed<string>(() => {
    return this.definition().custom_template ?? '';
  });

  /**
   * Texto escrito tras un `{{` sin cerrar junto al cursor; `null` cuando no
   * hay una variable a medio escribir (popover cerrado). Un `{{` recién
   * escrito abre el popover con prefijo vacío.
   */
  readonly suggestionPrefix = signal<string | null>(null);
  readonly showSuggestions = computed(() => this.suggestionPrefix() !== null);

  readonly filteredTokens = computed<PrintTokenDefinition[]>(() => {
    const prefix = (this.suggestionPrefix() ?? '').toLowerCase();
    if (!prefix) return this.availableTokens();
    return this.availableTokens().filter(
      (t) =>
        t.path.toLowerCase().includes(prefix) ||
        t.token.toLowerCase().includes(prefix),
    );
  });

  emit(next: PrintFormatDefinition): void {
    this.definitionChanged.emit(next);
  }

  onInput(value: string): void {
    this.emit({ ...this.definition(), custom_template: value });
    this.updateSuggestionState();
  }

  onKeyUp(): void {
    this.updateSuggestionState();
  }

  /**
   * Closes the list when focus leaves both the editor and the list (r7 H23:
   * no timer). Moving into the list (click or Tab) keeps it open, so a
   * suggestion can be picked with the mouse or the keyboard.
   */
  closeSuggestions(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (next && (next === this.editorRef()?.nativeElement || this.suggestionsRef()?.nativeElement.contains(next))) return;
    this.suggestionPrefix.set(null);
  }

  /**
   * Inserta `{{ruta}}` en el cursor. QUI-1199: si la persona ya escribió
   * `{{` (y parte del nombre) se reemplaza ese fragmento en vez de anteponer
   * otro `{{`, que dejaba `{{{{ ruta }}` desbalanceado (E-P4). Se inserta la
   * forma compacta, la misma que usa todo el editor (E-P1).
   */
  insertToken(token: PrintTokenDefinition): void {
    const editor = this.editorRef()?.nativeElement;
    const current = this.template();
    const start = editor?.selectionStart ?? current.length;
    const end = editor?.selectionEnd ?? current.length;
    const from = findOpenTokenStart(current, start) ?? start;
    const snippet = token.insert ?? `{{${token.path}}}`;
    const next = current.slice(0, from) + snippet + current.slice(end);
    this.emit({ ...this.definition(), custom_template: next });
    this.suggestionPrefix.set(null);
    // Write the new text and the caret to the field right now. The model binding
    // writes the same value on the next render, which leaves the caret alone
    // (the browser only moves it when the value changes).
    if (editor) {
      const caret = from + snippet.length;
      editor.value = next;
      editor.focus();
      editor.setSelectionRange(caret, caret);
    }
  }

  /** r5 H26: going back to blocks deletes what was written, so it asks first. */
  async clearTemplate(): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Volver a modo estructurado',
      message:
        'Se borra la plantilla personalizada que escribiste y el documento vuelve a armarse con los bloques y columnas. Si todavía no guardas, puedes recuperarla saliendo sin guardar.',
      confirmText: 'Borrar y volver',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.emit({ ...this.definition(), custom_template: '' });
    this.suggestionPrefix.set(null);
  }

  private updateSuggestionState(): void {
    const editor = this.editorRef()?.nativeElement;
    if (!editor) return;
    const caret = editor.selectionStart ?? 0;
    const value = this.template();
    const open = findOpenTokenStart(value, caret);
    this.suggestionPrefix.set(open === null ? null : value.slice(open + 2, caret).trim());
  }
}

/** Ventana máxima hacia atrás para buscar un `{{` sin cerrar. */
const OPEN_TOKEN_LOOKBACK = 80;

/**
 * Índice del `{{` sin cerrar que precede a `caret` (a lo sumo
 * `OPEN_TOKEN_LOOKBACK` caracteres atrás), o `null` si no hay una variable a
 * medio escribir. Exportada para el spec.
 */
export function findOpenTokenStart(value: string, caret: number): number | null {
  const windowStart = Math.max(0, caret - OPEN_TOKEN_LOOKBACK);
  const recent = value.slice(windowStart, caret);
  const lastOpen = recent.lastIndexOf('{{');
  if (lastOpen < 0) return null;
  if (recent.slice(lastOpen + 2).includes('}}')) return null;
  return windowStart + lastOpen;
}
