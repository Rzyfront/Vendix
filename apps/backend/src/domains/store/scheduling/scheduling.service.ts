import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { industryAllowsKey } from '../../../common/access/module-industries';
import {
  daysBetweenDateStrings,
  localDateString,
  resolveTimezoneCascade,
} from '../../../common/utils/store-timezone.util';
import { BookingSchedulingSource } from './sources/booking-scheduling.source';
import { ScheduledOrderSchedulingSource } from './sources/scheduled-order-scheduling.source';
import { CrmTaskSchedulingSource } from './sources/crm-task-scheduling.source';
import {
  activeStoreStaffUserWhere,
  canSeeAllCrmTasks,
} from '../customers/crm/shared/crm-access';
import { loadProviderAvailability } from './sources/provider-availability';
import { BusinessHoursService } from '../reservations/business-hours/business-hours.service';
import {
  SCHEDULING_SOURCES,
  SCHEDULING_STATUS_GROUPS,
  SCHEDULING_STATUS_GROUP_LABELS,
  SchedulingEvent,
  SchedulingEventType,
  SchedulingFilters,
  SchedulingSource,
  SchedulingStoreContext,
  compareSchedulingEvents,
} from './scheduling.types';

/** Página máxima que se arma mezclando fuentes (`page * limit`). */
export const SCHEDULING_MAX_WINDOW = 5000;
/** Rango máximo del calendario (un mes visible + bordes de semana). */
export const SCHEDULING_CALENDAR_MAX_DAYS = 62;
/** Tope de eventos por fuente en el calendario. */
export const SCHEDULING_CALENDAR_CAP = 1000;
/** Responsables de tareas que lista `sources` para el filtro. */
export const SCHEDULING_ASSIGNEES_LIMIT = 50;

export interface SchedulingAccess {
  store_id: number;
  timezone: string;
  /** Fuentes que la tienda y el usuario pueden ver, en orden fijo. */
  types: SchedulingEventType[];
  /** Usuario de la petición (visibilidad de las tareas). */
  user_id: number;
  /** Owner, super admin, `store:crm_tasks:read_all` o `store:crm_inbox:assign`. */
  can_see_all_tasks: boolean;
}

export interface SchedulingListResult {
  data: SchedulingEvent[];
  total: number;
  truncated: boolean;
  types: SchedulingEventType[];
}

interface StoreSettingsRow {
  settings: unknown;
  stores?: { industries?: string[] | null; timezone?: string | null } | null;
}

/**
 * Programación y Agenda (agenda-unificada F1): mezcla las fuentes habilitadas
 * en una lista paginada y en eventos de calendario.
 *
 * Una fuente entra solo si (1) la industria de la tienda habilita su módulo
 * (`MODULE_INDUSTRIES`), (2) el usuario tiene el permiso de lectura del módulo
 * dueño y (3) para pedidos programados, la tienda los tiene activos. Si falta
 * algo la fuente se omite; nunca responde 403 por una sola fuente.
 *
 * Las tareas del CRM (`crm_task`) entran con `store:crm_tasks:manage` y
 * respetan la misma visibilidad que la pantalla de Tareas.
 */
@Injectable()
export class SchedulingService {
  private readonly sources: Record<SchedulingEventType, SchedulingSource>;

  constructor(
    private readonly prisma: StorePrismaService,
    bookings: BookingSchedulingSource,
    scheduledOrders: ScheduledOrderSchedulingSource,
    crmTasks: CrmTaskSchedulingSource,
    private readonly businessHours: BusinessHoursService,
  ) {
    this.sources = {
      booking: bookings,
      scheduled_order: scheduledOrders,
      crm_task: crmTasks,
    };
  }

  async resolveAccess(): Promise<SchedulingAccess> {
    const ctx = RequestContextService.getContext();
    if (!ctx?.store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const row = (await this.prisma.store_settings.findFirst({
      where: { store_id: ctx.store_id },
      select: { settings: true, stores: { select: { industries: true, timezone: true } } },
    })) as StoreSettingsRow | null;
    const settings = (row?.settings ?? {}) as {
      general?: { timezone?: string | null };
      scheduled_orders?: { enabled?: boolean };
    };
    const industries = row?.stores?.industries ?? [];
    const permissions = ctx.permissions ?? [];
    const canRead = (permission: string) =>
      ctx.is_super_admin === true || permissions.includes(permission);

    const types = (Object.keys(SCHEDULING_SOURCES) as SchedulingEventType[]).filter((type) => {
      const source = SCHEDULING_SOURCES[type];
      if (!industryAllowsKey(source.module_key, industries)) return false;
      if (!canRead(source.permission)) return false;
      if (type === 'scheduled_order' && settings.scheduled_orders?.enabled !== true) return false;
      // Sin usuario no hay con qué acotar la visibilidad de las tareas.
      if (type === 'crm_task' && !ctx.user_id) return false;
      return true;
    });

    return {
      store_id: ctx.store_id,
      timezone: resolveTimezoneCascade(row?.stores?.timezone, settings.general?.timezone),
      types,
      user_id: ctx.user_id ?? 0,
      can_see_all_tasks: canSeeAllCrmTasks(ctx),
    };
  }

  /**
   * Lo que la pantalla necesita para armar filtros: tipos, estados, personal
   * (prestadores) y responsables de tareas (usuarios).
   */
  async getSources() {
    const access = await this.resolveAccess();
    const assignees = access.types.includes('crm_task') ? await this.taskAssignees() : [];
    const staff = access.types.includes('booking')
      ? await this.prisma.service_providers.findMany({
          where: { is_active: true },
          orderBy: [{ sort_order: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            display_name: true,
            user: { select: { first_name: true, last_name: true } },
          },
        })
      : [];
    return {
      timezone: access.timezone,
      today: localDateString(new Date(), access.timezone),
      types: access.types.map((type) => ({
        value: type,
        label: SCHEDULING_SOURCES[type].label,
      })),
      status_groups: SCHEDULING_STATUS_GROUPS.map((value) => ({
        value,
        label: SCHEDULING_STATUS_GROUP_LABELS[value],
      })),
      staff: staff.map((provider) => ({
        id: provider.id,
        name:
          provider.display_name?.trim() ||
          [provider.user?.first_name, provider.user?.last_name].filter(Boolean).join(' ').trim() ||
          `Proveedor ${provider.id}`,
      })),
      assignees,
    };
  }

  /**
   * Personal activo con permiso de tareas (los mismos a quienes se puede
   * asignar una tarea), por nombre. `store_users` ya va acotado a la tienda.
   */
  private async taskAssignees(): Promise<{ id: number; name: string }[]> {
    const rows = await this.prisma.store_users.findMany({
      where: { user: activeStoreStaffUserWhere(SCHEDULING_SOURCES.crm_task.permission) },
      select: { user: { select: { id: true, first_name: true, last_name: true } } },
      orderBy: [{ user: { first_name: 'asc' } }, { user_id: 'asc' }],
      take: SCHEDULING_ASSIGNEES_LIMIT,
    });
    return rows.map(({ user }) => ({
      id: user.id,
      name:
        [user.first_name, user.last_name].filter(Boolean).join(' ').trim() ||
        `Usuario ${user.id}`,
    }));
  }

  /**
   * Lista paginada en servidor sobre varias fuentes: cada fuente devuelve su
   * total y sus primeras `page * limit` filas ya ordenadas; se mezclan y se
   * corta la página pedida. Exacto mientras `page * limit` no supere
   * `SCHEDULING_MAX_WINDOW`.
   */
  async list(
    filters: SchedulingFilters,
    page: number,
    limit: number,
  ): Promise<SchedulingListResult> {
    const window = page * limit;
    if (window > SCHEDULING_MAX_WINDOW) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'La página pedida está muy lejos: acota la búsqueda con fechas o filtros.',
      );
    }
    const access = await this.resolveAccess();
    const types = this.selectedTypes(access, filters);
    const ctx = this.storeContext(access);
    const pages = await Promise.all(
      types.map((type) => this.sources[type].fetch(ctx, filters, window)),
    );
    const merged = pages
      .flatMap((p) => p.events)
      .sort((a, b) => compareSchedulingEvents(a, b, filters.order));
    return {
      data: merged.slice((page - 1) * limit, window),
      total: pages.reduce((sum, p) => sum + p.total, 0),
      truncated: pages.some((p) => p.truncated),
      types: access.types,
    };
  }

  /** Eventos de un rango local (calendario), sin paginar y con tope por fuente. */
  async calendar(filters: SchedulingFilters & { from: string; to: string }) {
    const span = daysBetweenDateStrings(filters.from, filters.to);
    if (span < 0 || span > SCHEDULING_CALENDAR_MAX_DAYS) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `El rango del calendario debe tener entre 1 y ${SCHEDULING_CALENDAR_MAX_DAYS + 1} días.`,
      );
    }
    const access = await this.resolveAccess();
    const types = this.selectedTypes(access, filters);
    const ctx = this.storeContext(access);
    const pages = await Promise.all(
      types.map((type) =>
        this.sources[type].fetch(ctx, { ...filters, order: 'asc' }, SCHEDULING_CALENDAR_CAP),
      ),
    );
    // Requisito de prestadores: con el filtro de personal, la Agenda pinta el
    // horario de cada prestador, sus bloqueos y excepciones (mismas reglas que
    // Reservas). Solo si las reservas están habilitadas para la tienda.
    const availability =
      filters.staff_ids?.length && access.types.includes('booking')
        ? await loadProviderAvailability(
            this.prisma,
            this.businessHours,
            access.store_id,
            filters.staff_ids,
            filters.from,
            filters.to,
          )
        : [];
    return {
      data: pages
        .flatMap((p) => p.events)
        .sort((a, b) => compareSchedulingEvents(a, b, 'asc')),
      truncated: pages.some((p) => p.truncated || p.total > p.events.length),
      types: access.types,
      availability,
    };
  }

  private storeContext(access: SchedulingAccess): SchedulingStoreContext {
    return {
      store_id: access.store_id,
      timezone: access.timezone,
      user_id: access.user_id,
      can_see_all_tasks: access.can_see_all_tasks,
    };
  }

  /** Tipos pedidos ∩ tipos habilitados. Sin filtro = todos los habilitados. */
  private selectedTypes(
    access: SchedulingAccess,
    filters: SchedulingFilters,
  ): SchedulingEventType[] {
    if (!filters.types?.length) return access.types;
    return access.types.filter((type) => filters.types!.includes(type));
  }
}
