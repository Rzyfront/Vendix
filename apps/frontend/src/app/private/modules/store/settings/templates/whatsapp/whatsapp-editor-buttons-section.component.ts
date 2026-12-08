import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import { WA_TEMPLATE_LIMITS, waTemplateVariables } from '../../../../../../shared/constants/whatsapp-templates';
import {
  WA_BINDING_OPTIONS,
  type ButtonDraft,
  type ButtonType,
} from '../../../customers/crm/whatsapp-templates/whatsapp-template-drafts';
import type { FieldErrorFn } from './whatsapp-editor.model';

export type ButtonTextKey = 'text' | 'url' | 'example' | 'phone_number';

/**
 * QUI-1199 (H27) · «Botones» card of the WhatsApp editor (standard and
 * limited-time offer formats; the carousel keeps its own per card). It keeps
 * no state: the page owns the buttons and applies what this emits.
 */
@Component({
  selector: 'app-wa-buttons-section',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4">
      <div class="flex items-center justify-between gap-2">
        <p class="text-sm font-medium text-text-primary">Botones ({{ buttons().length }} / {{ limits.BUTTONS_MAX }})</p>
        @if (!readOnly()) {
          <app-button
            variant="outline"
            size="sm"
            [disabled]="buttons().length >= limits.BUTTONS_MAX"
            (clicked)="add.emit()"
          >
            <app-icon name="plus" [size]="14" slot="icon" />
            Agregar botón
          </app-button>
        }
      </div>
      @if (errorOf()('buttons'); as groupError) {
        <p class="text-sm text-error" role="alert">{{ groupError }}</p>
      }
      @if (!buttons().length) {
        <p class="text-xs text-text-secondary">Sin botones. Puedes agregar hasta {{ limits.BUTTONS_MAX }}.</p>
      }
      @for (button of buttons(); track $index; let i = $index) {
        <div class="flex flex-col gap-2 rounded-xl border border-border p-3">
          <div class="flex items-end gap-2">
            <div class="flex-1">
              <app-selector
                label="Tipo de botón"
                [options]="typeOptions()"
                [value]="button.type"
                [disabled]="readOnly()"
                (valueChange)="typeChange.emit({ index: i, value: $event })"
              ></app-selector>
            </div>
            @if (!readOnly()) {
              <app-button
                variant="ghost"
                size="sm"
                [ariaLabel]="'Quitar botón ' + (i + 1)"
                (clicked)="remove.emit(i)"
              >
                <app-icon slot="icon" name="x" [size]="16" />
              </app-button>
            }
          </div>
          @if (button.type !== 'COPY_CODE') {
            <app-input
              label="Texto del botón"
              [maxlength]="limits.BUTTON_TEXT_MAX"
              [disabled]="readOnly()"
              [error]="errorOf()('buttons.' + i + '.text')"
              [ngModel]="button.text"
              (ngModelChange)="patch.emit({ index: i, key: 'text', value: $event })"
            ></app-input>
          }
          @if (button.type === 'URL') {
            <app-input
              label="Enlace"
              placeholder="https://mitienda.com/oferta"
              [disabled]="readOnly()"
              [error]="errorOf()('buttons.' + i + '.url')"
              [helperText]="urlHelper"
              [ngModel]="button.url"
              (ngModelChange)="patch.emit({ index: i, key: 'url', value: $event })"
            ></app-input>
            @if (urlHasVariable(button.url)) {
              <app-input
                label="Enlace de ejemplo"
                placeholder="https://mitienda.com/oferta/verano"
                [disabled]="readOnly()"
                [error]="errorOf()('buttons.' + i + '.example')"
                [ngModel]="button.example"
                (ngModelChange)="patch.emit({ index: i, key: 'example', value: $event })"
              ></app-input>
              <app-selector
                [label]="'Dato de ' + variableOne + ' del enlace'"
                [options]="bindingOptions"
                [value]="bindings()[i] ?? ''"
                [disabled]="readOnly()"
                [errorText]="errorOf()('variable_bindings.buttons.' + i) ?? ''"
                (valueChange)="bindingChange.emit({ index: i, value: asText($event) })"
              ></app-selector>
            }
          }
          @if (button.type === 'PHONE_NUMBER') {
            <app-input
              label="Teléfono"
              placeholder="+573001234567"
              [maxlength]="limits.PHONE_MAX"
              [disabled]="readOnly()"
              [error]="errorOf()('buttons.' + i + '.phone_number')"
              [ngModel]="button.phone_number"
              (ngModelChange)="patch.emit({ index: i, key: 'phone_number', value: $event })"
            ></app-input>
          }
          @if (button.type === 'COPY_CODE') {
            <app-input
              label="Código de ejemplo"
              placeholder="PROMO2026"
              [maxlength]="limits.COPY_CODE_MAX"
              [disabled]="readOnly()"
              [error]="errorOf()('buttons.' + i + '.example')"
              [ngModel]="button.example"
              (ngModelChange)="patch.emit({ index: i, key: 'example', value: $event })"
            ></app-input>
            <app-selector
              label="Dato del código"
              [options]="bindingOptions"
              [value]="bindings()[i] ?? ''"
              [disabled]="readOnly()"
              [errorText]="errorOf()('variable_bindings.buttons.' + i) ?? ''"
              (valueChange)="bindingChange.emit({ index: i, value: asText($event) })"
            ></app-selector>
          }
        </div>
      }
    </div>
  `,
})
export class WhatsappEditorButtonsSectionComponent {
  readonly readOnly = input(false);
  readonly buttons = input.required<ButtonDraft[]>();
  readonly typeOptions = input.required<{ value: ButtonType; label: string }[]>();
  /** Business data bound to each button (URL variable or copy code). */
  readonly bindings = input<string[]>([]);
  readonly errorOf = input.required<FieldErrorFn>();

  readonly add = output<void>();
  readonly remove = output<number>();
  readonly typeChange = output<{ index: number; value: string | number | null }>();
  readonly patch = output<{ index: number; key: ButtonTextKey; value: string }>();
  readonly bindingChange = output<{ index: number; value: string }>();

  protected readonly limits = WA_TEMPLATE_LIMITS;
  protected readonly bindingOptions = WA_BINDING_OPTIONS;
  protected readonly variableOne = '{{1}}';
  protected readonly urlHelper = 'Opcional: una variable {{1}} al final del enlace.';

  protected urlHasVariable(url: string): boolean {
    return waTemplateVariables(url).length > 0;
  }

  protected asText(value: unknown): string {
    return String(value ?? '');
  }
}
