import {
  WORKFLOW_EVENT_CATALOG,
  WORKFLOW_EVENT_MODULES,
  WORKFLOW_LIMITS,
  WORKFLOW_TRIGGER_KEYS,
  WorkflowDefinitionV1,
  WorkflowEventSpec,
  WorkflowTriggerDef,
  WorkflowTriggerKey,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import { describeCron } from '../../../../../../../shared/workflows/contract/workflow-expression';
import {
  triggerCatalogKey,
  triggerSpec,
} from '../../../../../../../shared/workflows/contract/workflow-triggers';

/**
 * QUI-1258 · Trigger nodes of the editor: the event list (straight from the
 * registry: a new event there shows up here on its own), the line each node
 * shows and the pure edits of `triggers[]`. A node is identified by its `id`.
 */

/** One event of the list. */
export interface TriggerOption {
  key: WorkflowTriggerKey;
  label: string;
  description: string;
  icon: string;
  module: string;
}

export interface TriggerModuleGroup {
  label: string;
  icon: string;
  options: TriggerOption[];
}

const specOf = (key: WorkflowTriggerKey): WorkflowEventSpec => WORKFLOW_EVENT_CATALOG[key];

/** Registered icon of a trigger: its own, else the one of its module. */
export function triggerIcon(key: string): string {
  const spec = triggerSpec(key);
  return spec?.icon ?? WORKFLOW_EVENT_MODULES.find((m) => m.label === spec?.module)?.icon ?? 'zap';
}

/** Every trigger of the registry, grouped by module (order of the registry). */
export const TRIGGER_GROUPS: readonly TriggerModuleGroup[] = WORKFLOW_EVENT_MODULES.map((module) => ({
  label: module.label,
  icon: module.icon,
  options: WORKFLOW_TRIGGER_KEYS.filter((key) => specOf(key).module === module.label).map((key) => ({
    key,
    label: specOf(key).label,
    description: specOf(key).description,
    icon: triggerIcon(key),
    module: module.label,
  })),
})).filter((group) => group.options.length > 0);

/** One line under the name of the node: its schedule, its date or its module. */
export function triggerDetail(trigger: WorkflowTriggerDef): string {
  if (trigger.kind === 'schedule') {
    // The node is narrow: the time zone note lives in its configuration.
    return describeCron(trigger.cron).replace(' (hora de la tienda)', '') || trigger.cron;
  }
  if (trigger.kind === 'record_date') {
    if (!trigger.field) return 'Elige la fecha';
    return trigger.days_before === 0
      ? `El día de «${trigger.field}»`
      : `${trigger.days_before} días antes de «${trigger.field}»`;
  }
  return triggerSpec(triggerCatalogKey(trigger))?.module ?? 'Disparador';
}

/** Cron of a new schedule: Monday 8 a. m. */
export const DEFAULT_SCHEDULE_CRON = '0 8 * * 1';
const DEFAULT_DAYS_BEFORE = 30;

/** Kinds a flow may have several of; any other trigger goes once. */
const REPEATABLE: readonly WorkflowTriggerKey[] = ['schedule', 'record_date'];

/**
 * Why `key` cannot be chosen for a node of this flow, or null. `exceptId`: the
 * node whose event is being changed (its own event does not count).
 */
export function triggerBlockedReason(
  triggers: readonly WorkflowTriggerDef[] | null | undefined,
  key: WorkflowTriggerKey,
  exceptId: string | null = null,
): string | null {
  const same = (triggers ?? []).filter((t) => t.id !== exceptId && triggerCatalogKey(t) === key).length;
  if (key === 'schedule') {
    return same >= WORKFLOW_LIMITS.maxSchedules
      ? `Un flujo admite hasta ${WORKFLOW_LIMITS.maxSchedules} horarios programados.`
      : null;
  }
  return same > 0 && !REPEATABLE.includes(key) ? 'Ya está en este flujo.' : null;
}

/** A trigger of the registry with its default configuration. */
export function newTrigger(key: WorkflowTriggerKey, id: string): WorkflowTriggerDef {
  const kind = specOf(key).kind;
  switch (kind) {
    case undefined:
      return { id, kind: 'event', event: key } as WorkflowTriggerDef;
    case 'schedule':
      return { id, kind, cron: DEFAULT_SCHEDULE_CRON };
    case 'record_date':
      return { id, kind, field: '', days_before: DEFAULT_DAYS_BEFORE };
    default:
      return { id, kind };
  }
}

/**
 * The node with another event: it keeps its place and the step where it
 * enters; the rest of its configuration belonged to the previous event.
 */
export function withTriggerEvent(trigger: WorkflowTriggerDef, key: WorkflowTriggerKey): WorkflowTriggerDef {
  if (triggerCatalogKey(trigger) === key) return trigger;
  const next: WorkflowTriggerDef = { ...newTrigger(key, trigger.id ?? ''), ...(trigger.ui ? { ui: trigger.ui } : {}) };
  // A public form always starts in the start stage: that is the form it shows.
  return trigger.to && next.kind !== 'public_form' ? { ...next, to: trigger.to } : next;
}

/** First free `disparador_N`. */
export function freeTriggerId(triggers: readonly WorkflowTriggerDef[]): string {
  const used = new Set(triggers.map((t) => t?.id));
  let n = 1;
  while (used.has(`disparador_${n}`)) n++;
  return `disparador_${n}`;
}

/** Gives an id to the triggers without one (flows saved before QUI-1258) or with a repeated one. */
export function withTriggerIds(def: WorkflowDefinitionV1): WorkflowDefinitionV1 {
  if (!Array.isArray(def.triggers)) return def;
  const used = new Set<string>();
  const repeated = def.triggers.map((t) => {
    if (!t?.id || used.has(t.id)) return true;
    used.add(t.id);
    return false;
  });
  if (!repeated.includes(true)) return def;
  let n = 1;
  const triggers = def.triggers.map((t, i) => {
    // A draft may hold anything: what is not an object stays for the validator.
    if (!repeated[i] || !t || typeof t !== 'object') return t;
    while (used.has(`disparador_${n}`)) n++;
    used.add(`disparador_${n}`);
    return { ...t, id: `disparador_${n}` };
  });
  return { ...def, triggers };
}

/** «la misma venta», «el mismo cliente ni el mismo chat»: whom the anti-duplicates rule compares, or null. */
export function oncePerText(trigger: WorkflowTriggerDef): string | null {
  const labels = (triggerSpec(triggerCatalogKey(trigger))?.once_per ?? []).map((o) => o.label);
  return labels.length > 0 ? labels.join(' ni ') : null;
}
