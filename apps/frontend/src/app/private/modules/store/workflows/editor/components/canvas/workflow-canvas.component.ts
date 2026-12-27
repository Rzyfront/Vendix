import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import {
  ButtonComponent,
  DialogService,
  IconComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import {
  WORKFLOW_LIMITS,
  WorkflowConditionGroup,
  WorkflowStageDef,
  WorkflowTriggerKey,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import { UiScaleService } from '../../../../../../../core/services/ui-scale.service';
import { WorkflowAiPlanService } from '../../../services/workflow-ai-plan.service';
import { WorkflowEditorStore } from '../../workflow-editor.store';
import { STAGE_TYPE_LABEL, outcomeText, removeAt } from '../../workflow-editor.utils';
import { ConditionBuilderComponent } from '../condition-builder.component';
import { LibraryItem, SWITCH_STAGE_DESCRIPTION, SWITCH_STAGE_NAME, TRIGGER_ITEM_ID } from '../library/node-library.utils';
import { WorkflowNodeLibraryComponent } from '../library/workflow-node-library.component';
import { WorkflowNodeLibraryService } from '../library/workflow-node-library.service';
import { StageNodeCardComponent } from '../stage-node-card.component';
import { TriggerEventPickerComponent } from '../trigger-event-picker.component';
import { TriggerNodeCardComponent } from '../trigger-node-card.component';
import { WORKFLOW_BOARD_STYLES } from './workflow-board.styles';
import {
  CANVAS_NODE_H,
  CANVAS_NODE_W,
  CanvasNode,
  CanvasPoint,
  CanvasTrigger,
  PALETTE_DRAG_TYPE,
  STAGE_PALETTE,
  TRIGGER_NODE_H,
  TRIGGER_NODE_W,
  clampPoint,
  computeCanvas,
  connectStages,
  insertedAfter,
  setTransitionWhen,
  dropPosition,
  edgeId,
  missingPositions,
  nodeAt,
  outcomesOf,
  positionsForNew,
  triggerIdOf,
} from './canvas.utils';

/** Pointer travel (px) under which a press on an output port counts as a tap. */
const TAP_DISTANCE = 6;
/** Pointer travel (px) before a press on a node becomes a drag. */
const DRAG_DISTANCE = 4;
const KEY_STEP = 16;
const POPOVER_W = 240;
const EDGE_LABEL_PX = 11;
/** Round «+» at the right of a step or trigger: the port a connection starts from. */
const OUTPUT_PORT_CLASS =
  'port-out absolute -right-3 top-1/2 flex h-6 w-6 -translate-y-1/2 cursor-crosshair touch-none items-center justify-center rounded-full border border-primary/40 bg-surface text-primary shadow-sm transition-all hover:scale-110 hover:border-primary hover:bg-primary hover:text-[var(--color-text-on-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30';

interface DragState {
  key: string;
  offsetX: number;
  offsetY: number;
  startX: number;
  startY: number;
  moved: boolean;
}

/** A stage or a trigger on the canvas. */
type MovableNode = CanvasPoint & { key: string };

interface PendingConnection {
  from: string;
  to: string;
  toName: string;
  outcomes: readonly string[];
  x: number;
  y: number;
}

/**
 * Editable canvas (P5.1): SVG edges plus absolutely positioned step cards.
 * Everything is pointer-event based so it works with mouse, pen and touch; the
 * transitions tab and the stage list stay as the keyboard alternative.
 */
@Component({
  selector: 'app-workflow-canvas',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    WorkflowNodeLibraryComponent,
    ConditionBuilderComponent,
    StageNodeCardComponent,
    TriggerNodeCardComponent,
    TriggerEventPickerComponent,
  ],
  styles: [WORKFLOW_BOARD_STYLES, `
    .node-host.is-dragging {
      z-index: 10;
      filter: drop-shadow(0 12px 20px color-mix(in srgb, var(--color-text-primary) 14%, transparent));
    }
    .port-in {
      position: absolute;
      left: -5px;
      top: 50%;
      width: 10px;
      height: 10px;
      transform: translateY(-50%);
      border-radius: var(--radius-pill);
      border: 2px solid var(--color-surface);
      background: color-mix(in srgb, var(--color-text-secondary) 55%, transparent);
    }
    .port-out {
      opacity: 0.7;
    }
    .node-host:hover .port-out,
    .port-out:focus-visible {
      opacity: 1;
    }
  `],
  template: `
    <div class="flex flex-col gap-3 lg:flex-row lg:items-start" data-testid="workflow-canvas" (keydown.escape)="cancel()">
      <app-workflow-node-library (picked)="insertItem($event)" />

      <div class="flex min-w-0 flex-1 flex-col gap-3">
      @if (armedName(); as name) {
        <div class="flex flex-wrap items-center gap-2 rounded-xl border border-primary/25 bg-primary/10 p-2 text-xs text-text-primary" role="status" data-testid="canvas-armed">
          Toca el paso de destino para conectarlo desde «{{ name }}».
          <app-button variant="ghost" size="xsm" (clicked)="cancel()">Cancelar</app-button>
        </div>
      }

      @if (selectedTriggerNode(); as trigger) {
        <div class="flex flex-wrap items-center gap-2" data-testid="canvas-trigger-selection">
          <span class="min-w-0 truncate text-xs font-semibold text-text-primary">Disparador seleccionado: {{ trigger.label }}</span>
          <app-button variant="outline-danger" size="sm" (clicked)="store.removeTrigger(trigger.id)">
            <app-icon name="trash-2" [size]="14" slot="icon" />
            Quitar disparador
          </app-button>
        </div>
      } @else if (store.selectedStage(); as stage) {
        <div class="flex flex-wrap items-center gap-2" data-testid="canvas-selection">
          <span class="min-w-0 truncate text-xs font-semibold text-text-primary">Paso seleccionado: {{ stage.name }}</span>
          @if (!stage.start) {
            <app-button variant="outline" size="sm" (clicked)="store.setStart(stage.key)">
              <app-icon name="flag" [size]="14" slot="icon" />
              Marcar como inicio
            </app-button>
          }
          <app-button
            variant="outline-danger"
            size="sm"
            [disabled]="stage.start === true"
            [title]="stage.start ? 'Marca otro paso como inicio antes de eliminar este.' : ''"
            (clicked)="removeStage(stage)"
          >
            <app-icon name="trash-2" [size]="14" slot="icon" />
            Eliminar paso
          </app-button>
        </div>
      }

      <div
        class="wf-board overflow-auto rounded-2xl border border-border"
        style="max-height: 70vh"
        (dragover)="onDragOver($event)"
        (drop)="onDrop($event)"
      >
        <div
          #surface
          class="relative shrink-0"
          [style.width.px]="model().width * scale()"
          [style.height.px]="model().height * scale()"
          data-testid="canvas-surface"
          (click)="onSurfaceClick($event)"
        >
          <svg
            class="pointer-events-none absolute left-0 top-0"
            role="img"
            [attr.aria-label]="ariaLabel()"
            [attr.width]="model().width * scale()"
            [attr.height]="model().height * scale()"
            [attr.viewBox]="'0 0 ' + model().width + ' ' + model().height"
          >
            <defs>
              <marker id="wf-canvas-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9 z" stroke-linejoin="round" class="wf-arrow" />
              </marker>
              <marker id="wf-canvas-arrow-active" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9 z" stroke-linejoin="round" class="fill-primary" />
              </marker>
            </defs>

            @for (edge of model().edges; track edge.id) {
              <g class="cursor-pointer" (click)="selectEdge(edge.id, edge.from, $event)">
                <path [attr.d]="edge.path" fill="none" stroke="transparent" stroke-width="16" pointer-events="stroke" />
                <path
                  [attr.d]="edge.path"
                  fill="none"
                  stroke-linecap="round"
                  [class]="edge.id === selectedEdge() ? 'stroke-primary' : 'wf-edge'"
                  [attr.stroke-width]="edge.id === selectedEdge() ? 2.25 : 1.75"
                  [attr.stroke-dasharray]="edge.conditional ? '5 5' : null"
                  [attr.marker-end]="edge.id === selectedEdge() ? 'url(#wf-canvas-arrow-active)' : 'url(#wf-canvas-arrow)'"
                />
                <text
                  [attr.x]="edge.labelX"
                  [attr.y]="edge.labelY"
                  text-anchor="middle"
                  paint-order="stroke"
                  stroke-width="6"
                  stroke-linejoin="round"
                  pointer-events="all"
                  class="wf-edge-label"
                  [style.font-size.px]="edgeLabelPx()"
                  [class.is-active]="edge.id === selectedEdge()"
                >{{ short(edge.label, 38) }}</text>
              </g>
            }

            @for (trigger of model().triggers; track trigger.key) {
              @if (trigger.path) {
                <path
                  [attr.d]="trigger.path"
                  fill="none"
                  stroke-linecap="round"
                  [class]="trigger.id === store.triggerSelection() ? 'stroke-primary' : 'wf-edge'"
                  [attr.stroke-width]="trigger.id === store.triggerSelection() ? 2.25 : 1.75"
                  [attr.marker-end]="trigger.id === store.triggerSelection() ? 'url(#wf-canvas-arrow-active)' : 'url(#wf-canvas-arrow)'"
                  [attr.data-testid]="'canvas-trigger-edge-' + trigger.id"
                />
              }
            }

            @if (connectingLine(); as line) {
              <path [attr.d]="line" fill="none" class="stroke-primary" stroke-width="2" stroke-dasharray="5 4" />
            }
          </svg>

          @for (trigger of model().triggers; track trigger.key) {
            <div
              class="node-host absolute touch-none select-none rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
              [class]="nodeClass(trigger)"
              [style.left.px]="trigger.x * scale()"
              [style.top.px]="trigger.y * scale()"
              [style.width.px]="triggerW * scale()"
              [style.height.px]="triggerH * scale()"
              role="button"
              tabindex="0"
              [attr.aria-label]="triggerLabel(trigger)"
              [attr.aria-pressed]="trigger.id === store.triggerSelection()"
              [attr.data-testid]="'canvas-trigger-' + trigger.id"
              data-no-pull-refresh
              (pointerdown)="onNodeDown($event, trigger)"
              (pointermove)="onNodeMove($event)"
              (pointerup)="onNodeUp()"
              (pointercancel)="onNodeUp()"
              (keydown)="onNodeKey($event, trigger)"
            >
              <app-trigger-node-card
                class="pointer-events-none"
                [label]="trigger.label"
                [detail]="trigger.detail"
                [icon]="trigger.icon"
                [selected]="trigger.id === store.triggerSelection()"
              />
              @if (trigger.connectable) {
                <button
                  type="button"
                  [class]="portClass"
                  [attr.aria-label]="'Conectar el disparador «' + trigger.label + '» con un paso: arrastra hasta el destino o toca y luego toca el destino'"
                  [attr.data-testid]="'canvas-trigger-port-' + trigger.id"
                  (pointerdown)="onPortDown($event, trigger)"
                  (pointermove)="onPortMove($event)"
                  (pointerup)="onPortUp($event, trigger)"
                  (pointercancel)="onPortCancel()"
                >
                  <app-icon name="plus" [size]="12" />
                </button>
              }
            </div>
          }

          @for (node of model().nodes; track node.key) {
            <div
              class="node-host absolute touch-none select-none rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
              [class]="nodeClass(node)"
              [style.left.px]="node.x * scale()"
              [style.top.px]="node.y * scale()"
              [style.width.px]="nodeW * scale()"
              [style.height.px]="nodeH * scale()"
              role="button"
              tabindex="0"
              [attr.aria-label]="nodeLabel(node)"
              [attr.aria-pressed]="isStageSelected(node.key)"
              [attr.data-testid]="'canvas-node-' + node.key"
              data-no-pull-refresh
              (pointerdown)="onNodeDown($event, node)"
              (pointermove)="onNodeMove($event)"
              (pointerup)="onNodeUp()"
              (pointercancel)="onNodeUp()"
              (keydown)="onNodeKey($event, node)"
            >
              <app-stage-node-card
                class="pointer-events-none"
                [name]="node.name"
                [type]="node.type"
                [start]="!!node.start"
                [unreachable]="!!node.unreachable"
                [selected]="isStageSelected(node.key)"
                [warning]="dataWarning(node.key)"
              />
              <span class="port-in pointer-events-none" aria-hidden="true"></span>
              @if (hasOutput(node)) {
                <button
                  type="button"
                  [class]="portClass"
                  [attr.aria-label]="'Conectar «' + node.name + '» con otro paso: arrastra hasta el destino o toca y luego toca el destino'"
                  [attr.data-testid]="'canvas-port-' + node.key"
                  (pointerdown)="onPortDown($event, node)"
                  (pointermove)="onPortMove($event)"
                  (pointerup)="onPortUp($event, node)"
                  (pointercancel)="onPortCancel()"
                >
                  <app-icon name="plus" [size]="12" />
                </button>
              }
            </div>
          }

          @if (pending(); as choice) {
            <div
              class="absolute z-20 flex flex-col gap-1 rounded-xl border border-border bg-surface p-2 shadow-lg"
              [style.left.px]="popoverLeft(choice) * scale()"
              [style.top.px]="choice.y * scale()"
              [style.width.px]="popoverW * scale()"
              role="dialog"
              aria-label="Elegir resultado de la conexión"
              data-testid="canvas-outcome-picker"
            >
              <p class="px-1 text-xs font-semibold text-text-primary">¿Con qué resultado pasa a «{{ short(choice.toName, 22) }}»?</p>
              @for (outcome of choice.outcomes; track outcome) {
                <button
                  type="button"
                  class="h-9 rounded-lg px-2 text-left text-sm text-text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                  (click)="choose(outcome)"
                >{{ outcomeLabel(outcome) }}</button>
              }
              <button
                type="button"
                class="h-9 rounded-lg px-2 text-left text-xs text-text-secondary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                (click)="cancel()"
              >Cancelar</button>
            </div>
          }
        </div>
      </div>

      @if (edgeDetail(); as detail) {
        <section class="flex flex-col gap-3 rounded-xl border border-primary/25 bg-surface p-3" aria-label="Conexión seleccionada" data-testid="canvas-edge-panel">
          <div class="flex flex-wrap items-center gap-2">
            <p class="min-w-0 flex-1 text-sm font-semibold text-text-primary">
              {{ detail.from.name }} → {{ detail.toName }} · {{ outcomeLabel(detail.transition.on) }}
            </p>
            <app-button variant="outline-danger" size="sm" (clicked)="removeEdge(detail.from, detail.index)">
              <app-icon name="trash-2" [size]="14" slot="icon" />
              Quitar conexión
            </app-button>
          </div>
          <app-condition-builder
            [value]="detail.transition.when"
            [fields]="fields()"
            addLabel="Solo si se cumple una condición…"
            (valueChange)="setWhen(detail.from, detail.index, $event)"
          />
        </section>
      } @else {
        <p class="text-xs text-text-secondary">
          Conecta arrastrando desde el punto de la derecha de un paso o disparador hasta otro paso. Toca una flecha para ponerle una condición o quitarla.
        </p>
      }

      <ul class="sr-only" aria-label="Pasos y conexiones del flujo en texto">
        @for (trigger of model().triggers; track trigger.key) {
          <li>{{ triggerLabel(trigger) }}</li>
        }
        @for (node of model().nodes; track node.key) {
          <li>{{ nodeLabel(node) }}</li>
        }
        @for (edge of model().edges; track edge.id) {
          <li>{{ edge.text }}</li>
        }
      </ul>
      </div>
    </div>
    <app-trigger-event-picker [(isOpen)]="pickingEvent" (picked)="addTrigger($event)" />
  `,
})
export class WorkflowCanvasComponent {
  protected readonly store = inject(WorkflowEditorStore);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly library = inject(WorkflowNodeLibraryService);
  private readonly injector = inject(Injector);
  /** QUI-1094: plan switch «Nodos de IA en flujos». */
  protected readonly aiPlan = inject(WorkflowAiPlanService);
  private readonly surface = viewChild.required<ElementRef<HTMLElement>>('surface');

  /**
   * QUI-1229: las posiciones guardadas son px a tamaño normal. El lienzo se
   * pinta multiplicado por el tamaño de la interfaz (igual que el texto de sus
   * nodos) y el puntero se divide, así lo guardado no depende de quién edita.
   */
  readonly scale = inject(UiScaleService).factor;
  /** Etiqueta de las conexiones dentro del viewBox: nunca menos de 11 px en pantalla. */
  readonly edgeLabelPx = computed(() => EDGE_LABEL_PX / Math.min(this.scale(), 1));
  readonly nodeW = CANVAS_NODE_W;
  readonly nodeH = CANVAS_NODE_H;
  readonly triggerW = TRIGGER_NODE_W;
  readonly triggerH = TRIGGER_NODE_H;
  readonly popoverW = POPOVER_W;
  readonly portClass = OUTPUT_PORT_CLASS;

  private readonly dragPos = signal<(CanvasPoint & { key: string }) | null>(null);
  private drag: DragState | null = null;
  private portOrigin: CanvasPoint | null = null;
  readonly connecting = signal<{ from: string; x: number; y: number } | null>(null);
  readonly armed = signal<string | null>(null);
  readonly pending = signal<PendingConnection | null>(null);
  readonly selectedEdge = signal<string | null>(null);
  /** QUI-1258: a trigger node was dropped (or tapped) and its event is being chosen. */
  readonly pickingEvent = signal(false);
  private triggerDrop: CanvasPoint | undefined;

  readonly fields = computed(() => this.store.draft()?.fields ?? []);
  readonly atLimit = computed(() => (this.store.draft()?.stages.length ?? 0) >= WORKFLOW_LIMITS.maxStages);
  readonly model = computed(() => {
    const draft = this.store.draft();
    return draft ? computeCanvas(draft, this.dragPos()) : { nodes: [], triggers: [], edges: [], width: 0, height: 0 };
  });
  readonly selectedTriggerNode = computed(
    () => this.model().triggers.find((t) => t.id === this.store.triggerSelection()) ?? null,
  );
  readonly ariaLabel = computed(
    () =>
      `Lienzo del flujo: ${this.model().triggers.length} disparadores, ${this.model().nodes.length} pasos y ${this.model().edges.length} conexiones. La lista en texto sigue debajo.`,
  );
  readonly armedName = computed(() => {
    const key = this.armed();
    if (!key) return null;
    const trigger = this.model().triggers.find((t) => t.key === key);
    return trigger?.label ?? this.model().nodes.find((n) => n.key === key)?.name ?? null;
  });
  readonly connectingLine = computed(() => {
    const c = this.connecting();
    if (!c) return null;
    const { nodes, triggers } = this.model();
    const from: CanvasPoint | undefined = [...nodes, ...triggers].find((n) => n.key === c.from);
    if (!from) return null;
    const trigger = triggerIdOf(c.from) !== null;
    const x = from.x + (trigger ? TRIGGER_NODE_W : CANVAS_NODE_W);
    const y = from.y + (trigger ? TRIGGER_NODE_H : CANVAS_NODE_H) / 2;
    return `M ${x} ${y} L ${c.x} ${c.y}`;
  });
  readonly edgeDetail = computed(() => {
    const id = this.selectedEdge();
    const edge = id ? this.model().edges.find((e) => e.id === id) : undefined;
    if (!edge) return null;
    const stages = this.store.draft()?.stages ?? [];
    const from = stages.find((s) => s.key === edge.from);
    const transition = from?.transitions?.[edge.index];
    if (!from || !transition) return null;
    const toName = stages.find((s) => s.key === edge.to)?.name ?? edge.to;
    return { from, index: edge.index, transition, toName };
  });

  // ─── Presentation helpers ───────────────────────────────────────────

  outcomeLabel(outcome: string): string {
    return outcomeText(outcome);
  }

  short(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  nodeLabel(node: CanvasNode): string {
    return `${node.name} (${STAGE_TYPE_LABEL[node.type]})${node.start ? ', paso inicial' : ''}${node.unreachable ? ', inalcanzable' : ''}`;
  }

  triggerLabel(trigger: CanvasTrigger): string {
    return `Disparador: ${trigger.label} (${trigger.detail})${trigger.entryName ? `, inicia en «${trigger.entryName}»` : ''}`;
  }

  /** QUI-1258: data the step uses and some trigger does not bring, for its badge. */
  dataWarning(key: string): string | null {
    const issues = this.store.dataWarningsByStage().get(key);
    return issues ? issues.map((i) => i.message).join('\n') : null;
  }

  /** A selected trigger owns the properties panel: no stage looks selected meanwhile. */
  isStageSelected(key: string): boolean {
    return !this.store.triggerSelection() && key === this.store.selectedKey();
  }

  /** Border, tone and selection live in `app-stage-node-card`; the host only reflects dragging. */
  nodeClass(node: MovableNode): string {
    return this.dragPos()?.key === node.key ? 'is-dragging cursor-grabbing' : 'cursor-grab';
  }

  hasOutput(node: CanvasNode): boolean {
    return node.type !== 'end';
  }

  popoverLeft(choice: PendingConnection): number {
    return Math.max(0, Math.min(choice.x, this.model().width - POPOVER_W - 8));
  }

  // ─── Adding steps ───────────────────────────────────────────────────

  /**
   * Inserts a library item. A click (no `point`) goes after the selected stage
   * and lands in the next free slot; a drop goes at the pointer, unconnected.
   * One item may add several stages (capabilities add a form and an action).
   */
  insertItem(item: LibraryItem, point?: CanvasPoint): void {
    // QUI-1258: a trigger first asks for its event; closing the list adds nothing.
    if (item.source === 'trigger') {
      this.triggerDrop = point;
      this.pickingEvent.set(true);
      return;
    }
    if (this.atLimit()) {
      this.toast.error(`Un flujo admite hasta ${WORKFLOW_LIMITS.maxStages} etapas.`);
      return;
    }
    const before = new Set((this.store.draft()?.stages ?? []).map((s) => s.key));
    const model = this.model();
    const frozen = missingPositions(model);
    const afterKey = point ? null : this.store.selectedKey();
    if (!this.insertInStore(item, afterKey)) return;
    const stages = this.store.draft()?.stages ?? [];
    const added = stages.filter((s) => !before.has(s.key));
    if (added.length === 0) return;
    // QUI-1225: a step whose exits cannot take the new one without shadowing a route keeps them as they were.
    const anchor = afterKey ? stages.find((s) => s.key === afterKey) : undefined;
    if (anchor && anchor.type !== 'end' && !insertedAfter(stages, anchor.key, added[0].key)) {
      this.toast.warning(
        `«${added[0].name}» quedó sin conectar porque «${anchor.name}» ya tiene varias salidas. Conéctalo en la pestaña Transiciones.`,
      );
    }
    const spots = positionsForNew([...model.nodes, ...model.triggers], added.length, point);
    const placed = Object.fromEntries(added.map((s, i) => [s.key, spots[i]]));
    this.store.setNodePositions({ ...frozen, ...placed });
    this.library.recordInsert(item.id);
    this.selectedEdge.set(null);
    // A tapped step lands in the next free slot, which may be scrolled out of
    // a narrow canvas: bring it into view once it is rendered.
    if (!point) this.revealNode(`canvas-node-${added[0].key}`);
  }

  /** The event was chosen: the node goes where it was dropped, or left of the start stage when it was tapped. */
  addTrigger(key: WorkflowTriggerKey): void {
    const point = this.triggerDrop;
    this.triggerDrop = undefined;
    this.cancel();
    const frozen = missingPositions(this.model());
    const id = this.store.addTrigger(key, point);
    // Without a drop point the canvas finds it a place, which may move the rest.
    const positions = point ? frozen : missingPositions(this.model());
    if (Object.keys(positions).length > 0) this.store.setNodePositions(positions);
    this.library.recordInsert(TRIGGER_ITEM_ID);
    if (!point) this.revealNode(`canvas-trigger-${id}`);
  }

  private selectNode(key: string): void {
    const trigger = triggerIdOf(key);
    if (trigger === null) this.store.selectStage(key);
    else this.store.selectTrigger(trigger);
  }

  /** Runs the store edit of an item; false when nothing was inserted. */
  private insertInStore(item: LibraryItem, afterKey: string | null): boolean {
    switch (item.source) {
      case 'trigger':
        return false;
      case 'stage': {
        const entry = STAGE_PALETTE.find((e) => e.id === item.ref);
        if (!entry) return false;
        // QUI-1094: AI nodes go through the plan gate (paywall).
        if ((entry.aiTask || entry.type === 'ai_agent') && !this.aiPlan.allowAiNode()) return false;
        return !!this.store.addStage(entry.type, entry.aiTask, { afterKey });
      }
      case 'switch':
        return !!this.store.addStage('automatic', undefined, {
          afterKey,
          name: SWITCH_STAGE_NAME,
          description: SWITCH_STAGE_DESCRIPTION,
          switchBranches: true,
        });
      case 'capability': {
        const error = this.store.capabilityInsertError(item.ref);
        if (error) {
          this.toast.error(error);
          return false;
        }
        return !!this.store.addCapability(item.ref, afterKey);
      }
      case 'extension':
        return !!this.library.extensionNode(item.ref)?.insert({ store: this.store, afterKey });
    }
  }

  private revealNode(testid: string): void {
    afterNextRender(
      () => {
        this.surface()
          .nativeElement.querySelector<HTMLElement>(`[data-testid="${testid}"]`)
          ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      },
      { injector: this.injector },
    );
  }

  onDragOver(event: DragEvent): void {
    if (event.dataTransfer?.types.includes(PALETTE_DRAG_TYPE)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    }
  }

  onDrop(event: DragEvent): void {
    const item = this.library.find(event.dataTransfer?.getData(PALETTE_DRAG_TYPE));
    if (!item) return;
    event.preventDefault();
    this.insertItem(item, dropPosition(this.local(event)));
  }

  // ─── Moving steps ───────────────────────────────────────────────────

  private local(event: { clientX: number; clientY: number }): CanvasPoint {
    const rect = this.surface().nativeElement.getBoundingClientRect();
    const scale = this.scale();
    return { x: (event.clientX - rect.left) / scale, y: (event.clientY - rect.top) / scale };
  }

  onNodeDown(event: PointerEvent, node: MovableNode): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const point = this.local(event);
    const from = this.armed();
    this.pending.set(null);
    this.selectedEdge.set(null);
    if (from && triggerIdOf(node.key) === null) {
      this.armed.set(null);
      this.startConnection(from, node.key, point);
      return;
    }
    this.armed.set(null);
    this.selectNode(node.key);
    this.drag = { key: node.key, offsetX: point.x - node.x, offsetY: point.y - node.y, startX: point.x, startY: point.y, moved: false };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  onNodeMove(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag) return;
    const point = this.local(event);
    if (!drag.moved && Math.hypot(point.x - drag.startX, point.y - drag.startY) < DRAG_DISTANCE) return;
    drag.moved = true;
    this.dragPos.set({ key: drag.key, ...clampPoint({ x: point.x - drag.offsetX, y: point.y - drag.offsetY }) });
  }

  onNodeUp(): void {
    const drag = this.drag;
    const position = this.dragPos();
    this.drag = null;
    this.dragPos.set(null);
    if (drag?.moved && position) this.persistPosition(position.key, { x: position.x, y: position.y });
  }

  onNodeKey(event: KeyboardEvent, node: MovableNode): void {
    const step = event.shiftKey ? KEY_STEP * 4 : KEY_STEP;
    const delta: Record<string, CanvasPoint> = {
      ArrowLeft: { x: -step, y: 0 },
      ArrowRight: { x: step, y: 0 },
      ArrowUp: { x: 0, y: -step },
      ArrowDown: { x: 0, y: step },
    };
    const move = delta[event.key];
    if (move) {
      event.preventDefault();
      this.selectNode(node.key);
      this.persistPosition(node.key, clampPoint({ x: node.x + move.x, y: node.y + move.y }));
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.selectNode(node.key);
    }
  }

  private persistPosition(key: string, position: CanvasPoint): void {
    this.store.setNodePositions({ ...missingPositions(this.model()), [key]: position });
  }

  // ─── Connecting steps ───────────────────────────────────────────────

  onPortDown(event: PointerEvent, node: MovableNode): void {
    event.stopPropagation();
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const point = this.local(event);
    this.portOrigin = point;
    this.pending.set(null);
    this.armed.set(null);
    this.selectedEdge.set(null);
    this.connecting.set({ from: node.key, ...point });
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  onPortMove(event: PointerEvent): void {
    const current = this.connecting();
    if (current) this.connecting.set({ from: current.from, ...this.local(event) });
  }

  onPortUp(event: PointerEvent, node: MovableNode): void {
    event.stopPropagation();
    const current = this.connecting();
    const origin = this.portOrigin;
    this.connecting.set(null);
    this.portOrigin = null;
    if (!current || !origin) return;
    const point = this.local(event);
    if (Math.hypot(point.x - origin.x, point.y - origin.y) < TAP_DISTANCE) {
      // A tap arms the connection: the next step touched becomes the destination.
      this.selectNode(node.key);
      this.armed.set(node.key);
      return;
    }
    const target = nodeAt(this.model().nodes, point);
    if (target) this.startConnection(current.from, target.key, point);
  }

  onPortCancel(): void {
    this.connecting.set(null);
    this.portOrigin = null;
  }

  private startConnection(from: string, to: string, at: CanvasPoint): void {
    const stages = this.store.draft()?.stages ?? [];
    const target = stages.find((s) => s.key === to);
    const trigger = triggerIdOf(from);
    if (trigger !== null) {
      if (target?.type === 'end') this.toast.error('Un disparador no puede entrar en una etapa final.');
      else if (target) this.store.setTriggerStage(trigger, target.key);
      return;
    }
    const source = stages.find((s) => s.key === from);
    if (!source || !target) return;
    const outcomes = outcomesOf(source);
    if (outcomes.length === 1) {
      this.connect(source, outcomes[0], to);
    } else if (outcomes.length > 1) {
      this.pending.set({ from, to, toName: target.name, outcomes, x: at.x, y: at.y });
    }
  }

  choose(outcome: string): void {
    const choice = this.pending();
    const source = this.store.draft()?.stages.find((s) => s.key === choice?.from);
    this.pending.set(null);
    if (choice && source) this.connect(source, outcome, choice.to);
  }

  private connect(source: WorkflowStageDef, outcome: string, to: string): void {
    const result = connectStages(source, outcome, to);
    if (!result) {
      this.toast.error('Esa conexión ya existe o el paso llegó al límite de transiciones.');
      return;
    }
    this.store.updateStage(source.key, (s) => ({ ...s, transitions: result.transitions }));
    this.store.selectStage(source.key);
    this.selectedEdge.set(edgeId(source.key, result.index));
  }

  // ─── Selecting and deleting ─────────────────────────────────────────

  selectEdge(id: string, from: string, event: Event): void {
    event.stopPropagation();
    this.armed.set(null);
    this.pending.set(null);
    this.selectedEdge.set(id);
    this.store.selectStage(from);
  }

  onSurfaceClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) {
      this.selectedEdge.set(null);
      this.pending.set(null);
    }
  }

  cancel(): void {
    this.armed.set(null);
    this.pending.set(null);
    this.selectedEdge.set(null);
  }

  setWhen(stage: WorkflowStageDef, index: number, when: WorkflowConditionGroup | undefined): void {
    const next = setTransitionWhen(stage.transitions ?? [], index, when);
    this.store.updateStage(stage.key, (s) => ({ ...s, transitions: next.transitions }));
    // The conditional branch moves ahead of the default: keep it selected.
    this.selectedEdge.set(edgeId(stage.key, next.index));
  }

  removeEdge(stage: WorkflowStageDef, index: number): void {
    this.store.updateStage(stage.key, (s) => ({ ...s, transitions: removeAt(s.transitions ?? [], index) }));
    this.selectedEdge.set(null);
  }

  async removeStage(stage: WorkflowStageDef): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar paso',
      message: `¿Eliminar «${stage.name}»? También se quitarán las conexiones que llegan a él.`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (confirmed && this.store.deleteStage(stage.key)) this.selectedEdge.set(null);
  }
}
