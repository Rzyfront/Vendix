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
  WA_TEMPLATE_TOKENS,
  WA_TEMPLATE_TOKEN_GROUP_LABEL,
  WA_TEMPLATE_HEADER_FORMAT_LABEL,
  WA_TEMPLATE_MEDIA_RULES,
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_LANGUAGES,
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_STATUS_LABEL,
  WaTemplateButton,
  WaTemplateAuthentication,
  WaTemplateBindings,
  WaTemplateCategory,
  WaTemplateDesign,
  WaTemplateHeaderFormat,
  WaTemplateIssue,
  normalizeWaTemplateBindings,
  waTemplateHeaderFormat,
  waTemplateRejectionLabel,
  validateWaTemplate,
  waTemplateBodyVariableCount,
  waTemplateVariables,
} from '../../../../../../shared/constants/whatsapp-templates';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import { WaTemplateRow, readWaTemplateIssues } from './whatsapp-templates.interface';
import { WhatsappTemplatePreviewComponent } from './whatsapp-template-preview.component';

type ButtonType = WaTemplateButton['type'];

/** Editable form shape of one button; only the fields of its type are sent. */
interface ButtonDraft {
  type: ButtonType;
  text: string;
  url: string;
  example: string;
  phone_number: string;
}

type Busy = 'save' | 'submit' | null;

type MediaFormat = Exclude<WaTemplateHeaderFormat, 'TEXT'>;
type HeaderKind = 'NONE' | WaTemplateHeaderFormat;

/** Media of the header already uploaded (Meta handle + S3 key + preview URL). */
interface MediaDraft {
  media_handle: string;
  media_key: string;
  media_url: string;
  filename: string;
}

const HEADER_KIND_OPTIONS: { value: HeaderKind; label: string }[] = [
  { value: 'NONE', label: 'Ninguno' },
  { value: 'TEXT', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.TEXT },
  { value: 'IMAGE', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.IMAGE },
  { value: 'VIDEO', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.VIDEO },
  { value: 'DOCUMENT', label: WA_TEMPLATE_HEADER_FORMAT_LABEL.DOCUMENT },
];

const DEFAULT_AUTH_BUTTON = 'Copiar código';

const BUTTON_TYPE_OPTIONS: { value: ButtonType; label: string }[] = [
  { value: 'QUICK_REPLY', label: 'Respuesta rápida' },
  { value: 'URL', label: 'Enlace' },
  { value: 'PHONE_NUMBER', label: 'Llamar' },
  { value: 'COPY_CODE', label: 'Copiar código' },
];

/** Fixed text first, then every token ordered by data group («Cliente · Nombre»). */
const BINDING_OPTIONS = [
  { value: '', label: 'Texto fijo (usa el ejemplo)' },
  ...WA_TEMPLATE_TOKENS.map((t) => ({
    value: t.token,
    label: `${WA_TEMPLATE_TOKEN_GROUP_LABEL[t.group]} · ${t.label}`,
  })),
];

const emptyButton = (type: ButtonType = 'QUICK_REPLY'): ButtonDraft => ({
  type,
  text: '',
  url: '',
  example: '',
  phone_number: '',
});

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
            <div class="flex flex-col gap-2 rounded-2xl border border-[var(--color-border)] p-3">
              <app-selector
                label="Encabezado (opcional)"
                [options]="headerKindOptions"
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
            </div>

            <div class="flex flex-col gap-2">
              <app-textarea
                label="Cuerpo del mensaje"
                [rows]="6"
                [readonly]="readOnly()"
                [error]="fieldError('body.text')"
                [placeholder]="bodyPlaceholder"
                [ngModel]="bodyText()"
                (ngModelChange)="setBodyText($event)"
              ></app-textarea>
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-muted)]">
                <span [class.text-[var(--color-error)]]="bodyText().length > limits.BODY_MAX">
                  {{ bodyText().length }} / {{ limits.BODY_MAX }} caracteres
                </span>
                @if (!readOnly()) {
                  <app-button variant="outline" size="sm" (clicked)="insertVariable()">
                    <app-icon name="plus" [size]="14" slot="icon"></app-icon>
                    Insertar variable {{ nextVariableLabel() }}
                  </app-button>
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
                        [options]="buttonTypeOptions"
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
  protected readonly categoryOptions = WA_TEMPLATE_EDITABLE_CATEGORIES.map((c) => ({
    value: c,
    label: WA_TEMPLATE_CATEGORY_LABEL[c],
  }));
  protected readonly languageOptions = WA_TEMPLATE_LANGUAGES.map((l) => ({
    value: l.code,
    label: l.label,
  }));
  protected readonly headerKindOptions = HEADER_KIND_OPTIONS;
  protected readonly bindingOptions = BINDING_OPTIONS;
  protected readonly buttonTypeOptions = BUTTON_TYPE_OPTIONS;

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
  protected readonly variableRows = computed(() =>
    Array.from({ length: Math.min(waTemplateBodyVariableCount(this.bodyText()), 50) }, (_, i) => i),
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
    return {
      name: this.name().trim(),
      language: this.language(),
      category: this.category(),
      header: this.headerDesign(headerText),
      body: {
        text: this.bodyText(),
        examples: Array.from({ length: count }, (_, i) => examples[i] ?? ''),
      },
      footer: this.hasFooter() ? { text: this.footerText() } : null,
      buttons: this.buttons().map((b) => this.toButton(b)),
    };
  });

  protected readonly issues = computed(() => validateWaTemplate(this.design()));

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
    if (category === 'AUTHENTICATION') this.touch('authentication');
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
    if (header && header.format && header.format !== 'TEXT') {
      const { media_url: _url, ...rest } = header;
      return { ...design, header: rest };
    }
    return design;
  }

  private bindingsPayload(): WaTemplateBindings {
    if (this.isAuth()) return { header: '', body: [], buttons: [] };
    const count = waTemplateBodyVariableCount(this.bodyText());
    const bindings = this.bindings();
    const header = this.headerKind() === 'TEXT' && this.headerHasVariable() ? bindings.header : '';
    const buttons = this.buttons().map((b, i) =>
      (b.type === 'COPY_CODE' || (b.type === 'URL' && this.urlHasVariable(b.url))) ? (bindings.buttons[i] ?? '') : '',
    );
    return {
      header,
      body: Array.from({ length: count }, (_, i) => bindings.body[i] ?? ''),
      buttons,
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

  private toButton(draft: ButtonDraft): WaTemplateButton {
    switch (draft.type) {
      case 'URL':
        return {
          type: 'URL',
          text: draft.text,
          url: draft.url,
          ...(waTemplateVariables(draft.url).length ? { example: draft.example } : {}),
        };
      case 'PHONE_NUMBER':
        return { type: 'PHONE_NUMBER', text: draft.text, phone_number: draft.phone_number };
      case 'COPY_CODE':
        return { type: 'COPY_CODE', example: draft.example };
      default:
        return { type: 'QUICK_REPLY', text: draft.text };
    }
  }

  /** First button type that still has room under Meta's per-type limits. */
  private firstFreeType(): ButtonType {
    const list = this.buttons();
    const free = BUTTON_TYPE_OPTIONS.find(
      (o) => list.filter((b) => b.type === o.value).length < (BUTTON_TYPE_MAX[o.value] ?? Infinity),
    );
    return free?.value ?? 'QUICK_REPLY';
  }

  private touch(field: string): void {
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
    this.applyDesign(doc.design, normalizeWaTemplateBindings(doc.variable_bindings));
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
    this.buttons.set(
      (design?.buttons ?? []).map((b) => ({
        ...emptyButton(b.type),
        text: 'text' in b ? b.text : '',
        url: b.type === 'URL' ? b.url : '',
        example: b.type === 'URL' || b.type === 'COPY_CODE' ? (b.example ?? '') : '',
        phone_number: b.type === 'PHONE_NUMBER' ? b.phone_number : '',
      })),
    );
  }
}
