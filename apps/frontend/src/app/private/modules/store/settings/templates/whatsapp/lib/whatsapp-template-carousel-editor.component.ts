import { ChangeDetectionStrategy, Component, inject, input, model, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  TextareaComponent,
} from '../../../../../../../shared/components';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import {
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_MEDIA_RULES,
  WA_TEMPLATE_SPECIAL_LIMITS,
  waTemplateBodyVariableCount,
  waTemplateVariables,
} from '../../../../../../../shared/constants/whatsapp-templates';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import {
  ButtonDraft,
  ButtonType,
  CarouselCardDraft,
  WA_BINDING_OPTIONS,
  emptyButton,
  emptyCard,
  withAt,
} from './whatsapp-template-drafts';

export type CarouselCardFormat = 'IMAGE' | 'VIDEO';

const CARD_FORMAT_OPTIONS: { value: CarouselCardFormat; label: string }[] = [
  { value: 'IMAGE', label: 'Imagen' },
  { value: 'VIDEO', label: 'Video' },
];

const CARD_BUTTON_OPTIONS: { value: ButtonType; label: string }[] = [
  { value: 'QUICK_REPLY', label: 'Respuesta rápida' },
  { value: 'URL', label: 'Enlace' },
  { value: 'PHONE_NUMBER', label: 'Llamar' },
];

/**
 * QUI-1132 · Cards of a carousel template (Meta: 2 to 10 cards, each with an
 * image or video, a short text and 1 or 2 buttons). The file type and the
 * button layout are chosen once for every card, so they always match as Meta
 * requires; each card fills its own file, text, examples and buttons.
 */
@Component({
  selector: 'app-wa-carousel-editor',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent, SelectorComponent, TextareaComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3" data-testid="wa-carousel-section">
      <div class="flex items-center justify-between gap-2">
        <p class="text-sm font-medium text-[var(--color-text-primary)]">
          Tarjetas del carrusel ({{ cards().length }} / {{ special.CAROUSEL_CARDS_MAX }})
        </p>
        @if (!readOnly()) {
          <app-button
            variant="outline"
            size="sm"
            data-testid="wa-carousel-add-card"
            [disabled]="cards().length >= special.CAROUSEL_CARDS_MAX"
            (clicked)="addCard()"
          >
            <app-icon name="plus" [size]="14" slot="icon"></app-icon>
            Agregar tarjeta
          </app-button>
        }
      </div>
      <p class="text-xs text-[var(--color-text-secondary)]">
        Cada cliente desliza las tarjetas. Todas llevan el mismo tipo de archivo y los mismos botones; el texto y el
        archivo son de cada tarjeta.
      </p>
      @if (errorOf()('carousel.cards'); as problem) {
        <p class="text-sm text-[var(--color-error)]" role="alert">{{ problem }}</p>
      }

      <div class="grid gap-3 sm:grid-cols-2">
        <app-selector
          label="Archivo de cada tarjeta"
          [options]="formatOptions"
          [value]="cardFormat()"
          [disabled]="readOnly()"
          (valueChange)="setFormat($event)"
        ></app-selector>
        <div class="flex flex-col gap-2">
          <p class="text-sm font-medium text-[var(--color-text-primary)]">Botones de cada tarjeta</p>
          @for (type of buttonTypes(); track $index; let j = $index) {
            <div class="flex items-end gap-2">
              <div class="flex-1">
                <app-selector
                  [label]="'Botón ' + (j + 1)"
                  [options]="buttonOptions"
                  [value]="type"
                  [disabled]="readOnly()"
                  (valueChange)="setButtonType(j, $event)"
                ></app-selector>
              </div>
              @if (!readOnly() && buttonTypes().length > 1) {
                <button
                  type="button"
                  class="mb-1 inline-flex h-9 w-9 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-border)]"
                  [attr.aria-label]="'Quitar botón ' + (j + 1) + ' de las tarjetas'"
                  (click)="removeButton(j)"
                >
                  <app-icon name="x" [size]="16"></app-icon>
                </button>
              }
            </div>
          }
          @if (!readOnly() && buttonTypes().length < special.CARD_BUTTONS_MAX) {
            <app-button variant="outline" size="sm" (clicked)="addButton()">
              <app-icon name="plus" [size]="14" slot="icon"></app-icon>
              Agregar botón
            </app-button>
          }
        </div>
      </div>

      @for (card of cards(); track $index; let i = $index) {
        <div class="flex flex-col gap-2 rounded-xl border border-[var(--color-border)] p-3" [attr.data-testid]="'wa-carousel-card-' + i">
          <div class="flex items-center justify-between gap-2">
            <p class="text-sm font-medium text-[var(--color-text-primary)]">Tarjeta {{ i + 1 }}</p>
            @if (!readOnly()) {
              <button
                type="button"
                class="inline-flex h-8 w-8 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-border)]"
                [attr.aria-label]="'Quitar tarjeta ' + (i + 1)"
                (click)="removeCard(i)"
              >
                <app-icon name="x" [size]="16"></app-icon>
              </button>
            }
          </div>

          @if (card.media; as file) {
            <div class="flex items-center gap-2 rounded-xl bg-[var(--color-surface-muted)] p-2 text-sm">
              <app-icon [name]="cardFormat() === 'VIDEO' ? 'video' : 'image'" [size]="16" class="shrink-0"></app-icon>
              <span class="min-w-0 flex-1 truncate">{{ file.filename }}</span>
            </div>
          }
          @if (!readOnly()) {
            <label class="inline-flex w-fit cursor-pointer items-center gap-2 rounded-xl border border-[var(--color-border)] px-3 py-2 text-sm font-medium">
              <app-icon [name]="uploading() === i ? 'loader-2' : 'upload'" [size]="14" [class.animate-spin]="uploading() === i"></app-icon>
              {{ uploading() === i ? 'Subiendo…' : card.media ? 'Reemplazar archivo' : 'Subir archivo' }}
              <input
                type="file"
                class="sr-only"
                [attr.data-testid]="'wa-carousel-media-' + i"
                [accept]="accept()"
                [disabled]="uploading() !== null"
                (change)="onMediaPicked(i, $event)"
              />
            </label>
          }
          @if (mediaErrors()[i]; as problem) {
            <p class="text-sm text-[var(--color-error)]" role="alert">{{ problem }}</p>
          } @else if (errorOf()('carousel.cards.' + i + '.header.media') ?? errorOf()('carousel.cards.' + i + '.header'); as problem) {
            <p class="text-sm text-[var(--color-error)]" role="alert">{{ problem }}</p>
          }

          <app-textarea
            label="Texto de la tarjeta"
            [rows]="3"
            [readonly]="readOnly()"
            [error]="errorOf()('carousel.cards.' + i + '.body.text')"
            [helperText]="card.text.length + ' / ' + special.CARD_BODY_MAX + textHelper"
            [ngModel]="card.text"
            (ngModelChange)="patchCard(i, { text: $event ?? '' }, 'body.text')"
          ></app-textarea>

          @for (row of variableRows(card.text); track row) {
            <div class="grid items-start gap-3 sm:grid-cols-2">
              <app-input
                [label]="'Ejemplo de {{' + (row + 1) + '}}'"
                placeholder="Ej.: Laura"
                [disabled]="readOnly()"
                [error]="errorOf()('carousel.cards.' + i + '.body.examples.' + row)"
                [ngModel]="card.examples[row] ?? ''"
                (ngModelChange)="patchCard(i, { examples: at(card.examples, row, $event) }, 'body.examples.' + row)"
              ></app-input>
              <app-selector
                [label]="'Dato de {{' + (row + 1) + '}}'"
                [options]="bindingOptions"
                [value]="card.bindings[row] ?? ''"
                [disabled]="readOnly()"
                (valueChange)="patchCard(i, { bindings: at(card.bindings, row, String($event ?? '')) })"
              ></app-selector>
            </div>
          }

          @if (errorOf()('carousel.cards.' + i + '.buttons'); as problem) {
            <p class="text-sm text-[var(--color-error)]" role="alert">{{ problem }}</p>
          }
          @for (button of card.buttons; track $index; let j = $index) {
            <div class="grid items-start gap-3 sm:grid-cols-2">
              <app-input
                [label]="'Texto del botón ' + (j + 1)"
                [maxlength]="limits.BUTTON_TEXT_MAX"
                [disabled]="readOnly()"
                [error]="errorOf()('carousel.cards.' + i + '.buttons.' + j + '.text')"
                [ngModel]="button.text"
                (ngModelChange)="patchButton(i, j, 'text', $event)"
              ></app-input>
              @if (button.type === 'URL') {
                <app-input
                  label="Enlace"
                  placeholder="https://mitienda.com/producto"
                  [disabled]="readOnly()"
                  [error]="errorOf()('carousel.cards.' + i + '.buttons.' + j + '.url')"
                  [helperText]="urlHelper"
                  [ngModel]="button.url"
                  (ngModelChange)="patchButton(i, j, 'url', $event)"
                ></app-input>
              }
              @if (button.type === 'PHONE_NUMBER') {
                <app-input
                  label="Teléfono"
                  placeholder="+573001234567"
                  [maxlength]="limits.PHONE_MAX"
                  [disabled]="readOnly()"
                  [error]="errorOf()('carousel.cards.' + i + '.buttons.' + j + '.phone_number')"
                  [ngModel]="button.phone_number"
                  (ngModelChange)="patchButton(i, j, 'phone_number', $event)"
                ></app-input>
              }
              @if (button.type === 'URL' && hasVariable(button.url)) {
                <app-input
                  label="Enlace de ejemplo"
                  placeholder="https://mitienda.com/producto/42"
                  [disabled]="readOnly()"
                  [error]="errorOf()('carousel.cards.' + i + '.buttons.' + j + '.example')"
                  [ngModel]="button.example"
                  (ngModelChange)="patchButton(i, j, 'example', $event)"
                ></app-input>
                <app-selector
                  [label]="'Dato de ' + variableOne + ' del enlace'"
                  [options]="bindingOptions"
                  [value]="card.button_bindings[j] ?? ''"
                  [disabled]="readOnly()"
                  (valueChange)="patchCard(i, { button_bindings: at(card.button_bindings, j, String($event ?? '')) })"
                ></app-selector>
              }
            </div>
          }
        </div>
      }
    </div>
  `,
})
export class WhatsappTemplateCarouselEditorComponent {
  private readonly api = inject(WhatsappTemplatesService);

  readonly cards = model.required<CarouselCardDraft[]>();
  readonly cardFormat = model<CarouselCardFormat>('IMAGE');
  readonly readOnly = input(false);
  /** Message of a field of the design (`carousel.cards.0.body.text`...), if any. */
  readonly errorOf = input<(field: string) => string | undefined>(() => undefined);
  /** A field the user edited, so the parent starts showing its error. */
  readonly touched = output<string>();

  protected readonly String = String;
  // Literal braces in the template would be read as Angular interpolation.
  protected readonly variableOne = '{{1}}';
  protected readonly textHelper = ' caracteres. Admite variables {{1}}, {{2}}…';
  protected readonly urlHelper = 'Opcional: una variable {{1}} al final del enlace.';
  protected readonly limits = WA_TEMPLATE_LIMITS;
  protected readonly special = WA_TEMPLATE_SPECIAL_LIMITS;
  protected readonly formatOptions = CARD_FORMAT_OPTIONS;
  protected readonly buttonOptions = CARD_BUTTON_OPTIONS;
  protected readonly bindingOptions = WA_BINDING_OPTIONS;
  protected readonly uploading = signal<number | null>(null);
  protected readonly mediaErrors = signal<Record<number, string>>({});

  /** Button layout shared by every card (the first card's). */
  protected buttonTypes(): ButtonType[] {
    return (this.cards()[0]?.buttons ?? []).map((b) => b.type);
  }

  protected accept(): string {
    return WA_TEMPLATE_MEDIA_RULES[this.cardFormat()].mimes.join(',');
  }

  protected variableRows(text: string): number[] {
    return Array.from({ length: Math.min(waTemplateBodyVariableCount(text), 20) }, (_, i) => i);
  }

  protected hasVariable(url: string): boolean {
    return waTemplateVariables(url).length > 0;
  }

  protected at(list: string[], index: number, value: string): string[] {
    return withAt(list, index, value ?? '');
  }

  protected addCard(): void {
    if (this.cards().length >= WA_TEMPLATE_SPECIAL_LIMITS.CAROUSEL_CARDS_MAX) return;
    const types = this.buttonTypes();
    this.cards.update((list) => [...list, emptyCard(types.length ? types : ['QUICK_REPLY'])]);
    this.touched.emit('carousel.cards');
  }

  protected removeCard(index: number): void {
    this.cards.update((list) => list.filter((_, i) => i !== index));
    this.mediaErrors.set({});
    this.touched.emit('carousel.cards');
  }

  /** Every card needs a file of the same type: switching drops the uploaded ones. */
  protected setFormat(value: string | number | null): void {
    const format = CARD_FORMAT_OPTIONS.find((o) => o.value === value)?.value;
    if (!format || format === this.cardFormat()) return;
    this.cardFormat.set(format);
    this.cards.update((list) => list.map((card) => ({ ...card, media: null })));
    this.mediaErrors.set({});
  }

  protected setButtonType(index: number, value: string | number | null): void {
    const type = CARD_BUTTON_OPTIONS.find((o) => o.value === value)?.value;
    if (!type) return;
    this.cards.update((list) =>
      list.map((card) => ({
        ...card,
        buttons: card.buttons.map((b, j) => (j === index ? { ...emptyButton(type), text: b.text } : b)),
        button_bindings: withAt(card.button_bindings, index, ''),
      })),
    );
  }

  protected addButton(): void {
    if (this.buttonTypes().length >= WA_TEMPLATE_SPECIAL_LIMITS.CARD_BUTTONS_MAX) return;
    const used = this.buttonTypes();
    const type = CARD_BUTTON_OPTIONS.find((o) => !used.includes(o.value))?.value ?? 'QUICK_REPLY';
    this.cards.update((list) => list.map((card) => ({ ...card, buttons: [...card.buttons, emptyButton(type)] })));
  }

  protected removeButton(index: number): void {
    this.cards.update((list) =>
      list.map((card) => ({
        ...card,
        buttons: card.buttons.filter((_, j) => j !== index),
        button_bindings: card.button_bindings.filter((_, j) => j !== index),
      })),
    );
  }

  protected patchCard(index: number, patch: Partial<CarouselCardDraft>, field?: string): void {
    this.cards.update((list) => list.map((card, i) => (i === index ? { ...card, ...patch } : card)));
    if (field) this.touched.emit(`carousel.cards.${index}.${field}`);
  }

  protected patchButton(
    index: number,
    button: number,
    key: keyof Omit<ButtonDraft, 'type'>,
    value: string,
  ): void {
    this.cards.update((list) =>
      list.map((card, i) =>
        i === index
          ? {
              ...card,
              buttons: card.buttons.map((b, j) => (j === button ? { ...b, [key]: value ?? '' } : b)),
            }
          : card,
      ),
    );
    this.touched.emit(`carousel.cards.${index}.buttons.${button}.${key}`);
  }

  protected async onMediaPicked(index: number, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file || this.uploading() !== null) return;
    const format = this.cardFormat();
    const rules = WA_TEMPLATE_MEDIA_RULES[format];
    const fail = (message: string) => this.mediaErrors.update((map) => ({ ...map, [index]: message }));
    if (!rules.mimes.includes(file.type)) return fail(`Formato no admitido. Usa ${rules.hint}.`);
    if (file.size > rules.max_bytes) return fail(`El archivo es muy pesado. Usa ${rules.hint}.`);
    this.mediaErrors.update((map) => {
      const next = { ...map };
      delete next[index];
      return next;
    });
    this.uploading.set(index);
    try {
      const uploaded = await firstValueFrom(this.api.uploadMedia(file, format));
      this.patchCard(
        index,
        {
          media: {
            media_handle: uploaded.media_handle,
            media_key: uploaded.media_key,
            media_url: uploaded.media_url,
            filename: uploaded.filename || file.name,
          },
        },
        'header.media',
      );
    } catch (error) {
      fail(parseApiError(error).userMessage);
    } finally {
      this.uploading.set(null);
    }
  }
}
