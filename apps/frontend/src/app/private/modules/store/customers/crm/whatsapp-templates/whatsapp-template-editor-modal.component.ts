import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import { VexDesignChatPanelComponent } from '../../../apps/page-builder/vex-design-chat-panel.component';
import type {
  VexDesignApplyEvent,
  VexDesignDiscardEvent,
} from '../../../apps/page-builder/vex-design-chat-panel.component';
import type { WaTemplateDraftDocument } from '../../../apps/services/vex-design-chat.service';
import {
  WHATSAPP_TEMPLATE_DESIGN_CHAT_COPY,
  WhatsappTemplateDesignChatService,
  whatsappTemplateDesignKind,
} from './whatsapp-template-design-chat.service';
import {
  WA_TEMPLATE_FORMAT_LABEL,
  WA_TEMPLATE_HEADER_FORMAT_LABEL,
  WA_TEMPLATE_MEDIA_RULES,
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_LANGUAGES,
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_SPECIAL_LIMITS,
  WA_TEMPLATE_STATUS_LABEL,
  WaTemplateAuthentication,
  WaTemplateBindings,
  WaTemplateCardButton,
  WaTemplateCarouselCard,
  WaTemplateCategory,
  WaTemplateDesign,
  WaTemplateFormat,
  WaTemplateHeaderFormat,
  WaTemplateIssue,
  normalizeWaTemplateBindings,
  waTemplateFormat,
  waTemplateHeaderFormat,
  waTemplateRejectionLabel,
  validateWaTemplate,
  waTemplateBodyVariableCount,
  waTemplateVariables,
} from '../../../../../../shared/constants/whatsapp-templates';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import { WaTemplateRow, readWaTemplateIssues } from './whatsapp-templates.interface';
import { WhatsappTemplatePreviewComponent } from './whatsapp-template-preview.component';
import {
  CarouselCardFormat,
  WhatsappTemplateCarouselEditorComponent,
} from './whatsapp-template-carousel-editor.component';
import {
  ButtonDraft,
  ButtonType,
  CarouselCardDraft,
  MediaDraft,
  WA_BINDING_OPTIONS,
  emptyButton,
  emptyCard,
  fromWaButton,
  toWaButton,
} from './whatsapp-template-drafts';

type Busy = 'save' | 'submit' | null;

type MediaFormat = Exclude<WaTemplateHeaderFormat, 'TEXT'>;
type HeaderKind = 'NONE' | WaTemplateHeaderFormat;

const HEADER_KIND_OPTIONS: { value: HeaderKind; label: string }[] = [
  { value: 'NONE', label: 'Ninguno' },
  { value: 'TEXT', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.TEXT },
  { value: 'IMAGE', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.IMAGE },
  { value: 'VIDEO', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.VIDEO },
  { value: 'DOCUMENT', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.DOCUMENT },
];

/** A limited-time offer only admits an image or a video as header. */
const OFFER_HEADER_KINDS: HeaderKind[] = ['NONE', 'IMAGE', 'VIDEO'];

const FORMAT_OPTIONS: { value: WaTemplateFormat; label: string }[] = (
  ['STANDARD', 'CAROUSEL', 'LIMITED_TIME_OFFER'] as const
).map((value) => ({ value, label: WA_TEMPLATE_FORMAT_LABEL[value] }));

const DEFAULT_AUTH_BUTTON = 'Copiar código';

const BUTTON_TYPE_OPTIONS: { value: ButtonType; label: string }[] = [
  { value: 'QUICK_REPLY', label: 'Respuesta rápida' },
  { value: 'URL', label: 'Enlace' },
  { value: 'PHONE_NUMBER', label: 'Llamar' },
  { value: 'COPY_CODE', label: 'Copiar código' },
];

/** Meta limits per button type: how many of each may exist. */
const BUTTON_TYPE_MAX: Partial<Record<ButtonType, number>> = {
  URL: WA_TEMPLATE_LIMITS.URL_BUTTONS_MAX,
  PHONE_NUMBER: WA_TEMPLATE_LIMITS.PHONE_BUTTONS_MAX,
  COPY_CODE: WA_TEMPLATE_LIMITS.COPY_CODE_BUTTONS_MAX,
};

/**
 * Create / edit / view a WhatsApp message template with a live preview and the
 * same validation Meta enforces (`validateWaTemplate`; the API re-validates on
 * submit). Name and language are fixed once Meta has the template.
 */
@Component({
  selector: 'app-wa-template-editor-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    TextareaComponent,
    WhatsappTemplatePreviewComponent,
    WhatsappTemplateCarouselEditorComponent,
    VexDesignChatPanelComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="title()"
      subtitle="Diseña el mensaje, revisa la vista previa y envíalo a Meta para su aprobación."
      size="xl"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        @if (rejectionReason()) {
          <div
            class="mb-4 flex items-start gap-2 rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]"
            role="alert"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0"></app-icon>
            <p><strong>Meta rechazó esta plantilla.</strong> {{ rejectionReason() }} Corrígela y vuelve a enviarla.</p>
          </div>
        }
        @if (readOnly()) {
          <p class="mb-4 rounded-xl bg-[var(--color-surface-muted)] p-3 text-sm text-[var(--color-text-secondary)]">
            @if (template()?.editable_in_vendix === false) {
              Esta plantilla usa formatos que el editor de Vendix aún no admite (por ejemplo carrusel). Edítala en Meta.
            } @else {
              Esta plantilla está en estado «{{ statusLabel() }}» y no se puede editar.
            }
          </p>
        }
        @if (template()?.send_blocker ?? template()?.campaign_blocker; as blocker) {
          <p
            class="mb-4 flex items-start gap-2 rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]"
            data-testid="wa-send-blocker"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0"></app-icon>
            <span>Vendix no podrá enviarla automáticamente por ahora. {{ blocker }}</span>
          </p>
        }
        @if (canUseVex() && !readOnly()) {
          <div class="mb-4 flex justify-end">
            <app-button variant="ai" size="sm" (clicked)="toggleVex()" data-testid="wa-vex-toggle">
              <app-icon name="sparkles" [size]="14" slot="icon"></app-icon>
              Diseñar con Vex
            </app-button>
          </div>
        }

        <div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div class="flex min-w-0 flex-col gap-4">
            <app-input
              label="Nombre de la plantilla"
              placeholder="oferta_noviembre"
              [maxlength]="limits.NAME_MAX"
              [disabled]="readOnly() || nameLocked()"
              [error]="fieldError('name')"
              [helperText]="
                nameLocked()
                  ? 'El nombre no se puede cambiar una vez enviada a Meta.'
                  : 'Se escribe en minúsculas, con guion bajo en lugar de espacios.'
              "
              [ngModel]="name()"
              (ngModelChange)="setName($event)"
            ></app-input>

            <div class="grid gap-3 sm:grid-cols-2">
              <app-selector
                label="Categoría"
                [options]="categoryOptions"
                [value]="category()"
                [disabled]="readOnly()"
                [errorText]="fieldError('category') ?? ''"
                (valueChange)="setCategory($event)"
              ></app-selector>
              <app-selector
                label="Idioma"
                [options]="languageOptions"
                [value]="language()"
                [disabled]="readOnly() || nameLocked()"
                [errorText]="fieldError('language') ?? ''"
                (valueChange)="language.set(String($event ?? ''))"
              ></app-selector>
            </div>

            @if (isAuth()) {
              <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3" data-testid="wa-auth-section">
                <p class="text-sm font-medium text-[var(--color-text-primary)]">Código de verificación</p>
                <p class="text-xs text-[var(--color-text-secondary)]">
                  Meta fija el mensaje de autenticación: el código llega en el cuerpo y el cliente lo copia con un botón.
                </p>
                <label class="flex items-center gap-2 text-sm text-[var(--color-text-primary)]">
                  <input
                    type="checkbox"
                    class="h-4 w-4 accent-[var(--color-primary)]"
                    data-testid="wa-auth-security"
                    [disabled]="readOnly()"
                    [ngModel]="authSecurity()"
                    (ngModelChange)="authSecurity.set(!!$event)"
                  />
                  Recomendación de seguridad
                </label>
                <app-input
                  label="Vence en (minutos)"
                  type="number"
                  placeholder="Opcional, de 1 a 90"
                  [disabled]="readOnly()"
                  [error]="fieldError('authentication.code_expiration_minutes')"
                  [ngModel]="authExpiry()"
                  (ngModelChange)="authExpiry.set($event === null || $event === undefined ? '' : String($event))"
                ></app-input>
                <app-input
                  label="Texto del botón"
                  [maxlength]="limits.BUTTON_TEXT_MAX"
                  [disabled]="readOnly()"
                  [error]="fieldError('authentication.button_text')"
                  [ngModel]="authButton()"
                  (ngModelChange)="authButton.set($event ?? '')"
                ></app-input>
              </div>
            } @else {
            @if (category() === 'MARKETING') {
              <app-selector
                label="Formato"
                data-testid="wa-format"
                [options]="formatOptions"
                [value]="format()"
                [disabled]="readOnly()"
                [errorText]="fieldError('format') ?? ''"
                [helpText]="formatHelper()"
                (valueChange)="setFormat($event)"
              ></app-selector>
            }
            @if (isOffer()) {
              <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3" data-testid="wa-offer-section">
                <p class="text-sm font-medium text-[var(--color-text-primary)]">Oferta por tiempo limitado</p>
                <p class="text-xs text-[var(--color-text-secondary)]">
                  El cliente ve el título de la oferta y, si la activas, una cuenta regresiva hasta que vence. Lleva un
                  botón de copiar código (primero) y un botón de enlace.
                </p>
                <app-input
                  label="Título de la oferta"
                  placeholder="Ej.: Solo por hoy"
                  [maxlength]="special.OFFER_TEXT_MAX"
                  [disabled]="readOnly()"
                  [error]="fieldError('limited_time_offer.text')"
                  [helperText]="offerText().length + ' / ' + special.OFFER_TEXT_MAX + ' caracteres. Sin variables.'"
                  [ngModel]="offerText()"
                  (ngModelChange)="setOfferText($event)"
                ></app-input>
                <label class="flex items-center gap-2 text-sm text-[var(--color-text-primary)]">
                  <input
                    type="checkbox"
                    class="h-4 w-4 accent-[var(--color-primary)]"
                    data-testid="wa-offer-expires"
                    [disabled]="readOnly()"
                    [ngModel]="offerExpires()"
                    (ngModelChange)="setOfferExpires(!!$event)"
                  />
                  Mostrar cuenta regresiva
                </label>
                @if (offerExpires()) {
                  <app-input
                    label="La oferta vence (horas después de cada envío)"
                    type="number"
                    data-testid="wa-offer-hours"
                    [disabled]="readOnly()"
                    [error]="fieldError('variable_bindings.offer_expiration_hours')"
                    [helperText]="'De ' + special.OFFER_HOURS_MIN + ' a ' + special.OFFER_HOURS_MAX + ' horas (30 días). Cada cliente ve su propia cuenta regresiva.'"
                    [ngModel]="offerHours()"
                    (ngModelChange)="setOfferHours($event)"
                  ></app-input>
                }
              </div>
            }
            @if (!isCarousel()) {
            <div class="flex flex-col gap-2 rounded-2xl border border-[var(--color-border)] p-3">
              <app-selector
                label="Encabezado (opcional)"
                [options]="headerKindOptions()"
                [value]="headerKind()"
                [disabled]="readOnly()"
                (valueChange)="setHeaderKind($event)"
              ></app-selector>
              @if (headerKind() === 'TEXT') {
                <app-input
                  label="Encabezado"
                  placeholder="Ej.: Oferta para ti"
                  [maxlength]="limits.HEADER_TEXT_MAX"
                  [disabled]="readOnly()"
                  [error]="fieldError('header.text')"
                  [helperText]="headerText().length + ' / ' + limits.HEADER_TEXT_MAX + ' caracteres. Admite una variable (' + variableOne + ').'"
                  [ngModel]="headerText()"
                  (ngModelChange)="setHeaderText($event)"
                ></app-input>
                @if (headerHasVariable()) {
                  <div class="grid items-start gap-3 sm:grid-cols-2">
                    <app-input
                      label="Ejemplo de la variable del encabezado"
                      placeholder="Ej.: Laura"
                      [disabled]="readOnly()"
                      [error]="fieldError('header.example')"
                      [ngModel]="headerExample()"
                      (ngModelChange)="setHeaderExample($event)"
                    ></app-input>
                    <app-selector
                      [label]="'Dato de ' + variableOne + ' del encabezado'"
                      [options]="bindingOptions"
                      [value]="bindings().header"
                      [disabled]="readOnly()"
                      (valueChange)="setHeaderBinding(String($event ?? ''))"
                    ></app-selector>
                  </div>
                }
              }
              @if (mediaFormat(); as format) {
                <div class="flex flex-col gap-2" data-testid="wa-media-section">
                  <p class="text-xs text-[var(--color-text-secondary)]">
                    Formato admitido: {{ mediaHint() }}. Este archivo es el ejemplo que Meta revisa y el mismo que se envía con cada mensaje.
                  </p>
                  @if (media(); as file) {
                    <div class="flex items-center gap-2 rounded-xl bg-[var(--color-surface-muted)] p-2 text-sm">
                      <app-icon [name]="mediaIcon()" [size]="16" class="shrink-0"></app-icon>
                      <span class="min-w-0 flex-1 truncate">{{ file.filename }}</span>
                    </div>
                  }
                  @if (!readOnly()) {
                    <label class="inline-flex w-fit cursor-pointer items-center gap-2 rounded-xl border border-[var(--color-border)] px-3 py-2 text-sm font-medium">
                      <app-icon [name]="uploading() ? 'loader-2' : 'upload'" [size]="14" [class.animate-spin]="uploading()"></app-icon>
                      {{ uploading() ? 'Subiendo…' : media() ? 'Reemplazar archivo' : 'Subir archivo' }}
                      <input
                        type="file"
                        class="sr-only"
                        data-testid="wa-media-input"
                        [accept]="mediaAccept()"
                        [disabled]="uploading()"
                        (change)="onMediaPicked($event)"
                      />
                    </label>
                  }
                  @if (mediaError(); as problem) {
                    <p class="text-sm text-[var(--color-error)]" role="alert">{{ problem }}</p>
                  } @else if (fieldError('header.media'); as problem) {
                    <p class="text-sm text-[var(--color-error)]" role="alert">{{ problem }}</p>
                  }
                </div>
              }
              @if (fieldError('header'); as problem) {
                <p class="text-sm text-[var(--color-error)]" role="alert">{{ problem }}</p>
              }
            </div>
            }

            <div class="flex flex-col gap-2">
              <app-textarea
                label="Cuerpo del mensaje"
                [rows]="6"
                [readonly]="readOnly()"
                [error]="fieldError('body.text') ?? fieldError('body.variables')"
                [placeholder]="bodyPlaceholder"
                [ngModel]="bodyText()"
                (ngModelChange)="setBodyText($event)"
              ></app-textarea>
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-muted)]">
                <span [class.text-[var(--color-error)]]="bodyText().length > bodyMax()">
                  {{ bodyText().length }} / {{ bodyMax() }} caracteres
                </span>
                @if (!readOnly()) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="bodyVariablesFull()"
                    (clicked)="insertVariable()"
                  >
                    <app-icon name="plus" [size]="14" slot="icon"></app-icon>
                    Insertar variable {{ nextVariableLabel() }}
                  </app-button>
                  @if (bodyVariablesFull()) {
                    <span class="w-full text-right">Máximo {{ bodyVariablesMax }} variables en el cuerpo (límite de Meta).</span>
                  }
                }
              </div>
            </div>

            @if (variableRows().length) {
              <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3">
                <p class="text-sm font-medium text-[var(--color-text-primary)]">Variables del cuerpo</p>
                <p class="text-xs text-[var(--color-text-secondary)]">
                  Meta pide un ejemplo por variable. Elige qué dato real recibirá cada cliente, o deja texto fijo.
                </p>
                @for (row of variableRows(); track row) {
                  <div class="grid items-start gap-3 sm:grid-cols-2">
                    <app-input
                      [label]="'Ejemplo de {{' + (row + 1) + '}}'"
                      placeholder="Ej.: Laura"
                      [disabled]="readOnly()"
                      [error]="fieldError('body.examples.' + row)"
                      [ngModel]="exampleAt(row)"
                      (ngModelChange)="setExample(row, $event)"
                    ></app-input>
                    <app-selector
                      [label]="'Dato de {{' + (row + 1) + '}}'"
                      [options]="bindingOptions"
                      [value]="bindingAt(row)"
                      [disabled]="readOnly()"
                      (valueChange)="setBinding(row, String($event ?? ''))"
                    ></app-selector>
                  </div>
                }
              </div>
            }

            @if (format() === 'STANDARD') {
            <div class="flex flex-col gap-2 rounded-2xl border border-[var(--color-border)] p-3">
              <label class="flex items-center gap-2 text-sm font-medium text-[var(--color-text-primary)]">
                <input
                  type="checkbox"
                  class="h-4 w-4 accent-[var(--color-primary)]"
                  [disabled]="readOnly()"
                  [ngModel]="hasFooter()"
                  (ngModelChange)="hasFooter.set($event)"
                />
                Pie de mensaje (opcional)
              </label>
              @if (hasFooter()) {
                <app-input
                  label="Pie"
                  placeholder="Ej.: Responde STOP para dejar de recibir mensajes"
                  [maxlength]="limits.FOOTER_MAX"
                  [disabled]="readOnly()"
                  [error]="fieldError('footer.text')"
                  [helperText]="footerText().length + ' / ' + limits.FOOTER_MAX + ' caracteres. No admite variables.'"
                  [ngModel]="footerText()"
                  (ngModelChange)="setFooterText($event)"
                ></app-input>
              }
            </div>
            }

            @if (isCarousel()) {
              <app-wa-carousel-editor
                [(cards)]="cards"
                [(cardFormat)]="cardFormat"
                [readOnly]="readOnly()"
                [errorOf]="errorOf"
                (touched)="touch($event)"
              />
            } @else {
            <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3">
              <div class="flex items-center justify-between gap-2">
                <p class="text-sm font-medium text-[var(--color-text-primary)]">
                  Botones ({{ buttons().length }} / {{ limits.BUTTONS_MAX }})
                </p>
                @if (!readOnly()) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="buttons().length >= limits.BUTTONS_MAX"
                    (clicked)="addButton()"
                  >
                    <app-icon name="plus" [size]="14" slot="icon"></app-icon>
                    Agregar botón
                  </app-button>
                }
              </div>
              @if (fieldError('buttons'); as groupError) {
                <p class="text-sm text-[var(--color-error)]" role="alert">{{ groupError }}</p>
              }
              @for (button of buttons(); track $index; let i = $index) {
                <div class="flex flex-col gap-2 rounded-xl border border-[var(--color-border)] p-3">
                  <div class="flex items-end gap-2">
                    <div class="flex-1">
                      <app-selector
                        label="Tipo de botón"
                        [options]="buttonTypeOptions()"
                        [value]="button.type"
                        [disabled]="readOnly()"
                        (valueChange)="setButtonType(i, $event)"
                      ></app-selector>
                    </div>
                    @if (!readOnly()) {
                      <button
                        type="button"
                        class="mb-1 inline-flex h-9 w-9 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-border)]"
                        [attr.aria-label]="'Quitar botón ' + (i + 1)"
                        (click)="removeButton(i)"
                      >
                        <app-icon name="x" [size]="16"></app-icon>
                      </button>
                    }
                  </div>
                  @if (button.type !== 'COPY_CODE') {
                    <app-input
                      label="Texto del botón"
                      [maxlength]="limits.BUTTON_TEXT_MAX"
                      [disabled]="readOnly()"
                      [error]="fieldError('buttons.' + i + '.text')"
                      [ngModel]="button.text"
                      (ngModelChange)="patchButton(i, 'text', $event)"
                    ></app-input>
                  }
                  @if (button.type === 'URL') {
                    <app-input
                      label="Enlace"
                      placeholder="https://mitienda.com/oferta"
                      [disabled]="readOnly()"
                      [error]="fieldError('buttons.' + i + '.url')"
                      [helperText]="urlHelper"
                      [ngModel]="button.url"
                      (ngModelChange)="patchButton(i, 'url', $event)"
                    ></app-input>
                    @if (urlHasVariable(button.url)) {
                      <app-input
                        label="Enlace de ejemplo"
                        placeholder="https://mitienda.com/oferta/verano"
                        [disabled]="readOnly()"
                        [error]="fieldError('buttons.' + i + '.example')"
                        [ngModel]="button.example"
                        (ngModelChange)="patchButton(i, 'example', $event)"
                      ></app-input>
                      <app-selector
                        [label]="'Dato de ' + variableOne + ' del enlace'"
                        [options]="bindingOptions"
                        [value]="buttonBindingAt(i)"
                        [disabled]="readOnly()"
                        (valueChange)="setButtonBinding(i, String($event ?? ''))"
                      ></app-selector>
                    }
                  }
                  @if (button.type === 'PHONE_NUMBER') {
                    <app-input
                      label="Teléfono"
                      placeholder="+573001234567"
                      [maxlength]="limits.PHONE_MAX"
                      [disabled]="readOnly()"
                      [error]="fieldError('buttons.' + i + '.phone_number')"
                      [ngModel]="button.phone_number"
                      (ngModelChange)="patchButton(i, 'phone_number', $event)"
                    ></app-input>
                  }
                  @if (button.type === 'COPY_CODE') {
                    <app-input
                      label="Código de ejemplo"
                      placeholder="PROMO2026"
                      [maxlength]="limits.COPY_CODE_MAX"
                      [disabled]="readOnly()"
                      [error]="fieldError('buttons.' + i + '.example')"
                      [ngModel]="button.example"
                      (ngModelChange)="patchButton(i, 'example', $event)"
                    ></app-input>
                    <app-selector
                      label="Dato del código"
                      [options]="bindingOptions"
                      [value]="buttonBindingAt(i)"
                      [disabled]="readOnly()"
                      (valueChange)="setButtonBinding(i, String($event ?? ''))"
                    ></app-selector>
                  }
                </div>
              }
            </div>
            }
            }

            @if (summaryIssues().length) {
              <div class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]" role="alert">
                <p class="mb-1 font-medium">Antes de enviarla a Meta, corrige:</p>
                <ul class="list-disc pl-5">
                  @for (issue of summaryIssues(); track $index) {
                    <li>{{ issue.message }}</li>
                  }
                </ul>
              </div>
            }
            @if (error()) {
              <p class="text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
            }
          </div>

          <div class="min-w-0">
            @if (canUseVex() && vexOpen() && !readOnly()) {
              @for (key of [vexKind()]; track key) {
                <div class="mb-4 h-[28rem]">
                  <app-vex-design-chat-panel
                    [kind]="key"
                    [draft]="vexDraft()"
                    [open]="true"
                    [transport]="vexChat"
                    [copy]="vexCopy"
                    [allowPhotos]="false"
                    (close)="vexOpen.set(false)"
                    (applyDraft)="onVexApply($event)"
                    (discardDraft)="onVexDiscard($event)"
                  />
                </div>
              }
            }
            <div class="lg:sticky lg:top-0">
              <p class="mb-2 text-sm font-medium text-[var(--color-text-primary)]">Vista previa</p>
              <app-wa-template-preview [design]="design()" [bindings]="vexDraft().variable_bindings"></app-wa-template-preview>
              <p class="mt-2 text-xs text-[var(--color-text-muted)]">
                Las variables se muestran con tus ejemplos. Cada cliente recibe sus propios datos.
              </p>
            </div>
          </div>
        </div>
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">
          {{ readOnly() ? 'Cerrar' : 'Cancelar' }}
        </app-button>
        @if (!readOnly()) {
          <app-button
            variant="outline"
            size="md"
            [disabled]="busy() !== null || !name().trim()"
            [loading]="busy() === 'save'"
            (clicked)="saveDraft()"
          >
            Guardar borrador
          </app-button>
          <app-button
            variant="primary"
            size="md"
            [disabled]="busy() !== null || issues().length > 0"
            [loading]="busy() === 'submit'"
            (clicked)="submitToMeta()"
          >
            <app-icon name="send" [size]="14" slot="icon"></app-icon>
            Enviar a Meta
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class WhatsappTemplateEditorModalComponent {
  private readonly api = inject(WhatsappTemplatesService);
  private readonly toast = inject(ToastService);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly auth = inject(AuthFacade);
  private readonly paywall = inject(PlanPaywallService);

  protected readonly vexChat = inject(WhatsappTemplateDesignChatService);
  protected readonly vexCopy = WHATSAPP_TEMPLATE_DESIGN_CHAT_COPY;
  protected readonly vexOpen = signal(false);
  protected readonly canUseVex = computed(
    () => this.settingsFacade.vexEnabled() && (this.auth.isOwner() || this.auth.isAdmin()),
  );

  readonly isOpen = model(false);
  /** Template to edit or view; `null` creates a new one. */
  readonly template = input<WaTemplateRow | null>(null);
  /** Emits the saved row (draft saved or submitted) so the list reloads. */
  readonly saved = output<WaTemplateRow>();

  protected readonly String = String;
  protected readonly variableOne = '{{1}}';
  protected readonly bodyPlaceholder = 'Hola {{1}}, en {{2}} tenemos una oferta para ti.';
  protected readonly urlHelper = 'Opcional: una variable {{1}} al final del enlace.';
  protected readonly limits = WA_TEMPLATE_LIMITS;
  protected readonly special = WA_TEMPLATE_SPECIAL_LIMITS;
  protected readonly formatOptions = FORMAT_OPTIONS;
  protected readonly categoryOptions = WA_TEMPLATE_EDITABLE_CATEGORIES.map((c) => ({
    value: c,
    label: WA_TEMPLATE_CATEGORY_LABEL[c],
  }));
  protected readonly languageOptions = WA_TEMPLATE_LANGUAGES.map((l) => ({
    value: l.code,
    label: l.label,
  }));
  protected readonly bindingOptions = WA_BINDING_OPTIONS;
  /** Bound once so the carousel editor reads errors through the same rules. */
  protected readonly errorOf = (field: string): string | undefined => this.fieldError(field);

  protected readonly name = signal('');
  protected readonly category = signal<WaTemplateCategory>('MARKETING');
  protected readonly language = signal('es');
  protected readonly headerKind = signal<HeaderKind>('NONE');
  protected readonly media = signal<MediaDraft | null>(null);
  protected readonly uploading = signal(false);
  protected readonly mediaError = signal<string | null>(null);
  protected readonly authSecurity = signal(true);
  protected readonly authExpiry = signal('');
  protected readonly authButton = signal(DEFAULT_AUTH_BUTTON);
  protected readonly headerText = signal('');
  protected readonly headerExample = signal('');
  protected readonly bodyText = signal('');
  protected readonly bodyExamples = signal<string[]>([]);
  protected readonly bindings = signal<WaTemplateBindings>({ header: '', body: [], buttons: [] });
  protected readonly hasFooter = signal(false);
  protected readonly footerText = signal('');
  protected readonly buttons = signal<ButtonDraft[]>([]);
  protected readonly format = signal<WaTemplateFormat>('STANDARD');
  protected readonly cards = signal<CarouselCardDraft[]>([]);
  protected readonly cardFormat = signal<CarouselCardFormat>('IMAGE');
  protected readonly offerText = signal('');
  protected readonly offerExpires = signal(true);
  protected readonly offerHours = signal(String(WA_TEMPLATE_SPECIAL_LIMITS.OFFER_HOURS_DEFAULT));

  protected readonly busy = signal<Busy>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly serverIssues = signal<WaTemplateIssue[]>([]);
  protected readonly touched = signal<ReadonlySet<string>>(new Set());
  protected readonly attempted = signal(false);
  /** Id once saved in this session, so later saves PATCH instead of POST. */
  private readonly currentId = signal<number | null>(null);

  protected readonly readOnly = computed(() => {
    const row = this.template();
    return (
      !!row && (!WA_TEMPLATE_EDITABLE_STATUSES.includes(row.status) || row.editable_in_vendix === false)
    );
  });
  protected readonly nameLocked = computed(() => !!this.template()?.meta_template_id);
  protected readonly rejectionReason = computed(() => {
    const row = this.template();
    if (row?.status !== 'REJECTED') return null;
    return waTemplateRejectionLabel(row.rejection_reason) || 'Sin motivo informado.';
  });
  protected readonly statusLabel = computed(() => {
    const status = this.template()?.status;
    return status ? WA_TEMPLATE_STATUS_LABEL[status] : '';
  });
  protected readonly title = computed(() => {
    if (this.readOnly()) return 'Ver plantilla';
    return this.template() ? 'Editar plantilla' : 'Nueva plantilla';
  });

  protected readonly isAuth = computed(() => this.category() === 'AUTHENTICATION');
  protected readonly isCarousel = computed(() => !this.isAuth() && this.format() === 'CAROUSEL');
  protected readonly isOffer = computed(() => !this.isAuth() && this.format() === 'LIMITED_TIME_OFFER');
  protected readonly bodyMax = computed(() =>
    this.isOffer() ? WA_TEMPLATE_SPECIAL_LIMITS.OFFER_BODY_MAX : WA_TEMPLATE_LIMITS.BODY_MAX,
  );
  protected readonly formatHelper = computed(() =>
    this.isCarousel()
      ? 'Un mensaje con tarjetas que el cliente desliza, cada una con su imagen o video y sus botones.'
      : this.isOffer()
        ? 'Un mensaje con título de oferta, cuenta regresiva y código de descuento.'
        : 'Un mensaje con encabezado, cuerpo, pie y botones.',
  );
  protected readonly headerKindOptions = computed(() =>
    this.isOffer() ? HEADER_KIND_OPTIONS.filter((o) => OFFER_HEADER_KINDS.includes(o.value)) : HEADER_KIND_OPTIONS,
  );
  protected readonly buttonTypeOptions = computed(() =>
    this.isOffer()
      ? BUTTON_TYPE_OPTIONS.filter((o) => o.value === 'COPY_CODE' || o.value === 'URL')
      : BUTTON_TYPE_OPTIONS,
  );
  protected readonly mediaFormat = computed<MediaFormat | null>(() => {
    const kind = this.headerKind();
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

  protected readonly vexKind = computed(() =>
    whatsappTemplateDesignKind(this.currentId() ?? this.template()?.id),
  );
  /** New object on every form change so the panel always sees the latest draft. */
  protected readonly vexDraft = computed<WaTemplateDraftDocument>(() => ({
    design: this.design(),
    variable_bindings: this.bindingsPayload(),
  }));

  protected readonly headerHasVariable = computed(() => waTemplateVariables(this.headerText()).length > 0);
  /** Meta's body variable limit, the same one the API enforces (QUI-1199 · E-W4). */
  protected readonly bodyVariablesMax = WA_TEMPLATE_LIMITS.BODY_VARIABLES_MAX;
  protected readonly bodyVariablesFull = computed(
    () => waTemplateBodyVariableCount(this.bodyText()) >= this.bodyVariablesMax,
  );
  protected readonly variableRows = computed(() =>
    Array.from(
      { length: Math.min(waTemplateBodyVariableCount(this.bodyText()), this.bodyVariablesMax) },
      (_, i) => i,
    ),
  );
  protected readonly nextVariableLabel = computed(
    () => `{{${waTemplateBodyVariableCount(this.bodyText()) + 1}}}`,
  );

  /** Design assembled from the form; feeds the preview and the validator. */
  protected readonly design = computed<WaTemplateDesign>(() => {
    if (this.isAuth()) {
      return {
        name: this.name().trim(),
        language: this.language(),
        category: 'AUTHENTICATION',
        header: null,
        body: { text: '', examples: [] },
        footer: null,
        buttons: [],
        authentication: this.authDesign(),
      };
    }
    const count = waTemplateBodyVariableCount(this.bodyText());
    const examples = this.bodyExamples();
    const headerText = this.headerText();
    const design: WaTemplateDesign = {
      name: this.name().trim(),
      language: this.language(),
      category: this.category(),
      header: this.headerDesign(headerText),
      body: {
        text: this.bodyText(),
        examples: Array.from({ length: count }, (_, i) => examples[i] ?? ''),
      },
      footer: this.hasFooter() ? { text: this.footerText() } : null,
      buttons: this.buttons().map((b) => toWaButton(b)),
    };
    if (this.isCarousel()) {
      return {
        ...design,
        header: null,
        footer: null,
        buttons: [],
        format: 'CAROUSEL',
        carousel: { cards: this.cards().map((card) => this.toCard(card)) },
      };
    }
    if (this.isOffer()) {
      return {
        ...design,
        footer: null,
        format: 'LIMITED_TIME_OFFER',
        limited_time_offer: { text: this.offerText(), has_expiration: this.offerExpires() },
      };
    }
    return design;
  });

  /** Countdown hours: kept with the bindings, so the shared validator does not see them. */
  private readonly offerIssues = computed<WaTemplateIssue[]>(() => {
    if (!this.isOffer() || !this.offerExpires()) return [];
    const S = WA_TEMPLATE_SPECIAL_LIMITS;
    const hours = Number(this.offerHours());
    return Number.isInteger(hours) && hours >= S.OFFER_HOURS_MIN && hours <= S.OFFER_HOURS_MAX
      ? []
      : [
          {
            field: 'variable_bindings.offer_expiration_hours',
            message: `La oferta vence entre ${S.OFFER_HOURS_MIN} y ${S.OFFER_HOURS_MAX} horas (30 días) después de cada envío.`,
          },
        ];
  });

  protected readonly issues = computed(() => [...validateWaTemplate(this.design()), ...this.offerIssues()]);

  private readonly localIssueMap = computed(() => this.toMap(this.issues()));
  private readonly serverIssueMap = computed(() => this.toMap(this.serverIssues()));

  /** The summary appears once the user typed something or tried to save. */
  protected readonly summaryIssues = computed(() =>
    this.attempted() || this.touched().size > 0 ? this.issues() : [],
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const row = this.template();
      untracked(() => this.load(row));
    });
  }

  protected fieldError(field: string): string | undefined {
    const local = this.touched().has(field) || this.attempted() ? this.localIssueMap().get(field) : undefined;
    return local ?? this.serverIssueMap().get(field);
  }

  protected urlHasVariable(url: string): boolean {
    return waTemplateVariables(url).length > 0;
  }

  protected exampleAt(index: number): string {
    return this.bodyExamples()[index] ?? '';
  }

  protected bindingAt(index: number): string {
    return this.bindings().body[index] ?? '';
  }

  protected buttonBindingAt(index: number): string {
    return this.bindings().buttons[index] ?? '';
  }

  protected setName(value: string): void {
    const normalized = String(value ?? '')
      .toLowerCase()
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9_]/g, '')
      .slice(0, WA_TEMPLATE_LIMITS.NAME_MAX);
    this.name.set(normalized);
    this.touch('name');
  }

  protected setHeaderText(value: string): void {
    this.headerText.set(value ?? '');
    this.touch('header.text');
  }

  protected setHeaderExample(value: string): void {
    this.headerExample.set(value ?? '');
    this.touch('header.example');
  }

  protected setBodyText(value: string): void {
    this.bodyText.set(value ?? '');
    this.touch('body.text');
  }

  protected setFooterText(value: string): void {
    this.footerText.set(value ?? '');
    this.touch('footer.text');
  }

  protected setExample(index: number, value: string): void {
    this.bodyExamples.update((list) => this.withAt(list, index, value ?? ''));
    this.touch(`body.examples.${index}`);
  }

  protected setBinding(index: number, value: string): void {
    this.bindings.update((b) => ({ ...b, body: this.withAt(b.body, index, value) }));
  }

  protected setHeaderBinding(value: string): void {
    this.bindings.update((b) => ({ ...b, header: value }));
  }

  protected setButtonBinding(index: number, value: string): void {
    this.bindings.update((b) => ({ ...b, buttons: this.withAt(b.buttons, index, value) }));
  }

  protected setHeaderKind(value: string | number | null): void {
    const kind = HEADER_KIND_OPTIONS.find((o) => o.value === value)?.value;
    if (!kind || kind === this.headerKind()) return;
    this.headerKind.set(kind);
    this.mediaError.set(null);
    if (kind !== 'IMAGE' && kind !== 'VIDEO' && kind !== 'DOCUMENT') this.media.set(null);
    else if (this.media() && this.mediaKindOfMedia !== kind) this.media.set(null);
    if (kind !== 'TEXT') this.bindings.update((b) => ({ ...b, header: '' }));
    this.touch('header.text');
  }

  /** Format the current media was uploaded for (a different type needs another file). */
  private mediaKindOfMedia: MediaFormat | null = null;

  protected async onMediaPicked(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    const format = this.mediaFormat();
    if (!file || !format || this.uploading()) return;
    const rules = WA_TEMPLATE_MEDIA_RULES[format];
    if (!rules.mimes.includes(file.type)) {
      this.mediaError.set(`Formato no admitido. Usa ${rules.hint}.`);
      return;
    }
    if (file.size > rules.max_bytes) {
      this.mediaError.set(`El archivo es muy pesado. Usa ${rules.hint}.`);
      return;
    }
    this.mediaError.set(null);
    this.uploading.set(true);
    try {
      const uploaded = await firstValueFrom(this.api.uploadMedia(file, format));
      this.media.set({
        media_handle: uploaded.media_handle,
        media_key: uploaded.media_key,
        media_url: uploaded.media_url,
        filename: uploaded.filename || file.name,
      });
      this.mediaKindOfMedia = format;
      this.touch('header.media');
    } catch (error) {
      this.mediaError.set(parseApiError(error).userMessage);
    } finally {
      this.uploading.set(false);
    }
  }

  protected toggleVex(): void {
    if (this.vexOpen()) {
      this.vexOpen.set(false);
      return;
    }
    if (!this.paywall.requireFeature('vex_editor')) return;
    this.vexOpen.set(true);
  }

  protected onVexApply(event: VexDesignApplyEvent<WaTemplateDraftDocument>): void {
    this.applyDocument(event.document);
  }

  protected onVexDiscard(event: VexDesignDiscardEvent<WaTemplateDraftDocument>): void {
    this.applyDocument(event.document);
  }

  /** Appends the next `{{n}}` to the body (the caret position is not tracked). */
  protected insertVariable(): void {
    if (this.bodyVariablesFull()) return;
    const next = waTemplateBodyVariableCount(this.bodyText()) + 1;
    this.bodyText.update((text) => `${text}${text && !/\s$/.test(text) ? ' ' : ''}{{${next}}}`);
    this.touch('body.text');
  }

  protected addButton(): void {
    this.buttons.update((list) =>
      list.length >= WA_TEMPLATE_LIMITS.BUTTONS_MAX ? list : [...list, emptyButton(this.firstFreeType())],
    );
  }

  protected removeButton(index: number): void {
    this.buttons.update((list) => list.filter((_, i) => i !== index));
    this.bindings.update((b) => ({ ...b, buttons: b.buttons.filter((_, i) => i !== index) }));
  }

  protected setCategory(value: string | number | null): void {
    const category = WA_TEMPLATE_EDITABLE_CATEGORIES.find((c) => c === value);
    if (category) this.category.set(category);
    // Carousel and limited-time offer only exist in marketing templates.
    if (category && category !== 'MARKETING') this.format.set('STANDARD');
    if (category === 'AUTHENTICATION') this.touch('authentication');
  }

  protected setFormat(value: string | number | null): void {
    const format = FORMAT_OPTIONS.find((o) => o.value === value)?.value;
    if (!format || format === this.format()) return;
    this.format.set(format);
    if (format === 'CAROUSEL' && !this.cards().length) {
      this.cards.set([emptyCard(['QUICK_REPLY']), emptyCard(['QUICK_REPLY'])]);
    }
    if (format === 'LIMITED_TIME_OFFER') {
      if (!OFFER_HEADER_KINDS.includes(this.headerKind())) this.setHeaderKind('NONE');
      if (!this.buttons().length) {
        this.buttons.set([emptyButton('COPY_CODE'), emptyButton('URL')]);
      }
    }
    this.touch('format');
  }

  protected setOfferText(value: string): void {
    this.offerText.set(value ?? '');
    this.touch('limited_time_offer.text');
  }

  protected setOfferExpires(value: boolean): void {
    this.offerExpires.set(value);
    this.touch('buttons');
  }

  protected setOfferHours(value: unknown): void {
    this.offerHours.set(value === null || value === undefined ? '' : String(value));
    this.touch('variable_bindings.offer_expiration_hours');
  }

  protected setButtonType(index: number, value: string | number | null): void {
    const type = BUTTON_TYPE_OPTIONS.find((o) => o.value === value)?.value;
    if (!type) return;
    this.buttons.update((list) => list.map((b, i) => (i === index ? { ...b, type } : b)));
    this.touch('buttons');
  }

  protected patchButton(index: number, key: 'text' | 'url' | 'example' | 'phone_number', value: string): void {
    this.buttons.update((list) => list.map((b, i) => (i === index ? { ...b, [key]: value ?? '' } : b)));
    this.touch(`buttons.${index}.${key}`);
  }

  protected async saveDraft(): Promise<void> {
    if (this.busy() || !this.name().trim()) return;
    this.attempted.set(true);
    // Same rule the API applies to a draft: more variables than Meta admits.
    if (this.issues().some((issue) => issue.field === 'body.variables')) return;
    this.busy.set('save');
    this.error.set(null);
    this.serverIssues.set([]);
    try {
      const row = await this.persist();
      this.toast.success('Plantilla guardada como borrador');
      this.saved.emit(row);
      this.isOpen.set(false);
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy.set(null);
    }
  }

  protected async submitToMeta(): Promise<void> {
    this.attempted.set(true);
    if (this.busy() || this.issues().length) return;
    this.busy.set('submit');
    this.error.set(null);
    this.serverIssues.set([]);
    try {
      const row = await this.persist();
      // The row is saved from here on: if Meta's submit fails the list still reloads.
      this.saved.emit(row);
      const submitted = await firstValueFrom(this.api.submit(row.id));
      this.toast.success('Plantilla enviada a Meta. Queda en revisión.');
      this.saved.emit(submitted);
      this.isOpen.set(false);
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy.set(null);
    }
  }

  private async persist(): Promise<WaTemplateRow> {
    const payload = { design: this.savedDesign(), variable_bindings: this.bindingsPayload() };
    const id = this.currentId() ?? this.template()?.id ?? null;
    const row = id
      ? await firstValueFrom(this.api.update(id, payload))
      : await firstValueFrom(this.api.create(payload));
    this.currentId.set(row.id);
    return row;
  }

  /** Design to store: a media header carries Meta's handle and the S3 key, never the signed URL. */
  private savedDesign(): WaTemplateDesign {
    const design = this.design();
    const header = design.header;
    const withoutUrl = <T extends { media_url?: string }>({ media_url: _url, ...rest }: T) => rest;
    const saved = header && header.format && header.format !== 'TEXT' ? { ...design, header: withoutUrl(header) } : design;
    if (saved.carousel) {
      return {
        ...saved,
        carousel: { cards: saved.carousel.cards.map((card) => ({ ...card, header: withoutUrl(card.header) })) },
      };
    }
    return saved;
  }

  private bindingsPayload(): WaTemplateBindings {
    if (this.isAuth()) return { header: '', body: [], buttons: [] };
    const count = waTemplateBodyVariableCount(this.bodyText());
    const bindings = this.bindings();
    const header = this.headerKind() === 'TEXT' && this.headerHasVariable() ? bindings.header : '';
    const buttons = this.buttons().map((b, i) =>
      (b.type === 'COPY_CODE' || (b.type === 'URL' && this.urlHasVariable(b.url))) ? (bindings.buttons[i] ?? '') : '',
    );
    const body = Array.from({ length: count }, (_, i) => bindings.body[i] ?? '');
    if (this.isCarousel()) {
      return {
        header: '',
        body,
        buttons: [],
        cards: this.cards().map((card) => ({
          body: Array.from({ length: waTemplateBodyVariableCount(card.text) }, (_, i) => card.bindings[i] ?? ''),
          buttons: card.buttons.map((b, j) =>
            b.type === 'URL' && this.urlHasVariable(b.url) ? (card.button_bindings[j] ?? '') : '',
          ),
        })),
      };
    }
    if (this.isOffer() && this.offerExpires()) {
      return { header, body, buttons, offer_expiration_hours: Number(this.offerHours()) };
    }
    return { header, body, buttons };
  }

  private toCard(card: CarouselCardDraft): WaTemplateCarouselCard {
    const count = waTemplateBodyVariableCount(card.text);
    return {
      header: { format: this.cardFormat(), ...(card.media ?? {}) },
      body: { text: card.text, examples: Array.from({ length: count }, (_, i) => card.examples[i] ?? '') },
      buttons: card.buttons.map((b) => toWaButton(b) as WaTemplateCardButton),
    };
  }

  private authDesign(): WaTemplateAuthentication {
    const raw = this.authExpiry().trim();
    return {
      security_recommendation: this.authSecurity(),
      code_expiration_minutes: raw === '' ? null : Number(raw),
      button_text: this.authButton(),
    };
  }

  private headerDesign(headerText: string): WaTemplateDesign['header'] {
    const kind = this.headerKind();
    if (kind === 'NONE') return null;
    if (kind === 'TEXT') {
      return {
        format: 'TEXT',
        text: headerText,
        ...(waTemplateVariables(headerText).length ? { example: this.headerExample() } : {}),
      };
    }
    const media = this.media();
    return { format: kind, ...(media ?? {}) };
  }

  private showError(error: unknown): void {
    this.serverIssues.set(readWaTemplateIssues(error));
    this.error.set(parseApiError(error).userMessage);
  }

  /** First button type that still has room under Meta's per-type limits. */
  private firstFreeType(): ButtonType {
    const list = this.buttons();
    const free = this.buttonTypeOptions().find(
      (o) => list.filter((b) => b.type === o.value).length < (BUTTON_TYPE_MAX[o.value] ?? Infinity),
    );
    return free?.value ?? 'QUICK_REPLY';
  }

  protected touch(field: string): void {
    if (!this.touched().has(field)) this.touched.update((set) => new Set(set).add(field));
  }

  private toMap(list: WaTemplateIssue[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const issue of list) if (!map.has(issue.field)) map.set(issue.field, issue.message);
    return map;
  }

  private withAt(list: string[], index: number, value: string): string[] {
    const next = [...list];
    while (next.length <= index) next.push('');
    next[index] = value;
    return next;
  }

  private load(row: WaTemplateRow | null): void {
    const design = row?.design;
    this.applyDesign(
      design ?? null,
      normalizeWaTemplateBindings(row?.variable_bindings),
      row?.name,
      row?.language,
    );
    this.currentId.set(null);
    this.busy.set(null);
    this.error.set(null);
    this.serverIssues.set([]);
    this.touched.set(new Set());
    this.attempted.set(false);
    this.vexOpen.set(false);
  }

  /** Loads a document proposed by Vex (or discarded back) into the form. */
  private applyDocument(doc: WaTemplateDraftDocument): void {
    // The server never keeps the signed preview URLs: files already on screen
    // (same S3 key) keep showing their preview after a Vex proposal.
    const previews = new Map<string, string>();
    for (const media of [this.media(), ...this.cards().map((card) => card.media)]) {
      if (media?.media_key && media.media_url) previews.set(media.media_key, media.media_url);
    }
    this.applyDesign(doc.design, normalizeWaTemplateBindings(doc.variable_bindings));
    const withPreview = <T extends { media_key: string; media_url: string }>(media: T | null): T | null =>
      media && !media.media_url && previews.has(media.media_key)
        ? { ...media, media_url: previews.get(media.media_key)! }
        : media;
    this.media.update(withPreview);
    this.cards.update((cards) => cards.map((card) => ({ ...card, media: withPreview(card.media) })));
    this.serverIssues.set([]);
    this.attempted.set(true);
  }

  private applyDesign(
    design: WaTemplateDesign | null,
    bindings: WaTemplateBindings,
    rowName?: string,
    rowLanguage?: string,
  ): void {
    this.name.set(design?.name ?? rowName ?? '');
    this.category.set(design?.category ?? 'MARKETING');
    this.language.set(design?.language ?? rowLanguage ?? 'es');
    const format = waTemplateHeaderFormat(design?.header);
    this.headerKind.set(format ?? 'NONE');
    this.headerText.set(design?.header?.text ?? '');
    this.headerExample.set(design?.header?.example ?? '');
    const header = design?.header;
    if (header && format && format !== 'TEXT' && header.media_handle) {
      this.media.set({
        media_handle: header.media_handle,
        media_key: header.media_key ?? '',
        media_url: header.media_url ?? '',
        filename: header.filename ?? '',
      });
      this.mediaKindOfMedia = format;
    } else {
      this.media.set(null);
      this.mediaKindOfMedia = null;
    }
    this.mediaError.set(null);
    const auth = design?.authentication;
    this.authSecurity.set(auth?.security_recommendation ?? true);
    this.authExpiry.set(
      auth?.code_expiration_minutes === null || auth?.code_expiration_minutes === undefined
        ? ''
        : String(auth.code_expiration_minutes),
    );
    this.authButton.set(auth?.button_text || DEFAULT_AUTH_BUTTON);
    this.bodyText.set(design?.body?.text ?? '');
    this.bodyExamples.set([...(design?.body?.examples ?? [])]);
    this.bindings.set({
      header: bindings.header,
      body: [...bindings.body],
      buttons: [...bindings.buttons],
    });
    this.hasFooter.set(!!design?.footer);
    this.footerText.set(design?.footer?.text ?? '');
    this.buttons.set((design?.buttons ?? []).map((b) => fromWaButton(b)));
    const layout = waTemplateFormat(design);
    this.format.set(design?.category === 'MARKETING' ? layout : 'STANDARD');
    const cards = layout === 'CAROUSEL' ? (design?.carousel?.cards ?? []) : [];
    this.cardFormat.set(waTemplateHeaderFormat(cards[0]?.header) === 'VIDEO' ? 'VIDEO' : 'IMAGE');
    this.cards.set(
      cards.map((card, i) => ({
        media: card.header?.media_handle
          ? {
              media_handle: card.header.media_handle,
              media_key: card.header.media_key ?? '',
              media_url: card.header.media_url ?? '',
              filename: card.header.filename ?? '',
            }
          : null,
        text: card.body?.text ?? '',
        examples: [...(card.body?.examples ?? [])],
        bindings: [...(bindings.cards?.[i]?.body ?? [])],
        buttons: (card.buttons ?? []).map((b) => fromWaButton(b)),
        button_bindings: [...(bindings.cards?.[i]?.buttons ?? [])],
      })),
    );
    this.offerText.set(design?.limited_time_offer?.text ?? '');
    this.offerExpires.set(
      layout === 'LIMITED_TIME_OFFER' ? design?.limited_time_offer?.has_expiration === true : true,
    );
    this.offerHours.set(
      String(bindings.offer_expiration_hours ?? WA_TEMPLATE_SPECIAL_LIMITS.OFFER_HOURS_DEFAULT),
    );
  }
}
