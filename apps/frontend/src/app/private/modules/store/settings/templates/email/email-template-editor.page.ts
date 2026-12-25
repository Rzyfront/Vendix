import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { Subject, catchError, finalize, firstValueFrom, map, of, switchMap } from 'rxjs';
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
} from './lib/components/email-designer.component';
import type {
  EmailTemplatePayload,
  EmailTemplatePreview,
  EmailTemplateTestSendDraft,
} from './lib/email-templates.interface';
import { EmailTemplatesService } from './lib/email-templates.service';
import {
  buildEmailBaseTemplates,
  type EmailBaseTemplate,
} from './lib/utils/email-base-templates';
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
import { TemplateVexSession, saveAppliedVexProposal, type TemplateVexLoadReason } from '../shared/template-vex-session';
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
import { injectCanDesignWithVex, injectCanManageTemplates } from '../shared/templates-ui';
import { warnOnUnload, type UnsavedChangesAware } from '../shared/unsaved-changes.guard';
import { EmailPreviewPaneComponent } from './email-preview-pane.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  EMAIL_DRAFT_DEBOUNCE_MS,
  clearEmailDraft,
  emailDraftKey,
  readEmailDraft,
  sameEmailDraftContent,
  writeEmailDraft,
  type EmailTemplateDraft,
} from './email-template-draft';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

type EditView = 'design' | 'code';

interface EmailPreviewRequest {
  subject: string;
  preheader: string;
  body_html: string;
  customer_id?: number;
  order_id?: number;
}

export const EMAIL_PREVIEW_DEBOUNCE_MS = 400;
export const EMAIL_PREHEADER_MAX_LENGTH = 255;

const FIELD_LABELS: Readonly<Record<string, string>> = {
  subject: 'Asunto',
  preheader: 'Prevista del asunto',
  body_html: 'Contenido del correo',
  body_text: 'Texto plano',
};

const BACK_ROUTE = templatesUrl('email');

/**
 * QUI-1199 (S6, P10) · Email editor of Configuración → Plantillas
 * (`email/new`, `email/:id`), on the shared editor frame: sticky header with
 * state, «Enviarme una prueba» (saves first when there are changes), Guardar and «Más» (Historial, Restaurar de
 * fábrica, Duplicar, Cambiar el punto de partida); Variables and Diseñar con
 * Vex panels.
 *
 * QUI-1222 · The editor takes the whole work area and the «Editar / Vista
 * previa» switch changes between the two at every width (never both); back
 * on Editar the page, the canvas and the selected block are where they were.
 * Unsaved changes are kept as a draft in this browser and offered back
 * («Recuperar borrador») the next time the template opens.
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
    EmailPreviewPaneComponent,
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
      [variableCheckUnavailable]="validation.status() === 'unavailable'"
      (retryVariableCheck)="validation.retry()"
      [vexProposalPending]="vex.previewing()"
      [loading]="loading()"
      [error]="error()"
      [actions]="headerActions()"
      [menuActions]="menuActions()"
      [sidePanels]="sidePanels()"
      [sidePanel]="sidePanel()"
      (sidePanelChange)="onSidePanel($event)"
      [keepSideMounted]="vex.mounted()"
      [singlePane]="true"
      [mobileView]="mobileView()"
      (mobileViewChange)="onPaneChange($event)"
      (save)="save()"
      (actionClicked)="onAction($event)"
      (retry)="load()"
    >
      @if (draftSavedAt(); as savedAt) {
        <span
          templateEditorToolbar
          class="inline-flex items-center gap-1 text-xs text-text-secondary"
          role="status"
          data-testid="email-editor-draft-saved"
        >
          <app-icon name="history" [size]="12" />
          Borrador guardado en este equipo · {{ savedAt }}
        </span>
      }
      <div templateEditorMain class="flex flex-col gap-3">
        @if (draftOffer(); as draft) {
          <div
            class="flex flex-col gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-text-primary sm:flex-row sm:items-center sm:justify-between"
            role="status"
            data-testid="email-editor-draft-offer"
          >
            <span class="flex items-start gap-2">
              <app-icon name="history" [size]="16" class="mt-0.5 shrink-0 text-warning" />
              <span>Tienes un borrador sin guardar de esta plantilla ({{ draftDate(draft) }}).</span>
            </span>
            <span class="flex shrink-0 gap-2">
              <app-button variant="outline" size="sm" data-testid="email-editor-draft-discard" (clicked)="discardDraft()">
                Descartar
              </app-button>
              <app-button variant="primary" size="sm" data-testid="email-editor-draft-recover" (clicked)="recoverDraft()">
                Recuperar borrador
              </app-button>
            </span>
          </div>
        }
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
            @if (hasDesign() && canEdit() && editView() === 'design') {
              <!-- GrapesJS drags with the mouse: with a finger these are the ways to edit. -->
              <p
                class="flex items-start gap-2 border-b border-border bg-surface-secondary px-3 py-2 text-xs text-text-primary lg:hidden"
                role="note"
                data-testid="email-designer-touch-notice"
              >
                <app-icon name="info" [size]="14" class="mt-px shrink-0 text-text-secondary" />
                <span>
                  En el celular no se arrastran bloques con el dedo: usa «Agregar bloque», toca un bloque para elegirlo y
                  muévelo con Subir y Bajar.
                  @if (canUseVex()) {
                    También puedes pedirle los cambios a «Diseñar con Vex».
                  }
                </span>
              </p>
            }
            @if (hasDesign()) {
              <!-- Stays mounted on the Código HTML tab, so GrapesJS keeps its state. -->
              <div
                class="h-[calc(100vh-15rem)] min-h-[560px] w-full"
                [class.hidden]="editView() !== 'design'"
                data-testid="email-editor-designer"
              >
                <app-email-designer
                  [mjml]="initialMjml()"
                  [brandColor]="brandColor()"
                  [brandFont]="brandFont()"
                  [brandLogo]="brandLogo()"
                  [readOnly]="!canEdit()"
                  (changed)="onDesignChanged($event)"
                  (compiled)="onDesignCompiled($event)"
                  (focused)="targetDesigner()"
                />
              </div>
            }
            @if (editView() === 'code') {
              <textarea
                #codeArea
                appTemplateVariableTarget
                class="h-[60vh] min-h-[420px] w-full resize-none bg-surface p-3 font-mono text-xs leading-5 text-text-primary outline-none"
                spellcheck="false"
                aria-label="Código HTML del correo"
                data-testid="email-editor-code"
                [readOnly]="hasDesign() || !canManage()"
                [value]="html()"
                (input)="onCode(codeArea.value)"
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

      <div templateEditorPreview class="mx-auto flex w-full max-w-[760px] flex-col gap-2">
        <p class="text-xs text-text-secondary" data-testid="email-preview-hint">
          Así verán el correo tus clientes, con datos de ejemplo en las variables. Usa «Enviarme una prueba» para recibirlo en tu correo.
        </p>
        @if (vex.proposal(); as summary) {
          <app-template-vex-proposal-bar
            [summary]="summary"
            [busy]="vexHost()?.streaming() ?? false"
            [applyHint]="vexApplyHint()"
            (apply)="vexHost()?.applyPendingProposal()"
            (discard)="vexHost()?.discardPendingProposal()"
          />
        }
        <app-template-sample-data-picker
          channel="email"
          [value]="sampleData()"
          (valueChange)="sampleData.set($event)"
        />
        <app-email-preview-pane
          [preview]="preview()"
          [loading]="previewLoading()"
          [error]="previewError()"
          [hasContent]="!!html().trim()"
          [emptyMessage]="galleryOpen() ? 'Elige un punto de partida para ver cómo se verá el correo.' : 'El correo aún no tiene contenido.'"
          (retry)="refreshPreview()"
        />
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
            [hiddenIssueCount]="validation.hiddenIssueCount()"
            [fieldLabels]="fieldLabels"
          />
        }
        @if (sidePanel() === 'vex' && vexOffered() && !hasDesign()) {
          <div class="flex flex-col gap-3 p-4 text-sm text-text-secondary" role="note" data-testid="email-vex-needs-design">
            <p>
              Vex diseña sobre el diseño visual del correo.
              @if (galleryOpen()) {
                Elige un punto de partida y luego pídele los cambios a Vex.
              } @else {
                Esta plantilla se creó con HTML: empieza un diseño visual desde una plantilla base y luego pídele los
                cambios a Vex. El HTML actual se sigue enviando hasta que guardes el diseño nuevo.
              }
            </p>
            @if (!galleryOpen()) {
              <app-button variant="outline" size="sm" (clicked)="galleryOpen.set(true)">Empezar un diseño visual</app-button>
            }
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

    @if (templateId(); as id) {
      <app-template-history-drawer
        [(isOpen)]="historyOpen"
        channel="email"
        [templateRef]="'' + id"
        [templateName]="title()"
        [canManage]="canManage()"
        [dirty]="dirty()"
        (restored)="reloadRestored()"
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
  private readonly registry = inject(TemplateVariableTargetRegistry);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  private readonly paywall = inject(PlanPaywallService);
  private readonly auth = inject(AuthFacade);

  private readonly designer = viewChild(EmailDesignerComponent);

  protected readonly backRoute = BACK_ROUTE;
  protected readonly fieldLabels = FIELD_LABELS;
  protected readonly preheaderMax = EMAIL_PREHEADER_MAX_LENGTH;
  protected readonly subjectPlaceholder = 'Ej.: {{customer.first_name}}, tenemos algo para ti';

  protected readonly canManage = injectCanManageTemplates('email');
  /**
   * Whether this template can be changed at all. Email templates of the store
   * have no system or read-only flag in the API, so it is the manage
   * permission; the designer, the fields and the dirty state all follow it.
   */
  protected readonly canEdit = computed(() => this.canManage());
  /** The gallery bases in the colors and font of the store's appearance settings (D94). */
  protected readonly baseTemplates = computed(() => {
    return buildEmailBaseTemplates({
      color: this.brandColor() ?? undefined,
      fontFamily: this.brandFont() ?? undefined,
    });
  });

  /** Primary color of the store: the gallery bases and the designer blocks take it. */
  protected readonly brandColor = computed(
    () => (this.settingsFacade.branding()?.['primary_color'] as string | undefined) ?? null,
  );

  /** Font of the store: the designer blocks take it, as the gallery bases (QUI-1222 S9). */
  // The typography lives in `settings.fonts`, next to `branding` (not inside it): r2 H1.
  protected readonly brandFont = computed(() => this.settingsFacade.fonts()?.primary || null);

  /**
   * Logo of the store for the canvas (r2 H3). The login hands the store with a
   * signed logo URL; `branding.logo_url` may be a bare S3 key, so it counts only
   * when it is already a URL.
   */
  protected readonly brandLogo = computed(() => {
    const store = this.auth.userStore() as { logo_url?: string | null } | null;
    const candidates = [store?.logo_url, this.settingsFacade.branding()?.['logo_url'] as string | null | undefined];
    return candidates.find((url): url is string => !!url && /^https?:\/\//i.test(url)) ?? null;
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
   * Counts the edits: a save clears `dirty` only when nothing changed
   * after its payload was taken, so what is typed while it runs stays unsaved.
   */
  private edits = 0;
  /** QUI-1222 S10 · Draft of a previous session waiting for «Recuperar» or «Descartar». */
  protected readonly draftOffer = signal<EmailTemplateDraft | null>(null);
  /** Time of the last automatic draft of this session (shown next to the switch). */
  protected readonly draftSavedAt = signal<string | null>(null);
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

  /** «Diseñar con Vex» is offered to whoever can save, with Vex on in the store (S9). */
  protected readonly vexOffered = injectCanDesignWithVex(this.canManage);

  /**
   * Vex works on the visual design (MJML). A template created with HTML, or a
   * new one before its starting point, gets the panel with the way in instead
   * of losing it: rewriting legacy HTML is never done behind the
   * merchant's back.
   */
  protected readonly canUseVex = computed(() => this.vexOffered() && this.hasDesign());

  protected readonly sidePanels = computed<TemplateEditorSidePanel[]>(() => [
    { id: 'variables', label: 'Variables', icon: 'tags' },
    ...(this.vexOffered() ? [{ id: 'vex', label: 'Diseñar con Vex', icon: 'sparkles' }] : []),
  ]);

  /** Saved content the editor opened: its already-legacy variables do not block saving. */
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
    // A proposal on screen is not the template yet: Aplicar or Descartar first.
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
    // Unsaved changes travel with the test and are not stored, so testing
    // never publishes them (r11 H7). Only a new template is saved first: it
    // needs an address and nothing uses it yet.
    const savesFirst = !this.templateId();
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
            ? 'Guarda la plantilla nueva y te envía la prueba.'
            : this.dirty()
              ? 'Te envía lo que ves, sin guardarlo: tus cambios no se publican.'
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
    isDirty: () => this.dirty(),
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
      ? this.vex.applyHint('Al aplicarla se guarda como una versión nueva.')
      : 'Al aplicarla queda en el editor; guarda la plantilla para conservarla.',
  );
  protected readonly vexCopy = computed<VexDesignChatCopy>(() => ({
    ...EMAIL_TEMPLATE_DESIGN_CHAT_COPY,
    ...(this.templateId()
      ? {}
      : {
          notice: 'Al aplicar una propuesta queda en el editor; guarda la plantilla para conservarla.',
          appliedDiscardTitle: undefined,
        }),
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

  /** Each request cancels the one still in flight, so the server never compiles stale designs. */
  private readonly previewRequests = new Subject<EmailPreviewRequest>();
  /** `:id` of the route; null on `email/new`. */
  private routeId: string | null = null;

  constructor() {
    warnOnUnload(this.dirty);
    // QUI-1222 S10: unsaved changes are kept in this browser while the person works.
    effect((onCleanup) => {
      const draft = this.draftSnapshot();
      if (!draft) return;
      const key = this.draftKey();
      if (!key) return;
      const timer = setTimeout(() => {
        if (writeEmailDraft(key, draft)) this.draftSavedAt.set(formatDraftTime(new Date(draft.saved_at)));
      }, EMAIL_DRAFT_DEBOUNCE_MS);
      onCleanup(() => clearTimeout(timer));
    });
    effect((onCleanup) => {
      const request = this.previewRequest();
      if (!request) return;
      const timer = setTimeout(() => this.previewRequests.next(request), EMAIL_PREVIEW_DEBOUNCE_MS);
      onCleanup(() => clearTimeout(timer));
    });
    this.previewRequests
      .pipe(
        switchMap((request) => {
          this.previewLoading.set(true);
          return this.service.preview(request).pipe(
            map((response) => ({ data: response.data, error: null as string | null })),
            catchError((error: unknown) => of({ data: null, error: parseApiError(error).userMessage })),
            finalize(() => this.previewLoading.set(false)),
          );
        }),
        takeUntilDestroyed(),
      )
      .subscribe((result) => {
        if (result.data) {
          this.preview.set(result.data);
          this.previewError.set(null);
        } else {
          this.previewError.set(result.error);
        }
      });
    inject(DestroyRef).onDestroy(() => this.registry.release(this.designerTarget));
    // «Duplicar» opens the copy on the same route: reload on every other id.
    // The id the editor already has (the first save writes it to the URL) is
    // not a navigation to follow: reloading would recreate the designer.
    this.route.paramMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      // `email/new` is the `:id` route with the id `new`.
      const raw = params.get('id');
      const id = raw === 'new' ? null : raw;
      if (id !== null && id === this.routeId) return;
      // Another template on the same route (the copy of «Duplicar»,
      // «Atrás» back to the original) reloads WITHOUT the loading frame: the
      // designer stays in the DOM and takes the new design with `setMjml`.
      const switching = this.templateId() !== null && id !== null;
      this.routeId = id;
      void this.load({ silent: switching, navigation: switching });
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

  /** The first save moves `email/new` to `email/:id` in the same editor (H19). */
  private internalNavigation = false;

  isNavigatingInternally(): boolean {
    return this.internalNavigation;
  }

  /**
   * After «Restaurar» in Historial (also «Volver a la primera versión»): reads the template again
   * WITHOUT the loading frame, which would take the designer out of the DOM, and puts the
   * restored MJML in the canvas.
   */
  protected reloadRestored(): Promise<void> {
    return this.load({ silent: true });
  }

  /**
   * Reads the template of the route. `silent` keeps the editor on screen (no
   * loading frame); `navigation` marks a change of template, whose failure is
   * the error state (not a toast over the previous template).
   */
  async load(options: { silent?: boolean; navigation?: boolean } = {}): Promise<void> {
    const silent = !!options.silent;
    const id = this.routeId === null ? null : Number(this.routeId);
    // A Vex proposal belongs to the document it was made for: a restore
    // or another template drops it (as print does), so Guardar is not left
    // blocked by a proposal the panel no longer offers.
    this.vex.reset();
    if (!silent) this.loading.set(true);
    if (!silent || options.navigation) this.error.set(null);
    if (id === null) {
      this.vexKind.set(emailTemplateDesignKind(null));
      this.savedTexts.set(null);
      if (!this.canManage()) {
        // Same control and message as the WhatsApp editor.
        this.error.set('No tienes permiso para crear plantillas de correo.');
        this.loading.set(false);
        return;
      }
      this.galleryOpen.set(true);
      this.loading.set(false);
      this.offerDraft();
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
      // A designer that is already open (restore, or another template on the
      // same route) takes the new design itself; it is not recreated.
      // One created now reads `initialMjml` when it starts.
      if (mjml) this.designer()?.setMjml(mjml);
      this.editView.set(mjml ? (silent ? this.editView() : 'design') : 'code');
      this.galleryOpen.set(false);
      this.dirty.set(false);
      // A restore from Historial is a decision taken now: it does not bring back an old draft.
      if (!silent || options.navigation) this.offerDraft();
    } catch (error) {
      if (silent && !options.navigation) this.toast.error(parseApiError(error).userMessage);
      else this.error.set(parseApiError(error).userMessage);
    } finally {
      if (!silent) this.loading.set(false);
    }
  }

  /**
   * QUI-1222 S4 · «Editar / Vista previa»: leaving Editar keeps the scroll of
   * the canvas and the selected block; coming back puts both where they were.
   */
  protected onPaneChange(view: TemplateEditorMobileView): void {
    const previous = this.mobileView();
    if (previous === view) return;
    if (previous === 'edit') this.designer()?.captureView();
    this.mobileView.set(view);
    if (view === 'edit' && this.editView() === 'design') {
      afterNextRender(() => this.designer()?.restoreView(), { injector: this.injector });
    }
  }

  /** What the automatic draft keeps; null when there is nothing worth keeping. */
  private readonly draftSnapshot = computed<EmailTemplateDraft | null>(() => {
    if (!this.dirty() || !this.canEdit() || this.loading() || this.error() || this.vex.previewing()) return null;
    // A new template still choosing its starting point has nothing to keep.
    if (this.galleryOpen() && !this.hasDesign()) return null;
    return {
      v: 1,
      name: this.name(),
      subject: this.subject(),
      preheader: this.preheader(),
      mjml: this.hasDesign() ? this.mjml() : null,
      html: this.html(),
      saved_at: new Date().toISOString(),
    };
  });

  private draftKey(): string | null {
    const store = this.auth.userStore() as { id?: number } | null;
    return emailDraftKey(store?.id, this.auth.userId(), this.templateId());
  }

  /** After opening a template: a different draft of a previous session is offered back. */
  private offerDraft(): void {
    this.draftSavedAt.set(null);
    if (!this.canEdit()) {
      this.draftOffer.set(null);
      return;
    }
    const key = this.draftKey();
    const draft = key ? readEmailDraft(key) : null;
    const current = {
      name: this.name(),
      subject: this.subject(),
      preheader: this.preheader(),
      mjml: this.hasDesign() ? this.mjml() : null,
      html: this.html(),
    };
    if (key && draft && this.templateId() !== null && sameEmailDraftContent(draft, current)) {
      clearEmailDraft(key);
      this.draftOffer.set(null);
      return;
    }
    this.draftOffer.set(draft);
  }

  protected draftDate(draft: EmailTemplateDraft): string {
    const date = new Date(draft.saved_at);
    return Number.isNaN(date.getTime())
      ? 'sin fecha'
      : date.toLocaleString('es-CO', panelHour({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
  }

  /** «Recuperar borrador»: the draft goes back to the editor as unsaved changes. */
  protected recoverDraft(): void {
    const draft = this.draftOffer();
    if (!draft || !this.canEdit()) return;
    this.name.set(draft.name);
    this.subject.set(draft.subject);
    this.preheader.set(draft.preheader);
    if (draft.mjml) {
      this.mjml.set(draft.mjml);
      this.html.set(draft.html);
      if (this.hasDesign()) {
        this.designer()?.setMjml(draft.mjml);
      } else {
        this.initialMjml.set(draft.mjml);
        this.hasDesign.set(true);
      }
      this.editView.set('design');
    } else if (!this.hasDesign()) {
      this.html.set(draft.html);
    }
    this.galleryOpen.set(false);
    this.draftOffer.set(null);
    this.markDirty();
  }

  /**
   * «Descartar» drops the offered draft only: if the person kept editing, the
   * key already holds the draft of the work open now, and that one stays (r1 H3).
   */
  protected discardDraft(): void {
    const offered = this.draftOffer();
    const key = this.draftKey();
    this.draftOffer.set(null);
    if (!offered || !key) return;
    const stored = readEmailDraft(key);
    if (stored && stored.saved_at === offered.saved_at) {
      clearEmailDraft(key);
      this.draftSavedAt.set(null);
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
    this.markDirty(true);
  }

  protected onSubject(value: string): void {
    if (!this.canEdit()) return;
    this.subject.set(value);
    this.markDirty();
  }

  protected onPreheader(value: string): void {
    if (!this.canEdit()) return;
    this.preheader.set(value);
    this.markDirty(true);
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
    await saveAppliedVexProposal({
      settled: () => this.validation.settled(),
      canSave: () => this.canSave(),
      blockedReason: () => this.saveBlockedReason(),
      save: () => this.save({ versionSource: 'vex' }),
      warn: (message) => this.toast.warning(message),
    });
  }

  /** An applied change reverted: the previous design goes back to the designer, unsaved. */
  protected onVexDiscard(event: VexDesignDiscardEvent<EmailTemplateDraftDocument>): void {
    this.vex.discard(event);
  }

  /** The designer compiles what Vex sends (`compiled`), so the preview and the save use it. */
  private loadVexDocument(document: EmailTemplateDraftDocument, reason: TemplateVexLoadReason): void {
    // Ctrl+Z keeps reaching what was edited by hand before the proposal.
    this.designer()?.setMjml(document.mjml, { keepHistory: true });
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
    if (request) this.previewRequests.next(request);
  }

  /**
   * `survivesVexDiscard`: the name and the preheader stay as they are when a
   * proposal is discarded (the document of the proposal does not carry them),
   * so an edit made while it is on screen must still read «Sin guardar» after
   * «Descartar». The subject and the design do go back with it.
   */
  private markDirty(survivesVexDiscard = false): void {
    this.edits++;
    this.dirty.set(true);
    if (survivesVexDiscard && this.vex.previewing()) this.dirtyBeforeVex = true;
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
      if (this.edits === revision) {
        this.dirty.set(false);
        const key = this.draftKey();
        if (key) clearEmailDraft(key);
        this.draftSavedAt.set(null);
      }
      this.toast.success('Plantilla guardada.');
      if (!id && response.data) {
        // The draft of «nueva plantilla» belongs to the template just created, even with
        // edits made while saving: those go on as the draft of its id (r2 H2).
        const newKey = this.draftKey();
        if (newKey) clearEmailDraft(newKey);
        // The first save gives the template its address without a navigation: the
        // designer and the Vex conversation stay as they are (D100).
        this.templateId.set(response.data.id);
        this.routeId = String(response.data.id);
        // `email/new` and `email/:id` are one route: the editor is reused, so the
        // designer and the Vex conversation stay while the URL, the title and the
        // breadcrumb move to the saved template (D100).
        // Edits made while saving stay (the page is reused), so the unsaved-changes guard must not ask.
        this.internalNavigation = true;
        void this.router
          .navigateByUrl(templatesUrl('email', response.data.id), { replaceUrl: true })
          .finally(() => (this.internalNavigation = false));
      }
      this.savedTexts.set(this.textsOf(payload.subject, payload.preheader ?? '', payload.body_html));
      return true;
    } catch (error) {
      // A 422 of variables marks them in the editor, as the toast says.
      this.validation.reportServerIssues(error);
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  /**
   * Sends the template to the current user. Unsaved changes go as a draft
   * that is not stored (nothing is published); a new template is saved first.
   */
  private async sendTest(): Promise<void> {
    if (this.testing()) return;
    if (!this.templateId() && !(await this.save())) return;
    const id = this.templateId();
    if (!id) return;
    this.testing.set(true);
    let draft: EmailTemplateTestSendDraft | undefined;
    try {
      if (this.dirty()) {
        // The draft passes the same checks as saving it would.
        await this.validation.settled();
        if (!this.canSave()) {
          const reason = this.saveBlockedReason();
          if (reason) this.toast.warning(reason);
          return;
        }
        draft = { subject: this.subject().trim(), preheader: this.preheader().trim(), body_html: this.html() };
      }
      const customerId = sampleCustomerId(this.sampleData());
      const orderId = sampleOrderId(this.sampleData());
      const response = await firstValueFrom(
        this.service.testSend(
          id,
          {
            ...(customerId ? { customer_id: customerId } : {}),
            ...(orderId ? { order_id: orderId } : {}),
          },
          draft,
        ),
      );
      this.toast.success(`Te enviamos la prueba a ${response.data.sent_to}`);
    } catch (error) {
      if (draft) this.validation.reportServerIssues(error);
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
}

/** `10:32 a. m.` of today's draft. */
function formatDraftTime(date: Date): string {
  return date.toLocaleTimeString('es-CO', panelHour({ hour: '2-digit', minute: '2-digit' }));
}
