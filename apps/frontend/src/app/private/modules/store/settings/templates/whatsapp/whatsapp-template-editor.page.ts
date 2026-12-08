import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import type {
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { templatesUrl } from '../../../../../../shared/constants/templates-module.constant';
import {
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_FORMAT_LABEL,
  WA_TEMPLATE_HEADER_FORMAT_LABEL,
  WA_TEMPLATE_LANGUAGES,
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_MEDIA_RULES,
  WA_TEMPLATE_SPECIAL_LIMITS,
  WA_TEMPLATE_STATUS_LABEL,
  normalizeWaTemplateBindings,
  validateWaTemplate,
  waTemplateBodyVariableCount,
  waTemplateFormat,
  waTemplateHeaderFormat,
  waTemplateRejectionLabel,
  waTemplateVariables,
  type WaTemplateAuthentication,
  type WaTemplateBindings,
  type WaTemplateCardButton,
  type WaTemplateCarouselCard,
  type WaTemplateCategory,
  type WaTemplateDesign,
  type WaTemplateFormat,
  type WaTemplateHeaderFormat,
  type WaTemplateIssue,
  type WaTemplateStatus,
} from '../../../../../../shared/constants/whatsapp-templates';
import {
  VexDesignChatPanelComponent,
  type VexDesignApplyEvent,
  type VexDesignChatCopy,
  type VexDesignDiscardEvent,
  type VexDesignPreviewEvent,
} from '../../../apps/page-builder/vex-design-chat-panel.component';
import { TemplateVexProposalBarComponent } from '../shared/template-vex-proposal-bar.component';
import { TemplateVexSession } from '../shared/template-vex-session';
import type { WaTemplateDraftDocument } from '../../../apps/services/vex-design-chat.service';
import {
  CarouselCardFormat,
  WhatsappTemplateCarouselEditorComponent,
} from '../../../customers/crm/whatsapp-templates/whatsapp-template-carousel-editor.component';
import {
  WHATSAPP_TEMPLATE_DESIGN_CHAT_COPY,
  WhatsappTemplateDesignChatService,
  whatsappTemplateDesignKind,
} from '../../../customers/crm/whatsapp-templates/whatsapp-template-design-chat.service';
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
} from '../../../customers/crm/whatsapp-templates/whatsapp-template-drafts';
import { WhatsappTemplatePreviewComponent } from '../../../customers/crm/whatsapp-templates/whatsapp-template-preview.component';
import {
  WaTemplateRow,
  readWaTemplateIssues,
} from '../../../customers/crm/whatsapp-templates/whatsapp-templates.interface';
import { WhatsappTemplatesService } from '../../../customers/crm/whatsapp-templates/whatsapp-templates.service';
import type { TemplateCardAction } from '../shared/template-card.component';
import {
  TemplateEditorLayoutComponent,
  type TemplateEditorMobileView,
  type TemplateEditorSidePanel,
  type TemplateEditorStatus,
} from '../shared/template-editor-layout.component';
import { TemplateHistoryDrawerComponent } from '../shared/template-history-drawer.component';
import { insertIntoTextField } from '../shared/template-variable-target';
import { injectTemplateVariableValidation } from '../shared/template-variable-validation';
import type { TemplateVariableSelection } from '../shared/template-variables.model';
import { TemplateVariablesPanelComponent } from '../shared/template-variables-panel.component';
import { TemplatesApiService } from '../shared/templates-api.service';
import { injectCanManageTemplates } from '../shared/templates-ui';
import { warnOnUnload, type UnsavedChangesAware } from '../shared/unsaved-changes.guard';

type Busy = 'save' | 'submit' | null;
type MediaFormat = Exclude<WaTemplateHeaderFormat, 'TEXT'>;
type HeaderKind = 'NONE' | WaTemplateHeaderFormat;
/** Text fields a variable of the panel can go into. */
type VariableField = 'body' | 'header';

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

/** Header badge per Meta review state. */
export const WA_EDITOR_STATUS_COLOR: Readonly<Record<WaTemplateStatus, StickyHeaderBadgeColor>> = {
  DRAFT: 'gray',
  PENDING: 'yellow',
  APPROVED: 'green',
  REJECTED: 'red',
  PAUSED: 'yellow',
  DISABLED: 'gray',
};

/** Fixed notice of the editor (S6): Meta must approve before anything is sent. */
export const WA_ONLY_APPROVED_NOTICE = 'Solo las aprobadas se pueden usar en envíos.';

const BACK_ROUTE = templatesUrl('whatsapp');
const LANGUAGE_LABEL = new Map(WA_TEMPLATE_LANGUAGES.map((language) => [language.code, language.label]));

/**
 * Business data bound to each Meta parameter, with the field names the API
 * answers in its 422 (`variable_bindings.body.0`…), so the live check and the
 * save point to the same selector.
 */
export function waTemplateBindingFields(bindings: WaTemplateBindings): { field: string; token: string }[] {
  return [
    { field: 'variable_bindings.header', token: bindings.header },
    ...bindings.body.map((token, i) => ({ field: `variable_bindings.body.${i}`, token })),
    ...bindings.buttons.map((token, i) => ({ field: `variable_bindings.buttons.${i}`, token })),
    ...(bindings.cards ?? []).flatMap((card, c) => [
      ...card.body.map((token, i) => ({ field: `variable_bindings.cards.${c}.body.${i}`, token })),
      ...card.buttons.map((token, i) => ({ field: `variable_bindings.cards.${c}.buttons.${i}`, token })),
    ]),
  ].filter(({ token }) => token !== '');
}

/** A space between an inserted `{{n}}` and the word that follows it (not before punctuation). */
function spaceBefore(after: string): string {
  return after && !/^[\s.,;:!?)]/.test(after) ? ' ' : '';
}

/** Spanish name of each binding field, for the list of invalid variables of the panel. */
function bindingFieldLabel(field: string): string {
  const parts = field.replace('variable_bindings.', '').split('.');
  const n = (value: string) => Number(value) + 1;
  if (parts[0] === 'header') return 'Dato de la variable del encabezado';
  if (parts[0] === 'body') return `Dato de {{${n(parts[1])}}} del cuerpo`;
  if (parts[0] === 'buttons') return `Dato del botón ${n(parts[1])}`;
  if (parts[0] === 'cards' && parts[2] === 'body') return `Tarjeta ${n(parts[1])} · dato de {{${n(parts[3])}}}`;
  if (parts[0] === 'cards') return `Tarjeta ${n(parts[1])} · dato del botón ${n(parts[3])}`;
  return field;
}

/**
 * QUI-1199 (S6, P11) · WhatsApp editor of Configuración → Plantillas
 * (`whatsapp/new`, `whatsapp/:id`), on the shared editor frame: sticky header
 * with the Meta state, «Enviar a Meta», Guardar (draft) and «Más» (Historial,
 * Duplicar, Restaurar de fábrica); the form and the chat preview side by side,
 * Editar / Vista previa on a phone; Variables and Diseñar con Vex panels.
 *
 * Validation is the one Meta enforces (`validateWaTemplate`, the API checks
 * again on submit) plus the business data of each parameter against the
 * single variable catalog (`POST store/templates/variables/validate`). Name
 * and language are fixed once Meta has the template; only drafts, rejected
 * and paused templates are editable. A variable picked in the panel goes in
 * as the next `{{n}}` at the cursor and is bound to that data.
 */
@Component({
  selector: 'app-whatsapp-template-editor-page',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
    TemplateEditorLayoutComponent,
    TemplateHistoryDrawerComponent,
    TemplateVariablesPanelComponent,
    TemplateVexProposalBarComponent,
    VexDesignChatPanelComponent,
    WhatsappTemplateCarouselEditorComponent,
    WhatsappTemplatePreviewComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-template-editor-layout
      [title]="title()"
      [subtitle]="subtitle()"
      icon="message-circle"
      [backRoute]="backRoute"
      [status]="status()"
      [dirty]="dirty()"
      [saving]="busy() === 'save'"
      [canSave]="canSave()"
      [saveBlockedReason]="saveBlockedReason()"
      [loading]="loading()"
      [error]="loadError()"
      [actions]="headerActions()"
      [menuActions]="menuActions()"
      [sidePanels]="sidePanels()"
      [sidePanel]="sidePanel()"
      (sidePanelChange)="onSidePanel($event)"
      [keepSideMounted]="vex.mounted()"
      [(mobileView)]="mobileView"
      (save)="saveDraft()"
      (actionClicked)="onAction($event)"
      (retry)="load()"
    >
      <div templateEditorMain class="flex flex-col gap-4">
        @if (rejectionReason(); as reason) {
          <div
            class="flex items-start gap-2 rounded-xl bg-error/10 p-3 text-sm text-error"
            role="alert"
            data-testid="wa-rejection"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0" />
            <p><strong>Meta rechazó esta plantilla.</strong> Motivo: {{ reason }} Corrígela y vuelve a enviarla.</p>
          </div>
        }
        @if (readOnlyNotice(); as notice) {
          <div
            class="flex items-start gap-2 rounded-xl border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            role="note"
            data-testid="wa-read-only"
          >
            <app-icon name="lock" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" />
            <p>{{ notice }}</p>
          </div>
        }
        @if (sendBlocker(); as blocker) {
          <p
            class="flex items-start gap-2 rounded-xl bg-warning/10 p-3 text-sm text-text-primary"
            data-testid="wa-send-blocker"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" />
            <span>Vendix no podrá enviarla automáticamente por ahora. {{ blocker }}</span>
          </p>
        }
        @if (template()?.is_active === false) {
          <p
            class="flex items-start gap-2 rounded-xl border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            data-testid="wa-inactive"
          >
            <app-icon name="power" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" />
            <span>Está desactivada: no se usa en envíos hasta que la actives desde el listado.</span>
          </p>
        }

        <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4">
          <app-input
            label="Nombre de la plantilla"
            placeholder="oferta_noviembre"
            data-testid="wa-name"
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
              (valueChange)="setLanguage($event)"
            ></app-selector>
          </div>
        </div>

        @if (isAuth()) {
          <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4" data-testid="wa-auth-section">
            <p class="text-sm font-medium text-text-primary">Código de verificación</p>
            <p class="text-xs text-text-secondary">
              Meta fija el mensaje de autenticación: el código llega en el cuerpo y el cliente lo copia con un botón.
            </p>
            <label class="flex items-center gap-2 text-sm text-text-primary">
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
            <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4" data-testid="wa-offer-section">
              <p class="text-sm font-medium text-text-primary">Oferta por tiempo limitado</p>
              <p class="text-xs text-text-secondary">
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
              <label class="flex items-center gap-2 text-sm text-text-primary">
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
            <div class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-3 md:p-4">
              <app-selector
                label="Encabezado (opcional)"
                [options]="headerKindOptions()"
                [value]="headerKind()"
                [disabled]="readOnly()"
                (valueChange)="setHeaderKind($event)"
              ></app-selector>
              @if (headerKind() === 'TEXT') {
                <div
                  data-testid="wa-header-field"
                  (focusin)="rememberCaret('header', $event)"
                  (click)="rememberCaret('header', $event)"
                  (keyup)="rememberCaret('header', $event)"
                >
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
                </div>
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
                      [errorText]="fieldError('variable_bindings.header') ?? ''"
                      (valueChange)="setHeaderBinding(String($event ?? ''))"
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
                        (change)="onMediaPicked($event)"
                      />
                    </label>
                  }
                  @if (mediaError(); as problem) {
                    <p class="text-sm text-error" role="alert">{{ problem }}</p>
                  } @else if (fieldError('header.media'); as problem) {
                    <p class="text-sm text-error" role="alert">{{ problem }}</p>
                  }
                </div>
              }
              @if (fieldError('header'); as problem) {
                <p class="text-sm text-error" role="alert">{{ problem }}</p>
              }
            </div>
          }

          <div
            class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-3 md:p-4"
            data-testid="wa-body-field"
            (focusin)="rememberCaret('body', $event)"
            (click)="rememberCaret('body', $event)"
            (keyup)="rememberCaret('body', $event)"
          >
            <app-textarea
              label="Cuerpo del mensaje"
              [rows]="6"
              [readonly]="readOnly()"
              [error]="fieldError('body.text') ?? fieldError('body.variables')"
              [placeholder]="bodyPlaceholder"
              [ngModel]="bodyText()"
              (ngModelChange)="setBodyText($event)"
            ></app-textarea>
            <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
              <span [class.text-error]="bodyText().length > bodyMax()" data-testid="wa-body-count">
                {{ bodyText().length }} / {{ bodyMax() }} caracteres · {{ bodyVariableCount() }} / {{ bodyVariablesMax }} variables
              </span>
              @if (!readOnly()) {
                <app-button
                  variant="outline"
                  size="sm"
                  data-testid="wa-insert-variable"
                  [disabled]="bodyVariablesFull()"
                  (clicked)="insertVariable()"
                >
                  <app-icon name="plus" [size]="14" slot="icon" />
                  Insertar variable {{ nextVariableLabel() }}
                </app-button>
              }
            </div>
            @if (!readOnly() && bodyVariablesFull()) {
              <p class="text-xs text-text-secondary" data-testid="wa-variables-full">
                Máximo {{ bodyVariablesMax }} variables en el cuerpo (límite de Meta).
              </p>
            }
          </div>

          @if (variableRows().length) {
            <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4" data-testid="wa-variable-rows">
              <p class="text-sm font-medium text-text-primary">Variables del cuerpo</p>
              <p class="text-xs text-text-secondary">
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
                    [errorText]="fieldError('variable_bindings.body.' + row) ?? ''"
                    (valueChange)="setBinding(row, String($event ?? ''))"
                  ></app-selector>
                </div>
              }
            </div>
          }

          @if (format() === 'STANDARD') {
            <div class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-3 md:p-4">
              <label class="flex items-center gap-2 text-sm font-medium text-text-primary">
                <input
                  type="checkbox"
                  class="h-4 w-4 accent-[var(--color-primary)]"
                  [disabled]="readOnly()"
                  [ngModel]="hasFooter()"
                  (ngModelChange)="hasFooter.set(!!$event)"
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
            <div class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4">
              <div class="flex items-center justify-between gap-2">
                <p class="text-sm font-medium text-text-primary">
                  Botones ({{ buttons().length }} / {{ limits.BUTTONS_MAX }})
                </p>
                @if (!readOnly()) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="buttons().length >= limits.BUTTONS_MAX"
                    (clicked)="addButton()"
                  >
                    <app-icon name="plus" [size]="14" slot="icon" />
                    Agregar botón
                  </app-button>
                }
              </div>
              @if (fieldError('buttons'); as groupError) {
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
                        [options]="buttonTypeOptions()"
                        [value]="button.type"
                        [disabled]="readOnly()"
                        (valueChange)="setButtonType(i, $event)"
                      ></app-selector>
                    </div>
                    @if (!readOnly()) {
                      <app-button
                        variant="ghost"
                        size="sm"
                        [ariaLabel]="'Quitar botón ' + (i + 1)"
                        (clicked)="removeButton(i)"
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
                        [errorText]="fieldError('variable_bindings.buttons.' + i) ?? ''"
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
                      [errorText]="fieldError('variable_bindings.buttons.' + i) ?? ''"
                      (valueChange)="setButtonBinding(i, String($event ?? ''))"
                    ></app-selector>
                  }
                </div>
              }
            </div>
          }
        }

        @if (summaryIssues().length) {
          <div class="rounded-xl bg-warning/10 p-3 text-sm text-text-primary" role="alert" data-testid="wa-issues">
            <p class="mb-1 font-medium">Antes de enviarla a Meta, corrige:</p>
            <ul class="list-disc pl-5">
              @for (issue of summaryIssues(); track $index) {
                <li>{{ issue.message }}</li>
              }
            </ul>
          </div>
        }
        @if (saveError(); as message) {
          <p class="text-sm text-error" role="alert" data-testid="wa-save-error">{{ message }}</p>
        }
      </div>

      <div templateEditorPreview class="flex flex-col gap-2">
        @if (vex.proposal(); as summary) {
          <app-template-vex-proposal-bar
            [summary]="summary"
            [busy]="vexPanel()?.streaming() ?? false"
            applyHint="Al aplicarla queda en tu borrador: guárdala y envíala a Meta para aprobarla."
            (apply)="vexPanel()?.applyPendingProposal()"
            (discard)="vexPanel()?.discardPendingProposal()"
          />
        }
        <span class="text-xs font-medium text-text-secondary">Vista previa</span>
        <p
          class="flex items-start gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-xs text-text-primary"
          role="note"
          data-testid="wa-only-approved"
        >
          <app-icon name="info" [size]="14" class="mt-0.5 shrink-0 text-primary" />
          <span>{{ onlyApprovedNotice }} Meta revisa cada plantilla antes de que Vendix la envíe.</span>
        </p>
        <div class="rounded-2xl border border-border bg-surface-secondary p-3">
          <app-wa-template-preview [design]="design()" [bindings]="bindingsPayload()" />
        </div>
        <p class="text-xs text-text-secondary">
          Las variables se muestran con tus ejemplos. Cada cliente recibe sus propios datos.
        </p>
      </div>

      <div templateEditorSide class="h-full">
        @if (sidePanel() === 'variables') {
          <app-template-variables-panel
            channel="whatsapp"
            [issues]="validation.issues()"
            [fieldLabels]="fieldLabels()"
            (selected)="onVariablePicked($event)"
          />
        }
        @if (vex.mounted() && canUseVex()) {
          @if (vex.draft(); as draft) {
            @for (key of [vexKind()]; track key) {
              <div class="h-[32rem] lg:h-[calc(100vh-14rem)]" [class.hidden]="sidePanel() !== 'vex'">
                <app-vex-design-chat-panel
                  [kind]="key"
                  [draft]="draft"
                  [open]="sidePanel() === 'vex'"
                  [transport]="vexChat"
                  [copy]="vexCopy()"
                  [allowPhotos]="false"
                  (close)="sidePanel.set(null)"
                  (previewDraft)="onVexPreview($event)"
                  (applyDraft)="onVexApply($event)"
                  (discardDraft)="onVexDiscard($event)"
                />
              </div>
            }
          }
        }
      </div>
    </app-template-editor-layout>

    @if (template(); as row) {
      <app-template-history-drawer
        [(isOpen)]="historyOpen"
        channel="whatsapp"
        [templateRef]="'' + row.id"
        [templateName]="title()"
        [canManage]="canManage() && !readOnly()"
        [dirty]="dirty()"
        (restored)="load()"
      />
    }
  `,
})
export class WhatsappTemplateEditorPage implements UnsavedChangesAware {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly api = inject(WhatsappTemplatesService);
  private readonly templatesApi = inject(TemplatesApiService);
  private readonly toast = inject(ToastService);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly paywall = inject(PlanPaywallService);
  private readonly history = viewChild(TemplateHistoryDrawerComponent);

  protected readonly vexChat = inject(WhatsappTemplateDesignChatService);
  protected readonly vexPanel = viewChild(VexDesignChatPanelComponent);

  protected readonly backRoute = BACK_ROUTE;
  protected readonly onlyApprovedNotice = WA_ONLY_APPROVED_NOTICE;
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
  protected readonly languageOptions = WA_TEMPLATE_LANGUAGES.map((l) => ({ value: l.code, label: l.label }));
  protected readonly bindingOptions = WA_BINDING_OPTIONS;
  /** Meta's body variable limit, the same one the API enforces (QUI-1199 · E-W4). */
  protected readonly bodyVariablesMax = WA_TEMPLATE_LIMITS.BODY_VARIABLES_MAX;
  /** Bound once so the carousel editor reads errors through the same rules. */
  protected readonly errorOf = (field: string): string | undefined => this.fieldError(field);

  protected readonly canManage = injectCanManageTemplates('whatsapp');

  /** Saved row being edited; null on `whatsapp/new` until the first save. */
  protected readonly template = signal<WaTemplateRow | null>(null);
  protected readonly loading = signal(true);
  protected readonly loadError = signal<string | null>(null);
  protected readonly sidePanel = signal<string | null>(null);
  protected readonly mobileView = signal<TemplateEditorMobileView>('edit');
  protected readonly historyOpen = signal(false);
  protected readonly duplicating = signal(false);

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
  protected readonly saveError = signal<string | null>(null);
  protected readonly serverIssues = signal<WaTemplateIssue[]>([]);
  protected readonly touched = signal<ReadonlySet<string>>(new Set());
  protected readonly attempted = signal(false);
  /** What was last loaded or saved, to tell unsaved changes apart. */
  private readonly savedSnapshot = signal('');

  /** Format the current media was uploaded for (a different type needs another file). */
  private mediaKindOfMedia: MediaFormat | null = null;
  /** Last text field (body or header) and caret the person was writing in. */
  private caret: { field: VariableField; element: HTMLInputElement | HTMLTextAreaElement; position: number } | null =
    null;
  /** `:id` of the route; `new` creates a template. */
  private routeId: string | null = null;

  protected readonly readOnly = computed(() => {
    if (!this.canManage()) return true;
    const row = this.template();
    return !!row && (!WA_TEMPLATE_EDITABLE_STATUSES.includes(row.status) || row.editable_in_vendix === false);
  });
  protected readonly readOnlyNotice = computed(() => {
    const row = this.template();
    if (!this.canManage()) return 'Puedes ver esta plantilla, pero no tienes permiso para cambiarla.';
    if (!row || !this.readOnly()) return '';
    if (row.editable_in_vendix === false) {
      return 'Esta plantilla usa formatos que el editor de Vendix aún no admite. Edítala en Meta.';
    }
    if (row.status === 'APPROVED') {
      return 'Meta ya aprobó esta plantilla y no se puede cambiar. Para hacer cambios, duplícala: la copia queda como borrador y deberá pasar de nuevo por la aprobación de Meta.';
    }
    return `Esta plantilla está «${WA_TEMPLATE_STATUS_LABEL[row.status]}» y no se puede editar.`;
  });
  protected readonly nameLocked = computed(() => !!this.template()?.meta_template_id);
  protected readonly rejectionReason = computed(() => {
    const row = this.template();
    if (row?.status !== 'REJECTED') return null;
    return waTemplateRejectionLabel(row.rejection_reason) || 'Sin motivo informado.';
  });
  protected readonly sendBlocker = computed(() => {
    const row = this.template();
    return row ? (row.send_blocker ?? row.campaign_blocker ?? null) : null;
  });

  protected readonly title = computed(() => this.name().trim() || 'Nueva plantilla de WhatsApp');
  protected readonly subtitle = computed(() => {
    const row = this.template();
    if (!row) return 'Diseña el mensaje y envíalo a Meta para su aprobación';
    const category = WA_TEMPLATE_CATEGORY_LABEL[row.category] ?? row.category;
    return `${category} · ${LANGUAGE_LABEL.get(row.language) ?? row.language}`;
  });
  protected readonly status = computed<TemplateEditorStatus | null>(() => {
    const row = this.template();
    if (!row) return null;
    return { text: WA_TEMPLATE_STATUS_LABEL[row.status] ?? row.status, color: WA_EDITOR_STATUS_COLOR[row.status] ?? 'gray' };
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
    this.isOffer() ? BUTTON_TYPE_OPTIONS.filter((o) => o.value === 'COPY_CODE' || o.value === 'URL') : BUTTON_TYPE_OPTIONS,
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

  protected readonly headerHasVariable = computed(() => waTemplateVariables(this.headerText()).length > 0);
  protected readonly bodyVariableCount = computed(() => waTemplateBodyVariableCount(this.bodyText()));
  protected readonly bodyVariablesFull = computed(() => this.bodyVariableCount() >= this.bodyVariablesMax);
  protected readonly variableRows = computed(() =>
    Array.from({ length: Math.min(this.bodyVariableCount(), this.bodyVariablesMax) }, (_, i) => i),
  );
  protected readonly nextVariableLabel = computed(() => `{{${this.bodyVariableCount() + 1}}}`);

  /** Design assembled from the form; feeds the preview, the validator and the save. */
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
    const count = this.bodyVariableCount();
    const examples = this.bodyExamples();
    const design: WaTemplateDesign = {
      name: this.name().trim(),
      language: this.language(),
      category: this.category(),
      header: this.headerDesign(this.headerText()),
      body: { text: this.bodyText(), examples: Array.from({ length: count }, (_, i) => examples[i] ?? '') },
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

  /** Business data of each parameter, trimmed to what the design uses. */
  protected readonly bindingsPayload = computed<WaTemplateBindings>(() => {
    if (this.isAuth()) return { header: '', body: [], buttons: [] };
    const bindings = this.bindings();
    const header = this.headerKind() === 'TEXT' && this.headerHasVariable() ? bindings.header : '';
    const buttons = this.buttons().map((b, i) =>
      b.type === 'COPY_CODE' || (b.type === 'URL' && this.urlHasVariable(b.url)) ? (bindings.buttons[i] ?? '') : '',
    );
    const body = Array.from({ length: this.bodyVariableCount() }, (_, i) => bindings.body[i] ?? '');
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

  /** Meta's rules (the same ones the API applies on submit). */
  protected readonly issues = computed(() => [...validateWaTemplate(this.design()), ...this.offerIssues()]);

  /** Business data of each parameter against the single catalog (D11, S7). */
  protected readonly validation = injectTemplateVariableValidation(() =>
    this.loading() || this.loadError() || this.readOnly()
      ? null
      : { channel: 'whatsapp', bindings: waTemplateBindingFields(this.bindingsPayload()) },
  );

  protected readonly fieldLabels = computed<Record<string, string>>(() =>
    Object.fromEntries(
      waTemplateBindingFields(this.bindingsPayload()).map(({ field }) => [field, bindingFieldLabel(field)]),
    ),
  );

  private readonly localIssueMap = computed(() => this.toMap(this.issues()));
  private readonly serverIssueMap = computed(() =>
    this.toMap([
      ...this.validation.issues().map(({ field, message }) => ({ field, message })),
      ...this.serverIssues(),
    ]),
  );

  /** The summary appears once the person typed something or tried to save. */
  protected readonly summaryIssues = computed(() =>
    this.attempted() || this.touched().size > 0 ? this.issues() : [],
  );

  private readonly snapshot = computed(() =>
    JSON.stringify({ design: this.savedDesign(), bindings: this.bindingsPayload() }),
  );
  protected readonly dirty = computed(() => !this.loading() && !this.loadError() && this.snapshot() !== this.savedSnapshot());

  /** First thing that stops «Guardar», in the order the person can fix it. */
  protected readonly saveBlockedReason = computed(() => {
    if (!this.canManage()) return 'No tienes permiso para cambiar plantillas de WhatsApp.';
    if (this.readOnly()) return 'Esta plantilla no se puede editar en su estado actual.';
    if (!this.name().trim()) return 'Escribe un nombre para la plantilla.';
    // Same rule the API applies to a draft: more variables than Meta admits.
    const tooMany = this.issues().find((issue) => issue.field === 'body.variables');
    if (tooMany) return tooMany.message;
    return this.validation.saveBlockedReason();
  });
  protected readonly canSave = computed(() => !this.saveBlockedReason() && this.busy() === null);

  private readonly submitBlockedReason = computed(() => {
    if (this.busy() !== null) return 'Espera a que termine la acción en curso.';
    if (this.saveBlockedReason()) return this.saveBlockedReason();
    if (this.issues().length) return 'Corrige lo marcado en el formulario antes de enviarla a Meta.';
    return '';
  });

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    if (this.readOnly()) return [];
    const reason = this.submitBlockedReason();
    return [
      {
        id: 'submit',
        label: 'Enviar a Meta',
        variant: 'outline',
        icon: 'send',
        loading: this.busy() === 'submit',
        disabled: !!reason,
        title: reason,
      },
    ];
  });

  protected readonly menuActions = computed<TemplateCardAction[]>(() => {
    if (!this.template()) return [];
    const actions: TemplateCardAction[] = [{ id: 'history', label: 'Historial', icon: 'history' }];
    if (this.canManage()) {
      actions.push({ id: 'duplicate', label: 'Duplicar', icon: 'copy' });
      if (!this.readOnly()) actions.push({ id: 'factory', label: 'Restaurar de fábrica', icon: 'factory', danger: true });
    }
    return actions;
  });

  /** Vex designs only for whoever can change the template (S9), on an editable one. */
  protected readonly canUseVex = computed(
    () => this.settingsFacade.vexEnabled() && this.canManage() && !this.readOnly(),
  );
  protected readonly sidePanels = computed<TemplateEditorSidePanel[]>(() => [
    { id: 'variables', label: 'Variables', icon: 'tags' },
    ...(this.canUseVex() ? [{ id: 'vex', label: 'Diseñar con Vex', icon: 'sparkles' }] : []),
  ]);
  protected readonly vexKind = computed(() => whatsappTemplateDesignKind(this.template()?.id));
  /** The bubble shows a pending Vex proposal before the person decides (D14). */
  protected readonly vex = new TemplateVexSession<WaTemplateDraftDocument>({
    read: () => ({ design: this.design(), variable_bindings: this.bindingsPayload() }),
    load: (document) => this.applyDocument(document),
  });
  /** S9: whatever Vex proposes goes through Meta's approval again before it can be sent. */
  protected readonly vexCopy = computed<VexDesignChatCopy>(() => ({
    ...WHATSAPP_TEMPLATE_DESIGN_CHAT_COPY,
    notice:
      this.template()?.status && this.template()?.status !== 'DRAFT'
        ? 'Esta plantilla deberá pasar de nuevo por la aprobación de Meta.'
        : 'Esta plantilla deberá pasar por la aprobación de Meta antes de usarse en envíos.',
  }));

  constructor() {
    warnOnUnload(this.dirty);
    // «Duplicar» and the first save open another id on the same route.
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const id = params.get('id');
      const changed = id !== this.routeId;
      this.routeId = id;
      // The first save already holds the row: no reload after its navigation.
      if (changed && !(this.template() && String(this.template()?.id) === id)) void this.load();
    });
  }

  /** `unsavedChangesGuard`: leaving with unsaved changes asks first. */
  hasUnsavedChanges(): boolean {
    return this.dirty();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    this.sidePanel.set(null);
    const raw = this.routeId;
    try {
      if (raw === null || raw === 'new') {
        if (!this.canManage()) {
          this.loadError.set('No tienes permiso para crear plantillas de WhatsApp.');
          return;
        }
        this.reset(null);
        return;
      }
      const id = Number(raw);
      if (!Number.isInteger(id) || id <= 0) {
        this.loadError.set('La dirección no corresponde a ninguna plantilla de WhatsApp.');
        return;
      }
      this.reset(await firstValueFrom(this.api.get(id)));
    } catch (error) {
      this.loadError.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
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

  protected setLanguage(value: string | number | null): void {
    this.language.set(String(value ?? ''));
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

  /** Remembers where the person writes, so the next variable lands at that cursor. */
  protected rememberCaret(field: VariableField, event: Event): void {
    const element = event.target;
    if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) return;
    this.caret = { field, element, position: element.selectionStart ?? element.value.length };
  }

  /** «Insertar variable {{n}}»: the next `{{n}}` at the body cursor (or at its end). */
  protected insertVariable(): void {
    this.insertBodyVariable(null);
  }

  /**
   * A variable picked in the panel (S7, «clic = insertar en el cursor»): Meta
   * only takes numbered parameters, so it goes in as the next `{{n}}` of the
   * field being written (body by default, or the header) and that parameter is
   * bound to the picked data, with its sample as Meta's example.
   */
  protected onVariablePicked(selection: TemplateVariableSelection): void {
    if (this.readOnly()) return;
    if (this.isAuth()) {
      this.toast.warning('Las plantillas de autenticación no llevan variables: Meta fija su texto.');
      return;
    }
    const { variable } = selection;
    if (this.caret?.field === 'header' && this.headerKind() === 'TEXT') {
      this.insertHeaderVariable(variable.key, variable.sample);
      return;
    }
    this.insertBodyVariable({ key: variable.key, sample: variable.sample });
  }

  protected onSidePanel(id: string | null): void {
    if (id === 'vex') {
      if (!this.paywall.requireFeature('vex_editor')) return;
      this.vex.mount();
    }
    this.sidePanel.set(id);
  }

  protected onVexPreview(event: VexDesignPreviewEvent<WaTemplateDraftDocument> | null): void {
    this.vex.preview(event);
  }

  /** «Aplicar» keeps the proposal as the local draft; Guardar and «Enviar a Meta» stay with the person (D14). */
  protected onVexApply(event: VexDesignApplyEvent<WaTemplateDraftDocument>): void {
    this.vex.apply(event);
  }

  protected onVexDiscard(event: VexDesignDiscardEvent<WaTemplateDraftDocument>): void {
    this.vex.discard(event);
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
      if (!this.buttons().length) this.buttons.set([emptyButton('COPY_CODE'), emptyButton('URL')]);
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

  protected touch(field: string): void {
    if (!this.touched().has(field)) this.touched.update((set) => new Set(set).add(field));
  }

  protected onAction(id: string): void {
    switch (id) {
      case 'submit':
        void this.submitToMeta();
        return;
      case 'history':
        this.historyOpen.set(true);
        return;
      case 'factory':
        void this.history()?.restoreFactory();
        return;
      case 'duplicate':
        void this.duplicate();
        return;
    }
  }

  /** «Guardar»: stores a draft (Meta does not see it until «Enviar a Meta»). */
  async saveDraft(): Promise<boolean> {
    this.attempted.set(true);
    if (!this.canSave()) return false;
    this.busy.set('save');
    try {
      await this.persist();
      this.toast.success('Plantilla guardada como borrador.');
      return true;
    } catch (error) {
      this.showError(error);
      return false;
    } finally {
      this.busy.set(null);
    }
  }

  protected async submitToMeta(): Promise<void> {
    this.attempted.set(true);
    if (this.submitBlockedReason()) return;
    this.busy.set('submit');
    try {
      // Saved from here on: if Meta's submit fails the draft is kept.
      const row = this.dirty() || !this.template() ? await this.persist() : this.template()!;
      const submitted = await firstValueFrom(this.api.submit(row.id));
      this.template.set(submitted);
      this.toast.success('Plantilla enviada a Meta. Queda en revisión.');
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy.set(null);
    }
  }

  private async persist(): Promise<WaTemplateRow> {
    this.saveError.set(null);
    this.serverIssues.set([]);
    const payload = { design: this.savedDesign(), variable_bindings: this.bindingsPayload() };
    const id = this.template()?.id ?? null;
    const row = id
      ? await firstValueFrom(this.api.update(id, payload))
      : await firstValueFrom(this.api.create(payload));
    this.template.set(row);
    this.savedSnapshot.set(this.snapshot());
    if (!id) void this.router.navigateByUrl(templatesUrl('whatsapp', row.id), { replaceUrl: true });
    return row;
  }

  /** Copies what is SAVED and opens the copy (a draft); unsaved changes stay behind (the leave guard asks). */
  private async duplicate(): Promise<void> {
    const id = this.template()?.id;
    if (!id || this.duplicating()) return;
    this.duplicating.set(true);
    try {
      const copy = await firstValueFrom(this.templatesApi.duplicate('whatsapp', String(id)));
      this.toast.success('Plantilla duplicada como borrador.');
      await this.router.navigateByUrl(templatesUrl('whatsapp', copy.id));
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.duplicating.set(false);
    }
  }

  private insertBodyVariable(bound: { key: string; sample: string } | null): void {
    if (this.bodyVariablesFull()) {
      this.toast.warning(`El cuerpo admite hasta ${this.bodyVariablesMax} variables (límite de Meta).`);
      return;
    }
    const next = this.bodyVariableCount() + 1;
    this.insertAtCaret('body', this.bodyText(), `{{${next}}}`, (text) => this.setBodyText(text));
    if (bound) {
      this.setBinding(next - 1, bound.key);
      if (!this.exampleAt(next - 1)) this.setExample(next - 1, bound.sample);
    }
  }

  private insertHeaderVariable(key: string, sample: string): void {
    // Meta admits one variable in the header: picking another one rebinds it.
    if (!this.headerHasVariable()) {
      this.insertAtCaret('header', this.headerText(), '{{1}}', (text) => this.setHeaderText(text));
    }
    this.setHeaderBinding(key);
    if (!this.headerExample()) this.setHeaderExample(sample);
  }

  /**
   * Writes `token` at the remembered cursor of `field`, spaced from the words
   * around it, through the shared field insertion (an `input` event, as if
   * typed); without a cursor in that field it goes at the end.
   */
  private insertAtCaret(field: VariableField, text: string, token: string, write: (text: string) => void): void {
    const caret = this.caret?.field === field && this.caret.element.isConnected ? this.caret : null;
    const at = caret ? Math.min(caret.position, text.length) : text.length;
    const before = text.slice(0, at);
    const after = text.slice(at);
    const lead = before && !/\s$/.test(before) ? ' ' : '';
    const insertion = `${lead}${token}${spaceBefore(after)}`;
    if (caret) {
      caret.element.setSelectionRange(at, at);
      insertIntoTextField(caret.element, { text: insertion, caret: lead.length + token.length });
      caret.position = at + lead.length + token.length;
    } else {
      write(`${before}${insertion}${after}`);
    }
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
    return { format: kind, ...(this.media() ?? {}) };
  }

  private showError(error: unknown): void {
    this.serverIssues.set(readWaTemplateIssues(error));
    this.saveError.set(parseApiError(error).userMessage);
  }

  /** First button type that still has room under Meta's per-type limits. */
  private firstFreeType(): ButtonType {
    const list = this.buttons();
    const free = this.buttonTypeOptions().find(
      (o) => list.filter((b) => b.type === o.value).length < (BUTTON_TYPE_MAX[o.value] ?? Infinity),
    );
    return free?.value ?? 'QUICK_REPLY';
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

  /** Loads a saved row (or a blank template) into the form; it becomes the saved state. */
  private reset(row: WaTemplateRow | null): void {
    this.template.set(row);
    this.applyDesign(row?.design ?? null, normalizeWaTemplateBindings(row?.variable_bindings), row?.name, row?.language);
    this.busy.set(null);
    this.saveError.set(null);
    this.serverIssues.set([]);
    this.touched.set(new Set());
    this.attempted.set(false);
    this.caret = null;
    this.savedSnapshot.set(this.snapshot());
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
    this.bindings.set({ header: bindings.header, body: [...bindings.body], buttons: [...bindings.buttons] });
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
    this.offerExpires.set(layout === 'LIMITED_TIME_OFFER' ? design?.limited_time_offer?.has_expiration === true : true);
    this.offerHours.set(String(bindings.offer_expiration_hours ?? WA_TEMPLATE_SPECIAL_LIMITS.OFFER_HOURS_DEFAULT));
  }
}
