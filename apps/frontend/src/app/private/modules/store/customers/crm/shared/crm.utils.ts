import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  CrmConsent,
  CrmCustomerSource,
  CrmOpenOpportunity,
  CrmPerson,
  CrmStage,
  CrmTask,
  CrmTaskMoveSkipReason,
  CrmTaskStatus,
  CrmTimelineItem,
  CrmTimelineFilter,
  personName,
} from './crm.interface';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

/** Owner/admin (`store:crm_inbox:assign`) see and assign the whole store. */
export function crmCanSeeAll(auth: AuthFacade): boolean {
  return auth.isOwner() || auth.hasPermission('store:crm_inbox:assign');
}

/** Owner or anyone with `store:crm_tasks:read_all` (or legacy `store:crm_inbox:assign`) sees all store tasks. */
export function crmCanSeeAllTasks(auth: AuthFacade): boolean {
  return (
    auth.isOwner() ||
    auth.hasPermission('store:crm_tasks:read_all') ||
    auth.hasPermission('store:crm_inbox:assign')
  );
}

export const CRM_SOURCE_LABELS: Record<CrmCustomerSource, string> = {
  pos: 'Punto de venta',
  ecommerce: 'Tienda en línea',
  whatsapp: 'WhatsApp',
  landing: 'Landing de captación',
  import: 'Importación',
  manual: 'Manual',
  referral: 'Referido',
  meta_ad: 'Anuncio de Meta',
};

export const CRM_CONSENT_LABELS: Record<CrmConsent, string> = {
  unknown: 'Sin dato (cuenta como aceptado)',
  opted_in: 'Acepta',
  opted_out: 'No acepta',
};

export const CRM_TIMELINE_META: Record<
  CrmTimelineFilter,
  { label: string; icon: string }
> = {
  order: { label: 'Pedidos', icon: 'shopping-cart' },
  payment: { label: 'Pagos', icon: 'credit-card' },
  quotation: { label: 'Cotizaciones', icon: 'file-text' },
  booking: { label: 'Reservas', icon: 'calendar' },
  message: { label: 'Mensajes', icon: 'message-circle' },
  task: { label: 'Tareas', icon: 'check-square' },
  note: { label: 'Notas', icon: 'sticky-note' },
  segment: { label: 'Segmentos', icon: 'users' },
  email: { label: 'Correos', icon: 'mail' },
  whatsapp: { label: 'WhatsApp', icon: 'message-circle' },
  other_message: { label: 'Otros mensajes', icon: 'message-square' },
  invoice: { label: 'Facturas', icon: 'receipt' },
  activity: { label: 'Llamadas y actividades', icon: 'phone' },
};

/** `datetime-local` value (browser local time) of an ISO instant. */
export function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** ISO instant of a `datetime-local` value, or null when empty. */
export function fromLocalInput(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString('es-CO', panelHour({
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }));
}

/**
 * «lunes, 4 de enero, 7:00 a. m.» in Colombian time, the one of the legal hours
 * of advertising (QUI-1495), wherever the screen is open.
 */
export function formatColombiaDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString('es-CO', {
    ...panelHour({ weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }),
    timeZone: 'America/Bogota',
  });
}

/**
 * The look of `formatDateTime` (day, short month, time) for
 * `formatPanelDateTime`: same text, in the store time zone (QUI-1219 r5 H6).
 */
export const CRM_SHORT_DATE_TIME: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  hour: 'numeric',
  minute: '2-digit',
};

/** Date-only (`YYYY-MM-DD`) shown without a timezone shift. */
export function formatDateOnly(value: string | null | undefined): string {
  if (!value) return '';
  return new Date(`${value.slice(0, 10)}T00:00:00Z`).toLocaleDateString('es-CO', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/** Support people one task admits (same cap as the API). */
export const CRM_TASK_MAX_SUPPORTERS = 10;

/**
 * Stages a task can move its opportunity to: the active stages of its board
 * except the current one and the `lost` ones (losing asks for a reason, and
 * that stays on the board). `keepStageId`, the target saved on a task being
 * edited, stays offered even when the opportunity already reached it.
 */
export function taskTargetStages(
  opportunity: CrmOpenOpportunity | null,
  keepStageId: number | null = null,
): CrmStage[] {
  if (!opportunity) return [];
  return opportunity.stages.filter(
    (stage) =>
      stage.kind !== 'lost' && (stage.id !== opportunity.stage?.id || stage.id === keepStageId),
  );
}

/** `Cotización X · Ventas · Propuesta`, as the task form lists it. */
export function openOpportunityLabel(opportunity: CrmOpenOpportunity): string {
  return [opportunity.title, opportunity.pipeline.name, opportunity.stage?.name]
    .filter(Boolean)
    .join(' · ');
}

/** The viewer helps with the task without being its assignee. */
export function isTaskSupporter(task: CrmTask, userId: number | null): boolean {
  if (userId == null || task.assigned_user?.id === userId) return false;
  return (task.support_users ?? []).some((person) => person.id === userId);
}

/** `Apoyo: Luis, Marta +1`: up to `max` support names, then how many more. */
export function supportLine(people: CrmPerson[] | null | undefined, max = 2): string {
  const list = people ?? [];
  if (!list.length) return '';
  const names = list.slice(0, max).map((person) => personName(person)).join(', ');
  const more = list.length - max;
  return `Apoyo: ${names}${more > 0 ? ` +${more}` : ''}`;
}

/** `Mueve «Oportunidad» → «Etapa»`, or empty when the task moves nothing. */
export function taskMoveLine(task: CrmTask): string {
  if (!task.opportunity || !task.move_to_stage) return '';
  return `Mueve «${task.opportunity.title}» → «${task.move_to_stage.name}»`;
}

const MOVE_SKIP_MESSAGES: Record<CrmTaskMoveSkipReason, string> = {
  opportunity_missing: 'la oportunidad ya no existe',
  opportunity_closed: 'la oportunidad ya está cerrada',
  already_in_stage: 'la oportunidad ya estaba en esa etapa',
  stage_unavailable: 'la etapa ya no está disponible',
  failed: 'no se pudo mover la oportunidad',
};

/**
 * Toast after completing a task. A task that moves its opportunity always
 * says `Tarea completada · …` with what happened; any other one says
 * `fallback` (the customer panel calls tasks "seguimientos").
 */
export function taskCompletedMessage(task: CrmTask, fallback = 'Tarea completada'): string {
  const move = task.opportunity_move;
  const next = task.next_task ? ' · siguiente tarea creada' : '';
  if (!move) return `${next ? 'Tarea completada' : fallback}${next}`;
  if (move.moved && move.stage) {
    return `Tarea completada · oportunidad movida a «${move.stage.name}»${next}`;
  }
  return `Tarea completada · ${MOVE_SKIP_MESSAGES[move.reason ?? 'failed']}${next}`;
}

/** Task status as people read it (QUI-1221). */
export const CRM_TASK_STATUS_LABEL: Record<CrmTaskStatus, string> = {
  pending: 'Pendiente',
  done: 'Completada',
  cancelled: 'Cancelada',
};

/**
 * Badge of an activity item: tasks say their status in Spanish; other kinds
 * keep the value the API sends.
 */
export function timelineStatusLabel(item: CrmTimelineItem): string | null {
  if (!item.status) return null;
  if (item.type === 'task') {
    return CRM_TASK_STATUS_LABEL[item.status as CrmTaskStatus] ?? item.status;
  }
  return item.status;
}

/** Due shortcuts of the follow-up task (QUI-1221), in days from today. */
export const NEXT_TASK_DUE_SHORTCUTS = [
  { days: 1, label: 'Mañana' },
  { days: 3, label: 'En 3 días' },
  { days: 7, label: 'En 1 semana' },
] as const;

/**
 * `datetime-local` value `days` days after `from`, at 9:00 of the browser's
 * local time (a working hour, like the shortcuts of a calendar).
 */
export function dueInDays(days: number, from: Date = new Date()): string {
  const date = new Date(from.getFullYear(), from.getMonth(), from.getDate() + days, 9, 0, 0, 0);
  return toLocalInput(date.toISOString());
}

/** Name shown for a Meta ad: its headline or «Anuncio <source_id>». */
export function adLabel(ad: { headline: string | null; source_id: string }): string {
  return ad.headline?.trim() || `Anuncio ${ad.source_id}`;
}

/** The ad link only when it is an http(s) URL; anything else gets no link. */
export function safeAdUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Investment typed by the owner: empty -> null (no investment), a number of 0
 * or more -> that number, anything else -> NaN (invalid; the UI blocks saving
 * it instead of silently clearing the stored amount).
 */
export function parseInvestmentInput(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : Number.NaN;
}

export function isInvalidAmount(value: number | null): boolean {
  return value !== null && Number.isNaN(value);
}

/** `3.25` -> «3,25x»; `null` (no investment) -> «—», never 0. */
export function formatRoas(roas: string | number | null | undefined): string {
  if (roas === null || roas === undefined || roas === '') return '—';
  const n = Number(roas);
  if (!Number.isFinite(n)) return '—';
  return `${n.toLocaleString('es-CO', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}x`;
}

/** The confirmation modal renders its message as HTML: escape user text. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Color of a pipeline stage: its own color, else the one of its kind (won,
 * lost, open). One rule for the board, the detail and the pipeline manager.
 */
export function stageDisplayColor(stage: {
  color?: string | null;
  kind?: string | null;
}): string {
  if (stage.color) return stage.color;
  if (stage.kind === 'won') return 'var(--color-success)';
  if (stage.kind === 'lost') return 'var(--color-error)';
  return 'var(--color-primary)';
}
