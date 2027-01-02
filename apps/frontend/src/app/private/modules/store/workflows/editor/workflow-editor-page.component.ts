import { Component, DestroyRef, OnInit, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  ScrollableTabsComponent,
  ToastService,
} from '../../../../../shared/components/index';
import { ScrollableTab } from '../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { PublishIssuesModalComponent } from '../components/publish-issues-modal.component';
import { WorkflowAiPlanService } from '../services/workflow-ai-plan.service';
import { WorkflowsApiService } from '../services/workflows-api.service';
import { toWorkflowError } from '../utils/workflow-errors.util';
import { downloadTextFile } from '../utils/workflow-labels.util';
import { EditorToolbarComponent } from './components/editor-toolbar.component';
import { HistoryModalComponent } from './components/history-modal.component';
import { JsonPanelComponent } from './components/json-panel.component';
import { RouteMapComponent } from './components/route-map.component';
import { SimulatorPanelComponent } from './components/simulator-panel.component';
import { StageListComponent } from './components/stage-list.component';
import { ApprovalGatePanelComponent } from './components/approval-gate-panel.component';
import { StagePropertiesComponent } from './components/stage-properties.component';
import { TriggerPropertiesComponent } from './components/trigger-properties.component';
import { TransitionMatrixComponent } from './components/transition-matrix.component';
import { WorkflowCanvasComponent } from './components/canvas/workflow-canvas.component';
import { WorkflowNodeLibraryService } from './components/library/workflow-node-library.service';
import { ValidationPanelComponent } from './components/validation-panel.component';
import { VexFlowChatPanelComponent } from './components/vex-flow-chat-panel.component';
import { WorkflowAccessPanelComponent } from '../components/workflow-access-panel/workflow-access-panel.component';
import { WorkflowConnectionsComponent } from '../inbound/workflow-connections.component';
import { WorkflowEditorLookups } from './workflow-editor-lookups.service';
import { WorkflowEditorStore } from './workflow-editor.store';
import { EDITOR_PANEL_STYLES, isWideScreen, propertiesPanelClassFor, readPanelPref, writePanelPref } from './editor-panels';
import type { WorkflowDefinitionV1 } from '../../../../../shared/workflows/contract/workflow-contract';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { PanelHistoryService } from '../../../../../shared/services/panel-history.service';

type CenterView = 'canvas' | 'map' | 'matrix';

/** `/admin/workflows/:id/edit`: stages · route map · stage properties. */
@Component({
  selector: 'app-workflow-editor-page',
  standalone: true,
  // QUI-1225 (H8): the node library lives with the editor, so it sees the
  // extensions registered in the providers of this (lazy) route, not only root ones.
  providers: [WorkflowEditorStore, WorkflowEditorLookups, WorkflowNodeLibraryService],
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    ScrollableTabsComponent,
    EditorToolbarComponent,
    HistoryModalComponent,
    WorkflowAccessPanelComponent,
    JsonPanelComponent,
    PublishIssuesModalComponent,
    RouteMapComponent,
    SimulatorPanelComponent,
    StageListComponent,
    StagePropertiesComponent,
    TriggerPropertiesComponent,
    TransitionMatrixComponent,
    WorkflowCanvasComponent,
    ApprovalGatePanelComponent,
    ValidationPanelComponent,
    WorkflowConnectionsComponent,
    VexFlowChatPanelComponent,
  ],
  styles: EDITOR_PANEL_STYLES,
  template: `
    <div class="flex w-full flex-col gap-3 overflow-x-hidden p-2 md:p-4">
      <header class="flex items-center gap-3">
        <button type="button" (click)="panelHistory.back('/admin/workflows')" class="flex h-10 items-center gap-1 rounded-xl border border-border bg-surface px-3 text-xs font-semibold text-text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20">
          <app-icon name="arrow-up" [size]="14" class="-rotate-90" />
          Volver
        </button>
        <div class="min-w-0 flex-1">
          <h1 class="truncate text-lg font-bold text-text-primary">{{ store.draft()?.name ?? store.row()?.name ?? 'Editor de flujo' }}</h1>
          <p class="truncate text-xs text-text-secondary">Diseña etapas, responsables y reglas. Los cambios se guardan solos.</p>
        </div>
        @if (store.draft()) {
          <!-- QUI-1094: «Diseñar con Vex». Needs the AI nodes switch and «Vex en los editores de diseño»: without either, lock + its paywall. -->
          <app-button
            [variant]="vexOpen() ? 'outline' : 'ai'"
            size="sm"
            [attr.aria-pressed]="vexOpen()"
            [title]="aiPlan.vexDesignHint()"
            data-testid="vex-design-toggle"
            (clicked)="toggleVex()"
          >
            <app-icon [name]="aiPlan.vexDesignEnabled() ? 'sparkles' : 'lock'" [size]="14" slot="icon" />
            {{ vexOpen() ? 'Volver al editor' : 'Diseñar con Vex' }}
          </app-button>
        }
      </header>

      @if (store.loadError(); as message) {
        <app-alert-banner variant="danger" icon="alert-circle" [attr.data-testid]="'load-error'">{{ message }}</app-alert-banner>
      } @else if (store.loading()) {
        <p class="text-sm text-text-secondary" role="status">Cargando el flujo…</p>
      } @else if (store.draft()) {
        <app-editor-toolbar
          (validate)="validate()"
          (simulate)="simulateOpen.set(true)"
          (publish)="publish()"
          (exportJson)="exportJson()"
          (history)="historyOpen.set(true)"
          (permissions)="permissionsOpen.set(true)"
          (json)="jsonOpen.set(true)"
        />

        @if (aiLocked()) {
          <app-alert-banner variant="warning" icon="sparkles" data-testid="ai-plan-locked-banner">
            Este flujo tiene nodos de IA y tu plan no incluye «Nodos de IA en flujos»: queda inactivo y no se puede publicar ni encender. No se borró nada; mejora tu plan para activarlo.
            <button type="button" class="ml-2 font-semibold underline" (click)="aiPlan.openPaywall()">Ver planes</button>
          </app-alert-banner>
        }

        @if (store.conflict()) {
          <app-alert-banner variant="warning" icon="alert-triangle" data-testid="conflict-banner">
            <span>Otro usuario modificó el borrador; recarga para ver sus cambios. Tus cambios sin guardar se descartarán.</span>
            <app-button variant="outline" size="sm" (clicked)="store.reload()">
              <app-icon name="refresh-cw" [size]="14" slot="icon" />Recargar
            </app-button>
          </app-alert-banner>
        } @else if (store.saveError(); as message) {
          <app-alert-banner variant="danger" icon="alert-circle">{{ message }}</app-alert-banner>
        }

        @if (validationOpen() && store.backendIssues() !== null) {
          <app-validation-panel
            [errors]="store.backendIssues() ?? []"
            [warnings]="store.backendWarnings()"
            (closed)="validationOpen.set(false)"
          />
        }

        <div class="flex flex-col gap-3 lg:flex-row lg:items-start">
          @if (vexOpen()) {
            <!-- QUI-1094: with Vex on, the manual forms collapse and only chat + live canvas remain. -->
            <div class="lg:w-96 lg:shrink-0 lg:self-stretch">
              <app-vex-flow-chat-panel
                [definitionId]="id()"
                [draft]="store.draft()"
                (draftChanged)="onVexDraft($event)"
                (close)="vexOpen.set(false)"
              />
            </div>
          }
          <!-- P5.1: the canvas already shows and edits the stages; on wide screens it takes this column too.
               On wide screens both side panels collapse to a rail so the route gets the room. -->
          <app-card [responsive]="true" [class]="stagesPanelClass()">
            <div class="hidden lg:flex justify-end -mt-1 mb-1">
              <button type="button" class="panel-toggle" aria-label="Contraer etapas" title="Contraer etapas" (click)="toggleStages()">
                <app-icon name="panel-left-close" [size]="16" />
              </button>
            </div>
            <app-stage-list />
          </app-card>
          @if (!vexOpen() && view() !== 'canvas' && stagesCollapsed()) {
            <button type="button" class="panel-rail" aria-label="Mostrar etapas" title="Mostrar etapas" (click)="toggleStages()">
              <app-icon name="panel-left-open" [size]="16" />
              <span class="panel-rail-label">Etapas</span>
            </button>
          }
          <app-card [responsive]="true" class="min-w-0 flex-1">
            <div class="flex flex-col gap-3">
              <app-scrollable-tabs [tabs]="views" [activeTab]="view()" size="sm" ariaLabel="Vista de la ruta" (tabChange)="setView($event)" />
              @if (view() === 'canvas') {
                <app-workflow-canvas />
              } @else if (view() === 'map') {
                <app-route-map />
              } @else {
                <app-transition-matrix />
              }
              @if (vexOpen() && store.triggerSelection()) {
                <!-- With Vex on the properties column is hidden; the selected trigger is edited here. -->
                <div class="rounded-xl border border-border p-3">
                  <app-trigger-properties />
                </div>
              }
            </div>
          </app-card>
          @if (!vexOpen() && propertiesCollapsed()) {
            <button type="button" class="panel-rail" aria-label="Mostrar propiedades de la etapa" title="Mostrar propiedades de la etapa" (click)="toggleProperties()">
              <app-icon name="panel-right-open" [size]="16" />
              <span class="panel-rail-label">Propiedades</span>
            </button>
          }
          <app-card [responsive]="true" [class]="propertiesPanelClass()">
            <div class="hidden lg:flex justify-start -mt-1 mb-1">
              <button type="button" class="panel-toggle" aria-label="Contraer propiedades" title="Contraer propiedades" (click)="toggleProperties()">
                <app-icon name="panel-right-close" [size]="16" />
              </button>
            </div>
            <!-- A trigger node selected in the canvas shows its configuration instead of the stage. -->
            @if (store.triggerSelection()) {
              <app-trigger-properties />
            } @else {
              <app-stage-properties />
            }
          </app-card>
        </div>
        @if (!vexOpen()) {
        @if (hasWebhook() || hasEmail() || store.isPublished()) {
          <!-- Renders its own card, also for a connection still active after its trigger was switched off. -->
          <app-workflow-connections
            [definitionId]="id()"
            [hasWebhook]="hasWebhook()"
            [hasEmail]="hasEmail()"
            [published]="store.isPublished()"
            [hasUnpublishedChanges]="store.hasUnpublished()"
            [fieldKeys]="fieldKeys()"
          />
        }
        <app-card [responsive]="true"><app-approval-gate-panel /></app-card>
        }

        <app-simulator-panel [(isOpen)]="simulateOpen" [definitionId]="id()" />
        <app-json-panel [(isOpen)]="jsonOpen" />
        <app-history-modal [(isOpen)]="historyOpen" [definitionId]="id()" />
        <app-workflow-access-panel [(isOpen)]="permissionsOpen" [definitionId]="id()" [flowName]="store.row()?.name ?? ''" />
        <app-publish-issues-modal [(isOpen)]="issuesOpen" [flowName]="store.row()?.name ?? ''" [issues]="issues()" />
      }
    </div>
  `,
})
export class WorkflowEditorPageComponent implements OnInit {
  protected readonly panelHistory = inject(PanelHistoryService);
  protected readonly store = inject(WorkflowEditorStore);
  private readonly lookups = inject(WorkflowEditorLookups);
  private readonly api = inject(WorkflowsApiService);
  /** QUI-1094: plan switch «Nodos de IA en flujos». */
  protected readonly aiPlan = inject(WorkflowAiPlanService);
  /** The flow has AI nodes and the plan lacks the switch: inactive until upgraded. */
  readonly aiLocked = computed(
    () =>
      !this.aiPlan.aiNodesEnabled() &&
      (this.store.draft()?.stages ?? []).some((s) => s.type === 'ai' || s.type === 'ai_agent'),
  );
  private readonly route = inject(ActivatedRoute);
  private readonly dialog = inject(DialogService);
  private readonly planPaywall = inject(PlanPaywallService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly views: ScrollableTab[] = [
    { id: 'canvas', label: 'Lienzo', icon: 'layout-grid' },
    { id: 'map', label: 'Mapa de la ruta', icon: 'git-branch' },
    { id: 'matrix', label: 'Matriz de transiciones', icon: 'table' },
  ];
  readonly view = signal<CenterView>('canvas');

  /**
   * Side panels can collapse to a rail on wide screens (lg+) to give the route
   * view the room. Below 2xl the stages column starts collapsed: there the
   * three columns leave the route view too narrow to read. The choice is a
   * per-viewer convenience kept in localStorage; on mobile the panels stack
   * and the state is ignored.
   */
  readonly stagesCollapsed = signal(readPanelPref('stages', !isWideScreen()));
  readonly propertiesCollapsed = signal(readPanelPref('properties', false));
  readonly stagesPanelClass = computed(() =>
    this.vexOpen()
      ? 'hidden'
      : this.view() === 'canvas' || this.stagesCollapsed()
        ? 'lg:hidden'
        : 'lg:w-72 lg:shrink-0',
  );
  readonly propertiesPanelClass = computed(() =>
    propertiesPanelClassFor({
      vexOpen: this.vexOpen(),
      collapsed: this.propertiesCollapsed(),
      triggerOpen: this.store.triggerSelection() !== null,
      stageType: this.store.selectedStage()?.type,
    }),
  );

  /** QUI-1094: «Diseñar con Vex» mode (chat + live canvas, manual forms collapsed). */
  readonly vexOpen = signal(false);

  toggleVex(): void {
    if (this.vexOpen()) {
      this.vexOpen.set(false);
      return;
    }
    if (!this.aiPlan.allowVexDesign()) return;
    this.view.set('canvas');
    this.vexOpen.set(true);
  }

  /** A change Vex applied (already validated server-side): show it and save it as draft. */
  onVexDraft(definition: WorkflowDefinitionV1): void {
    this.store.replaceDraft(definition);
  }

  /**
   * Picking a different step means editing it, so a collapsed Propiedades
   * panel opens. Only a switch from one step to another counts: the start
   * step the editor selects on load does not override the saved preference,
   * which is left as is for the next visit.
   */
  private lastSelectedKey: string | null = null;
  private readonly expandPropertiesOnSelect = effect(() => {
    const key = this.store.selectedKey();
    const previous = this.lastSelectedKey;
    this.lastSelectedKey = key;
    if (!previous || !key || key === previous) return;
    untracked(() => {
      if (this.propertiesCollapsed()) this.propertiesCollapsed.set(false);
    });
  });

  /** Opening a trigger node means editing it, so a collapsed Propiedades panel opens too. */
  private readonly expandPropertiesOnTrigger = effect(() => {
    if (!this.store.triggerSelection()) return;
    untracked(() => {
      if (this.propertiesCollapsed()) this.propertiesCollapsed.set(false);
    });
  });

  toggleStages(): void {
    this.stagesCollapsed.update((v) => !v);
    writePanelPref('stages', this.stagesCollapsed());
  }

  toggleProperties(): void {
    this.propertiesCollapsed.update((v) => !v);
    writePanelPref('properties', this.propertiesCollapsed());
  }
  readonly id = computed(() => this.store.definitionId() ?? 0);
  /** Draft triggers that need a connection card (webhook URL, mailbox). */
  readonly hasWebhook = computed(() => (this.store.draft()?.triggers ?? []).some((t) => t.kind === 'webhook'));
  readonly hasEmail = computed(() => (this.store.draft()?.triggers ?? []).some((t) => t.kind === 'email'));
  readonly fieldKeys = computed(() =>
    (this.store.draft()?.fields ?? []).filter((f) => f.type !== 'file').map((f) => f.key),
  );
  readonly simulateOpen = signal(false);
  readonly jsonOpen = signal(false);
  readonly historyOpen = signal(false);
  readonly permissionsOpen = signal(false);
  readonly issuesOpen = signal(false);
  readonly issues = signal<string[]>([]);
  readonly validationOpen = signal(false);

  ngOnInit(): void {
    const id = Number(this.route.snapshot.paramMap.get('id'));
    if (!Number.isInteger(id) || id <= 0) {
      this.store.loadError.set('El flujo que buscas no existe.');
      this.store.loading.set(false);
      return;
    }
    this.lookups.load();
    this.store.load(id);
  }

  setView(id: string): void {
    this.view.set(id === 'matrix' ? 'matrix' : id === 'map' ? 'map' : 'canvas');
  }

  async validate(): Promise<void> {
    if (!(await this.store.saveNow())) {
      this.toast.error('No se pudo guardar el borrador; resuelve el aviso antes de validar.');
      return;
    }
    this.api
      .validateDraft(this.id())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (result) => {
        this.store.backendIssues.set(result.errors);
        this.store.backendWarnings.set(result.warnings);
        this.validationOpen.set(true);
      },
      error: (error) => this.toast.error(toWorkflowError(error).message),
    });
  }

  async publish(): Promise<void> {
    // QUI-1092: a flow with AI nodes publishes only on a plan with
    // `ai_workflow_nodes_enabled`; the draft is kept, nothing is deleted.
    if (
      this.store.draft()?.stages.some((stage) => stage.type === 'ai' || stage.type === 'ai_agent') &&
      !this.planPaywall.requireFeature('ai_workflow_nodes')
    ) {
      return;
    }
    if (!(await this.store.saveNow())) {
      this.toast.error('No se pudo guardar el borrador; resuelve el aviso antes de publicar.');
      return;
    }
    const changelog = await this.dialog.prompt({
      title: 'Publicar flujo',
      message: 'Describe brevemente qué cambió (opcional).',
      placeholder: 'Ej.: Se agregó la aprobación de gerencia',
      confirmText: 'Publicar',
      cancelText: 'Cancelar',
    });
    if (changelog === undefined) return;
    this.api
      .publishDefinition(this.id(), changelog.trim() || undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (result) => {
        this.toast.success(
          result.unchanged
            ? `Sin cambios: la versión ${result.version} sigue vigente`
            : `Versión ${result.version} publicada`,
        );
        this.api
          .getDefinition(this.id())
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe((row) => this.store.setRow(row));
      },
      error: (error) => {
        const parsed = toWorkflowError(error);
        if (parsed.code === 'WORKFLOW_INVALID') {
          const details = parsed.details as { errors?: { message?: string }[] } | null;
          const lines = (details?.errors ?? [])
            .map((issue) => issue.message)
            .filter((message): message is string => !!message);
          this.issues.set(lines.length ? lines : [parsed.message]);
          this.issuesOpen.set(true);
          return;
        }
        this.toast.error(parsed.message);
      },
    });
  }

  exportJson(): void {
    this.api
      .exportDefinition(this.id())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: (result) =>
        downloadTextFile(
          `${this.store.draft()?.key ?? 'flujo'}.json`,
          JSON.stringify(result.definition, null, 2),
        ),
      error: (error) => this.toast.error(toWorkflowError(error).message),
    });
  }
}
