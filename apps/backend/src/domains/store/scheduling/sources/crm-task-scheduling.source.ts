import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { localCivil, localDateString } from '../../../../common/utils/store-timezone.util';
import {
  SCHEDULING_SOURCES,
  SchedulingEvent,
  SchedulingFilters,
  SchedulingSource,
  SchedulingSourcePage,
  SchedulingStatusGroup,
  SchedulingStoreContext,
  compareSchedulingEvents,
} from '../scheduling.types';
import { scheduleRangeWhere } from './scheduled-order-scheduling.source';

/** Duración con la que una tarea ocupa el calendario (solo tiene vencimiento). */
export const CRM_TASK_EVENT_MINUTES = 30;

/** Tope de filas que esta fuente lee por consulta (un mes visible sobra). */
export const CRM_TASK_READ_CAP = 1000;

/** Estados que llegan a la Agenda: una tarea cancelada no se programa. */
type ScheduledTaskStatus = 'pending' | 'done';

export const CRM_TASK_STATUS_LABELS: Record<ScheduledTaskStatus, string> = {
  pending: 'Pendiente',
  done: 'Hecha',
};

export const CRM_TASK_STATUS_GROUP: Record<ScheduledTaskStatus, SchedulingStatusGroup> = {
  pending: 'pending',
  done: 'completed',
};

const PERSON_SELECT = { id: true, first_name: true, last_name: true } as const;

const TASK_SELECT = {
  id: true,
  title: true,
  status: true,
  due_at: true,
  customer: { select: PERSON_SELECT },
  assigned_user: { select: PERSON_SELECT },
} satisfies Prisma.crm_tasksSelect;

export type SchedulingTaskRow = Prisma.crm_tasksGetPayload<{ select: typeof TASK_SELECT }>;

type Person = { id: number; first_name: string | null; last_name: string | null } | null;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function localClock(date: Date, timezone: string): string {
  const p = localCivil(date, timezone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

function fullName(person: Person): string {
  return [person?.first_name, person?.last_name].filter(Boolean).join(' ').trim();
}

/** Grupos de estado pedidos → estados nativos de la tarea. */
function statusesFor(groups: SchedulingStatusGroup[]): ScheduledTaskStatus[] {
  return (Object.keys(CRM_TASK_STATUS_GROUP) as ScheduledTaskStatus[]).filter((status) =>
    groups.includes(CRM_TASK_STATUS_GROUP[status]),
  );
}

/**
 * Misma visibilidad que la pantalla de Tareas: sin «ver todas», solo las
 * tareas asignadas al usuario, creadas por él o donde es apoyo.
 */
export function crmTaskVisibilityWhere(
  ctx: Pick<SchedulingStoreContext, 'user_id' | 'can_see_all_tasks'>,
): Prisma.crm_tasksWhereInput {
  if (ctx.can_see_all_tasks) return {};
  return {
    OR: [
      { assigned_user_id: ctx.user_id },
      { created_by_user_id: ctx.user_id },
      { supporters: { some: { user_id: ctx.user_id } } },
    ],
  };
}

export function normalizeCrmTask(row: SchedulingTaskRow, timezone: string): SchedulingEvent {
  // Solo se leen tareas con vencimiento y sin cancelar.
  const start = row.due_at as Date;
  const end = new Date(start.getTime() + CRM_TASK_EVENT_MINUTES * 60_000);
  const status = row.status as ScheduledTaskStatus;
  const customerName = fullName(row.customer);
  const assigneeName = fullName(row.assigned_user);
  return {
    id: `crm_task:${row.id}`,
    type: 'crm_task',
    type_label: SCHEDULING_SOURCES.crm_task.label,
    source_id: row.id,
    reference: `Tarea #${row.id}`,
    title: row.title,
    start: start.toISOString(),
    end: end.toISOString(),
    date: localDateString(start, timezone),
    local_start: localClock(start, timezone),
    end_date: localDateString(end, timezone),
    local_end: localClock(end, timezone),
    status,
    status_label: CRM_TASK_STATUS_LABELS[status] ?? status,
    status_group: CRM_TASK_STATUS_GROUP[status] ?? 'pending',
    staff: row.assigned_user
      ? { id: row.assigned_user.id, name: assigneeName || `Usuario ${row.assigned_user.id}` }
      : null,
    customer: row.customer ? { id: row.customer.id, name: customerName || 'Cliente' } : null,
    order_id: null,
    detail: customerName || null,
  };
}

/**
 * Adaptador de tareas del CRM (agenda con tareas): las tareas con fecha de
 * vencimiento entran a la Agenda como eventos de 30 minutos. Las canceladas no
 * se muestran; las hechas, como completadas.
 *
 * Filtros: `assignee_ids` son usuarios responsables o de apoyo (`users.id`),
 * la misma regla que «Personas» en Tareas. `staff_ids` son prestadores de
 * servicio, otra entidad: con ese filtro las tareas no aplican, igual que los
 * pedidos programados.
 */
@Injectable()
export class CrmTaskSchedulingSource implements SchedulingSource {
  readonly type = 'crm_task' as const;

  constructor(private readonly prisma: StorePrismaService) {}

  async fetch(
    ctx: SchedulingStoreContext,
    filters: SchedulingFilters,
    take: number,
  ): Promise<SchedulingSourcePage> {
    const empty = { total: 0, events: [], truncated: false };
    if (filters.staff_ids?.length) return empty;

    const and: Prisma.crm_tasksWhereInput[] = [];
    const visibility = crmTaskVisibilityWhere(ctx);
    if (Object.keys(visibility).length) and.push(visibility);

    const statuses = filters.status_groups?.length
      ? statusesFor(filters.status_groups)
      : (Object.keys(CRM_TASK_STATUS_GROUP) as ScheduledTaskStatus[]);
    if (!statuses.length) return empty;
    and.push({ status: { in: statuses } });

    const range = scheduleRangeWhere(filters, ctx.timezone);
    and.push({ due_at: { not: null, ...(range ?? {}) } });

    if (filters.assignee_ids?.length) {
      const ids = filters.assignee_ids;
      and.push({
        OR: [
          { assigned_user_id: { in: ids } },
          { supporters: { some: { user_id: { in: ids } } } },
        ],
      });
    }

    const search = filters.search?.trim();
    if (search) {
      const contains = { contains: search, mode: 'insensitive' as const };
      and.push({
        OR: [
          { title: contains },
          { customer: { first_name: contains } },
          { customer: { last_name: contains } },
        ],
      });
    }

    const direction = filters.order === 'desc' ? 'desc' : 'asc';
    const rows = await this.prisma.crm_tasks.findMany({
      where: { AND: and },
      orderBy: [{ due_at: direction }, { id: direction }],
      take: CRM_TASK_READ_CAP + 1,
      select: TASK_SELECT,
    });
    const truncated = rows.length > CRM_TASK_READ_CAP;
    const kept = truncated ? rows.slice(0, CRM_TASK_READ_CAP) : rows;
    const events = kept
      .map((row) => normalizeCrmTask(row, ctx.timezone))
      .sort((a, b) => compareSchedulingEvents(a, b, filters.order));

    return { total: events.length, events: events.slice(0, take), truncated };
  }
}
