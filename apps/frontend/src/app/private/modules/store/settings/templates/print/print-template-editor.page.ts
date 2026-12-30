import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { catchError, firstValueFrom, map, of, switchMap } from 'rxjs';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import type { StickyHeaderActionButton } from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DocumentPrintService } from '../../../../../../shared/services/print/document-print.service';
import { PrintDialogDetectorService } from '../../../../../../shared/services/print/print-dialog-detector.service';
import { printTemplateEditorUrl, templatesUrl } from '../../../../../../shared/constants/templates-module.constant';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { PlanPaywallService } from '../../../../../../core/services/plan-paywall.service';
import {
  type VexDesignApplyEvent,
  type VexDesignDiscardEvent,
  type VexDesignPreviewEvent,
} from '../../../apps/page-builder/vex-design-chat-panel.component';
import type { PrintTemplateDraftDocument } from '../../../apps/services/vex-design-chat.service';
import type {
  CanvasRegion,
  PrintAnnexValidationRule,
  PrintFormatDefinition,
  PrintFormatType,
  PrintTokenDefinition,
} from '../../../../../../core/models/print-formats.model';
import { PrintFormatsFacade } from '../../print-formats/services/print-formats.facade';
import { definitionToRegions } from './lib/canvas-region';
import { applyAnnexAutoFix } from '../../print-formats/services/annex-auto-fix';
import { sortSectionsByOrder, usesKitchenSheet } from '../../print-formats/services/section-field-catalog';
import { PrintSectionsEditorComponent } from '../../print-formats/components/print-sections-editor/print-sections-editor.component';
import { PrintColumnsEditorComponent } from '../../print-formats/components/print-columns-editor/print-columns-editor.component';
import { PrintPropertiesPanelComponent } from '../../print-formats/components/print-properties-panel/print-properties-panel.component';
import { PrintLibraryModalComponent } from '../../print-formats/components/print-library-modal/print-library-modal.component';
import { PrintAnnexModalComponent } from '../../print-formats/components/print-annex-modal/print-annex-modal.component';
import { TemplateEditTabsComponent, type TemplateEditTab } from '../shared/template-edit-tabs.component';
import {
  TemplateEditorLayoutComponent,
  VEX_PROPOSAL_PENDING_REASON,
  type TemplateEditorMobileView,
  type TemplateEditorSidePanel,
  type TemplateEditorStatus,
} from '../shared/template-editor-layout.component';
import { TemplateVariablesPanelComponent } from '../shared/template-variables-panel.component';
import { TemplateVariableTargetRegistry } from '../shared/template-variable-target';
import { injectTemplateVariableValidation } from '../shared/template-variable-validation';
import type { TemplateVariableIssue } from '../shared/template-variables.model';
import { TemplateVariablesService } from '../shared/template-variables.service';
import { TemplateHistoryDrawerComponent } from '../shared/template-history-drawer.component';
import {
  DEMO_SAMPLE_DATA,
  sampleDocumentId,
  TemplateSampleDataPickerComponent,
  type TemplateSampleData,
} from '../shared/template-sample-data-picker.component';
import type { TemplateCardAction } from '../shared/template-card.component';
import { TemplatesApiService } from '../shared/templates-api.service';
import { injectCanDesignWithVex, injectCanManageTemplates } from '../shared/templates-ui';
import { warnOnUnload, type UnsavedChangesAware } from '../shared/unsaved-changes.guard';
import { TemplateVexProposalBarComponent } from '../shared/template-vex-proposal-bar.component';
import { TemplateVexSession, saveAppliedVexProposal } from '../shared/template-vex-session';
import { TemplateVexHostComponent } from '../shared/template-vex-host.component';
import type { TicketLogoSizeChoice } from '../../../../../../core/lib/print-logo-size';
import { ConfirmationModalComponent } from '../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { PrintPaperPreviewComponent } from './print-paper-preview.component';
import { TicketLogoSizeComponent, offersTicketLogoSize } from './ticket-logo-size.component';
import {
  PRINT_TEMPLATE_DESIGN_CHAT_COPY,
  PrintTemplateDesignChatService,
} from './print-template-design-chat.service';

type EditTab = 'blocks' | 'columns' | 'design';

/** What the route asks to open. */
type EditorTarget =
  | { kind: 'format'; formatType: string }
  | { kind: 'template'; id: number }
  | { kind: 'invalid' };

const EDIT_TABS: ReadonlyArray<TemplateEditTab<EditTab>> = [
  { id: 'blocks', label: 'Bloques', icon: 'layout-list' },
  { id: 'columns', label: 'Columnas', icon: 'columns' },
  { id: 'design', label: 'Diseño', icon: 'sliders' },
];

const VARIABLES_PANEL: TemplateEditorSidePanel = { id: 'variables', label: 'Variables', icon: 'tags' };
const VEX_PANEL: TemplateEditorSidePanel = { id: 'vex', label: 'Diseñar con Vex', icon: 'sparkles' };

const BACK_ROUTE = templatesUrl('print');

/** D17: why a format is listed but not edited here (same copy as the list). */
const VEX_REJECTED_MESSAGE =
  'La propuesta quitaba la Leyenda No Fiscal del ticket, que no se puede ocultar. Se descartó: pídele a Vex otro diseño que la conserve.';

const PDF_UNAVAILABLE_TITLE =
  'Este equipo imprime sin diálogo: «Guardar como PDF» no está disponible aquí. Desactiva la impresión sin diálogo del navegador o usa otro equipo.';

const DIRECT_PRINT_NOTE =
  'Este equipo imprime sin diálogo (impresión directa): «Prueba de impresión» sale por la impresora y «Guardar como PDF» no está disponible, porque el navegador no deja elegir PDF como destino. Para guardar un PDF, desactiva «Imprimir sin diálogo» en el navegador o abre este editor en otro equipo.';

const NOT_EDITABLE_HERE_NOTE =
  'Este documento se imprime desde su propio módulo; cambiar esta plantilla no cambia lo que sale impreso.';

/**
 * QUI-1199 (S6, P9) · Editor of a print format of the store
 * (`print/:formatType`) or of a library template (`print/library/:id`).
 *
 * Built on the shared editor frame (sticky header with state, Guardar and
 * «Más», edit and preview side by side, Editar / Vista previa on a phone,
 * Variables panel) and on the print pieces that already existed (blocks,
 * columns and properties). The paper is the backend render
 * (`PrintPaperPreviewComponent`), so «Prueba de impresión» sends that same HTML to the browser dialog (D13)
 * and «Guardar como PDF» sends the very same HTML through the same dialog (D102).
 *
 * «Diseñar con Vex» (S9, P13): the shared chat panel; a proposal shows first
 * on the paper with «Aplicar» / «Descartar», and «Aplicar» saves it as a
 * version whose source is Vex (D14).
 */
@Component({
  selector: 'app-print-template-editor-page',
  standalone: true,
  imports: [
    ButtonComponent,
    ConfirmationModalComponent,
    IconComponent,
    TemplateEditTabsComponent,
    PrintAnnexModalComponent,
    PrintColumnsEditorComponent,
    PrintLibraryModalComponent,
    PrintPaperPreviewComponent,
    PrintPropertiesPanelComponent,
    PrintSectionsEditorComponent,
    TemplateEditorLayoutComponent,
    TemplateHistoryDrawerComponent,
    TemplateSampleDataPickerComponent,
    TemplateVariablesPanelComponent,
    TemplateVexProposalBarComponent,
    TemplateVexHostComponent,
    TicketLogoSizeComponent,
    ToggleComponent,
  ],
  providers: [TemplateVariableTargetRegistry],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-template-editor-layout
      [title]="title()"
      [subtitle]="subtitle()"
      icon="printer"
      [backRoute]="backRoute"
      [status]="status()"
      [dirty]="unsavedChanges()"
      [saving]="facade.isSaving()"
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
      [(mobileView)]="mobileView"
      (save)="save()"
      (actionClicked)="onAction($event)"
      (retry)="open(target())"
    >
      <div templateEditorToolbar class="flex flex-wrap items-center gap-2">
        @if (annex(); as summary) {
          <app-button
            size="sm"
            [variant]="summary.isCompliant ? 'outline-success' : 'outline-warning'"
            data-testid="print-editor-annex"
            ariaLabel="Revisar el cumplimiento del Anexo Técnico DIAN"
            (clicked)="annexOpen.set(true)"
          >
            <app-icon slot="icon" [name]="summary.isCompliant ? 'shield-check' : 'shield-alert'" [size]="14" />
            Anexo Técnico {{ summary.score }} %
          </app-button>
        }
      </div>

      <div templateEditorMain class="flex flex-col gap-3">
        @if (readOnlyReason(); as reason) {
          <div
            class="flex flex-wrap items-start gap-2 rounded-xl border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            role="note"
            data-testid="print-editor-read-only"
          >
            <app-icon name="lock" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" />
            <p class="min-w-0 flex-1">{{ reason }}</p>
            @if (canManage()) {
              <app-button size="sm" variant="outline" (clicked)="duplicate()">
                <app-icon slot="icon" name="copy" [size]="14" />
                Duplicar en la tienda
              </app-button>
            }
          </div>
        }

        @if (offersNewKitchenDesign()) {
          <div
            class="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            role="note"
            data-testid="print-editor-new-kitchen-design"
          >
            <app-icon name="sparkles" [size]="16" class="shrink-0 text-primary" />
            <p class="min-w-0 flex-1">
              Hay una comanda nueva, con la mesa y los platos más grandes. La tuya sigue igual hasta que la cambies.
            </p>
            <app-button
              size="sm"
              variant="outline"
              [disabled]="unsavedChanges() || vex.previewing() || facade.isSaving()"
              (clicked)="useNewKitchenDesign()"
            >
              Usar la nueva comanda
            </app-button>
          </div>
        }

        @if (directPrint()) {
          <div
            class="flex items-start gap-2 rounded-xl border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            role="note"
            data-testid="print-editor-direct-print"
          >
            <app-icon name="info" [size]="16" class="mt-0.5 shrink-0 text-primary" />
            <p class="min-w-0 flex-1">{{ directPrintNote }}</p>
          </div>
        }

        @if (canEdit() && facade.saveBlockers().length > 0) {
          <div
            class="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-text-primary"
            role="status"
            aria-live="polite"
            data-testid="print-editor-blockers"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" />
            <div>
              <p class="font-semibold">Corrige esto para poder guardar:</p>
              <ul class="mt-1 list-disc space-y-0.5 pl-4">
                @for (blocker of facade.saveBlockers(); track blocker) {
                  <li>{{ blocker }}</li>
                }
              </ul>
            </div>
          </div>
        }

        @if (canEdit() && offersLogoSize() && facade.draftDefinition(); as draft) {
          <app-ticket-logo-size
            [definition]="draft"
            [previewLogo]="facade.previewLogo()"
            [canApplyToAll]="isFormat()"
            [busy]="facade.isSaving() || vex.previewing()"
            (definitionChanged)="onDefinitionChanged($event)"
            (applyToAll)="logoSizeToApply.set($event)"
          />
        }

        @if (canEdit() && facade.editorFormatType() === 'kitchen_ticket' && facade.draftDefinition(); as draft) {
          <section
            class="flex items-center gap-3 rounded-2xl border border-border bg-surface p-3 md:p-4"
            data-testid="print-editor-item-values"
          >
            <div class="min-w-0 flex-1">
              <h3 class="text-sm font-semibold text-text-primary">Valor de los productos</h3>
              <p class="mt-1 text-xs text-text-secondary">
                Muestra a la derecha de cada producto lo que cuesta en la orden, con sus adiciones.
              </p>
            </div>
            <app-toggle
              ariaLabel="Valor de los productos"
              [checked]="draft.show_item_values === true"
              [disabled]="facade.isSaving() || vex.previewing()"
              (toggled)="setItemValues(draft, $event)"
            />
          </section>
        }

        <app-template-edit-tabs
          panelClass="p-3 md:p-4"
          testIdPrefix="print-editor-tab-"
          [tabs]="editTabs()"
          [active]="activeEditTab()"
          (selected)="editTab.set($event)"
        >
          @if (facade.draftDefinition(); as draft) {
            @switch (activeEditTab()) {
              @case ('blocks') {
                <app-print-sections-editor [readOnly]="!canEdit()" (propertiesRequested)="onBlockSelected()" />
              }
              @case ('columns') {
                <app-print-columns-editor [readOnly]="!canEdit()" />
              }
              @case ('design') {
                <app-print-properties-panel
                  [definition]="draft"
                  [formatType]="facade.editorFormatType()"
                  [galleryAllowed]="facade.galleryImagesAllowed()"
                  [availableTokens]="availableTokens()"
                  [selectedRegion]="selectedRegion()"
                  [readOnly]="!canEdit()"
                  [sectionRemoval]="isFormat() ? 'hide' : 'delete'"
                  (definitionChanged)="onDefinitionChanged($event)"
                  (unselectRequested)="facade.selectElement(null)"
                />
              }
            }
          }
        </app-template-edit-tabs>
      </div>

      <div templateEditorPreview>
        @if (vex.proposal(); as summary) {
          <app-template-vex-proposal-bar
            [summary]="summary"
            [busy]="vexHost()?.streaming() ?? false"
            [applyHint]="vex.applyHint('Al aplicarla se guarda como una versión nueva.')"
            (apply)="vexHost()?.applyPendingProposal()"
            (discard)="vexHost()?.discardPendingProposal()"
          />
        }
        @if (facade.previewProfileTemplate(); as profile) {
          <div
            class="mb-2 flex items-start gap-2 rounded-xl border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            role="note"
            data-testid="print-editor-profile-template"
          >
            <app-icon name="info" [size]="16" class="mt-0.5 shrink-0 text-primary" />
            <p class="min-w-0 flex-1">
              Esta factura se reimprime con la plantilla de su perfil{{ profile.name ? ': ' + profile.name : '' }}. La
              vista previa muestra esa plantilla.
            </p>
          </div>
        }
        @if (facade.previewSampleFallback()) {
          <div
            class="mb-2 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-text-primary"
            role="status"
            data-testid="print-editor-sample-fallback"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" />
            <p class="min-w-0 flex-1">
              No se pudo cargar el documento elegido. La vista previa muestra datos de ejemplo; elige otro documento
              para verla con datos reales.
            </p>
          </div>
        }
        @if (printBlockedNote(); as note) {
          <div
            class="mb-2 flex items-start gap-2 rounded-xl border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            role="status"
            data-testid="print-editor-print-blocked"
          >
            <app-icon name="info" [size]="16" class="mt-0.5 shrink-0 text-text-secondary" />
            <p class="min-w-0 flex-1">«Prueba de impresión» y «Guardar como PDF» están desactivados. {{ note }}</p>
          </div>
        }
        <div class="mb-2">
          <app-template-sample-data-picker
            channel="print"
            [formatType]="facade.editorFormatType()"
            [value]="sampleData()"
            (valueChange)="onSampleData($event)"
          />
        </div>
        <app-print-paper-preview (blockSelected)="onBlockSelected()" />
      </div>

      <div templateEditorSide class="h-full">
        @if (sidePanel() === 'variables' && facade.editorFormatType(); as formatType) {
          <app-template-variables-panel
            channel="print"
            [formatType]="formatType"
            [issues]="validation.issues()"
            [hiddenIssueCount]="validation.hiddenIssueCount()"
            [issuesSelectable]="true"
            [fieldLabels]="fieldLabels()"
            [noTargetHint]="printNoTargetHint"
            (issueSelected)="onIssueSelected($event)"
          />
        }
        @if (vexRejection(); as rejection) {
          <div
            class="mb-2 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-text-primary"
            role="status"
            aria-live="polite"
            data-testid="print-editor-vex-rejected"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" />
            <p class="min-w-0 flex-1">{{ rejection }}</p>
          </div>
        }
        <app-template-vex-host
          [session]="vex"
          [kind]="vexKind()"
          [threadKey]="vexThread()"
          [open]="sidePanel() === 'vex'"
          [transport]="vexChat"
          [copy]="vexCopy"
          (close)="sidePanel.set(null)"
          (previewDraft)="onVexPreview($event)"
          (applyDraft)="onVexApply($event)"
          (discardDraft)="onVexDiscard($event)"
        />
      </div>
    </app-template-editor-layout>

    @if (historyRef() ?? reloadingHistoryRef(); as ref) {
      <app-template-history-drawer
        [(isOpen)]="historyOpen"
        channel="print"
        [templateRef]="ref"
        [templateName]="title()"
        [canManage]="canEdit()"
        [dirty]="facade.isDirty()"
        (restored)="onRestored()"
      />
    }

    @if (isFormat()) {
      <app-print-library-modal [(isOpen)]="libraryOpen" (applied)="onLibraryApplied()" />
    }

    <app-confirmation-modal
      [isOpen]="!!logoSizeToApply()"
      (isOpenChange)="onApplyLogoOpenChange($event)"
      title="Aplicar a todos mis tickets"
      [message]="applyLogoMessage()"
      confirmText="Aplicar a todos"
      (confirm)="confirmApplyLogo()"
    />

    <app-print-annex-modal
      [(isOpen)]="annexOpen"
      [summary]="annex()"
      (autoFixRequested)="onAutoFix($event)"
    />
  `,
})
export class PrintTemplateEditorPage implements UnsavedChangesAware {
  protected readonly facade = inject(PrintFormatsFacade);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly api = inject(TemplatesApiService);
  private readonly variables = inject(TemplateVariablesService);
  private readonly printService = inject(DocumentPrintService);
  private readonly toast = inject(ToastService);
  private readonly printDialogDetector = inject(PrintDialogDetectorService);
  private readonly paywall = inject(PlanPaywallService);
  protected readonly vexChat = inject(PrintTemplateDesignChatService);
  protected readonly vexCopy = PRINT_TEMPLATE_DESIGN_CHAT_COPY;

  protected readonly backRoute = BACK_ROUTE;
  /** QUI-1443: the new kitchen ticket has no table, so «Columnas» would change nothing. */
  protected readonly editTabs = computed(() =>
    usesKitchenSheet(this.facade.draftDefinition()) ? EDIT_TABS.filter((tab) => tab.id !== 'columns') : EDIT_TABS,
  );
  /**
   * Structured blocks have no text to click: a variable only goes in
   * a «Texto personalizado» block or in the «Plantilla personalizada».
   */
  protected readonly printNoTargetHint =
    'Las variables van en un bloque «Texto personalizado» o en la «Plantilla personalizada»: ábrelo, haz clic en su texto y vuelve a elegir la variable.';

  protected readonly canManage = injectCanManageTemplates('print');

  protected readonly editTab = signal<EditTab>('blocks');
  /** The chosen tab, or «Bloques» when this template does not have it. */
  protected readonly activeEditTab = computed<EditTab>(() =>
    this.editTabs().some((tab) => tab.id === this.editTab()) ? this.editTab() : 'blocks',
  );
  protected readonly sidePanel = signal<string | null>(null);
  protected readonly mobileView = signal<TemplateEditorMobileView>('edit');
  protected readonly historyOpen = signal(false);
  protected readonly libraryOpen = signal(false);
  protected readonly annexOpen = signal(false);
  private readonly duplicating = signal(false);

  private readonly history = viewChild(TemplateHistoryDrawerComponent);
  protected readonly vexHost = viewChild(TemplateVexHostComponent);

  /** The paper shows a pending Vex proposal before the person decides (D14). */
  protected readonly vex = new TemplateVexSession<PrintTemplateDraftDocument>({
    read: () => {
      const definition = this.facade.draftDefinition();
      return definition ? { definition } : null;
    },
    load: (document, reason) => {
      const applied = this.facade.updateDraftDefinition(() => sortSectionsByOrder(document.definition));
      if (applied) {
        // Putting the previous design back (`restore`) must not hide why the proposal was dropped.
        if (reason === 'preview' || reason === 'apply') this.vexRejection.set('');
        return;
      }
      // QUI-1199: the draft refused the proposal (it hides the POS
      // legend). It is not a proposal anymore: Aplicar would save a version
      // identical to the previous one.
      if (reason === 'preview' || reason === 'apply') {
        this.vexRejected = true;
        this.vexRejection.set(VEX_REJECTED_MESSAGE);
        if (reason === 'preview') this.vex.preview(null);
      }
    },
    isDirty: () => this.unsavedChanges(),
  });
  private vexRejected = false;
  /** Why the last Vex proposal was dropped, shown in the Vex panel; '' while there is none. */
  protected readonly vexRejection = signal('');

  protected readonly target = toSignal(
    this.route.paramMap.pipe(map((params): EditorTarget => editorTarget(params.get('formatType'), params.get('id')))),
    { initialValue: { kind: 'invalid' } as EditorTarget },
  );

  protected readonly isFormat = computed(() => this.target().kind === 'format');

  /** Facade ref of the history (`<format_type>` or `lib:<id>`), once the editor opened. */
  protected readonly historyRef = computed(() => {
    const template = this.facade.editingTemplate();
    if (template) return `lib:${template.id}`;
    return this.facade.selectedFormatDetail()?.format_type ?? null;
  });

  /** Keeps the history drawer mounted while a restored version is reloaded (it would close and reopen). */
  protected readonly reloadingHistoryRef = signal<string | null>(null);

  protected readonly loading = computed(
    () => this.target().kind !== 'invalid' && !this.facade.draftDefinition() && !this.facade.editorError(),
  );

  protected readonly error = computed(() =>
    this.target().kind === 'invalid'
      ? 'La dirección no corresponde a ninguna plantilla de impresión.'
      : this.facade.editorError(),
  );

  protected readonly title = computed(
    () => this.facade.editingTemplate()?.name ?? this.facade.selectedFormatDetail()?.name ?? 'Plantilla de impresión',
  );

  protected readonly subtitle = computed(() => {
    const template = this.facade.editingTemplate();
    if (template) {
      if (template.is_system) return 'Plantilla de Vendix';
      return template.store_id !== null ? 'Plantilla de la tienda' : 'Plantilla de la organización';
    }
    const detail = this.facade.selectedFormatDetail();
    if (!detail) return '';
    return detail.is_customized ? 'Formato personalizado' : 'Formato de fábrica';
  });

  protected readonly status = computed<TemplateEditorStatus | null>(() => {
    if (this.facade.editingTemplate()) return null;
    const detail = this.facade.selectedFormatDetail();
    if (!detail) return null;
    return detail.is_active || detail.always_active
      ? { text: 'Activo', color: 'green' }
      : { text: 'Inactivo', color: 'gray' };
  });

  /** The person may save here: permission, and a template the store may edit (D44). */
  protected readonly canEdit = computed(() => {
    if (!this.canManage()) return false;
    const template = this.facade.editingTemplate();
    if (template) return template.editable;
    // A format printed from its own module is not edited here, not even by URL (D17);
    // and nothing is editable until it opened.
    return !!this.facade.selectedFormatDetail() && !this.notEditableHere();
  });

  /** D17: the format is listed but printed from its own module (the list tells it by `availability`). */
  protected readonly notEditableHere = computed(() => {
    const type = this.facade.selectedFormatDetail()?.format_type;
    if (!type) return false;
    return this.facade.formats().find((format) => format.format_type === type)?.availability === 'not_editable_here';
  });

  protected readonly readOnlyReason = computed(() => {
    if (this.loading() || this.error()) return '';
    if (!this.canManage()) return 'Puedes ver esta plantilla, pero no tienes permiso para cambiarla.';
    if (this.notEditableHere()) return NOT_EDITABLE_HERE_NOTE;
    const template = this.facade.editingTemplate();
    if (template && !template.editable) {
      return template.is_system
        ? 'Las plantillas de Vendix no se editan. Duplícala para tener una copia propia que sí puedes cambiar.'
        : 'Esta plantilla es de la organización y solo puede cambiarla quien la creó. Duplícala para editarla en tu tienda.';
    }
    return '';
  });

  /** QUI-1443: the store customized its kitchen ticket before the new design existed. */
  protected readonly offersNewKitchenDesign = computed(
    () => this.canEdit() && this.facade.selectedFormatDetail()?.new_design_available === true,
  );

  protected readonly validation = injectTemplateVariableValidation(() => {
    const formatType = this.facade.editorFormatType();
    const draft = this.facade.draftDefinition();
    if (!formatType || !draft) return null;
    // What the editor opened (or last saved) is the baseline: a variable
    // already in it only warns, so only what the person adds blocks the save.
    const baseline = this.facade.baselineDefinition();
    return {
      channel: 'print',
      formatType,
      definition: draft as unknown as Record<string, unknown>,
      ...(baseline ? { baseline: { definition: baseline as unknown as Record<string, unknown> } } : {}),
    };
  });

  protected readonly canSave = computed(
    () =>
      this.canEdit() &&
      !this.vex.previewing() &&
      this.facade.saveBlockers().length === 0 &&
      !this.validation.blocksSave(),
  );

  protected readonly saveBlockedReason = computed(() => {
    if (!this.canManage()) return 'No tienes permiso para cambiar plantillas.';
    if (!this.canEdit()) return 'Esta plantilla es de solo lectura: duplícala para editarla.';
    // A proposal on screen is not the template yet: Aplicar or Descartar first.
    if (this.vex.previewing()) return VEX_PROPOSAL_PENDING_REASON;
    const blockers = this.facade.saveBlockers();
    if (blockers.length) return blockers[0];
    return this.validation.saveBlockedReason();
  });

  /**
   * Why the print actions are off, or '' when the paper shows the current
   * draft: a print would otherwise send the previous render.
   */
  protected readonly printBlockedReason = computed(() => {
    if (!this.facade.previewHtml()) return 'Espera a que cargue la vista previa.';
    if (this.facade.isPreviewScheduled() || this.facade.isPreviewLoading()) {
      return 'Espera a que la vista previa se actualice con tus cambios.';
    }
    if (this.facade.previewConfigError()) {
      return 'La vista previa no se pudo actualizar: corrige el papel o la plantilla para imprimir lo que ves.';
    }
    // Any other failure (server, network): the paper is not the draft.
    if (this.facade.previewError()) {
      return 'La vista previa no se pudo generar: usa «Reintentar» en el papel para imprimir lo que ves.';
    }
    if (this.facade.previewMode() === 'tokenized') {
      return 'Cambia la vista previa a datos de ejemplo o a un documento real: con variables se imprimirían las etiquetas.';
    }
    return '';
  });

  /**
   * The lasting reasons the print actions are off, shown as text: a
   * `title` is never seen on a touch screen. The brief "wait for the preview"
   * states stay in the tooltip so the note does not flash while typing.
   */
  protected readonly printBlockedNote = computed(() => {
    if (!this.facade.previewHtml() || this.facade.isPreviewScheduled() || this.facade.isPreviewLoading()) return '';
    return this.printBlockedReason();
  });

  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    const reason = this.printBlockedReason();
    const blocked = reason !== '';
    // In direct print the browser has no destination to pick: the PDF would go to the printer.
    const pdfOff = blocked || this.directPrint();
    return [
      {
        id: 'print-test',
        label: 'Prueba de impresión',
        variant: 'outline',
        icon: 'printer',
        disabled: blocked,
        title: blocked ? reason : 'Imprime lo mismo que ves en la vista previa.',
      },
      {
        id: 'pdf',
        label: 'Guardar como PDF',
        variant: 'outline',
        icon: 'file-down',
        disabled: pdfOff,
        title: blocked
          ? reason
          : this.directPrint()
            ? PDF_UNAVAILABLE_TITLE
            : 'Abre el diálogo de impresión: elige «Guardar como PDF» como destino.',
      },
    ];
  });

  /** This device prints without the browser dialog (kiosk printing), as the last print showed. */
  protected readonly directPrint = computed(() => this.printDialogDetector.mode() === 'direct');
  protected readonly directPrintNote = DIRECT_PRINT_NOTE;

  protected readonly menuActions = computed<TemplateCardAction[]>(() => {
    // Without a template there is nothing to restore, copy or swap.
    if (this.error()) return [{ id: 'back', label: 'Volver a plantillas', icon: 'arrow-left' }];
    const actions: TemplateCardAction[] = [{ id: 'history', label: 'Historial', icon: 'history' }];
    // The same words as the confirmation. A format goes back to Vendix's standard; a
    // template of the library has no factory, so it goes back to the first version it saved.
    if (this.canEdit()) {
      actions.push({
        id: 'factory',
        label: this.isFormat() ? 'Restaurar de fábrica' : 'Volver a la primera versión',
        icon: 'factory',
        danger: true,
      });
    }
    if (this.canManage()) {
      actions.push(
        this.isFormat()
          ? { id: 'duplicate', label: 'Guardar como plantilla', icon: 'copy' }
          : { id: 'duplicate', label: 'Duplicar en la tienda', icon: 'copy' },
      );
    }
    // Swapping the template rewrites the format, so it needs edit rights here.
    if (this.canEdit() && this.isFormat()) actions.push({ id: 'library', label: 'Usar otra plantilla', icon: 'book-open' });
    return actions;
  });

  protected readonly annex = computed(() => this.facade.annexValidation());

  /** Vex designs only for whoever can save this template, with Vex on in the store (S9). */
  protected readonly canUseVex = injectCanDesignWithVex(this.canEdit);

  protected readonly sidePanels = computed<TemplateEditorSidePanel[]>(() =>
    this.canUseVex() ? [VARIABLES_PANEL, VEX_PANEL] : [VARIABLES_PANEL],
  );

  /** Thread scope of the chat: the format type (a library template uses its format, D78). */
  protected readonly vexKind = computed(() => this.facade.editorFormatType());
  /**
   * Conversation of the template on screen: two library templates of one format
   * share the API kind but never a conversation.
   */
  protected readonly vexThread = computed(() => {
    const target = this.target();
    if (target.kind === 'template') return `template:${target.id}`;
    return target.kind === 'format' ? `format:${target.formatType}` : null;
  });

  private readonly regions = computed<CanvasRegion[]>(() => {
    const draft = this.facade.draftDefinition();
    return draft ? definitionToRegions(draft, this.facade.editorFormatType()) : [];
  });

  protected readonly selectedRegion = computed<CanvasRegion | null>(() => {
    const id = this.facade.selectedRegionId();
    return id ? (this.regions().find((region) => region.id === id) ?? null) : null;
  });

  /**
   * Variables the custom-template autocomplete offers: the ones the format
   * declares (`available_tokens`) or, for a library template, the same
   * provider variables through the shared catalog (S7, one source).
   */
  private readonly libraryFormatType = computed(() =>
    this.facade.editingTemplate() ? this.facade.editorFormatType() : null,
  );

  private readonly catalogTokens = toSignal(
    toObservable(this.libraryFormatType).pipe(
      switchMap((formatType) =>
        formatType
          ? this.variables.catalog({ channel: 'print', formatType }).pipe(
              map((catalog) =>
                catalog.groups
                  .flatMap((group) => group.variables)
                  .filter((variable) => !variable.collection && variable.kind !== 'list')
                  .map<PrintTokenDefinition>((variable) => ({
                    token: variable.key,
                    path: variable.key,
                    description: variable.description,
                    example: variable.sample,
                  })),
              ),
              catchError(() => of([] as PrintTokenDefinition[])),
            )
          : of([] as PrintTokenDefinition[]),
      ),
    ),
    { initialValue: [] as PrintTokenDefinition[] },
  );

  protected readonly availableTokens = computed<PrintTokenDefinition[]>(
    () => this.facade.selectedFormatDetail()?.available_tokens ?? this.catalogTokens(),
  );

  /** Spanish name of each validated text, for the list of invalid variables. */
  protected readonly fieldLabels = computed<Record<string, string>>(() => {
    const labels: Record<string, string> = { custom_template: 'Plantilla personalizada' };
    (this.facade.draftDefinition()?.sections ?? []).forEach((section, index) => {
      labels[`sections[${index}].custom_content`] = `Bloque «${section.title || section.type}»`;
    });
    return labels;
  });

  protected readonly sampleData = computed<TemplateSampleData>(() => {
    const id = this.facade.previewDocumentId();
    return id === null ? DEMO_SAMPLE_DATA : { kind: 'document', id };
  });

  constructor() {
    effect(() => {
      const target = this.target();
      untracked(() => void this.open(target));
    });
    warnOnUnload(this.unsavedChanges);
    inject(DestroyRef).onDestroy(() => this.facade.clearSelection());
  }

  /**
   * Only a person who can save has something to lose: a read-only ticket the
   * editor repaired on open is not «sin guardar».
   */
  protected readonly unsavedChanges = computed(() => this.canEdit() && this.facade.isDirty());

  hasUnsavedChanges(): boolean {
    return this.unsavedChanges();
  }

  protected readonly offersLogoSize = computed(() =>
    offersTicketLogoSize(this.facade.editorFormatType(), this.facade.draftDefinition()),
  );

  /** QUI-1442: the logo size waiting for the person to confirm it for every ticket. */
  protected readonly logoSizeToApply = signal<TicketLogoSizeChoice | null>(null);

  protected readonly applyLogoMessage = computed(() => {
    const message =
      'Todos los tickets que se editan en Plantillas imprimirán el logo a este tamaño, también los que tenían otro. El resto de su diseño no cambia y puedes volver atrás desde el historial de cada uno. No cambian los de texto libre, la comanda ni los comprobantes de plan separé y de reserva.';
    return this.unsavedChanges() ? `${message} También se guardan los cambios de esta plantilla.` : message;
  });

  protected onApplyLogoOpenChange(open: boolean): void {
    if (!open) this.logoSizeToApply.set(null);
  }

  protected async confirmApplyLogo(): Promise<void> {
    const choice = this.logoSizeToApply();
    this.logoSizeToApply.set(null);
    if (!choice || !this.canEdit()) return;
    // The editor reopens what is saved: keep what the person changed here first.
    if (this.unsavedChanges()) {
      await this.save();
      if (this.unsavedChanges()) return;
    }
    const target = this.target();
    if ((await this.facade.applyTicketLogoSize(choice)) && target === this.target()) await this.open(target);
  }

  /** «Usar otra plantilla» replaced the draft: a Vex proposal made on the old one is stale. */
  protected onLibraryApplied(): void {
    this.vex.reset();
    this.vexRejection.set('');
  }

  protected async useNewKitchenDesign(): Promise<void> {
    // Unsaved changes would be lost without a warning: save or discard them first.
    if (this.unsavedChanges() || this.vex.previewing()) return;
    if (await this.facade.useNewKitchenDesign()) this.onLibraryApplied();
  }

  protected async open(target: EditorTarget): Promise<void> {
    this.facade.clearSelection();
    // A proposal of the previous template must not stay over this one.
    this.vex.reset();
    this.vexRejection.set('');
    // «Reintentar» cannot fix an address that points to nothing: go back to the list.
    if (target.kind === 'invalid') {
      this.toast.error('La dirección no corresponde a ninguna plantilla de impresión.');
      await this.router.navigateByUrl(BACK_ROUTE, { replaceUrl: true });
      return;
    }
    // An unknown format reaches the backend, whose 404 the editor shows.
    if (target.kind === 'format') {
      // The list tells which formats are not edited here (D17): the facade loads it with the detail.
      await this.facade.selectFormat(target.formatType as PrintFormatType);
    }
    else if (target.kind === 'template') await this.facade.openLibraryTemplate(target.id);
  }

  protected async save(): Promise<void> {
    if (!this.canEdit()) return;
    // A pending variable check does not disable Guardar (it would flicker on
    // every keystroke): wait for its answer and decide with it.
    await this.validation.settled();
    if (!this.canSave()) {
      const reason = this.saveBlockedReason();
      if (reason) this.toast.warning(reason);
      return;
    }
    // A 422 of variables marks them in the editor, as its toast says.
    if (!(await this.facade.saveCurrentFormat())) this.validation.reportServerIssues(this.facade.lastSaveError());
  }

  protected onAction(id: string): void {
    switch (id) {
      case 'print-test':
        void this.printTest();
        return;
      case 'pdf':
        void this.saveAsPdf();
        return;
      case 'back':
        void this.router.navigateByUrl(BACK_ROUTE);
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
      case 'library': {
        const formatType = this.facade.editorFormatType();
        if (formatType) void this.facade.loadLibraryTemplates(formatType);
        this.libraryOpen.set(true);
        return;
      }
    }
  }

  /** Opening «Diseñar con Vex» checks the plan switch first (paywall when it is off). */
  protected onSidePanel(id: string | null): void {
    if (id === 'vex') {
      if (!this.paywall.requireFeature('vex_editor')) return;
      this.vex.mount();
    }
    this.sidePanel.set(id);
  }

  protected onVexPreview(event: VexDesignPreviewEvent<PrintTemplateDraftDocument> | null): void {
    this.vexRejected = false;
    if (event) this.vexRejection.set('');
    this.vex.preview(event);
  }

  /** «Aplicar»: the paper keeps the proposal and it is saved as a Vex version (D14). */
  protected async onVexApply(event: VexDesignApplyEvent<PrintTemplateDraftDocument>): Promise<void> {
    this.vexRejected = false;
    this.vex.apply(event);
    if (!this.canEdit()) return;
    // The draft refused the proposal: there is nothing new to save.
    if (this.vexRejected) return;
    await saveAppliedVexProposal({
      settled: () => this.validation.settled(),
      canSave: () => this.canSave(),
      blockedReason: () => this.saveBlockedReason(),
      save: () => this.facade.saveCurrentFormat({ versionSource: 'vex' }),
      warn: (message) => this.toast.warning(message),
    });
  }

  /** An applied change reverted: the previous design goes back to the editor, unsaved. */
  protected onVexDiscard(event: VexDesignDiscardEvent<PrintTemplateDraftDocument>): void {
    this.vex.discard(event);
  }

  protected onSampleData(value: TemplateSampleData): void {
    void this.facade.pickPreviewDocument(sampleDocumentId(value));
  }

  protected onDefinitionChanged(definition: PrintFormatDefinition): void {
    // A read-only template never becomes dirty.
    if (!this.canEdit()) return;
    this.facade.updateDraftDefinition(() => definition);
  }

  /** QUI-1506: `false` is stored too, so it also turns off the one of an assigned template. */
  protected setItemValues(draft: PrintFormatDefinition, show_item_values: boolean): void {
    this.onDefinitionChanged({ ...draft, show_item_values });
  }

  /** A click on the paper opens that block's properties (on a phone, the edit tab). */
  protected onBlockSelected(): void {
    this.editTab.set('design');
    this.mobileView.set('edit');
  }

  protected onIssueSelected(issue: TemplateVariableIssue): void {
    const index = /^sections\[(\d+)\]\.custom_content$/.exec(issue.field)?.[1];
    const section = index === undefined ? null : this.facade.draftDefinition()?.sections[Number(index)];
    this.facade.selectElement(section ? { sectionId: section.id } : null);
    this.onBlockSelected();
    this.sidePanel.set(null);
  }

  /** A version or the factory design was put back: reopen what is saved now. */
  protected onRestored(): void {
    this.reloadingHistoryRef.set(this.historyRef());
    void this.open(this.target()).finally(() => this.reloadingHistoryRef.set(null));
  }

  protected onAutoFix(rule: PrintAnnexValidationRule): void {
    if (!this.canEdit()) return;
    const draft = this.facade.draftDefinition();
    const formatType = this.facade.editorFormatType();
    if (!draft || !formatType) return;
    const fixed = applyAnnexAutoFix(draft, formatType, rule);
    if (fixed) this.facade.updateDraftDefinition(() => fixed);
  }

  /**
   * Copies what is SAVED (the backend duplicates, D5) as a template of the
   * store and opens it; unsaved changes stay behind (the leave guard asks).
   */
  protected async duplicate(): Promise<void> {
    const ref = this.historyRef();
    if (!ref || this.duplicating()) return;
    this.duplicating.set(true);
    try {
      const copy = await firstValueFrom(this.api.duplicate('print', ref));
      this.toast.success('Plantilla guardada en la tienda.');
      await this.router.navigateByUrl(printTemplateEditorUrl(`lib:${copy.id}`));
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.duplicating.set(false);
    }
  }

  /** Same HTML as the paper (without its click bridge), to the browser dialog (D13). */
  private async printTest(): Promise<void> {
    if (this.printBlockedReason()) return;
    const html = this.facade.printableHtml();
    if (!html) return;
    try {
      // `detectDialog: false`: a print from the editor says nothing about how this
      // device prints, so it must not feed the dialog reading the POS decides with.
      await this.printService.printGatewayHtml(html, this.facade.draftDefinition()?.paper.copies ?? 1, {
        detectDialog: false,
        sandbox: true,
      });
    } catch (error) {
      // The print frame could not be prepared: say so instead of doing nothing.
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  /**
   * QUI-1199 (D102): the PDF is what gets printed. The same HTML goes
   * through the same dialog as «Prueba de impresión», with `@page` at the paper
   * size; the person picks «Guardar como PDF» as the destination.
   */
  protected async saveAsPdf(): Promise<void> {
    if (this.printBlockedReason() || this.directPrint()) return;
    this.toast.info('En el diálogo de impresión elige «Guardar como PDF» como destino.', undefined, 4000);
    await this.printTest();
  }
}

function editorTarget(formatType: string | null, id: string | null): EditorTarget {
  if (formatType) return { kind: 'format', formatType };
  const numeric = Number(id);
  return id && Number.isInteger(numeric) && numeric > 0 ? { kind: 'template', id: numeric } : { kind: 'invalid' };
}
