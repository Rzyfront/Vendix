import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { WA_TEMPLATE_LIMITS } from '../../../../../../shared/constants/whatsapp-templates';
import { WA_BINDING_OPTIONS } from '../../../customers/crm/whatsapp-templates/whatsapp-template-drafts';
import type { FieldErrorFn } from './whatsapp-editor.model';

/**
 * QUI-1199 (H27) · «Cuerpo del mensaje» of the WhatsApp editor: the text with
 * its counters and «Insertar variable», and one row per `{{n}}` with Meta's
 * example and the business data it receives. The page owns the values.
 */
@Component({
  selector: 'app-wa-body-section',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent, SelectorComponent, TextareaComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    <div
      class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-3 md:p-4"
      data-testid="wa-body-field"
      (focusin)="caret.emit($event)"
      (click)="caret.emit($event)"
      (keyup)="caret.emit($event)"
    >
      <app-textarea
        label="Cuerpo del mensaje"
        [rows]="6"
        [readonly]="readOnly()"
        [error]="errorOf()('body.text') ?? errorOf()('body.variables')"
        [placeholder]="placeholder"
        [ngModel]="text()"
        (ngModelChange)="textChange.emit($event)"
      ></app-textarea>
      <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
        <span [class.text-error]="text().length > maxLength()" data-testid="wa-body-count">
          {{ text().length }} / {{ maxLength() }} caracteres · {{ variableCount() }} / {{ variablesMax }} variables
        </span>
        @if (!readOnly()) {
          <app-button
            variant="outline"
            size="sm"
            data-testid="wa-insert-variable"
            [disabled]="full()"
            (clicked)="insertVariable.emit()"
          >
            <app-icon name="plus" [size]="14" slot="icon" />
            Insertar variable {{ nextLabel() }}
          </app-button>
        }
      </div>
      @if (!readOnly() && full()) {
        <p class="text-xs text-text-secondary" data-testid="wa-variables-full">
          Máximo {{ variablesMax }} variables en el cuerpo (límite de Meta).
        </p>
      }
    </div>

    @if (rows().length) {
      <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4" data-testid="wa-variable-rows">
        <p class="text-sm font-medium text-text-primary">Variables del cuerpo</p>
        <p class="text-xs text-text-secondary">
          Meta pide un ejemplo por variable. Elige qué dato real recibirá cada cliente, o deja texto fijo.
        </p>
        @for (row of rows(); track row) {
          <div class="grid items-start gap-3 sm:grid-cols-2">
            <app-input
              [label]="'Ejemplo de {{' + (row + 1) + '}}'"
              placeholder="Ej.: Laura"
              [disabled]="readOnly()"
              [error]="errorOf()('body.examples.' + row)"
              [ngModel]="examples()[row] ?? ''"
              (ngModelChange)="exampleChange.emit({ index: row, value: $event })"
            ></app-input>
            <app-selector
              [label]="'Dato de {{' + (row + 1) + '}}'"
              [options]="bindingOptions"
              [value]="bindings()[row] ?? ''"
              [disabled]="readOnly()"
              [errorText]="errorOf()('variable_bindings.body.' + row) ?? ''"
              (valueChange)="bindingChange.emit({ index: row, value: asText($event) })"
            ></app-selector>
          </div>
        }
      </div>
    }
  `,
})
export class WhatsappEditorBodySectionComponent {
  readonly readOnly = input(false);
  readonly text = input('');
  /** Characters the body admits (a limited-time offer has a shorter limit). */
  readonly maxLength = input<number>(WA_TEMPLATE_LIMITS.BODY_MAX);
  readonly variableCount = input(0);
  /** One row per variable the form edits (the page caps them at Meta's limit). */
  readonly rows = input<number[]>([]);
  /** Meta's variable limit was reached: no more can be inserted. */
  readonly full = input(false);
  readonly examples = input<string[]>([]);
  /** Business data bound to each `{{n}}` of the body. */
  readonly bindings = input<string[]>([]);
  readonly errorOf = input.required<FieldErrorFn>();

  readonly textChange = output<string>();
  readonly exampleChange = output<{ index: number; value: string }>();
  readonly bindingChange = output<{ index: number; value: string }>();
  readonly insertVariable = output<void>();
  /** Focus, click or key event of the text, so the page remembers the cursor. */
  readonly caret = output<Event>();

  protected readonly placeholder = 'Hola {{1}}, en {{2}} tenemos una oferta para ti.';
  protected readonly variablesMax = WA_TEMPLATE_LIMITS.BODY_VARIABLES_MAX;
  protected readonly bindingOptions = WA_BINDING_OPTIONS;

  protected readonly nextLabel = computed(() => `{{${this.variableCount() + 1}}}`);

  protected asText(value: unknown): string {
    return String(value ?? '');
  }
}
