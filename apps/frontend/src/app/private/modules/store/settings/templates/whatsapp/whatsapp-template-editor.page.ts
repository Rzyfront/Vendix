import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import type {
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { templatesUrl } from '../../../../../../shared/constants/templates-module.constant';
import {
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_LANGUAGES,
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_STATUS_LABEL,
  waTemplateRejectionLabel,
  type WaTemplateStatus,
} from '../../../../../../shared/constants/whatsapp-templates';
import {
  type VexDesignApplyEvent,
  type VexDesignChatCopy,
  type VexDesignDiscardEvent,
  type VexDesignPreviewEvent,
} from '../../../apps/page-builder/vex-design-chat-panel.component';
import { WhatsappEditorAuthSectionComponent } from './whatsapp-editor-auth-section.component';
import { WhatsappEditorBodySectionComponent } from './whatsapp-editor-body-section.component';
import { WhatsappEditorButtonsSectionComponent } from './whatsapp-editor-buttons-section.component';
import { WhatsappEditorFooterSectionComponent } from './whatsapp-editor-footer-section.component';
import { WhatsappEditorHeaderSectionComponent } from './whatsapp-editor-header-section.component';
import { WhatsappEditorOfferSectionComponent } from './whatsapp-editor-offer-section.component';
import { WhatsappTemplateDraftStore } from './whatsapp-template-draft.store';
import { FORMAT_OPTIONS, spaceBefore, type VariableField } from './whatsapp-editor.model';
import { TemplateVexProposalBarComponent } from '../shared/template-vex-proposal-bar.component';
import { TemplateVexSession, saveAppliedVexProposal } from '../shared/template-vex-session';
import { TemplateVexHostComponent } from '../shared/template-vex-host.component';
import { injectCanDesignWithVex } from '../shared/templates-ui';
import type { WaTemplateDraftDocument } from '../../../apps/services/vex-design-chat.service';
import { WhatsappTemplateCarouselEditorComponent } from './lib/whatsapp-template-carousel-editor.component';
import {
  WHATSAPP_TEMPLATE_DESIGN_CHAT_COPY,
  WhatsappTemplateDesignChatService,
  whatsappTemplateDesignKind,
} from './lib/whatsapp-template-design-chat.service';
import { WhatsappTemplatePreviewComponent } from './lib/whatsapp-template-preview.component';
import type { TemplateCardAction } from '../shared/template-card.component';
import {
  TemplateEditorLayoutComponent,
  VEX_PROPOSAL_PENDING_REASON,
  type TemplateEditorMobileView,
  type TemplateEditorSidePanel,
  type TemplateEditorStatus,
} from '../shared/template-editor-layout.component';
import { TemplateHistoryDrawerComponent } from '../shared/template-history-drawer.component';
import {
  DEMO_SAMPLE_DATA,
  TemplateSampleDataPickerComponent,
  sampleCustomerId,
  sampleOrderId,
  type TemplateSampleData,
} from '../shared/template-sample-data-picker.component';
import { insertIntoTextField } from '../shared/template-variable-target';
import type { TemplateVariableSelection } from '../shared/template-variables.model';
import { TemplateVariablesPanelComponent } from '../shared/template-variables-panel.component';
import { TemplateVariablesService } from '../shared/template-variables.service';
import { TemplatesApiService } from '../shared/templates-api.service';
import { warnOnUnload, type UnsavedChangesAware } from '../shared/unsaved-changes.guard';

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

export { waTemplateBindingFields } from './whatsapp-editor.model';

const BACK_ROUTE = templatesUrl('whatsapp');
const LANGUAGE_LABEL = new Map(WA_TEMPLATE_LANGUAGES.map((language) => [language.code, language.label]));

/**
 * QUI-1199 (S6, P11) · WhatsApp editor of Configuración → Plantillas
 * (`whatsapp/new`, `whatsapp/:id`), on the shared editor frame: sticky header
 * with the Meta state, «Enviar a Meta», Guardar (draft) and «Más» (Historial,
 * Duplicar; «Volver a la primera versión» lives in Historial); the form and the chat preview side by side,
 * Editar / Vista previa on a phone; Variables and Diseñar con Vex panels.
 *
 * Validation is the one Meta enforces (`validateWaTemplate`, the API checks
 * again on submit) plus the business data of each parameter against the
 * single variable catalog (`POST store/templates/variables/validate`). Name
 * and language are fixed once Meta has the template; only drafts, rejected
 * and paused templates are editable. A variable picked in the panel goes in
 * as the next `{{n}}` at the cursor and is bound to that data.
 *
 * The draft itself (form state, derived design, validation, save and submit)
 * lives in `WhatsappTemplateDraftStore`, provided per page; this class is
 * the view and its wiring: layout, side panels, sample data, Vex and history.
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
    TemplateEditorLayoutComponent,
    TemplateHistoryDrawerComponent,
    TemplateSampleDataPickerComponent,
    TemplateVariablesPanelComponent,
    TemplateVexProposalBarComponent,
    TemplateVexHostComponent,
    WhatsappEditorAuthSectionComponent,
    WhatsappEditorBodySectionComponent,
    WhatsappEditorButtonsSectionComponent,
    WhatsappEditorFooterSectionComponent,
    WhatsappEditorHeaderSectionComponent,
    WhatsappEditorOfferSectionComponent,
    WhatsappTemplateCarouselEditorComponent,
    WhatsappTemplatePreviewComponent,
  ],
  providers: [WhatsappTemplateDraftStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-template-editor-layout
      [title]="title()"
      [subtitle]="subtitle()"
      icon="message-circle"
      [backRoute]="backRoute"
      [status]="status()"
      [dirty]="draft.dirty()"
      [saving]="draft.busy() === 'save'"
      [canSave]="draft.canSave()"
      [saveBlockedReason]="draft.saveBlockedReason()"
      [loading]="draft.loading()"
      [error]="draft.loadError()"
      [actions]="headerActions()"
      [menuActions]="menuActions()"
      [sidePanels]="sidePanels()"
      [sidePanel]="sidePanel()"
      (sidePanelChange)="onSidePanel($event)"
      [keepSideMounted]="vex.mounted()"
      [variableIssues]="draft.validation.issues()"
      [variableCheckUnavailable]="draft.validation.status() === 'unavailable'"
      (retryVariableCheck)="draft.validation.retry()"
      [vexProposalPending]="vex.previewing()"
      [(mobileView)]="mobileView"
      (save)="draft.saveDraft()"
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
        @if (draft.template()?.is_active === false) {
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
            #nameInput
            [maxlength]="limits.NAME_MAX"
            [disabled]="draft.readOnly() || draft.nameLocked()"
            [error]="draft.fieldError('name')"
            [helperText]="
              draft.nameLocked()
                ? 'El nombre no se puede cambiar una vez enviada a Meta.'
                : 'Se escribe en minúsculas, con guion bajo en lugar de espacios.'
            "
            [ngModel]="draft.name()"
            (ngModelChange)="onNameChange($event, nameInput)"
          ></app-input>

          <div class="grid gap-3 sm:grid-cols-2">
            <app-selector
              label="Categoría"
              [options]="categoryOptions"
              [value]="draft.category()"
              [disabled]="draft.readOnly()"
              [errorText]="draft.fieldError('category') ?? ''"
              (valueChange)="draft.setCategory($event)"
            ></app-selector>
            <app-selector
              label="Idioma"
              [options]="languageOptions"
              [value]="draft.language()"
              [disabled]="draft.readOnly() || draft.nameLocked()"
              [errorText]="draft.fieldError('language') ?? ''"
              (valueChange)="draft.setLanguage($event)"
            ></app-selector>
          </div>
        </div>

        @if (draft.isAuth()) {
          <app-wa-auth-section
            [readOnly]="draft.readOnly()"
            [errorOf]="draft.errorOf"
            [(security)]="draft.authSecurity"
            [(expiry)]="draft.authExpiry"
            [(buttonText)]="draft.authButton"
          />
        } @else {
          @if (draft.category() === 'MARKETING') {
            <app-selector
              label="Formato"
              data-testid="wa-format"
              [options]="formatOptions"
              [value]="draft.format()"
              [disabled]="draft.readOnly()"
              [errorText]="draft.fieldError('format') ?? ''"
              [helpText]="draft.formatHelper()"
              (valueChange)="draft.setFormat($event)"
            ></app-selector>
          }
          @if (draft.isOffer()) {
            <app-wa-offer-section
              [readOnly]="draft.readOnly()"
              [errorOf]="draft.errorOf"
              [text]="draft.offerText()"
              [expires]="draft.offerExpires()"
              [hours]="draft.offerHours()"
              (textChange)="draft.setOfferText($event)"
              (expiresChange)="draft.setOfferExpires($event)"
              (hoursChange)="draft.setOfferHours($event)"
            />
          }
          @if (!draft.isCarousel()) {
            <app-wa-header-section
              [readOnly]="draft.readOnly()"
              [errorOf]="draft.errorOf"
              [kindOptions]="draft.headerKindOptions()"
              [kind]="draft.headerKind()"
              [text]="draft.headerText()"
              [example]="draft.headerExample()"
              [binding]="draft.bindings().header"
              [media]="draft.media()"
              [uploading]="draft.uploading()"
              [mediaError]="draft.mediaError()"
              (kindChange)="draft.setHeaderKind($event)"
              (textChange)="draft.setHeaderText($event)"
              (exampleChange)="draft.setHeaderExample($event)"
              (bindingChange)="draft.setHeaderBinding($event)"
              (mediaPicked)="draft.onMediaPicked($event)"
              (caret)="rememberCaret('header', $event)"
            />
          }

          <app-wa-body-section
            [readOnly]="draft.readOnly()"
            [errorOf]="draft.errorOf"
            [text]="draft.bodyText()"
            [maxLength]="draft.bodyMax()"
            [variableCount]="draft.bodyVariableCount()"
            [rows]="draft.variableRows()"
            [full]="draft.bodyVariablesFull()"
            [examples]="draft.bodyExamples()"
            [bindings]="draft.bindings().body"
            (textChange)="draft.setBodyText($event)"
            (exampleChange)="draft.setExample($event.index, $event.value)"
            (bindingChange)="draft.setBinding($event.index, $event.value)"
            (insertVariable)="insertVariable()"
            (caret)="rememberCaret('body', $event)"
          />

          @if (draft.format() === 'STANDARD') {
            <app-wa-footer-section
              [readOnly]="draft.readOnly()"
              [errorOf]="draft.errorOf"
              [(enabled)]="draft.hasFooter"
              [text]="draft.footerText()"
              (textChange)="draft.setFooterText($event)"
            />
          }

          @if (draft.isCarousel()) {
            <app-wa-carousel-editor
              [(cards)]="draft.cards"
              [(cardFormat)]="draft.cardFormat"
              [readOnly]="draft.readOnly()"
              [errorOf]="draft.errorOf"
              (touched)="draft.touch($event)"
            />
          } @else {
            <app-wa-buttons-section
              [readOnly]="draft.readOnly()"
              [errorOf]="draft.errorOf"
              [buttons]="draft.buttons()"
              [typeOptions]="draft.buttonTypeOptions()"
              [bindings]="draft.bindings().buttons"
              (add)="draft.addButton()"
              (remove)="draft.removeButton($event)"
              (typeChange)="draft.setButtonType($event.index, $event.value)"
              (patch)="draft.patchButton($event.index, $event.key, $event.value)"
              (bindingChange)="draft.setButtonBinding($event.index, $event.value)"
            />
          }
        }

        @if (draft.summaryIssues().length) {
          <div
            class="rounded-xl bg-warning/10 p-3 text-sm text-text-primary"
            role="group"
            aria-label="Pendientes antes de enviarla a Meta"
            data-testid="wa-issues"
          >
            <p class="mb-1 font-medium">Antes de enviarla a Meta, corrige:</p>
            <ul class="list-disc pl-5">
              @for (issue of draft.summaryIssues(); track $index) {
                <li>{{ issue.message }}</li>
              }
            </ul>
          </div>
        }
        @if (draft.saveError(); as message) {
          <p class="text-sm text-error" role="alert" data-testid="wa-save-error">{{ message }}</p>
        }
      </div>

      <div templateEditorPreview class="flex flex-col gap-2">
        @if (vex.proposal(); as summary) {
          <app-template-vex-proposal-bar
            [summary]="summary"
            [busy]="vexHost()?.streaming() ?? false"
            [applyHint]="vexApplyHint()"
            (apply)="vexHost()?.applyPendingProposal()"
            (discard)="vexHost()?.discardPendingProposal()"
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
          <app-wa-template-preview [design]="previewData().design" [bindings]="previewData().bindings" />
        </div>
        <app-template-sample-data-picker channel="whatsapp" [(value)]="sample" />
        @if (sampleLoading()) {
          <p class="flex items-center gap-2 text-xs text-text-secondary" role="status" data-testid="wa-sample-loading">
            <app-icon name="loader-2" [size]="14" [spin]="true" />
            Cargando los datos reales…
          </p>
        } @else if (sampleError(); as problem) {
          <p class="flex items-start gap-2 text-xs text-text-primary" role="alert" data-testid="wa-sample-error">
            <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0 text-warning" />
            <span>{{ problem }}</span>
          </p>
        }
        <p class="text-xs text-text-secondary">
          {{
            sampleValues()
              ? 'Las variables se muestran con los datos reales elegidos y, donde no hay dato, con tus ejemplos.'
              : 'Las variables se muestran con tus ejemplos. Cada cliente recibe sus propios datos.'
          }}
        </p>
      </div>

      <div templateEditorSide class="h-full">
        @if (sidePanel() === 'variables') {
          <app-template-variables-panel
            channel="whatsapp"
            [issues]="draft.validation.issues()"
            [hiddenIssueCount]="draft.validation.hiddenIssueCount()"
            [fieldLabels]="draft.fieldLabels()"
            (selected)="onVariablePicked($event)"
          />
        }
        @if (sidePanel() === 'vex' && vexCopyOffer()) {
          <div class="flex flex-col gap-3 p-3" data-testid="wa-vex-copy-offer">
            <p class="text-sm text-text-primary">
              Meta ya aprobó esta plantilla y no se puede cambiar. Vex diseña sobre una copia en borrador, que
              deberá pasar de nuevo por la aprobación de Meta.
            </p>
            <app-button
              variant="primary"
              size="sm"
              data-testid="wa-vex-copy"
              [loading]="duplicating()"
              (clicked)="duplicate()"
            >
              <app-icon slot="icon" name="copy" [size]="14" />
              Crear copia en borrador
            </app-button>
          </div>
        }
        @if (canUseVex()) {
          <app-template-vex-host
            [session]="vex"
            [kind]="vexKind()"
            [open]="sidePanel() === 'vex'"
            [transport]="vexChat"
            [copy]="vexCopy()"
            (close)="sidePanel.set(null)"
            (previewDraft)="onVexPreview($event)"
            (applyDraft)="onVexApply($event)"
            (discardDraft)="onVexDiscard($event)"
          />
        }
      </div>
    </app-template-editor-layout>

    @if (draft.template(); as row) {
      <app-template-history-drawer
        [(isOpen)]="historyOpen"
        channel="whatsapp"
        [templateRef]="'' + row.id"
        [templateName]="title()"
        [canManage]="draft.canManage() && !draft.readOnly()"
        [dirty]="draft.dirty()"
        (restored)="load()"
      />
    }
  `,
})
export class WhatsappTemplateEditorPage implements UnsavedChangesAware {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  protected readonly draft = inject(WhatsappTemplateDraftStore);
  private readonly templatesApi = inject(TemplatesApiService);
  private readonly toast = inject(ToastService);
  private readonly paywall = inject(PlanPaywallService);
  private readonly variablesApi = inject(TemplateVariablesService);

  protected readonly vexChat = inject(WhatsappTemplateDesignChatService);
  protected readonly vexHost = viewChild(TemplateVexHostComponent);

  protected readonly backRoute = BACK_ROUTE;
  protected readonly onlyApprovedNotice = WA_ONLY_APPROVED_NOTICE;
  protected readonly limits = WA_TEMPLATE_LIMITS;
  protected readonly formatOptions = FORMAT_OPTIONS;
  protected readonly categoryOptions = WA_TEMPLATE_EDITABLE_CATEGORIES.map((c) => ({
    value: c,
    label: WA_TEMPLATE_CATEGORY_LABEL[c],
  }));
  protected readonly languageOptions = WA_TEMPLATE_LANGUAGES.map((l) => ({ value: l.code, label: l.label }));


  protected readonly sidePanel = signal<string | null>(null);
  protected readonly mobileView = signal<TemplateEditorMobileView>('edit');
  protected readonly historyOpen = signal(false);
  protected readonly duplicating = signal(false);


  /** Data the chat preview renders with: the catalog examples or a real customer and/or order (D93). */
  protected readonly sample = signal<TemplateSampleData>(DEMO_SAMPLE_DATA);
  /** Text of each variable key for the chosen real data; null while the examples are shown. */
  protected readonly sampleValues = signal<Record<string, string> | null>(null);
  protected readonly sampleLoading = signal(false);
  protected readonly sampleError = signal<string | null>(null);
  /** Latest request wins: an older answer never replaces a newer choice. */
  private sampleRequest = 0;
  /** Last text field (body or header) and caret the person was writing in. */
  private caret: { field: VariableField; element: HTMLInputElement | HTMLTextAreaElement; position: number } | null =
    null;

  protected readonly readOnlyNotice = computed(() => {
    const row = this.draft.template();
    if (!this.draft.canManage()) return 'Puedes ver esta plantilla, pero no tienes permiso para cambiarla.';
    if (!row || !this.draft.readOnly()) return '';
    if (row.editable_in_vendix === false) {
      return 'Esta plantilla usa formatos que el editor de Vendix aún no admite. Edítala en Meta.';
    }
    if (row.status === 'APPROVED') {
      return 'Meta ya aprobó esta plantilla y no se puede cambiar. Para hacer cambios, duplícala: la copia queda como borrador y deberá pasar de nuevo por la aprobación de Meta.';
    }
    return `Esta plantilla está «${WA_TEMPLATE_STATUS_LABEL[row.status]}» y no se puede editar.`;
  });
  protected readonly rejectionReason = computed(() => {
    const row = this.draft.template();
    if (row?.status !== 'REJECTED') return null;
    return waTemplateRejectionLabel(row.rejection_reason) || 'Sin motivo informado.';
  });
  protected readonly sendBlocker = computed(() => {
    const row = this.draft.template();
    return row ? (row.send_blocker ?? row.campaign_blocker ?? null) : null;
  });

  protected readonly title = computed(() => this.draft.name().trim() || 'Nueva plantilla de WhatsApp');
  protected readonly subtitle = computed(() => {
    const row = this.draft.template();
    if (!row) return 'Diseña el mensaje y envíalo a Meta para su aprobación';
    const category = WA_TEMPLATE_CATEGORY_LABEL[row.category] ?? row.category;
    return `${category} · ${LANGUAGE_LABEL.get(row.language) ?? row.language}`;
  });
  protected readonly status = computed<TemplateEditorStatus | null>(() => {
    const row = this.draft.template();
    if (!row) return null;
    return { text: WA_TEMPLATE_STATUS_LABEL[row.status] ?? row.status, color: WA_EDITOR_STATUS_COLOR[row.status] ?? 'gray' };
  });

  protected readonly previewData = computed(() => {
    const design = this.draft.design();
    const bindings = this.draft.bindingsPayload();
    const values = this.sampleValues();
    if (!values) return { design, bindings };
    const valueOf = (token: string | undefined): string => (token ? (values[token] ?? '') : '');
    const examplesOf = (examples: string[], tokens: string[]) =>
      examples.map((example, i) => valueOf(tokens[i]) || example);
    const unboundIfKnown = (tokens: string[]) => tokens.map((token) => (valueOf(token) ? '' : token));
    const header =
      design.header?.format === 'TEXT' && valueOf(bindings.header)
        ? { ...design.header, example: valueOf(bindings.header) }
        : design.header;
    return {
      design: {
        ...design,
        header,
        body: { ...design.body, examples: examplesOf(design.body.examples ?? [], bindings.body) },
        ...(design.carousel
          ? {
              carousel: {
                cards: design.carousel.cards.map((card, i) => ({
                  ...card,
                  body: { ...card.body, examples: examplesOf(card.body.examples ?? [], bindings.cards?.[i]?.body ?? []) },
                })),
              },
            }
          : {}),
      },
      bindings: {
        ...bindings,
        header: valueOf(bindings.header) ? '' : bindings.header,
        body: unboundIfKnown(bindings.body),
        ...(bindings.cards
          ? { cards: bindings.cards.map((card) => ({ ...card, body: unboundIfKnown(card.body) })) }
          : {}),
      },
    };
  });

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    if (this.draft.readOnly()) return [];
    // «Enviar a Meta» saves first: a Vex proposal on screen waits for Aplicar / Descartar.
    const reason = this.vex.previewing() ? VEX_PROPOSAL_PENDING_REASON : this.draft.submitBlockedReason();
    return [
      {
        id: 'submit',
        label: 'Enviar a Meta',
        variant: 'outline',
        icon: 'send',
        loading: this.draft.busy() === 'submit',
        disabled: !!reason,
        title: reason,
      },
    ];
  });

  protected readonly menuActions = computed<TemplateCardAction[]>(() => {
    if (!this.draft.template()) return [];
    const actions: TemplateCardAction[] = [{ id: 'history', label: 'Historial', icon: 'history' }];
    if (this.draft.canManage()) {
      actions.push({ id: 'duplicate', label: 'Duplicar', icon: 'copy' });
      // D106: «Volver a la primera versión» lives in «Historial», which only
      // shows it when there is a first version to go back to.
    }
    return actions;
  });

  /** Vex designs only for whoever can change the template (S9), on an editable one. */
  private readonly canDesignWithVex = injectCanDesignWithVex(this.draft.canManage);
  protected readonly canUseVex = computed(() => this.canDesignWithVex() && !this.draft.readOnly());
  /** An approved template cannot change: Vex works on a draft copy of it, offered from its panel. */
  protected readonly vexCopyOffer = computed(() => {
    const row = this.draft.template();
    return this.canDesignWithVex() && !this.canUseVex() && row?.status === 'APPROVED' && row.editable_in_vendix !== false;
  });
  protected readonly sidePanels = computed<TemplateEditorSidePanel[]>(() => [
    { id: 'variables', label: 'Variables', icon: 'tags' },
    ...(this.canUseVex() || this.vexCopyOffer() ? [{ id: 'vex', label: 'Diseñar con Vex', icon: 'sparkles' }] : []),
  ]);
  /**
   * Changes only when a template is loaded: the first save of a new one gives it
   * an id without remounting the Vex panel (its chat and «Descartar» survive).
   */
  protected readonly vexKind = signal(whatsappTemplateDesignKind(null));
  /** Where «Aplicar» leaves the template: only a draft stays «borrador». */
  protected readonly vexApplyHint = computed(() => {
    const status = this.draft.template()?.status;
    return this.vex.applyHint(
      !status || status === 'DRAFT'
        ? 'Al aplicarla se guarda como borrador con su versión en el historial: envíala a Meta para aprobarla.'
        : 'Al aplicarla se guarda con su versión en el historial y conserva su estado: envíala a Meta para que la revise de nuevo.',
    );
  });
  /** The bubble shows a pending Vex proposal before the person decides (D14). */
  protected readonly vex = new TemplateVexSession<WaTemplateDraftDocument>({
    read: () => ({ design: this.draft.design(), variable_bindings: this.draft.bindingsPayload() }),
    load: (document) => this.draft.applyDocument(document),
    isDirty: () => this.draft.dirty(),
  });
  /** S9: whatever Vex proposes goes through Meta's approval again before it can be sent. */
  protected readonly vexCopy = computed<VexDesignChatCopy>(() => ({
    ...WHATSAPP_TEMPLATE_DESIGN_CHAT_COPY,
    notice:
      this.draft.template()?.status && this.draft.template()?.status !== 'DRAFT'
        ? 'Esta plantilla deberá pasar de nuevo por la aprobación de Meta.'
        : 'Esta plantilla deberá pasar por la aprobación de Meta antes de usarse en envíos.',
  }));

  constructor() {
    warnOnUnload(this.draft.dirty);
    // «Datos reales»: ask the store's values for the chosen customer and/or order.
    effect(() => {
      const sample = this.sample();
      const customerId = sampleCustomerId(sample);
      const orderId = sampleOrderId(sample);
      untracked(() => void this.loadSample(customerId, orderId));
    });
    // «Duplicar» and the first save open another id on the same route.
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      const id = params.get('id');
      const changed = id !== this.draft.routeId;
      this.draft.routeId = id;
      // The first save already holds the row: no reload after its navigation.
      if (changed && !(this.draft.template() && String(this.draft.template()?.id) === id)) void this.load();
    });
  }

  /** `unsavedChangesGuard`: leaving with unsaved changes asks first. */
  hasUnsavedChanges(): boolean {
    return this.draft.dirty();
  }

  /**
   * Loads the route's template into the draft (also after «Restaurar» in
   * Historial); a pending side panel, caret and Vex proposal are left behind.
   */
  async load(): Promise<void> {
    this.sidePanel.set(null);
    this.caret = null;
    // A Vex proposal belongs to the document it was made for: another
    // template or a restore drops it, so Guardar is not left blocked by a
    // proposal the panel no longer offers and Descartar cannot undo a restore.
    this.vex.reset();
    await this.draft.load();
    this.vexKind.set(whatsappTemplateDesignKind(this.draft.template()?.id));
  }

  /** The field shows the normalized name that is saved, even when it equals the previous one. */
  protected onNameChange(value: string, field: InputComponent): void {
    const normalized = this.draft.setName(value);
    if (normalized === value) return;
    // The value signal may return to what the template last bound: the DOM is written as well.
    field.writeValue(normalized);
    field.inputRef().nativeElement.value = normalized;
  }

  private async loadSample(customerId: number | null, orderId: number | null): Promise<void> {
    const request = ++this.sampleRequest;
    if (customerId === null && orderId === null) {
      this.sampleValues.set(null);
      this.sampleError.set(null);
      this.sampleLoading.set(false);
      return;
    }
    this.sampleLoading.set(true);
    this.sampleError.set(null);
    try {
      const result = await firstValueFrom(this.variablesApi.sample({ channel: 'whatsapp', customerId, orderId }));
      if (request === this.sampleRequest) this.sampleValues.set(result.values ?? {});
    } catch {
      if (request !== this.sampleRequest) return;
      this.sampleValues.set(null);
      this.sampleError.set('No pudimos cargar los datos reales. La vista previa sigue con tus ejemplos.');
    } finally {
      if (request === this.sampleRequest) this.sampleLoading.set(false);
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
    if (this.draft.readOnly()) return;
    if (this.draft.isAuth()) {
      this.toast.warning('Las plantillas de autenticación no llevan variables: Meta fija su texto.');
      return;
    }
    const { variable } = selection;
    if (this.caret?.field === 'header' && this.draft.headerKind() === 'TEXT') {
      this.insertHeaderVariable(variable.key, variable.sample);
      return;
    }
    this.insertBodyVariable({ key: variable.key, sample: variable.sample });
  }

  protected onSidePanel(id: string | null): void {
    if (id === 'vex') {
      if (!this.paywall.requireFeature('vex_editor')) return;
      if (this.canUseVex()) this.vex.mount();
    }
    this.sidePanel.set(id);
  }

  protected onVexPreview(event: VexDesignPreviewEvent<WaTemplateDraftDocument> | null): void {
    this.vex.preview(event);
  }

  /**
   * «Aplicar» keeps the proposal in the form and saves it in Vendix as a Vex
   * version, through the same path as Guardar (D109): never to Meta, which stays
   * with «Enviar a Meta». A new template is created by it. When Guardar would
   * refuse, the proposal stays in the form and the reason is shown.
   */
  protected async onVexApply(event: VexDesignApplyEvent<WaTemplateDraftDocument>): Promise<void> {
    this.vex.apply(event);
    await saveAppliedVexProposal({
      settled: () => this.draft.variablesSettled(),
      canSave: () => this.draft.canSave(),
      blockedReason: () => this.draft.saveBlockedReason() || 'espera a que termine la acción en curso.',
      save: () => this.draft.saveDraft({ versionSource: 'vex' }),
      warn: (message) => this.toast.warning(message),
    });
  }

  protected onVexDiscard(event: VexDesignDiscardEvent<WaTemplateDraftDocument>): void {
    this.vex.discard(event);
  }


  protected onAction(id: string): void {
    switch (id) {
      case 'submit':
        if (!this.vex.previewing()) void this.draft.submitToMeta();
        return;
      case 'history':
        this.historyOpen.set(true);
        return;
      case 'duplicate':
        void this.duplicate();
        return;
    }
  }

  /** Copies what is SAVED and opens the copy (a draft); unsaved changes stay behind (the leave guard asks). */
  protected async duplicate(): Promise<void> {
    const id = this.draft.template()?.id;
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
    if (this.draft.bodyVariablesFull()) {
      this.toast.warning(`El cuerpo admite hasta ${this.draft.bodyVariablesMax} variables (límite de Meta).`);
      return;
    }
    const next = this.draft.bodyVariableCount() + 1;
    this.insertAtCaret('body', this.draft.bodyText(), `{{${next}}}`, (text) => this.draft.setBodyText(text));
    if (bound) {
      this.draft.setBinding(next - 1, bound.key);
      if (!this.draft.exampleAt(next - 1)) this.draft.setExample(next - 1, bound.sample);
    }
  }

  private insertHeaderVariable(key: string, sample: string): void {
    // Meta admits one variable in the header: picking another one rebinds it.
    if (!this.draft.headerHasVariable()) {
      this.insertAtCaret('header', this.draft.headerText(), '{{1}}', (text) => this.draft.setHeaderText(text));
    }
    this.draft.setHeaderBinding(key);
    if (!this.draft.headerExample()) this.draft.setHeaderExample(sample);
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

}
