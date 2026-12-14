import {
  WORKFLOW_EVENT_CATALOG,
  WORKFLOW_LIMITS,
  WORKFLOW_TRIGGER_EVENTS,
  WorkflowTriggerDef,
  WorkflowTriggerEvent,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import { describeCron } from '../../../../../../../shared/workflows/contract/workflow-expression';

/**
 * QUI-1252 · Triggers as first-class nodes: the entries the library offers,
 * the trigger nodes of a flow (canvas and selection) and the pure edits of
 * `triggers[]`. The data model does not change: every edit returns a new
 * `triggers` array with the same shapes the «Disparadores» panel writes.
 */

export type TriggerKind = WorkflowTriggerDef['kind'];

/** Area that groups the triggers in the library (Spanish label, registered Lucide icon). */
export interface TriggerArea {
  key: string;
  label: string;
  icon: string;
}

/** Order of the areas in the library. */
export const TRIGGER_AREAS: readonly TriggerArea[] = [
  { key: 'general', label: 'Generales', icon: 'zap' },
  { key: 'whatsapp', label: 'WhatsApp', icon: 'message-circle' },
  { key: 'sales', label: 'Ventas', icon: 'shopping-cart' },
  { key: 'customers', label: 'Clientes', icon: 'users' },
  { key: 'inventory', label: 'Inventario', icon: 'package' },
  { key: 'bookings', label: 'Reservas', icon: 'calendar-days' },
  { key: 'invoicing', label: 'Facturación', icon: 'receipt' },
  { key: 'purchasing', label: 'Compras y proveedores', icon: 'truck' },
  { key: 'cash', label: 'Caja', icon: 'wallet' },
  { key: 'expenses', label: 'Gastos', icon: 'banknote' },
  { key: 'accounting', label: 'Contabilidad', icon: 'calculator' },
  { key: 'people', label: 'Personas y nómina', icon: 'briefcase' },
  { key: 'documents', label: 'Documentos', icon: 'file-stack' },
];

/**
 * Area and short description of every business event. Typed by the event
 * catalog, so a new event does not compile until it says where it goes.
 */
const EVENT_PRESENTATION: Record<WorkflowTriggerEvent, { area: string; description: string; icon?: string }> = {
  'whatsapp.message_received': { area: 'whatsapp', description: 'Un cliente escribe al WhatsApp de la tienda.' },
  'order.created': { area: 'sales', description: 'Se registra una venta: POS, tienda en línea o pedido del panel.' },
  // Only `processPosPayment` emits it (see the PR notes): the description says so.
  'order.paid': { area: 'sales', description: 'Una venta se cobra completa en el POS.', icon: 'hand-coins' },
  'order.status_changed': { area: 'sales', description: 'Una venta pasa a otro estado (en proceso, enviada, entregada…).' },
  'customer.created': { area: 'customers', description: 'Se registra un cliente nuevo.', icon: 'user-plus' },
  'pqr.created': { area: 'customers', description: 'Llega una petición, queja o reclamo de un cliente.', icon: 'inbox' },
  'stock.low': { area: 'inventory', description: 'Un producto llega a su punto de reorden o queda por debajo.' },
  'inventory.adjusted': { area: 'inventory', description: 'Se registra un ajuste de inventario.' },
  'inventory.transferred': { area: 'inventory', description: 'Se completa un traslado de inventario entre bodegas.' },
  'booking.created': { area: 'bookings', description: 'Se crea una reserva.' },
  'invoice.created': { area: 'invoicing', description: 'Se crea una factura.' },
  'invoice.voided': { area: 'invoicing', description: 'Se anula una factura.' },
  'credit_note.created': { area: 'invoicing', description: 'Se crea una nota crédito.' },
  'purchase_order.created': { area: 'purchasing', description: 'Se crea una orden de compra.' },
  'purchase_order.approved': { area: 'purchasing', description: 'Se aprueba una orden de compra.' },
  'purchase_order.received': { area: 'purchasing', description: 'Se recibe mercancía de una orden de compra.' },
  'supplier.created': { area: 'purchasing', description: 'Se registra un proveedor nuevo.' },
  'supplier_payment.registered': { area: 'purchasing', description: 'Se registra un pago a un proveedor.' },
  'payable.payment_registered': { area: 'purchasing', description: 'Se abona a una cuenta por pagar.' },
  'cash_session.opened': { area: 'cash', description: 'Se abre una caja.' },
  'cash_session.closed': { area: 'cash', description: 'Se cierra una caja.' },
  'expense.created': { area: 'expenses', description: 'Se registra un gasto.' },
  'expense.approved': { area: 'expenses', description: 'Se aprueba un gasto.' },
  'expense.paid': { area: 'expenses', description: 'Se paga un gasto.' },
  'journal_entry.posted': { area: 'accounting', description: 'Se contabiliza un asiento contable.' },
  'fiscal_period.closed': { area: 'accounting', description: 'Se cierra un periodo contable.' },
  'employee.created': { area: 'people', description: 'Se registra un empleado.' },
  'payroll_run.approved': { area: 'people', description: 'Se aprueba una nómina.' },
  'payroll_run.paid': { area: 'people', description: 'Se paga una nómina.' },
  'document.expiring': { area: 'documents', description: 'Un documento del expediente está por vencer.' },
};

/** One trigger the library offers. */
export interface TriggerEntry {
  /** `manual`, `public_form`, `schedule`, `webhook`, `email`, `record_date` or `event:<name>`. */
  ref: string;
  kind: TriggerKind;
  event?: WorkflowTriggerEvent;
  /** Key of its `TRIGGER_AREAS` entry. */
  area: string;
  label: string;
  description: string;
  icon: string;
}

const GENERAL_ENTRIES: readonly TriggerEntry[] = [
  {
    ref: 'manual',
    kind: 'manual',
    area: 'general',
    label: 'Inicio manual',
    description: 'Una persona inicia la solicitud desde Flujos. Siempre está disponible.',
    icon: 'mouse-pointer-click',
  },
  {
    ref: 'public_form',
    kind: 'public_form',
    area: 'general',
    label: 'Formulario público',
    description: 'Quien tenga el enlace llena el formulario de inicio, sin entrar a Vendix.',
    icon: 'globe',
  },
  {
    ref: 'schedule',
    kind: 'schedule',
    area: 'general',
    label: 'Horario programado',
    description: 'La solicitud se crea sola en los días y horas que elijas.',
    icon: 'clock',
  },
  {
    ref: 'webhook',
    kind: 'webhook',
    area: 'general',
    label: 'Webhook de entrada',
    description: 'Otro sistema (tu web, un CRM) inicia la solicitud con una llamada firmada.',
    icon: 'webhook',
  },
  {
    ref: 'email',
    kind: 'email',
    area: 'general',
    label: 'Correo entrante',
    description: 'Un correo al buzón del flujo inicia la solicitud; los adjuntos van al expediente.',
    icon: 'mail',
  },
  {
    ref: 'record_date',
    kind: 'record_date',
    area: 'general',
    label: 'Fecha de un registro',
    description: 'Unos días antes de una fecha de un registro personalizado.',
    icon: 'calendar-clock',
  },
];

const areaOf = (key: string): TriggerArea =>
  TRIGGER_AREAS.find((a) => a.key === key) ?? { key, label: key, icon: 'zap' };

export function eventEntry(event: WorkflowTriggerEvent): TriggerEntry {
  const spec = WORKFLOW_EVENT_CATALOG[event];
  const presentation = EVENT_PRESENTATION[event];
  const area = areaOf(presentation?.area ?? spec.module);
  return {
    ref: `event:${event}`,
    kind: 'event',
    event,
    area: area.key,
    label: spec.label,
    description: presentation?.description ?? spec.label,
    icon: presentation?.icon ?? area.icon,
  };
}

/** Every trigger of the library: the general ones, then the events by area (catalog order inside an area). */
export const TRIGGER_ENTRIES: readonly TriggerEntry[] = (() => {
  const events = WORKFLOW_TRIGGER_EVENTS.map(eventEntry);
  const rank = (area: string) => {
    const at = TRIGGER_AREAS.findIndex((a) => a.key === area);
    return at >= 0 ? at : TRIGGER_AREAS.length;
  };
  // Stable sort: inside an area the catalog order stays.
  return [...GENERAL_ENTRIES, ...events.map((e, i) => ({ e, i })).sort((a, b) => rank(a.e.area) - rank(b.e.area) || a.i - b.i).map(({ e }) => e)];
})();

export function triggerEntry(ref: string | null | undefined): TriggerEntry | null {
  return TRIGGER_ENTRIES.find((e) => e.ref === ref) ?? null;
}

export function triggerAreaLabel(entry: TriggerEntry): string {
  return areaOf(entry.area).label;
}

// ─── Triggers of a flow ───────────────────────────────────────────────

/** What the panel and the backend assume when a definition has no `triggers`. */
export function effectiveTriggers(triggers: readonly WorkflowTriggerDef[] | null | undefined): WorkflowTriggerDef[] {
  return triggers ? [...triggers] : [{ kind: 'manual' }];
}

/** Key of the entry a trigger belongs to (`event:<name>` or the kind). */
function entryRefOf(trigger: WorkflowTriggerDef): string {
  return trigger.kind === 'event' ? `event:${trigger.event}` : trigger.kind;
}

/** A trigger of the flow as the canvas and the selection see it. */
export interface FlowTriggerNode {
  /**
   * Selection key: `manual`, `public_form`, `webhook`, `email`,
   * `event:<name>`, `schedule:<n>` or `record_date:<n>` (n-th of its kind).
   */
  key: string;
  /** Position in `triggers[]` (-1 for the always-available manual start). */
  index: number;
  kind: TriggerKind;
  entry: TriggerEntry;
  /** One line under the name: the schedule, the record date or the area. */
  detail: string;
  /** «Inicio manual» is always available: it cannot be removed. */
  removable: boolean;
}

/** Selection key that opens the record-date section to create the first one. */
export const RECORD_DATE_NEW_KEY = 'record_date:new';

function detailOf(trigger: WorkflowTriggerDef, entry: TriggerEntry): string {
  switch (trigger.kind) {
    case 'schedule': {
      // The node is narrow: the time zone note lives in the trigger's config.
      return describeCron(trigger.cron).replace(' (hora de la tienda)', '') || trigger.cron;
    }
    case 'record_date':
      return trigger.days_before === 0
        ? `El día de «${trigger.field}»`
        : `${trigger.days_before} días antes de «${trigger.field}»`;
    case 'manual':
      return 'Siempre disponible';
    default:
      return `Disparador · ${triggerAreaLabel(entry)}`;
  }
}

/**
 * The trigger nodes of a flow, manual first (always there: a person can start
 * any flow from Flujos), then in the order of `triggers[]`.
 */
export function flowTriggerNodes(triggers: readonly WorkflowTriggerDef[] | null | undefined): FlowTriggerNode[] {
  const list = effectiveTriggers(triggers);
  const counts: Record<string, number> = {};
  const nodes: FlowTriggerNode[] = [];
  const manual = triggerEntry('manual') as TriggerEntry;
  const manualIndex = list.findIndex((t) => t.kind === 'manual');
  nodes.push({ key: 'manual', index: manualIndex, kind: 'manual', entry: manual, detail: detailOf({ kind: 'manual' }, manual), removable: false });
  list.forEach((trigger, index) => {
    if (trigger.kind === 'manual') return;
    const entry = triggerEntry(entryRefOf(trigger));
    if (!entry) return;
    const n = counts[trigger.kind] ?? 0;
    counts[trigger.kind] = n + 1;
    const key =
      trigger.kind === 'event'
        ? `event:${trigger.event}`
        : trigger.kind === 'schedule' || trigger.kind === 'record_date'
          ? `${trigger.kind}:${n}`
          : trigger.kind;
    // A repeated single trigger (invalid JSON) keeps the first node; the validator reports it.
    if (nodes.some((node) => node.key === key)) return;
    nodes.push({ key, index, kind: trigger.kind, entry, detail: detailOf(trigger, entry), removable: true });
  });
  return nodes;
}

export function findTriggerNode(
  triggers: readonly WorkflowTriggerDef[] | null | undefined,
  key: string | null | undefined,
): FlowTriggerNode | null {
  return key ? (flowTriggerNodes(triggers).find((n) => n.key === key) ?? null) : null;
}

// ─── Edits ────────────────────────────────────────────────────────────

/** Cron of a new schedule: the first preset of the panel. */
export const DEFAULT_SCHEDULE_CRON = '0 8 * * 1';

/** Singletons of a flow (the validator rejects a second one). */
const SINGLE_KINDS: readonly TriggerKind[] = ['public_form', 'webhook', 'email'];

export type TriggerAddResult =
  /** Added: save `triggers` and select `key`. */
  | { status: 'added'; triggers: WorkflowTriggerDef[]; key: string }
  /** Already in the flow: select it instead of adding a duplicate. */
  | { status: 'exists'; key: string }
  /** Needs a choice first (record date: the collection and its date field). */
  | { status: 'configure'; key: string }
  | { status: 'blocked'; reason: string };

/** Why an entry cannot be added now, or null. Existing ones are not blocked: a click selects them. */
export function triggerBlockedReason(
  triggers: readonly WorkflowTriggerDef[] | null | undefined,
  ref: string,
): string | null {
  const entry = triggerEntry(ref);
  if (!entry) return 'Este disparador ya no existe.';
  if (entry.kind === 'schedule') {
    const count = effectiveTriggers(triggers).filter((t) => t.kind === 'schedule').length;
    if (count >= WORKFLOW_LIMITS.maxSchedules) {
      return `Un flujo admite hasta ${WORKFLOW_LIMITS.maxSchedules} horarios programados.`;
    }
  }
  return null;
}

/** Key of the node the entry already has in the flow (singletons, events, manual), or null. */
export function existingTriggerKey(
  triggers: readonly WorkflowTriggerDef[] | null | undefined,
  ref: string,
): string | null {
  const entry = triggerEntry(ref);
  if (!entry) return null;
  if (entry.kind === 'manual') return 'manual';
  if (entry.kind === 'schedule' || entry.kind === 'record_date') return null;
  const key = entry.kind === 'event' ? `event:${entry.event}` : entry.kind;
  return flowTriggerNodes(triggers).some((n) => n.key === key) ? key : null;
}

/** Adds the trigger of `ref` to `triggers` (same shapes the panel writes). */
export function addTrigger(triggers: readonly WorkflowTriggerDef[] | null | undefined, ref: string): TriggerAddResult {
  const entry = triggerEntry(ref);
  if (!entry) return { status: 'blocked', reason: 'Este disparador ya no existe.' };
  const existing = existingTriggerKey(triggers, ref);
  if (existing) return { status: 'exists', key: existing };
  if (entry.kind === 'record_date') return { status: 'configure', key: RECORD_DATE_NEW_KEY };
  const blocked = triggerBlockedReason(triggers, ref);
  if (blocked) return { status: 'blocked', reason: blocked };
  const list = effectiveTriggers(triggers);
  let trigger: WorkflowTriggerDef;
  if (entry.kind === 'event' && entry.event) trigger = { kind: 'event', event: entry.event };
  else if (entry.kind === 'schedule') trigger = { kind: 'schedule', cron: DEFAULT_SCHEDULE_CRON };
  else if (SINGLE_KINDS.includes(entry.kind)) trigger = { kind: entry.kind } as WorkflowTriggerDef;
  else return { status: 'blocked', reason: 'Este disparador no se puede agregar desde la biblioteca.' };
  const next = [...list, trigger];
  const key =
    entry.kind === 'schedule'
      ? `schedule:${next.filter((t) => t.kind === 'schedule').length - 1}`
      : (existingTriggerKey(next, ref) as string);
  return { status: 'added', triggers: next, key };
}

/** `triggers` without the node `key`; the manual start stays (it is always available). */
export function removeTrigger(triggers: readonly WorkflowTriggerDef[] | null | undefined, key: string): WorkflowTriggerDef[] {
  const node = findTriggerNode(triggers, key);
  const list = effectiveTriggers(triggers);
  if (!node || !node.removable || node.index < 0) return list;
  return list.filter((_, i) => i !== node.index);
}
