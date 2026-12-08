import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DomSanitizer } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import type { StickyHeaderActionButton } from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { templatesUrl } from '../../../../../../shared/constants/templates-module.constant';
import {
  EmailDesignerChange,
  EmailDesignerComponent,
} from '../../../marketing/email-templates/components/email-designer.component';
import type {
  EmailTemplatePayload,
  EmailTemplatePreview,
} from '../../../marketing/email-templates/email-templates.interface';
import { EmailTemplatesService } from '../../../marketing/email-templates/email-templates.service';
import {
  buildEmailBaseTemplates,
  type EmailBaseTemplate,
} from '../../../marketing/email-templates/utils/email-base-templates';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  type VexDesignApplyEvent,
  type VexDesignChatCopy,
  type VexDesignDiscardEvent,
  type VexDesignPreviewEvent,
} from '../../../apps/page-builder/vex-design-chat-panel.component';
import type { EmailTemplateDraftDocument } from '../../../apps/services/vex-design-chat.service';
import type { TemplateSaveRequestOptions } from '../../../../../../shared/constants/templates-module.constant';
import { TemplateEditTabsComponent, type TemplateEditTab } from '../shared/template-edit-tabs.component';
import { TemplateVexProposalBarComponent } from '../shared/template-vex-proposal-bar.component';
import { TemplateVexSession, type TemplateVexLoadReason } from '../shared/template-vex-session';
import { TemplateVexHostComponent } from '../shared/template-vex-host.component';
import {
  EMAIL_TEMPLATE_DESIGN_CHAT_COPY,
  EmailTemplateDesignChatService,
  emailTemplateDesignKind,
} from './email-template-design-chat.service';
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
  sampleCustomerId,
  sampleOrderId,
  TemplateSampleDataPickerComponent,
  type TemplateSampleData,
} from '../shared/template-sample-data-picker.component';
import {
  TemplateVariableTargetDirective,
  TemplateVariableTargetRegistry,
  type TemplateVariableCustomTarget,
} from '../shared/template-variable-target';
import { injectTemplateVariableValidation } from '../shared/template-variable-validation';
import { TemplateVariablesPanelComponent } from '../shared/template-variables-panel.component';
import { TemplatesApiService } from '../shared/templates-api.service';
import { injectCanManageTemplates } from '../shared/templates-ui';
import { warnOnUnload, type UnsavedChangesAware } from '../shared/unsaved-changes.guard';

type EditView = 'design' | 'code';
export type EmailPreviewDevice = 'desktop' | 'mobile';

/** Widths of the preview: a desktop client renders 600 px, a phone 375 px (S6). */
export const EMAIL_PREVIEW_WIDTH: Readonly<Record<EmailPreviewDevice, number>> = {
  desktop: 600,
  mobile: 375,
};

export const EMAIL_PREVIEW_DEBOUNCE_MS = 400;
export const EMAIL_PREHEADER_MAX_LENGTH = 255;

const FIELD_LABELS: Readonly<Record<string, string>> = {
  subject: 'Asunto',
  preheader: 'Prevista del asunto',
  body_html: 'Contenido del correo',
  body_text: 'Texto plano',
};

const BACK_ROUTE = templatesUrl('email');

/** Logical height of the preview frame; it is scaled together with its width. */
const PREVIEW_FRAME_MIN_HEIGHT = 480;
const PREVIEW_FRAME_VIEWPORT_RATIO = 0.7;

/**
 * Scale that makes a preview `width` px wide fit the `available` px of its
 * column (H4, D104): never enlarges, rounds down to whole percent so the
 * scaled frame never overflows by a fraction, and stays at 1 until the column
 * has been measured.
 */
export function emailPreviewScale(available: number, width: number): number {
  if (!(available > 0) || !(width > 0)) return 1;
  return Math.min(1, Math.floor((available / width) * 100) / 100);
}

/**
 * QUI-1199 (S6, P10) · Email editor of Configuración → Plantillas
 * (`email/new`, `email/:id`), on the shared editor frame: sticky header with
 * state, «Enviarme una prueba» (saves first when there are changes), Guardar and «Más» (Historial, Restaurar de
 * fábrica, Duplicar, Cambiar el punto de partida); edit and preview side by
 * side, Editar / Vista previa on a phone; Variables and Diseñar con Vex panels.
 *
 * The preview is the backend render (`POST email-template-library/preview`,
 * the same renderer the sends use) at 600 px (Escritorio) or 375 px
 * (Celular), with the inbox line: subject and preheader with the same data.
 */
@Component({
  selector: 'app-email-template-editor-page',
  standalone: true,
  imports: [
    ButtonComponent,
    EmailDesignerComponent,
    FormsModule,
    IconComponent,
    InputComponent,
    TemplateEditTabsComponent,
    TemplateEditorLayoutComponent,
    TemplateHistoryDrawerComponent,
    TemplateSampleDataPickerComponent,
    TemplateVariableTargetDirective,
    TemplateVariablesPanelComponent,
    TemplateVexProposalBarComponent,
    TemplateVexHostComponent,
  ],
  providers: [TemplateVariableTargetRegistry],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-template-editor-layout
      [title]="title()"
      [subtitle]="subtitle()"
      icon="mail"
      [backRoute]="backRoute"
      [status]="status()"
      [dirty]="dirty()"
      [saving]="saving()"
      [canSave]="canSave()"
      [saveBlockedReason]="saveBlockedReason()"
      [variableIssues]="validation.issues()"
      [vexProposalPending]="vex.previewing()"
      [loading]="loading()"
      [error]="error()"
      [actions]="headerActions()"
      [menuActions]="menuActions()"
      [sidePanels]="sidePanels()"
      [sidePanel]="sidePanel()"
      (sidePanelChange)="onSidePanel($event)"
      [keepSideMounted]="vex.mounted()"
      [(mobileView)]="mobileView"
      (save)="save()"
      (actionClicked)="onAction($event)"
      (retry)="load()"
    >
      <div templateEditorToolbar class="flex flex-wrap items-center gap-2">
        <app-template-sample-data-picker
          channel="email"
          [value]="sampleData()"
          (valueChange)="sampleData.set($event)"
        />
      </div>

      <div templateEditorMain class="flex flex-col gap-3">
        @if (!canManage()) {
          <div
            class="flex items-start gap-2 rounded-xl border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            role="note"
            data-testid="email-editor-read-only"
          >
            <app-icon name="lock" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" />
            <p>Puedes ver esta plantilla, pero no tienes permiso para cambiarla.</p>
          </div>
        }

        <div class="grid grid-cols-1 gap-3 rounded-2xl border border-border bg-surface p-3 md:grid-cols-2 md:p-4">
          <app-input
            class="md:col-span-2"
            label="Nombre de la plantilla"
            placeholder="Ej.: Promoción de temporada"
            data-testid="email-editor-name"
            [maxlength]="150"
            [disabled]="!canManage()"
            helperText="Solo la ves tú; tus clientes no la ven."
            [ngModel]="name()"
            (ngModelChange)="onName($event)"
          ></app-input>
          <app-input
            appTemplateVariableTarget
            label="Asunto"
            [placeholder]="subjectPlaceholder"
            data-testid="email-editor-subject"
            [maxlength]="255"
            [disabled]="!canManage()"
            [ngModel]="subject()"
            (ngModelChange)="onSubject($event)"
          ></app-input>
          <app-input
            appTemplateVariableTarget
            label="Prevista del asunto (opcional)"
            placeholder="Ej.: Solo hasta el domingo, con envío gratis"
            data-testid="email-editor-preheader"
            [maxlength]="preheaderMax"
            [disabled]="!canManage()"
            [helperText]="'Se lee junto al asunto en la bandeja de entrada. ' + preheader().length + '/' + preheaderMax"
            [ngModel]="preheader()"
            (ngModelChange)="onPreheader($event)"
          ></app-input>
        </div>

        @if (galleryOpen()) {
          <section
            class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4"
            aria-labelledby="email-editor-gallery-title"
            data-testid="email-editor-gallery"
          >
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 id="email-editor-gallery-title" class="text-base font-semibold text-text-primary">
                  Elige un punto de partida
                </h2>
                <p class="text-xs text-text-secondary">Todo se puede cambiar después en el diseñador.</p>
              </div>
              @if (templateId() || hasDesign()) {
                <app-button variant="outline" size="sm" (clicked)="galleryOpen.set(false)">Cancelar</app-button>
              }
            </div>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              @for (base of baseTemplates(); track base.id) {
                <button
                  type="button"
                  class="flex flex-col items-start gap-2 rounded-xl border border-border bg-surface p-4 text-left transition hover:border-primary hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  [attr.data-testid]="'base-' + base.id"
                  (click)="pickBase(base)"
                >
                  <span class="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <app-icon [name]="base.icon" [size]="18" />
                  </span>
                  <span class="text-sm font-semibold text-text-primary">{{ base.name }}</span>
                  <span class="text-xs text-text-secondary">{{ base.description }}</span>
                </button>
              }
            </div>
          </section>
        } @else {
          @if (!hasDesign()) {
            <div
              class="flex flex-col gap-2 rounded-xl border border-border bg-surface-secondary p-3 text-sm text-text-secondary sm:flex-row sm:items-center sm:justify-between"
              role="note"
              data-testid="html-mode-notice"
            >
              <span>
                Esta plantilla se creó con HTML. Puedes seguir editándola en
                Código HTML o empezar un diseño visual desde una plantilla base.
              </span>
              @if (canManage()) {
                <app-button variant="outline" size="sm" (clicked)="galleryOpen.set(true)">
                  Empezar un diseño visual
                </app-button>
              }
            </div>
          }

          <app-template-edit-tabs
            testIdPrefix="email-editor-tab-"
            [tabs]="editTabs()"
            [active]="editView()"
            (selected)="setEditView($event)"
          >
            @if (hasDesign()) {
              <!-- Stays mounted on the Código HTML tab, so GrapesJS keeps its state. -->
              <div
                class="h-[70vh] min-h-[480px] w-full"
                [class.hidden]="editView() !== 'design'"
                data-testid="email-editor-designer"
                (pointerdown)="targetDesigner()"
              >
                <app-email-designer
                  [mjml]="initialMjml()"
                  [readOnly]="!canEdit()"
                  (changed)="onDesignChanged($event)"
                  (compiled)="onDesignCompiled($event)"
                />
              </div>
            }
            @if (editView() === 'code') {
              <textarea
                appTemplateVariableTarget
                class="h-[60vh] min-h-[420px] w-full resize-none bg-surface p-3 font-mono text-xs leading-5 text-text-primary outline-none"
                spellcheck="false"
                aria-label="Código HTML del correo"
                data-testid="email-editor-code"
                [readOnly]="hasDesign() || !canManage()"
                [value]="html()"
                (input)="onCode($any($event.target).value)"
              ></textarea>
              @if (hasDesign()) {
                <p class="border-t border-border px-3 py-2 text-xs text-text-secondary">
                  Este es el HTML que se envía, generado desde tu diseño. Para
                  cambiarlo, edita el diseño visual.
                </p>
              }
            }
          </app-template-edit-tabs>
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
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-medium text-text-secondary">
            Vista previa
            <span class="font-normal" data-testid="email-preview-size">· {{ previewSizeLabel() }}</span>
          </span>
          <div class="flex rounded-xl border border-border p-0.5" role="group" aria-label="Tamaño de la vista previa">
            @for (option of devices; track option.id) {
              <app-button
                size="sm"
                [variant]="device() === option.id ? 'primary' : 'ghost'"
                [ariaPressed]="device() === option.id"
                [attr.data-testid]="'email-preview-' + option.id"
                (clicked)="device.set(option.id)"
              >
                <app-icon slot="icon" [name]="option.icon" [size]="14" />
                {{ option.label }}
              </app-button>
            }
          </div>
        </div>

        <div class="flex flex-col overflow-hidden rounded-2xl border border-border bg-surface-secondary">
          <div class="flex items-start gap-3 border-b border-border bg-surface px-3 py-2.5" data-testid="email-preview-inbox">
            <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary" aria-hidden="true">
              <app-icon name="mail" [size]="15" />
            </span>
            <div class="min-w-0 flex-1">
              <p class="truncate text-sm font-semibold text-text-primary" data-testid="email-preview-subject">
                {{ preview()?.subject || 'Sin asunto' }}
              </p>
              <p class="truncate text-xs text-text-secondary" data-testid="email-preview-preheader">
                {{ preview()?.preheader || 'Sin prevista: la bandeja mostrará el comienzo del correo.' }}
              </p>
            </div>
          </div>

          @if (previewError(); as message) {
            <div class="flex flex-col items-center gap-2 p-6 text-center text-sm text-text-secondary" role="alert" data-testid="email-preview-error">
              <app-icon name="alert-triangle" [size]="20" class="text-warning" />
              <p>{{ message }}</p>
              <app-button size="sm" variant="outline" (clicked)="refreshPreview()">
                <app-icon slot="icon" name="refresh-cw" [size]="14" />
                Reintentar
              </app-button>
            </div>
          } @else if (!html().trim()) {
            <div class="flex flex-col items-center gap-2 p-6 text-center text-sm text-text-secondary" data-testid="email-preview-empty">
              <app-icon name="layout-template" [size]="20" />
              <p>{{ galleryOpen() ? 'Elige un punto de partida para ver cómo se verá el correo.' : 'El correo aún no tiene contenido.' }}</p>
            </div>
          } @else if (!preview()) {
            <div class="flex h-[60vh] items-center justify-center text-text-secondary" role="status" aria-label="Cargando la vista previa">
              <app-icon name="loader-2" [size]="22" [spin]="true" />
            </div>
          } @else {
            <div #previewBox class="relative overflow-hidden p-3" data-testid="email-preview-box">
              <!-- Takes the scaled size, so nothing overlaps and nothing scrolls sideways. -->
              <div
                class="mx-auto"
                [style.width.px]="scaledWidth()"
                [style.height.px]="scaledHeight()"
                data-testid="email-preview-scaled"
              >
                <iframe
                  title="Vista previa del correo"
                  sandbox=""
                  class="block origin-top-left rounded-xl border border-border bg-white"
                  data-testid="email-preview-frame"
                  [style.width.px]="previewWidth()"
                  [style.height.px]="frameHeight()"
                  [style.transform]="'scale(' + previewScale() + ')'"
                  [srcdoc]="previewDocument()"
                ></iframe>
              </div>
              @if (previewLoading()) {
                <span class="absolute right-5 top-5 text-text-secondary" role="status" aria-label="Actualizando la vista previa">
                  <app-icon name="loader-2" [size]="16" [spin]="true" />
                </span>
              }
            </div>
          }
        </div>
        @if (customerNotFound()) {
          <p class="flex items-start gap-1.5 text-xs text-text-primary" data-testid="customer-not-found">
            <app-icon name="alert-triangle" [size]="14" class="mt-px shrink-0 text-warning" />
            No encontramos a este cliente en tu tienda; se muestran datos de ejemplo.
          </p>
        }
        @if (orderNotFound()) {
          <p class="flex items-start gap-1.5 text-xs text-text-primary" data-testid="order-not-found">
            <app-icon name="alert-triangle" [size]="14" class="mt-px shrink-0 text-warning" />
            No encontramos esta orden en tu tienda; se muestran datos de ejemplo.
          </p>
        }
      </div>

      <div templateEditorSide class="h-full">
        @if (sidePanel() === 'variables') {
          <app-template-variables-panel
            channel="email"
            [issues]="validation.issues()"
            [fieldLabels]="fieldLabels"
          />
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

    @if (templateId(); as id) {
      <app-template-history-drawer
        [(isOpen)]="historyOpen"
        channel="email"
        [templateRef]="'' + id"
        [templateName]="title()"
        [canManage]="canManage()"
        [dirty]="dirty()"
        (restored)="load()"
      />
    }
  `,
})
export class EmailTemplateEditorPage implements UnsavedChangesAware {
  private readonly injector = inject(Injector);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly service = inject(EmailTemplatesService);
  private readonly api = inject(TemplatesApiService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly registry = inject(TemplateVariableTargetRegistry);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly paywall = inject(PlanPaywallService);

  private readonly designer = viewChild(EmailDesignerComponent);
  private readonly previewBox = viewChild<ElementRef<HTMLElement>>('previewBox');
  private readonly document = inject(DOCUMENT);

  protected readonly backRoute = BACK_ROUTE;
  protected readonly fieldLabels = FIELD_LABELS;
  protected readonly preheaderMax = EMAIL_PREHEADER_MAX_LENGTH;
  protected readonly subjectPlaceholder = 'Ej.: {{customer.first_name}}, tenemos algo para ti';
  protected readonly devices: ReadonlyArray<{ id: EmailPreviewDevice; label: string; icon: string }> = [
    { id: 'desktop', label: 'Escritorio', icon: 'monitor' },
    { id: 'mobile', label: 'Celular', icon: 'smartphone' },
  ];

  protected readonly canManage = injectCanManageTemplates('email');
  /**
   * Whether this template can be changed at all. Email templates of the store
   * have no system or read-only flag in the API, so it is the manage
   * permission; the designer, the fields and the dirty state all follow it.
   */
  protected readonly canEdit = computed(() => this.canManage());
  /** The gallery bases in the colors and font of the store's appearance settings (D94). */
  protected readonly baseTemplates = computed(() => {
    const branding = this.settingsFacade.branding();
    return buildEmailBaseTemplates({
      color: branding?.['primary_color'] as string | undefined,
      fontFamily: (branding?.['font_primary'] ?? branding?.['fonts']?.primary) as string | undefined,
    });
  });

  protected readonly templateId = signal<number | null>(null);
  protected readonly name = signal('');
  protected readonly subject = signal('');
  protected readonly preheader = signal('');
  /** Compiled email HTML (what is stored in `body_html`, without the preheader block). */
  protected readonly html = signal('');
  /** MJML source of the visual design. */
  protected readonly mjml = signal('');
  /** MJML the designer starts with (set once per design). */
  protected readonly initialMjml = signal('');
  protected readonly hasDesign = signal(false);
  protected readonly isActive = signal(true);
  protected readonly galleryOpen = signal(false);
  protected readonly editView = signal<EditView>('design');
  protected readonly device = signal<EmailPreviewDevice>('desktop');
  protected readonly sampleData = signal<TemplateSampleData>(DEMO_SAMPLE_DATA);
  protected readonly sidePanel = signal<string | null>(null);
  protected readonly mobileView = signal<TemplateEditorMobileView>('edit');
  protected readonly historyOpen = signal(false);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly saving = signal(false);
  protected readonly testing = signal(false);
  protected readonly duplicating = signal(false);
  protected readonly dirty = signal(false);
  /**
   * r4 H6 · Counts the edits: a save clears `dirty` only when nothing changed
   * after its payload was taken, so what is typed while it runs stays unsaved.
   */
  private edits = 0;
  protected readonly preview = signal<EmailTemplatePreview | null>(null);
  protected readonly previewLoading = signal(false);
  protected readonly previewError = signal<string | null>(null);

  protected readonly title = computed(() => this.name().trim() || 'Nueva plantilla de correo');
  protected readonly subtitle = computed(() =>
    this.templateId() ? 'Plantilla de correo de la tienda' : 'Diseña el correo con bloques y datos de tu negocio',
  );

  protected readonly status = computed<TemplateEditorStatus | null>(() => {
    if (!this.templateId()) return null;
    return this.isActive() ? { text: 'Activa', color: 'green' } : { text: 'Inactiva', color: 'gray' };
  });

  protected readonly editTabs = computed<ReadonlyArray<TemplateEditTab<EditView>>>(() => [
    ...(this.hasDesign() ? [{ id: 'design' as const, label: 'Diseño', icon: 'layout-template' }] : []),
    { id: 'code', label: 'Código HTML', icon: 'code' },
  ]);

  /** Vex designs the visual design, for whoever can save it, with Vex on in the store (S9). */
  protected readonly canUseVex = computed(
    () => this.hasDesign() && this.canManage() && this.settingsFacade.vexEnabled(),
  );

  protected readonly sidePanels = computed<TemplateEditorSidePanel[]>(() => [
    { id: 'variables', label: 'Variables', icon: 'tags' },
    ...(this.canUseVex() ? [{ id: 'vex', label: 'Diseñar con Vex', icon: 'sparkles' }] : []),
  ]);

  /** Saved content the editor opened (H10): its already-legacy variables do not block saving. */
  private readonly savedTexts = signal<{ field: string; text: string }[] | null>(null);

  protected readonly validation = injectTemplateVariableValidation(() =>
    this.loading() || this.error()
      ? null
      : {
          channel: 'email',
          texts: [
            { field: 'subject', text: this.subject() },
            { field: 'preheader', text: this.preheader() },
            { field: 'body_html', text: this.html() },
          ],
          baseline: this.savedTexts() ? { texts: this.savedTexts()! } : undefined,
        },
  );

  /** First thing that stops the save, in the order the person can fix it. */
  private readonly missing = computed(() => {
    if (!this.name().trim()) return 'Escribe un nombre para la plantilla.';
    if (!this.subject().trim()) return 'Escribe el asunto del correo.';
    if (this.galleryOpen() && !this.hasDesign()) return 'Elige un punto de partida para el correo.';
    if (!this.html().trim()) return 'El diseño aún no está listo. Espera un momento.';
    return '';
  });

  protected readonly canSave = computed(
    () => this.canManage() && !this.vex.previewing() && !this.missing() && !this.validation.blocksSave(),
  );

  protected readonly saveBlockedReason = computed(() => {
    if (!this.canManage()) return 'No tienes permiso para cambiar plantillas de correo.';
    // r4 H2 · a proposal on screen is not the template yet: Aplicar or Descartar first.
    if (this.vex.previewing()) return VEX_PROPOSAL_PENDING_REASON;
    return this.missing() || this.validation.saveBlockedReason();
  });

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const reason = !this.canManage()
      ? 'No tienes permiso para enviar pruebas.'
      : !this.isActive()
        ? 'Activa la plantilla para enviarte una prueba.'
        : this.dirty() && !this.canSave()
          ? this.saveBlockedReason()
          : !this.html().trim()
            ? 'El correo aún no tiene contenido.'
            : '';
    // The test sends what is SAVED, so with changes (or a new template) it
    // saves first, and saving publishes the change in the flows that use it.
    const savesFirst = this.dirty() || !this.templateId();
    return [
      {
        id: 'test',
        label: savesFirst ? 'Guardar y enviarme una prueba' : 'Enviarme una prueba',
        variant: 'outline',
        icon: 'send',
        loading: this.testing(),
        disabled: !!reason || this.saving() || this.testing(),
        title:
          reason ||
          (savesFirst
            ? 'Guarda los cambios, que se publican en los flujos activos que usan esta plantilla, y luego te envía la prueba.'
            : ''),
      },
    ];
  });

  protected readonly menuActions = computed<TemplateCardAction[]>(() => {
    if (!this.templateId()) return this.canManage() ? [{ id: 'gallery', label: 'Cambiar el punto de partida', icon: 'layout-template' }] : [];
    const actions: TemplateCardAction[] = [{ id: 'history', label: 'Historial', icon: 'history' }];
    if (this.canManage()) {
      actions.push(
        { id: 'gallery', label: 'Cambiar el punto de partida', icon: 'layout-template' },
        { id: 'duplicate', label: 'Duplicar', icon: 'copy' },
      );
      // D106: «Volver a la primera versión» lives in «Historial», which only
      // shows it when there is a first version to go back to.
    }
    return actions;
  });

  protected readonly previewWidth = computed(() => EMAIL_PREVIEW_WIDTH[this.device()]);
  /** Width of the preview column (measured), 0 until the first measure. */
  protected readonly availableWidth = signal(0);
  private readonly viewportHeight = signal(0);
  protected readonly previewScale = computed(() => emailPreviewScale(this.availableWidth(), this.previewWidth()));
  protected readonly frameHeight = computed(() =>
    Math.max(PREVIEW_FRAME_MIN_HEIGHT, Math.round(this.viewportHeight() * PREVIEW_FRAME_VIEWPORT_RATIO)),
  );
  protected readonly scaledWidth = computed(() => Math.round(this.previewWidth() * this.previewScale()));
  protected readonly scaledHeight = computed(() => Math.round(this.frameHeight() * this.previewScale()));
  /** «600 px» and, only when the column is narrower, «600 px al 80 %». */
  protected readonly previewSizeLabel = computed(() => {
    const scale = this.previewScale();
    const width = `${this.previewWidth()} px`;
    return scale < 1 ? `${width} al ${Math.round(scale * 100)} %` : width;
  });
  protected readonly previewDocument = computed(() =>
    this.sanitizer.bypassSecurityTrustHtml(this.preview()?.body_html ?? ''),
  );
  protected readonly customerNotFound = computed(
    () => sampleCustomerId(this.sampleData()) !== null && this.preview()?.customer_found === false,
  );
  protected readonly orderNotFound = computed(
    () => sampleOrderId(this.sampleData()) !== null && this.preview()?.order_found === false,
  );

  /** The preview shows a pending Vex proposal before the person decides (D14). */
  protected readonly vex = new TemplateVexSession<EmailTemplateDraftDocument>({
    read: () => (this.hasDesign() ? { subject: this.subject(), mjml: this.mjml() } : null),
    load: (document, reason) => this.loadVexDocument(document, reason),
  });
  protected readonly vexHost = viewChild(TemplateVexHostComponent);
  protected readonly vexChat = inject(EmailTemplateDesignChatService);
  /**
   * Thread scope: the id of the template that was opened, `new` for a new one.
   * The first save does NOT change it, so the panel and its conversation
   * survive (D100); the backend keeps that thread under `new`.
   */
  protected readonly vexKind = signal(emailTemplateDesignKind(null));
  /** «Aplicar» saves a version only once the template exists (D84). */
  protected readonly vexApplyHint = computed(() =>
    this.templateId()
      ? 'Al aplicarla se guarda como una versión nueva.'
      : 'Al aplicarla queda en el editor; guarda la plantilla para conservarla.',
  );
  protected readonly vexCopy = computed<VexDesignChatCopy>(() => ({
    ...EMAIL_TEMPLATE_DESIGN_CHAT_COPY,
    ...(this.templateId()
      ? {}
      : { notice: 'Al aplicar una propuesta queda en el editor; guarda la plantilla para conservarla.' }),
  }));
  /** «Sin guardar» from before the proposal on screen, put back when it is discarded. */
  private dirtyBeforeVex = false;

  /** What the preview renders; null while there is nothing to show. */
  private readonly previewRequest = computed(() => {
    if (this.loading() || this.error() || !this.html().trim()) return null;
    const customerId = sampleCustomerId(this.sampleData());
    const orderId = sampleOrderId(this.sampleData());
    return {
      subject: this.subject(),
      preheader: this.preheader(),
      body_html: this.html(),
      ...(customerId ? { customer_id: customerId } : {}),
      ...(orderId ? { order_id: orderId } : {}),
    };
  });

  /** Variables picked in the panel while the designer has the focus go to its cursor. */
  private readonly designerTarget: TemplateVariableCustomTarget = {
    insertVariable: (insertion) => {
      const designer = this.designer();
      if (!designer || this.editView() !== 'design') return false;
      designer.insertText(insertion.text);
      return true;
    },
  };

  private previewSeq = 0;
  /** `:id` of the route; null on `email/new`. */
  private routeId: string | null = null;

  constructor() {
    warnOnUnload(this.dirty);
    effect((onCleanup) => {
      const request = this.previewRequest();
      if (!request) return;
      const timer = setTimeout(() => void this.loadPreview(request), EMAIL_PREVIEW_DEBOUNCE_MS);
      onCleanup(() => clearTimeout(timer));
    });
    inject(DestroyRef).onDestroy(() => this.registry.release(this.designerTarget));
    // H4 (D104): the preview scales to the width of its column; the observer
    // follows the box (it only exists once there is a preview) and is released
    // with it and with the page.
    effect((onCleanup) => {
      const box = this.previewBox()?.nativeElement;
      if (!box || typeof ResizeObserver === 'undefined') return;
      const measure = (width: number) => {
        this.availableWidth.set(width);
        this.viewportHeight.set(this.document.defaultView?.innerHeight ?? 0);
      };
      const style = this.document.defaultView?.getComputedStyle(box);
      untracked(() =>
        measure(box.clientWidth - (parseFloat(style?.paddingLeft ?? '0') || 0) - (parseFloat(style?.paddingRight ?? '0') || 0)),
      );
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width;
        if (width !== undefined) measure(width);
      });
      observer.observe(box);
      onCleanup(() => observer.disconnect());
    });
    // «Duplicar» opens the copy on the same route: reload on every other id.
    // The id the editor already has (the first save writes it to the URL) is
    // not a navigation to follow: reloading would recreate the designer.
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      // `email/new` is the `:id` route with the id `new` (H18).
      const raw = params.get('id');
      const id = raw === 'new' ? null : raw;
      if (id !== null && id === this.routeId) return;
      this.routeId = id;
      void this.load();
    });
  }

  private textsOf(subject: string, preheader: string, bodyHtml: string): { field: string; text: string }[] {
    return [
      { field: 'subject', text: subject },
      { field: 'preheader', text: preheader },
      { field: 'body_html', text: bodyHtml },
    ];
  }

  /** `unsavedChangesGuard`: leaving with unsaved changes asks first. */
  hasUnsavedChanges(): boolean {
    return this.dirty();
  }

  async load(): Promise<void> {
    const id = this.routeId === null ? null : Number(this.routeId);
    this.loading.set(true);
    this.error.set(null);
    if (id === null) {
      this.vexKind.set(emailTemplateDesignKind(null));
      this.savedTexts.set(null);
      if (!this.canManage()) {
        // Same control and message as the WhatsApp editor (H19).
        this.error.set('No tienes permiso para crear plantillas de correo.');
        this.loading.set(false);
        return;
      }
      this.galleryOpen.set(true);
      this.loading.set(false);
      return;
    }
    if (!Number.isInteger(id) || id <= 0) {
      this.error.set('La dirección no corresponde a ninguna plantilla de correo.');
      this.loading.set(false);
      return;
    }
    try {
      const { data } = await firstValueFrom(this.service.get(id));
      this.templateId.set(data.id);
      this.vexKind.set(emailTemplateDesignKind(data.id));
      this.name.set(data.name);
      this.subject.set(data.subject);
      this.preheader.set(data.preheader ?? '');
      this.html.set(data.body_html);
      this.savedTexts.set(this.textsOf(data.subject, data.preheader ?? '', data.body_html));
      this.isActive.set(data.is_active);
      const mjml = data.design_json?.mjml;
      this.hasDesign.set(!!mjml);
      this.mjml.set(mjml ?? '');
      this.initialMjml.set(mjml ?? '');
      this.editView.set(mjml ? 'design' : 'code');
      this.galleryOpen.set(false);
      this.dirty.set(false);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  protected setEditView(view: EditView): void {
    this.editView.set(view);
    // The designer is back in the DOM after the next render: refresh its canvas then.
    if (view === 'design') afterNextRender(() => this.designer()?.refresh(), { injector: this.injector });
  }

  protected onName(value: string): void {
    if (!this.canEdit()) return;
    this.name.set(value);
    this.markDirty();
  }

  protected onSubject(value: string): void {
    if (!this.canEdit()) return;
    this.subject.set(value);
    this.markDirty();
  }

  protected onPreheader(value: string): void {
    if (!this.canEdit()) return;
    this.preheader.set(value);
    this.markDirty();
  }

  /** Only editable for templates created with HTML. */
  protected onCode(value: string): void {
    if (this.hasDesign() || !this.canEdit()) return;
    this.html.set(value);
    this.markDirty();
  }

  protected onDesignChanged(change: EmailDesignerChange): void {
    // Read only: the designer never emits, and nothing here may mark «Sin guardar».
    if (!this.canEdit()) return;
    this.mjml.set(change.mjml);
    this.html.set(change.html);
    this.markDirty();
  }

  /** The design was loaded by code (initial load, Vex): compile without marking edits. */
  protected onDesignCompiled(change: EmailDesignerChange): void {
    this.mjml.set(change.mjml);
    this.html.set(change.html);
  }

  protected targetDesigner(): void {
    this.registry.activate(this.designerTarget);
  }

  protected async pickBase(base: EmailBaseTemplate): Promise<void> {
    if (!this.canEdit()) return;
    if (this.html().trim()) {
      const replace = await this.dialog.confirm({
        title: 'Cambiar el punto de partida',
        message: 'El diseño elegido reemplaza el contenido actual del correo cuando guardes.',
        confirmText: 'Usar este diseño',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      });
      if (!replace) return;
    }
    if (!this.subject().trim()) this.subject.set(base.subject);
    this.mjml.set(base.mjml);
    this.html.set('');
    if (this.hasDesign()) {
      this.designer()?.setMjml(base.mjml);
    } else {
      this.initialMjml.set(base.mjml);
      this.hasDesign.set(true);
    }
    this.galleryOpen.set(false);
    this.editView.set('design');
    this.markDirty();
  }

  /** Opening «Diseñar con Vex» checks the plan switch first (paywall when it is off). */
  protected onSidePanel(id: string | null): void {
    if (id === 'vex') {
      if (!this.paywall.requireFeature('vex_editor')) return;
      this.vex.mount();
    }
    this.sidePanel.set(id);
  }

  protected onVexPreview(event: VexDesignPreviewEvent<EmailTemplateDraftDocument> | null): void {
    if (event && !this.vex.previewing()) this.dirtyBeforeVex = this.dirty();
    this.vex.preview(event);
  }

  /**
   * «Aplicar»: the designer keeps the proposal and a saved template stores it
   * as a Vex version (D14); a new one waits for its name and first save (D84).
   */
  protected async onVexApply(event: VexDesignApplyEvent<EmailTemplateDraftDocument>): Promise<void> {
    this.vex.apply(event);
    if (!this.templateId()) {
      this.toast.info('Propuesta aplicada. Guarda la plantilla para conservarla.');
      return;
    }
    // The proposal changed the texts: wait for their variable check, as Guardar does.
    await this.validation.settled();
    if (!this.canSave()) {
      this.toast.warning(`Propuesta aplicada, pero aún no se puede guardar: ${this.saveBlockedReason()}`);
      return;
    }
    await this.save({ versionSource: 'vex' });
  }

  /** An applied change reverted: the previous design goes back to the designer, unsaved. */
  protected onVexDiscard(event: VexDesignDiscardEvent<EmailTemplateDraftDocument>): void {
    this.vex.discard(event);
  }

  /** The designer compiles what Vex sends (`compiled`), so the preview and the save use it. */
  private loadVexDocument(document: EmailTemplateDraftDocument, reason: TemplateVexLoadReason): void {
    this.designer()?.setMjml(document.mjml);
    this.subject.set(document.subject);
    this.edits++;
    this.dirty.set(reason === 'restore' ? this.dirtyBeforeVex : true);
  }

  protected onAction(id: string): void {
    switch (id) {
      case 'test':
        void this.sendTest();
        return;
      case 'history':
        this.historyOpen.set(true);
        return;
      case 'duplicate':
        void this.duplicate();
        return;
      case 'gallery':
        this.galleryOpen.set(true);
        this.mobileView.set('edit');
        return;
    }
  }

  protected refreshPreview(): void {
    const request = this.previewRequest();
    if (request) void this.loadPreview(request);
  }

  private markDirty(): void {
    this.edits++;
    this.dirty.set(true);
  }

  async save(options: TemplateSaveRequestOptions = {}): Promise<boolean> {
    if (!this.canManage() || this.saving()) return false;
    this.saving.set(true);
    // The variable check does not block Guardar while it runs (it would flicker on every
    // keystroke): the save waits for its answer and decides then.
    await this.validation.settled();
    if (!this.canSave()) {
      this.saving.set(false);
      const reason = this.saveBlockedReason();
      if (reason) this.toast.warning(reason);
      return false;
    }
    const revision = this.edits;
    const payload: EmailTemplatePayload = {
      name: this.name().trim(),
      subject: this.subject().trim(),
      preheader: this.preheader().trim(),
      body_html: this.html(),
      ...(this.hasDesign() ? { design_json: { mjml: this.mjml() } } : {}),
    };
    try {
      const id = this.templateId();
      const response = await firstValueFrom(
        id ? this.service.update(id, payload, options) : this.service.create(payload),
      );
      if (this.edits === revision) this.dirty.set(false);
      this.toast.success('Plantilla guardada.');
      if (!id && response.data) {
        // The first save gives the template its address without a navigation: the
        // designer and the Vex conversation stay as they are (D100).
        this.templateId.set(response.data.id);
        this.routeId = String(response.data.id);
        // `email/new` and `email/:id` are one route: the editor is reused, so the
        // designer and the Vex conversation stay while the URL, the title and the
        // breadcrumb move to the saved template (D100, H18).
        void this.router.navigateByUrl(templatesUrl('email', response.data.id), { replaceUrl: true });
      }
      this.savedTexts.set(this.textsOf(payload.subject, payload.preheader ?? '', payload.body_html));
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  /** Sends the saved template to the current user; saves first when needed. */
  private async sendTest(): Promise<void> {
    if (this.testing()) return;
    if ((this.dirty() || !this.templateId()) && !(await this.save())) return;
    const id = this.templateId();
    if (!id) return;
    this.testing.set(true);
    try {
      const customerId = sampleCustomerId(this.sampleData());
      const orderId = sampleOrderId(this.sampleData());
      const response = await firstValueFrom(
        this.service.testSend(id, {
          ...(customerId ? { customer_id: customerId } : {}),
          ...(orderId ? { order_id: orderId } : {}),
        }),
      );
      this.toast.success(`Te enviamos la prueba a ${response.data.sent_to}`);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.testing.set(false);
    }
  }

  /** Copies what is SAVED and opens the copy; unsaved changes stay behind (the leave guard asks). */
  private async duplicate(): Promise<void> {
    const id = this.templateId();
    if (!id || this.duplicating()) return;
    this.duplicating.set(true);
    try {
      const copy = await firstValueFrom(this.api.duplicate('email', String(id)));
      this.toast.success('Plantilla duplicada.');
      await this.router.navigateByUrl(templatesUrl('email', copy.id));
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.duplicating.set(false);
    }
  }

  private async loadPreview(request: {
    subject: string;
    preheader: string;
    body_html: string;
    customer_id?: number;
    order_id?: number;
  }): Promise<void> {
    const seq = ++this.previewSeq;
    this.previewLoading.set(true);
    try {
      const response = await firstValueFrom(this.service.preview(request));
      if (seq !== this.previewSeq) return;
      this.preview.set(response.data);
      this.previewError.set(null);
    } catch (error) {
      if (seq === this.previewSeq) this.previewError.set(parseApiError(error).userMessage);
    } finally {
      if (seq === this.previewSeq) this.previewLoading.set(false);
    }
  }
}
