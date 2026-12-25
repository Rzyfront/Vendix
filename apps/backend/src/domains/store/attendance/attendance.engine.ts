import { Injectable } from '@nestjs/common';
import type {
  attendance_exclusions,
  attendance_records,
  attendance_workdays,
  Prisma,
} from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import {
  dateOnlyString,
  resolveStoreTimezoneOrDefault,
} from '../../../common/utils/store-timezone.util';
import {
  CUSTOMER_ROLE_NAME,
  storeStaffWhere,
} from '../../../common/utils/vendix-user.util';
import { SubscriptionGateConfig } from '../subscriptions/config/subscription-gate.config';
import { subscriptionStateToGateMode } from '../subscriptions/services/subscription-access.service';
import { ATTENDANCE_LOCK_KEY, MAX_BACKFILL_DAYS } from './attendance.constants';
import {
  addDays,
  dateColumn,
  DaySchedule,
  defaultRules,
  isScored,
  judge,
  Judgement,
  mustMark,
  planWorkday,
  StaffMember,
  workDateAt,
  workedMinutes,
  WorkdayRules,
} from './attendance-rules';

export type AttendanceTx = Prisma.TransactionClient;

/** Lo que `JwtStrategy` deja en `req.user` y usa este módulo. */
export interface AttendanceActor {
  id: number;
  store_id?: number | null;
}

export interface AttendanceConfig {
  enabled_at: Date | null;
  place_label: string | null;
  latitude: number | null;
  longitude: number | null;
  radius_m: number;
  rules: WorkdayRules;
  role_ids: number[];
  user_ids: number[];
}

export interface AttendanceStore {
  id: number;
  organization_id: number;
  /** Inactiva o suspendida por suscripción: nadie puede marcar ni queda ausente. */
  can_mark: boolean;
  /** Suspendida por suscripción: el servidor rechaza toda marca. */
  suspended: boolean;
  enabled: boolean;
  tz: string;
  config: AttendanceConfig | null;
}

/** Días de una persona cubiertos por una exclusión: se ven, pero no se juzgan. */
export interface ExcludedDays {
  user_id: number;
  work_date: { gte: Date; lte?: Date };
}

export function personName(user: {
  first_name: string | null;
  last_name: string | null;
  username?: string | null;
}): string {
  return (
    [user.first_name, user.last_name].filter(Boolean).join(' ').trim() ||
    user.username ||
    'Usuario'
  );
}

/**
 * QUI-1375 · Jornadas de una tienda: abre la actual, cierra salidas olvidadas y
 * escribe ausencias. Da el mismo resultado lo llame el proceso programado o una
 * consulta, y las veces que sea.
 *
 * Usa el cliente global con `store_id` explícito en cada consulta: el proceso
 * programado no tiene contexto de tienda.
 */
@Injectable()
export class AttendanceEngine {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly gate: SubscriptionGateConfig,
  ) {}

  async storeOf(actor: AttendanceActor): Promise<AttendanceStore> {
    const store = actor.store_id ? await this.store(actor.store_id) : null;
    if (!store) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store;
  }

  async store(
    storeId: number,
    client: Pick<
      AttendanceTx,
      'stores' | 'store_settings' | 'store_subscriptions'
    > = this.prisma,
  ): Promise<AttendanceStore | null> {
    const row = await client.stores.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        organization_id: true,
        is_active: true,
        attendance_enabled: true,
        attendance_settings: true,
      },
    });
    if (!row) return null;
    const saved = row.attendance_settings;
    const enabled = row.attendance_enabled && !!saved;
    const suspended = enabled && (await this.suspended(row.id, client));
    return {
      id: row.id,
      organization_id: row.organization_id,
      can_mark: row.is_active && !suspended,
      suspended,
      enabled,
      tz: await resolveStoreTimezoneOrDefault(
        // Con el candado puesto se lee por la misma conexión: pedir otra con
        // muchas personas marcando a la vez agotaría las disponibles.
        client as unknown as Parameters<
          typeof resolveStoreTimezoneOrDefault
        >[0],
        row.id,
      ),
      config: saved && {
        enabled_at: saved.enabled_at,
        place_label: saved.place_label,
        latitude: saved.latitude === null ? null : Number(saved.latitude),
        longitude: saved.longitude === null ? null : Number(saved.longitude),
        radius_m: saved.radius_m,
        rules: {
          renewal_time: saved.renewal_time,
          auto_close_hours: saved.auto_close_hours,
          schedule: saved.schedule as unknown as DaySchedule[],
        },
        role_ids: saved.role_ids,
        user_ids: saved.user_ids,
      },
    };
  }

  /**
   * La misma regla con la que `StoreOperationsGuard` rechaza las marcas. Se lee
   * por la conexión recibida: el servicio de acceso pediría otra con el candado
   * puesto.
   */
  private async suspended(
    storeId: number,
    client: Pick<AttendanceTx, 'store_subscriptions'>,
  ): Promise<boolean> {
    if (!this.gate.isEnforce()) return false;
    const subscription = await client.store_subscriptions.findUnique({
      where: { store_id: storeId },
      select: { state: true },
    });
    return (
      !subscription ||
      subscriptionStateToGateMode(subscription.state, undefined).mode ===
        'block'
    );
  }

  /** Toda escritura de asistencia de una tienda pasa por este candado. */
  locked<T>(
    storeId: number,
    work: (tx: AttendanceTx) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx: AttendanceTx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ATTENDANCE_LOCK_KEY}::integer, ${storeId}::integer)`;
        return work(tx);
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }

  currentWorkday(
    client: Pick<AttendanceTx, 'attendance_workdays'>,
    storeId: number,
    now: Date,
  ): Promise<attendance_workdays | null> {
    return client.attendance_workdays.findFirst({
      where: {
        store_id: storeId,
        starts_at: { lte: now },
        ends_at: { gt: now },
      },
      orderBy: { work_date: 'desc' },
    });
  }

  /** Aplica las reglas pendientes y devuelve la jornada en curso. */
  async refresh(
    store: AttendanceStore,
    now: Date,
  ): Promise<attendance_workdays | null> {
    const [current, overdue, unfinished] = await Promise.all([
      this.currentWorkday(this.prisma, store.id, now),
      this.prisma.attendance_records.findFirst({
        where: { store_id: store.id, ...this.overdueWhere(now) },
        select: { id: true },
      }),
      this.prisma.attendance_workdays.findFirst({
        where: { store_id: store.id, ...this.unfinishedWhere(now) },
        select: { id: true },
      }),
    ]);
    const settled = current
      ? !this.rosterDue(store, current, now)
      : !store.enabled;
    if (settled && !overdue && !unfinished) return current;
    return this.locked(store.id, async (tx) => {
      const fresh = (await this.store(store.id, tx)) ?? store;
      return this.roll(tx, fresh, now);
    });
  }

  /** Tiendas con algo que cerrar o con la función encendida. */
  async storesToRefresh(now: Date): Promise<number[]> {
    const [on, overdue, unfinished] = await Promise.all([
      this.prisma.stores.findMany({
        where: { attendance_enabled: true },
        select: { id: true },
      }),
      this.prisma.attendance_records.findMany({
        where: this.overdueWhere(now),
        distinct: ['store_id'],
        select: { store_id: true },
      }),
      this.prisma.attendance_workdays.findMany({
        where: this.unfinishedWhere(now),
        distinct: ['store_id'],
        select: { store_id: true },
      }),
    ]);
    return [
      ...new Set([
        ...on.map(({ id }) => id),
        ...[...overdue, ...unfinished].map(({ store_id }) => store_id),
      ]),
    ];
  }

  /** Solo dentro de {@link locked}. */
  async roll(
    tx: AttendanceTx,
    store: AttendanceStore,
    now: Date,
  ): Promise<attendance_workdays | null> {
    await this.closeOverdue(tx, store.id, now);
    await this.openWorkdays(tx, store, now);
    await this.finishWorkdays(tx, store, now);
    const current = await this.currentWorkday(tx, store.id, now);
    return current && this.rosterDue(store, current, now)
      ? this.takeRoster(tx, store, current, now)
      : current;
  }

  /** Cierra una asistencia a su hora programada y lo deja en el libro. */
  async closeAutomatically(
    tx: AttendanceTx,
    record: Pick<
      attendance_records,
      'id' | 'store_id' | 'check_in_at' | 'check_out_at'
    >,
    at: Date,
    workdayEndsAt: Date,
  ): Promise<void> {
    const source = at >= workdayEndsAt ? 'auto_renewal' : 'auto_hours';
    await tx.attendance_records.update({
      where: { id: record.id },
      data: {
        check_out_at: at,
        check_out_source: source,
        worked_minutes: workedMinutes(record.check_in_at, at),
      },
    });
    await tx.attendance_marks.create({
      data: {
        store_id: record.store_id,
        record_id: record.id,
        kind: 'check_out',
        source,
        at,
        previous_at: record.check_out_at,
      },
    });
  }

  async staff(
    client: Pick<AttendanceTx, 'users'>,
    store: Pick<AttendanceStore, 'id' | 'organization_id'>,
    userId?: number,
  ): Promise<StaffMember[]> {
    const users = await client.users.findMany({
      where: {
        AND: [storeStaffWhere(store.id, store.organization_id)],
        state: { notIn: ['inactive', 'suspended', 'archived'] },
        ...(userId === undefined ? {} : { id: userId }),
      },
      orderBy: [{ first_name: 'asc' }, { last_name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        first_name: true,
        last_name: true,
        username: true,
        created_at: true,
        user_roles: {
          where: {
            OR: [{ store_id: null }, { store_id: store.id }],
            roles: { name: { not: CUSTOMER_ROLE_NAME } },
          },
          select: { roles: { select: { id: true, name: true } } },
        },
      },
    });
    return users.map((user) => ({
      id: user.id,
      name: personName(user),
      created_at: user.created_at,
      roles: user.user_roles.flatMap(({ roles }) => (roles ? [roles] : [])),
    }));
  }

  exclusions(
    client: Pick<AttendanceTx, 'attendance_exclusions'>,
    storeId: number,
    userId?: number,
  ): Promise<attendance_exclusions[]> {
    return client.attendance_exclusions.findMany({
      where: {
        store_id: storeId,
        removed_at: null,
        ...(userId === undefined ? {} : { user_id: userId }),
      },
      orderBy: { id: 'asc' },
    });
  }

  /**
   * Sin «Desde», una exclusión vale a partir del día en que se puso: lo ya
   * reportado no cambia.
   */
  excludedDays(
    { config, tz }: AttendanceStore,
    exclusions: attendance_exclusions[],
  ): ExcludedDays[] {
    const rules = config?.rules ?? defaultRules();
    return exclusions.map((row) => ({
      user_id: row.user_id,
      work_date: {
        gte: row.starts_on ?? dateColumn(workDateAt(row.created_at, rules, tz)),
        ...(row.ends_on && { lte: row.ends_on }),
      },
    }));
  }

  /** Resultado de una entrada guardada, igual para todas las pantallas. */
  judge(
    store: AttendanceStore,
    record: Pick<
      attendance_records,
      | 'user_id'
      | 'work_date'
      | 'check_in_at'
      | 'expected_start_at'
      | 'late_minutes'
    >,
    workday: attendance_workdays,
    personCreatedAt: Date | null,
    excluded: ExcludedDays[],
  ): Judgement {
    return judge({
      record,
      workday,
      excluded: excluded.some(
        ({ user_id, work_date: { gte, lte } }) =>
          user_id === record.user_id &&
          record.work_date >= gte &&
          (!lte || record.work_date <= lte),
      ),
      person_created_at: personCreatedAt,
      enabled_at: store.config?.enabled_at ?? null,
    });
  }

  /** Llegó la hora de entrada y falta anotar quiénes debían marcar. */
  private rosterDue(
    store: AttendanceStore,
    day: attendance_workdays,
    now: Date,
  ): boolean {
    return (
      store.enabled &&
      day.is_workday &&
      !day.is_partial &&
      !day.roster_at &&
      !!day.expected_start_at &&
      day.expected_start_at <= now
    );
  }

  private async takeRoster(
    tx: AttendanceTx,
    store: AttendanceStore,
    day: attendance_workdays,
    now: Date,
  ): Promise<attendance_workdays> {
    const { config } = store;
    if (!config) return day;
    if (!store.can_mark) {
      // A la hora de entrada nadie podía marcar: ese día no se juzga.
      return tx.attendance_workdays.update({
        where: { id: day.id },
        data: { is_partial: true },
      });
    }
    const [people, exclusions] = await Promise.all([
      this.staff(tx, store),
      this.exclusions(tx, store.id),
    ]);
    const date = dateOnlyString(day.work_date);
    return tx.attendance_workdays.update({
      where: { id: day.id },
      data: {
        roster_at: now,
        roster_user_ids: people
          .filter(
            (person) =>
              isScored(person, day) &&
              mustMark(person, config, date, exclusions),
          )
          .map(({ id }) => id),
      },
    });
  }

  private overdueWhere(now: Date) {
    return {
      check_in_at: { not: null },
      check_out_at: null,
      auto_close_at: { lte: now },
    } satisfies Prisma.attendance_recordsWhereInput;
  }

  private unfinishedWhere(now: Date) {
    return {
      finalized_at: null,
      ends_at: { lte: now },
    } satisfies Prisma.attendance_workdaysWhereInput;
  }

  private async closeOverdue(tx: AttendanceTx, storeId: number, now: Date) {
    const overdue = await tx.attendance_records.findMany({
      where: { store_id: storeId, ...this.overdueWhere(now) },
      include: { attendance_workdays: { select: { ends_at: true } } },
    });
    for (const record of overdue) {
      await this.closeAutomatically(
        tx,
        record,
        record.auto_close_at as Date,
        record.attendance_workdays.ends_at,
      );
    }
  }

  /** Abre la jornada actual y las que faltan si el proceso estuvo detenido. */
  private async openWorkdays(
    tx: AttendanceTx,
    store: AttendanceStore,
    now: Date,
  ) {
    const enabledAt = store.config?.enabled_at;
    if (!store.enabled || !store.config || !enabledAt) return;
    const { rules } = store.config;
    const last = await tx.attendance_workdays.findFirst({
      where: { store_id: store.id },
      orderBy: { work_date: 'desc' },
    });
    if (last && now < last.ends_at) return;

    const today = workDateAt(now, rules, store.tz);
    const candidates = [
      workDateAt(enabledAt, rules, store.tz),
      addDays(today, 1 - MAX_BACKFILL_DAYS),
      ...(last ? [addDays(dateOnlyString(last.work_date), 1)] : []),
    ];
    let previousEnd = last?.ends_at ?? null;
    const data: Prisma.attendance_workdaysCreateManyInput[] = [];
    for (
      let date = candidates.sort()[candidates.length - 1];
      date <= today;
      date = addDays(date, 1)
    ) {
      const { work_date, ...plan } = planWorkday(date, rules, store.tz);
      const starts_at =
        previousEnd && previousEnd > plan.starts_at
          ? previousEnd
          : plan.starts_at;
      if (starts_at >= plan.ends_at) continue;
      const expected = plan.expected_start_at;
      data.push({
        ...plan,
        store_id: store.id,
        work_date: dateColumn(work_date),
        starts_at,
        // Encendida tarde, o la entrada cayó en la jornada anterior por un
        // cambio de horario: ese día no se juzga.
        is_partial:
          !!expected && (enabledAt > expected || starts_at > expected),
      });
      previousEnd = plan.ends_at;
    }
    if (data.length > 0) {
      await tx.attendance_workdays.createMany({ data, skipDuplicates: true });
    }
  }

  /** Escribe la ausencia de quien debía marcar en cada jornada terminada. */
  private async finishWorkdays(
    tx: AttendanceTx,
    store: AttendanceStore,
    now: Date,
  ) {
    const ended = await tx.attendance_workdays.findMany({
      where: { store_id: store.id, ...this.unfinishedWhere(now) },
      orderBy: { work_date: 'asc' },
    });
    if (ended.length === 0) return;
    const { config } = store;
    // Tienda inactiva o suspendida: nadie puede marcar, no hay ausencias.
    const judged =
      store.can_mark && ended.some((day) => day.is_workday && !day.is_partial);
    const [people, exclusions] =
      judged && config
        ? await Promise.all([
            this.staff(tx, store),
            this.exclusions(tx, store.id),
          ])
        : [[], []];
    for (const day of ended) {
      const date = dateOnlyString(day.work_date);
      const absent = config
        ? people.filter(
            (person) =>
              isScored(person, day) &&
              mustMark(person, config, date, exclusions),
          )
        : [];
      if (absent.length > 0) {
        // La clave (jornada, persona) deja intacto a quien sí marcó.
        await tx.attendance_records.createMany({
          data: absent.map((person) => ({
            store_id: store.id,
            workday_id: day.id,
            user_id: person.id,
            work_date: day.work_date,
            expected_start_at: day.expected_start_at,
            tolerance_minutes: day.tolerance_minutes,
          })),
          skipDuplicates: true,
        });
      }
      await tx.attendance_workdays.update({
        where: { id: day.id },
        data: { finalized_at: now },
      });
    }
  }
}
