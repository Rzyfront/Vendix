import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import {
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_MEDIA_RULES,
  waTemplateVariables,
} from '../../../../../../shared/constants/whatsapp-templates';
import {
  WA_BINDING_OPTIONS,
  type MediaDraft,
} from '../../../customers/crm/whatsapp-templates/whatsapp-template-drafts';
import type { FieldErrorFn, HeaderKind, MediaFormat } from './whatsapp-editor.model';

/**
 * QUI-1199 (H27) · «Encabezado» card of the WhatsApp editor: kind (none, text
 * or media), the text with its example and bound data, or the media file.
 * It keeps no state: the page owns the values and writes what this emits.
 */
@Component({
  selector: 'app-wa-header-section',
  standalone: true,
  imports: [FormsModule, IconComponent, InputComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  template: `
    <div class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-3 md:p-4">
      <app-selector
        label="Encabezado (opcional)"
        [options]="kindOptions()"
        [value]="kind()"
        [disabled]="readOnly()"
        (valueChange)="kindChange.emit($event)"
      ></app-selector>
      @if (kind() === 'TEXT') {
        <div
          data-testid="wa-header-field"
          (focusin)="caret.emit($event)"
          (click)="caret.emit($event)"
          (keyup)="caret.emit($event)"
        >
          <app-input
            label="Encabezado"
            placeholder="Ej.: Oferta para ti"
            [maxlength]="limits.HEADER_TEXT_MAX"
            [disabled]="readOnly()"
            [error]="errorOf()('header.text')"
            [helperText]="text().length + ' / ' + limits.HEADER_TEXT_MAX + ' caracteres. Admite una variable (' + variableOne + ').'"
            [ngModel]="text()"
            (ngModelChange)="textChange.emit($event)"
          ></app-input>
        </div>
        @if (hasVariable()) {
          <div class="grid items-start gap-3 sm:grid-cols-2">
            <app-input
              label="Ejemplo de la variable del encabezado"
              placeholder="Ej.: Laura"
              [disabled]="readOnly()"
              [error]="errorOf()('header.example')"
              [ngModel]="example()"
              (ngModelChange)="exampleChange.emit($event)"
            ></app-input>
            <app-selector
              [label]="'Dato de ' + variableOne + ' del encabezado'"
              [options]="bindingOptions"
              [value]="binding()"
              [disabled]="readOnly()"
              [errorText]="errorOf()('variable_bindings.header') ?? ''"
              (valueChange)="bindingChange.emit(asText($event))"
            ></app-selector>
          </div>
        }
      }
      @if (mediaFormat(); as format) {
        <div class="flex flex-col gap-2" data-testid="wa-media-section">
          <p class="text-xs text-text-secondary">
            Formato admitido: {{ mediaHint() }}. Este archivo es el ejemplo que Meta revisa y el mismo que se envía con cada mensaje.
          </p>
          @if (media(); as file) {
            <div class="flex items-center gap-2 rounded-xl bg-surface-secondary p-2 text-sm">
              <app-icon [name]="mediaIcon()" [size]="16" class="shrink-0" />
              <span class="min-w-0 flex-1 truncate">{{ file.filename }}</span>
            </div>
          }
          @if (!readOnly()) {
            <label
              class="inline-flex w-fit cursor-pointer items-center gap-2 rounded-xl border border-border px-3 py-2 text-sm font-medium focus-within:ring-2 focus-within:ring-primary/40"
            >
              <app-icon [name]="uploading() ? 'loader-2' : 'upload'" [size]="14" [spin]="uploading()" />
              {{ uploading() ? 'Subiendo…' : media() ? 'Reemplazar archivo' : 'Subir archivo' }}
              <input
                type="file"
                class="sr-only"
                data-testid="wa-media-input"
                [accept]="mediaAccept()"
                [disabled]="uploading()"
                (change)="mediaPicked.emit($event)"
              />
            </label>
          }
          @if (mediaError(); as problem) {
            <p class="text-sm text-error" role="alert">{{ problem }}</p>
          } @else if (errorOf()('header.media'); as problem) {
            <p class="text-sm text-error" role="alert">{{ problem }}</p>
          }
        </div>
      }
      @if (errorOf()('header'); as problem) {
        <p class="text-sm text-error" role="alert">{{ problem }}</p>
      }
    </div>
  `,
})
export class WhatsappEditorHeaderSectionComponent {
  readonly readOnly = input(false);
  readonly kindOptions = input.required<{ value: HeaderKind; label: string }[]>();
  readonly kind = input.required<HeaderKind>();
  readonly text = input('');
  readonly example = input('');
  /** Business data bound to the header variable. */
  readonly binding = input('');
  readonly media = input<MediaDraft | null>(null);
  readonly uploading = input(false);
  readonly mediaError = input<string | null>(null);
  readonly errorOf = input.required<FieldErrorFn>();

  readonly kindChange = output<string | number | null>();
  readonly textChange = output<string>();
  readonly exampleChange = output<string>();
  readonly bindingChange = output<string>();
  readonly mediaPicked = output<Event>();
  /** Focus, click or key event of the text field, so the page remembers the cursor. */
  readonly caret = output<Event>();

  protected readonly limits = WA_TEMPLATE_LIMITS;
  protected readonly bindingOptions = WA_BINDING_OPTIONS;
  protected readonly variableOne = '{{1}}';

  protected readonly hasVariable = computed(() => waTemplateVariables(this.text()).length > 0);
  protected readonly mediaFormat = computed<MediaFormat | null>(() => {
    const kind = this.kind();
    return kind === 'IMAGE' || kind === 'VIDEO' || kind === 'DOCUMENT' ? kind : null;
  });
  protected readonly mediaHint = computed(() => {
    const format = this.mediaFormat();
    return format ? WA_TEMPLATE_MEDIA_RULES[format].hint : '';
  });
  protected readonly mediaAccept = computed(() => {
    const format = this.mediaFormat();
    return format ? WA_TEMPLATE_MEDIA_RULES[format].mimes.join(',') : '';
  });
  protected readonly mediaIcon = computed(() => {
    const format = this.mediaFormat();
    return format === 'VIDEO' ? 'video' : format === 'DOCUMENT' ? 'file-text' : 'image';
  });

  protected asText(value: unknown): string {
    return String(value ?? '');
  }
}
