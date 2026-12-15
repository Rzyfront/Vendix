import {
  WORKFLOW_LIMITS,
  WORKFLOW_STAGE_TYPES,
  WorkflowDefinitionV1,
  WorkflowStageDef,
  WorkflowConditionGroup,
  WorkflowAiTask,
  WorkflowStageType,
  WorkflowTransitionDef,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import { stageOutcomes } from '../../../../../../../shared/workflows/contract/workflow-runtime';
import {
  STAGE_TYPE_ICON,
  STAGE_TYPE_LABEL,
  computeLayout,
  describeCondition,
  outcomeText,
} from '../../workflow-editor.utils';

/** Pure geometry and transition logic of the editable canvas (P5.1). */

export const CANVAS_NODE_W = 184;
export const CANVAS_NODE_H = 64;
/** Upper bound accepted by the contract for `ui.x` / `ui.y`. */
export const CANVAS_MAX = 20000;
const CANVAS_MIN_W = 960;
const CANVAS_MIN_H = 520;
const CANVAS_MARGIN = 160;
const SLOT_GAP_X = 56;
const SLOT_GAP_Y = 40;
/** New steps wrap after 3 columns so they land inside the visible canvas. */
export const SLOT_COLUMNS = 3;
const SLOT_START = 32;

/** Theme-token classes per stage type: `chip` tints the icon, `text` drives the node accent stripe. */
export const STAGE_TONE: Record<WorkflowStageType, { chip: string; text: string }> = {
  form: { chip: 'bg-primary/10 text-primary', text: 'text-primary' },
  approval: { chip: 'bg-success/10 text-success', text: 'text-success' },
  review: { chip: 'bg-info/10 text-info', text: 'text-info' },
  automatic: { chip: 'bg-warning/10 text-warning', text: 'text-warning' },
  ai: { chip: 'bg-primary/10 text-primary', text: 'text-primary' },
  ai_agent: { chip: 'bg-primary/10 text-primary', text: 'text-primary' },
  parallel: { chip: 'bg-info/10 text-info', text: 'text-info' },
  subflow: { chip: 'bg-primary/10 text-primary', text: 'text-primary' },
  wait: { chip: 'bg-warning/10 text-warning', text: 'text-warning' },
  loop: { chip: 'bg-success/10 text-success', text: 'text-success' },
  end: { chip: 'bg-error/10 text-error', text: 'text-error' },
};

const PALETTE_HINT: Record<WorkflowStageType, string> = {
  form: 'Pide datos a una persona',
  approval: 'Aprobar o rechazar',
  review: 'Aprobar, rechazar o devolver',
  automatic: 'Se resuelve sola: decide y ejecuta acciones',
  ai: 'Clasifica, extrae, resume, redacta o decide con IA',
  ai_agent: 'Responde al cliente en el chat de WhatsApp con tus reglas, recursos y herramientas',
  parallel: 'Varias ramas a la vez',
  subflow: 'Inicia otros flujos',
  wait: 'Espera un tiempo o una fecha',
  loop: 'Repite mientras se cumpla una condición',
  end: 'Cierra la solicitud',
};

/**
 * MIME type of a library item being dragged onto the canvas. The payload is
 * the item id: a palette id (`wait`, `ai:draft`), `cap:<capability key>`,
 * `logic:switch` or `ext:<extension node id>`.
 */
export const PALETTE_DRAG_TYPE = 'application/x-vendix-stage-type';

export interface PaletteEntry {
  /** Unique id of the entry (drag payload): the type, or `ai:<task>`. */
  id: string;
  type: WorkflowStageType;
  label: string;
  icon: string;
  hint: string;
  /** QUI-1094: AI nodes are `ai` stages preset with a task. */
  aiTask?: WorkflowAiTask;
}

/**
 * QUI-1094: the AI nodes of the palette. Both are `ai` stages (same engine,
 * plan gate and AI accounting); they differ only in the preset task.
 */
export const AI_NODE_PALETTE: readonly PaletteEntry[] = [
  {
    id: 'ai:draft',
    type: 'ai',
    label: 'LLM',
    icon: 'sparkles',
    hint: 'Prompt configurable: lee datos del flujo y devuelve una respuesta',
    aiTask: 'draft',
  },
  {
    id: 'ai:classify',
    type: 'ai',
    label: 'Decisión IA',
    icon: 'git-branch',
    hint: 'Clasifica o decide con IA y enruta según la clase',
    aiTask: 'classify',
  },
  {
    id: 'ai:transcribe',
    type: 'ai',
    label: 'Transcripción',
    icon: 'audio-lines',
    hint: 'Convierte una nota de voz (campo Archivo) en texto',
    aiTask: 'transcribe',
  },
  {
    id: 'ai:speak',
    type: 'ai',
    label: 'Voz',
    icon: 'volume-2',
    hint: 'Lee un texto en voz alta y guarda el audio en un campo Archivo',
    aiTask: 'speak',
  },
];

/** Every stage type of the contract, in contract order; `ai` as its AI nodes. */
export const STAGE_PALETTE: readonly PaletteEntry[] = WORKFLOW_STAGE_TYPES.flatMap((type) =>
  type === 'ai'
    ? AI_NODE_PALETTE
    : [
        {
          id: type,
          type,
          label: STAGE_TYPE_LABEL[type],
          icon: STAGE_TYPE_ICON[type],
          hint: PALETTE_HINT[type],
        },
      ],
);

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface CanvasNode extends CanvasPoint {
  key: string;
  name: string;
  type: WorkflowStageType;
  start: boolean;
  unreachable: boolean;
  /** True when the position comes from the stage's saved `ui`. */
  placed: boolean;
}

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  on: string;
  /** Index of the transition inside its stage. */
  index: number;
  path: string;
  labelX: number;
  labelY: number;
  label: string;
  conditional: boolean;
  /** Plain-text description for assistive technology. */
  text: string;
}

export interface CanvasModel {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  width: number;
  height: number;
}

export function clampCoordinate(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(CANVAS_MAX, Math.max(0, Math.round(value)));
}

export function clampPoint(point: CanvasPoint): CanvasPoint {
  return { x: clampCoordinate(point.x), y: clampCoordinate(point.y) };
}

/**
 * Nodes and edges of the canvas. A stage with `ui` keeps its position; the
 * others get the BFS level layout of the route map. `drag` overrides one node
 * while it is being moved.
 */
export function computeCanvas(
  def: WorkflowDefinitionV1,
  drag: (CanvasPoint & { key: string }) | null = null,
): CanvasModel {
  const auto = new Map(computeLayout(def).nodes.map((n) => [n.key, n]));
  const nodes: CanvasNode[] = def.stages.map((s) => {
    const base = auto.get(s.key);
    const saved = s.ui;
    const point =
      drag && drag.key === s.key
        ? { x: drag.x, y: drag.y }
        : saved
          ? { x: saved.x, y: saved.y }
          : { x: base?.x ?? SLOT_START, y: base?.y ?? SLOT_START };
    return {
      key: s.key,
      name: s.name,
      type: s.type,
      start: s.start === true,
      unreachable: base?.unreachable ?? false,
      placed: !!saved,
      ...point,
    };
  });
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const edges: CanvasEdge[] = [];
  for (const s of def.stages) {
    const from = byKey.get(s.key);
    (s.transitions ?? []).forEach((t, index) => {
      const to = byKey.get(t.to);
      if (!from || !to) return;
      const when = t.when ? describeCondition(t.when, def.fields) : '';
      const label = when ? `${outcomeText(t.on)} · ${when}` : outcomeText(t.on);
      edges.push({
        id: edgeId(s.key, index),
        from: s.key,
        to: t.to,
        on: t.on,
        index,
        ...edgeGeometry(from, to, index),
        label,
        conditional: !!t.when,
        text: `${s.name} → ${to.name}: ${label}`,
      });
    });
  }
  const right = Math.max(0, ...nodes.map((n) => n.x + CANVAS_NODE_W));
  const bottom = Math.max(0, ...nodes.map((n) => n.y + CANVAS_NODE_H));
  return {
    nodes,
    edges,
    width: Math.max(CANVAS_MIN_W, right + CANVAS_MARGIN),
    height: Math.max(CANVAS_MIN_H, bottom + CANVAS_MARGIN),
  };
}

// ─── QUI-1252: trigger column ─────────────────────────────────────────

export const TRIGGER_NODE_W = 184;
export const TRIGGER_NODE_H = 56;
const TRIGGER_GAP_Y = 16;
const TRIGGER_PAD_X = 24;
/**
 * Width of the column of trigger nodes drawn left of the stages: the node,
 * its margin and room for the arrow. Stage positions (`ui`) are not shifted:
 * the stages surface simply starts after this column.
 */
export const TRIGGER_GUTTER = TRIGGER_NODE_W + TRIGGER_PAD_X + 64;

export interface TriggerSlot extends CanvasPoint {
  key: string;
}

export interface TriggerColumn {
  /** Top-left of each trigger node, in column coordinates. */
  slots: TriggerSlot[];
  /** One arrow per trigger to the start stage, in board coordinates (column + stages). */
  edges: { key: string; path: string }[];
  /** Height the board needs to show the column and the stages. */
  height: number;
}

/** Arrow from a trigger node to the input port of the start stage (stages start at TRIGGER_GUTTER). */
export function triggerEdgePath(slot: CanvasPoint, start: CanvasPoint): string {
  const x1 = slot.x + TRIGGER_NODE_W;
  const y1 = slot.y + TRIGGER_NODE_H / 2;
  const x2 = TRIGGER_GUTTER + start.x;
  const y2 = start.y + CANVAS_NODE_H / 2;
  const reach = Math.max(24, (x2 - x1) / 2);
  return `M ${x1} ${y1} C ${x1 + reach} ${y1}, ${x2 - reach} ${y2}, ${x2} ${y2}`;
}

/**
 * Trigger nodes stacked and centered on the start stage, each with an arrow to
 * it (no arrows while the flow has no start stage). Triggers have no saved
 * position (`triggers[]` has no `ui`): the column is always derived.
 */
export function triggerColumn(keys: readonly string[], start: CanvasPoint | null, minHeight: number): TriggerColumn {
  const total = keys.length * TRIGGER_NODE_H + Math.max(0, keys.length - 1) * TRIGGER_GAP_Y;
  const center = (start?.y ?? SLOT_START) + CANVAS_NODE_H / 2;
  const top = Math.max(SLOT_START, Math.round(center - total / 2));
  const slots = keys.map((key, i) => ({ key, x: TRIGGER_PAD_X, y: top + i * (TRIGGER_NODE_H + TRIGGER_GAP_Y) }));
  return {
    slots,
    edges: start ? slots.map((slot) => ({ key: slot.key, path: triggerEdgePath(slot, start) })) : [],
    height: Math.max(minHeight, top + total + CANVAS_MARGIN / 2),
  };
}

export function edgeId(from: string, index: number): string {
  return `${from}:${index}`;
}

/** Cubic Bézier from the output port of `from` to the input port of `to`. */
export function edgeGeometry(
  from: CanvasPoint,
  to: CanvasPoint,
  order: number,
): { path: string; labelX: number; labelY: number } {
  // The first transition goes straight; siblings fan out below and above it.
  const offset = [0, 28, -28][order % 3];
  if (from.x === to.x && from.y === to.y) {
    // Self loop above the node.
    const x1 = from.x + CANVAS_NODE_W - 24;
    const y1 = from.y;
    return {
      path: `M ${x1} ${y1} C ${x1} ${y1 - 44}, ${x1 + 56} ${y1 - 44}, ${x1 + 56} ${y1 + 16}`,
      labelX: x1 + 28,
      labelY: y1 - 36 - Math.abs(offset) / 4,
    };
  }
  const x1 = from.x + CANVAS_NODE_W;
  const y1 = from.y + CANVAS_NODE_H / 2;
  const x2 = to.x;
  const y2 = to.y + CANVAS_NODE_H / 2;
  // Forward edges between close steps keep their handles from crossing (that
  // drew a kink); backward edges keep a wide loop around the nodes.
  const reach = x2 >= x1 ? Math.max(24, (x2 - x1) / 2) : Math.max(64, Math.abs(x2 - x1) / 2);
  const c1x = x1 + reach;
  const c2x = x2 - reach;
  const c1y = y1 + offset;
  const c2y = y2 + offset;
  return {
    path: `M ${x1} ${y1} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${x2} ${y2}`,
    // Bézier at t = 0.5.
    labelX: (x1 + 3 * c1x + 3 * c2x + x2) / 8,
    labelY: (y1 + 3 * c1y + 3 * c2y + y2) / 8 - 6,
  };
}

/** Positions to save for the nodes that still use the automatic layout. */
export function missingPositions(model: CanvasModel): Record<string, CanvasPoint> {
  const out: Record<string, CanvasPoint> = {};
  for (const n of model.nodes) if (!n.placed) out[n.key] = clampPoint(n);
  return out;
}

function overlaps(a: CanvasPoint, b: CanvasPoint): boolean {
  return (
    a.x < b.x + CANVAS_NODE_W + SLOT_GAP_X / 2 &&
    b.x < a.x + CANVAS_NODE_W + SLOT_GAP_X / 2 &&
    a.y < b.y + CANVAS_NODE_H + SLOT_GAP_Y / 2 &&
    b.y < a.y + CANVAS_NODE_H + SLOT_GAP_Y / 2
  );
}

/** First free grid slot (left to right, top to bottom) for a node added by click. */
export function nextFreePosition(nodes: readonly CanvasPoint[]): CanvasPoint {
  for (let slot = 0; slot < 400; slot++) {
    const candidate = {
      x: SLOT_START + (slot % SLOT_COLUMNS) * (CANVAS_NODE_W + SLOT_GAP_X),
      y: SLOT_START + Math.floor(slot / SLOT_COLUMNS) * (CANVAS_NODE_H + SLOT_GAP_Y),
    };
    if (!nodes.some((n) => overlaps(candidate, n))) return candidate;
  }
  return { x: SLOT_START, y: SLOT_START };
}

/** Top-left corner of a node dropped with its center on `point`. */
export function dropPosition(point: CanvasPoint): CanvasPoint {
  return clampPoint({ x: point.x - CANVAS_NODE_W / 2, y: point.y - CANVAS_NODE_H / 2 });
}

/** The node under `point`, the topmost (last drawn) when several overlap. */
export function nodeAt(nodes: readonly CanvasNode[], point: CanvasPoint): CanvasNode | null {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (
      point.x >= n.x &&
      point.x <= n.x + CANVAS_NODE_W &&
      point.y >= n.y &&
      point.y <= n.y + CANVAS_NODE_H
    ) {
      return n;
    }
  }
  return null;
}

/** Outcomes a stage can be connected with (none for `end`; an AI step depends on its review). */
export function outcomesOf(stage: WorkflowStageDef): readonly string[] {
  return stageOutcomes(stage);
}

/**
 * Sets (or clears) the condition of one transition and keeps the stage valid:
 * among the transitions of the same outcome, the conditional ones stay in their
 * order and the default (no condition) goes last, as the validator requires.
 * Returns the new list and the new index of the edited transition.
 */
export function setTransitionWhen(
  transitions: readonly WorkflowTransitionDef[],
  index: number,
  when: WorkflowConditionGroup | undefined,
): { transitions: WorkflowTransitionDef[]; index: number } {
  const edited = transitions.map((t, i) => {
    if (i !== index) return t;
    const { when: _previous, ...rest } = t;
    return (when ? { ...rest, when } : rest) as WorkflowTransitionDef;
  });
  const target = edited[index];
  if (!target) return { transitions: edited, index };
  const slots = edited.map((t, i) => ({ t, i })).filter((o) => o.t.on === target.on);
  const ordered = [...slots.filter((o) => o.t.when), ...slots.filter((o) => !o.t.when)];
  const result = [...edited];
  slots.forEach((slot, k) => {
    result[slot.i] = ordered[k].t;
  });
  return { transitions: result, index: slots[ordered.findIndex((o) => o.i === index)].i };
}

/**
 * Transitions of `stage` after connecting `outcome` to `to`, plus the index of
 * the new one. Null when the connection already exists (unconditional) or the
 * stage is at its transition limit. A new branch goes before an existing
 * default (no `when`) of the same outcome so the default stays last.
 */
export function connectStages(
  stage: WorkflowStageDef,
  outcome: string,
  to: string,
): { transitions: WorkflowTransitionDef[]; index: number } | null {
  const current = stage.transitions ?? [];
  if (current.length >= WORKFLOW_LIMITS.maxTransitionsPerStage) return null;
  if (current.some((t) => t.on === outcome && t.to === to && !t.when)) return null;
  let lastOfOutcome = -1;
  current.forEach((t, i) => {
    if (t.on === outcome) lastOfOutcome = i;
  });
  const lastIsDefault = lastOfOutcome >= 0 && !current[lastOfOutcome].when;
  const index = lastIsDefault ? lastOfOutcome : lastOfOutcome >= 0 ? lastOfOutcome + 1 : current.length;
  const transitions = [...current.slice(0, index), { on: outcome, to }, ...current.slice(index)];
  return { transitions, index };
}

/**
 * QUI-1225 · Stages after adding `added` (already chained among themselves,
 * first to last) to `stages`, optionally right after `afterKey`:
 * - the selected stage has exactly one transition: it is spliced
 *   (selected → first … last → its previous target);
 * - otherwise, when its first outcome has exactly one default (no `when`)
 *   transition, that one is spliced the same way, so no existing route is
 *   shadowed; when that outcome has no default yet, a transition
 *   selected → first is added as its default;
 * - in any other case (several defaults, at the transition limit, no outcome
 *   such as `end`) nothing is connected: see `insertedAfter` to warn about it;
 * - without `afterKey` (or an unknown one) the stages are only appended.
 */
export function insertStagesAfter(
  stages: readonly WorkflowStageDef[],
  afterKey: string | null,
  added: readonly WorkflowStageDef[],
): WorkflowStageDef[] {
  const appended = [...stages, ...added];
  const selected = afterKey ? stages.find((s) => s.key === afterKey) : undefined;
  if (!selected || added.length === 0) return appended;
  const first = added[0];
  const last = added[added.length - 1];
  const current = selected.transitions ?? [];

  let nextSelected: WorkflowStageDef = selected;
  let nextLast: WorkflowStageDef = last;
  const splice = (at: number) => {
    const previous = current[at];
    nextSelected = {
      ...selected,
      transitions: current.map((t, i) => (i === at ? { ...previous, to: first.key } : t)),
    };
    const outcome = stageOutcomes(last)[0];
    if (outcome && !(last.transitions ?? []).length) {
      nextLast = { ...last, transitions: [{ on: outcome, to: previous.to }] };
    }
  };
  if (current.length === 1) {
    splice(0);
  } else {
    const outcome = outcomesOf(selected)[0];
    const defaults = current.map((t, i) => ({ t, i })).filter((o) => o.t.on === outcome && !o.t.when);
    if (defaults.length === 1) {
      splice(defaults[0].i);
    } else if (outcome && defaults.length === 0) {
      const connected = connectStages(selected, outcome, first.key);
      if (connected) nextSelected = { ...selected, transitions: connected.transitions };
    }
  }
  return appended.map((s) => (s === selected ? nextSelected : s === last ? nextLast : s));
}

/**
 * QUI-1225 · After an insertion right after `afterKey`: true when the selected
 * stage now leads to `firstKey`. False means the new stages were left
 * unconnected (see `insertStagesAfter`) and the designer should be told.
 */
export function insertedAfter(
  stages: readonly WorkflowStageDef[],
  afterKey: string,
  firstKey: string,
): boolean {
  const selected = stages.find((s) => s.key === afterKey);
  return !!selected?.transitions?.some((t) => t.to === firstKey);
}

/**
 * QUI-1225 · «Switch» of the library: two example conditional exits plus the
 * «si no» (default, last) on the first outcome of `stage`. The example exits
 * have no destination and an empty condition, so the validator marks them as
 * incomplete until the designer fills them in. A default the insertion
 * already spliced (towards the previous target) is kept as the «si no».
 */
export function withSwitchBranches(stage: WorkflowStageDef): WorkflowStageDef {
  const outcome = stageOutcomes(stage)[0];
  if (!outcome) return stage;
  const current = stage.transitions ?? [];
  const others = current.filter((t) => t.on !== outcome);
  const own = current.filter((t) => t.on === outcome);
  const fallback = own.find((t) => !t.when) ?? { on: outcome, to: '' };
  const example = (): WorkflowTransitionDef => ({ on: outcome, to: '', when: { all: [] } });
  return {
    ...stage,
    transitions: [...own.filter((t) => t.when), example(), example(), fallback, ...others],
  };
}

/**
 * Canvas positions for `count` new nodes: the first at `point` (a drop) or the
 * next free slot, the rest to its right (drop) or in the next free slots.
 */
export function positionsForNew(
  existing: readonly CanvasPoint[],
  count: number,
  point?: CanvasPoint,
): CanvasPoint[] {
  const placed: CanvasPoint[] = [];
  for (let i = 0; i < count; i++) {
    const next =
      point && i > 0
        ? clampPoint({ x: point.x + i * (CANVAS_NODE_W + SLOT_GAP_X), y: point.y })
        : point && i === 0
          ? clampPoint(point)
          : nextFreePosition([...existing, ...placed]);
    placed.push(next);
  }
  return placed;
}
