import { Injectable } from '@nestjs/common';
import type { attendance_workdays, Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  AuditAction,
  AuditResource,
  AuditService,
} from '../../../common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { dateOnlyString } from '../../../common/utils/store-timezone.util';
import { CUSTOMER_ROLE_NAME } from '../../../common/utils/vendix-user.util';
import {
  AUTO_CLOSE_MAX_HOURS,
  AUTO_CLOSE_MIN_HOURS,
  DEFAULT_RADIUS_M,
  RADIUS_MAX_M,
  RADIUS_MIN_M,
} from './attendance.constants';
import {
  AttendanceActor,
  AttendanceConfig,
  AttendanceEngine,
  AttendanceStore,
  AttendanceTx,
  personName,
} from './attendance.engine';
import {
  autoCloseAt,
  checkPosition,
  dateColumn,
  defaultRules,
  distanceText,
  ExclusionRange,
  planWorkday,
  scheduleProblems,
  StaffMember,
  WorkdayPlan,
} from './attendance-rules';
import {
  CreateExclusionDto,
  SaveAttendanceSettingsDto,
  TestLocationDto,
} from './dto';

/** QUI-1375 · Configuración de Asistencia y personas excluidas. */
@Injectable()
export class AttendanceSettingsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly engine: AttendanceEngine,
    private readonly audit: AuditService,
  ) {}

  async get(actor: AttendanceActor) {
    const store = await this.engine.storeOf(actor);
    const [roles, people, address] = await Promise.all([
      this.roleOptions(this.prisma, store),
      this.engine.staff(this.prisma, store),
      this.prisma.addresses.findFirst({
        where: {
          store_id: store.id,
          latitude: { not: null },
          longitude: { not: null },
        },
        orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
        select: { address_line1: true, latitude: true, longitude: true },
      }),
    ]);
    const settings = this.view(store);
    return {
      settings: {
        ...settings,
        // Quien ya no trabaja aquí, o un rol borrado, no se puede ver ni quitar.
        role_ids: settings.role_ids.filter((id) =>
          roles.some((role) => role.id === id),
        ),
        user_ids: settings.user_ids.filter((id) =>
          people.some((person) => person.id === id),
        ),
      },
      timezone: store.tz,
      roles,
      people: people.map(({ id, name }) => ({ id, name })),
      /** Dirección de la tienda, para proponerla como punto. */
      suggested_place: address && {
        label: address.address_line1,
        latitude: Number(address.latitude),
        longitude: Number(address.longitude),
      },
      limits: {
        radius_min_m: RADIUS_MIN_M,
        radius_max_m: RADIUS_MAX_M,
        auto_close_min_hours: AUTO_CLOSE_MIN_HOURS,
        auto_close_max_hours: AUTO_CLOSE_MAX_HOURS,
      },
    };
  }

  async save(actor: AttendanceActor, dto: SaveAttendanceSettingsDto) {
    const { id } = await this.engine.storeOf(actor);
    const { before, after } = await this.engine.locked(id, async (tx) => {
      const store = (await this.engine.store(id, tx)) as AttendanceStore;
      const now = new Date();
      // Lo pendiente se resuelve con las reglas que regían.
      const workday = await this.engine.roll(tx, store, now);
      const people = await this.engine.staff(tx, store);
      const config = await this.validated(tx, store, people, dto);
      config.enabled_at =
        dto.enabled && !store.enabled
          ? now
          : (store.config?.enabled_at ?? null);

      const row = {
        enabled_at: config.enabled_at,
        place_label: config.place_label,
        latitude: config.latitude,
        longitude: config.longitude,
        radius_m: config.radius_m,
        renewal_time: config.rules.renewal_time,
        auto_close_hours: config.rules.auto_close_hours,
        schedule: config.rules.schedule as unknown as Prisma.InputJsonValue,
        role_ids: config.role_ids,
        user_ids: config.user_ids,
        updated_by: actor.id,
      };
      await tx.attendance_settings.upsert({
        where: { store_id: id },
        create: { store_id: id, ...row },
        update: row,
      });
      if (store.enabled !== dto.enabled) {
        await tx.stores.update({
          where: { id },
          data: { attendance_enabled: dto.enabled },
        });
      }
      const next: AttendanceStore = { ...store, enabled: dto.enabled, config };
      if (workday) {
        await this.applyToCurrent(tx, next, workday, now);
      }
      await this.engine.roll(tx, next, now);
      return { before: this.view(store), after: this.view(next) };
    });
    await this.log(actor, id, before, after);
    return this.get(actor);
  }

  /** «Estás a 35 m, dentro del rango». */
  async test(actor: AttendanceActor, dto: TestLocationDto) {
    const { config } = await this.engine.storeOf(actor);
    const saved =
      config && config.latitude !== null && config.longitude !== null
        ? {
            latitude: config.latitude,
            longitude: config.longitude,
            radius_m: config.radius_m,
          }
        : null;
    const place = dto.place ?? saved;
    if (!place) {
      throw this.invalid('Elige primero el punto de referencia.');
    }
    const check = checkPosition(dto, place, new Date());
    if (check.verdict === 'location_required') {
      throw new VendixHttpException(
        ErrorCodes.ATTENDANCE_LOCATION_REQUIRED_001,
        'Activa la ubicación para poder probar.',
      );
    }
    const distance = distanceText(check.distance_m ?? 0);
    const message = {
      in_range: `Estás a ${distance}, dentro del rango.`,
      out_of_range: `Estás a ${distance}, fuera del rango de ${distanceText(place.radius_m)}.`,
      low_accuracy:
        'Tu ubicación no es precisa todavía. Espera unos segundos e intenta de nuevo.',
    }[check.verdict];
    return {
      in_range: check.verdict === 'in_range',
      verdict: check.verdict,
      distance_m: check.distance_m,
      accuracy_m: check.accuracy_m,
      radius_m: place.radius_m,
      message,
    };
  }

  async exclusions(actor: AttendanceActor) {
    const store = await this.engine.storeOf(actor);
    const rows = await this.prisma.attendance_exclusions.findMany({
      where: { store_id: store.id, removed_at: null },
      orderBy: { id: 'desc' },
      include: {
        users: {
          select: { first_name: true, last_name: true, username: true },
        },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      user_id: row.user_id,
      user_name: personName(row.users),
      starts_on: row.starts_on && dateOnlyString(row.starts_on),
      ends_on: row.ends_on && dateOnlyString(row.ends_on),
      reason: row.reason,
      created_at: row.created_at,
    }));
  }

  async exclude(actor: AttendanceActor, dto: CreateExclusionDto) {
    const store = await this.engine.storeOf(actor);
    const starts_on = dto.starts_on ? dateColumn(dto.starts_on) : null;
    const ends_on = dto.ends_on ? dateColumn(dto.ends_on) : null;
    await this.engine.locked(store.id, async (tx) => {
      const [person] = await this.engine.staff(tx, store, dto.user_id);
      if (!person) {
        throw this.notFound('Esa persona no trabaja en esta tienda.');
      }
      const active = await this.engine.exclusions(tx, store.id, dto.user_id);
      if (active.some((row) => overlaps(row, { starts_on, ends_on }))) {
        throw this.invalid(
          'Esta persona ya está excluida en esas fechas. Quita esa exclusión para cambiarla.',
        );
      }
      await tx.attendance_exclusions.create({
        data: {
          store_id: store.id,
          user_id: dto.user_id,
          starts_on,
          ends_on,
          reason: dto.reason?.trim() || null,
          created_by: actor.id,
        },
      });
    });
    await this.log(actor, store.id, null, { excluded: { ...dto } });
    return this.exclusions(actor);
  }

  /** La fila se conserva: solo deja de aplicar. */
  async removeExclusion(actor: AttendanceActor, id: number) {
    const store = await this.engine.storeOf(actor);
    const removed = await this.engine.locked(store.id, async (tx) => {
      const now = new Date();
      // Primero se anota a quién se juzga hoy con la exclusión todavía puesta.
      const fresh = (await this.engine.store(store.id, tx)) ?? store;
      await this.engine.roll(tx, fresh, now);
      const row = await tx.attendance_exclusions.findFirst({
        where: { id, store_id: store.id, removed_at: null },
      });
      if (!row) throw this.notFound('Esta exclusión ya no está vigente.');
      await tx.attendance_exclusions.update({
        where: { id },
        data: { removed_at: now, removed_by: actor.id },
      });
      return row;
    });
    await this.log(
      actor,
      store.id,
      { excluded: { id, user_id: removed.user_id } },
      null,
    );
    return this.exclusions(actor);
  }

  /**
   * Lleva las reglas nuevas a la jornada abierta, sin tocar las pasadas.
   *
   * Pasada la hora de entrada, el día ya se califica con el horario y la
   * tolerancia que regían: un cambio no vuelve «a tiempo» a quien iba tarde. Si
   * cambia la hora de entrada o el día laboral, a quien falta por marcar no se
   * le juzga; lo ya calificado, ausencias incluidas, se conserva.
   */
  private async applyToCurrent(
    tx: AttendanceTx,
    after: AttendanceStore,
    workday: attendance_workdays,
    now: Date,
  ): Promise<void> {
    if (!after.config) return;
    // Se cerró la entrada: quien no marcó ya aparece ausente.
    const settled =
      !workday.is_partial &&
      !!workday.roster_at &&
      !!workday.mark_until_at &&
      now > workday.mark_until_at;
    if (!after.enabled) {
      // Apagada a mitad de jornada: ese día no deja ausencias.
      if (!settled) {
        await tx.attendance_workdays.update({
          where: { id: workday.id },
          data: { is_partial: true },
        });
      }
      return;
    }
    const date = dateOnlyString(workday.work_date);
    const {
      work_date: _date,
      starts_at: _start,
      ...plan
    } = planWorkday(date, after.config.rules, after.tz);
    // Si con las reglas nuevas esta jornada ya habría terminado, sigue como
    // estaba y las reglas nuevas empiezan en la siguiente.
    if (plan.ends_at <= now) return;
    await tx.attendance_workdays.update({
      where: { id: workday.id },
      data: this.rulesForToday(workday, plan, settled, now),
    });
    await this.rescheduleClosings(tx, workday.id, plan, now);
  }

  private rulesForToday(
    workday: attendance_workdays,
    plan: Omit<WorkdayPlan, 'work_date' | 'starts_at'>,
    settled: boolean,
    now: Date,
  ): Prisma.attendance_workdaysUpdateInput {
    const expected = plan.expected_start_at;
    // `roster_at` recuerda que ya hubo una hora de entrada hoy, aunque después
    // se haya movido. En un día parcial sin ella, la hora guardada no calificó a
    // nadie: corregirla a tiempo devuelve la calificación del día.
    const started =
      !!workday.roster_at ||
      (!workday.is_partial &&
        !!workday.expected_start_at &&
        workday.expected_start_at <= now);
    if (!started) {
      return { ...plan, is_partial: !!expected && now > expected };
    }
    const sameStart =
      !workday.is_partial &&
      workday.expected_start_at?.getTime() === expected?.getTime();
    if (sameStart) {
      return { ...plan, tolerance_minutes: workday.tolerance_minutes };
    }
    if (settled) {
      const { ends_at, auto_close_hours } = plan;
      return { ends_at, auto_close_hours };
    }
    return {
      ...plan,
      is_partial: true,
      roster_at: workday.roster_at ?? now,
    };
  }

  private async rescheduleClosings(
    tx: AttendanceTx,
    workdayId: number,
    plan: { ends_at: Date; auto_close_hours: number },
    now: Date,
  ) {
    const open = await tx.attendance_records.findMany({
      where: {
        workday_id: workdayId,
        check_in_at: { not: null },
        check_out_at: null,
      },
      select: { id: true, check_in_at: true },
    });
    for (const record of open) {
      const at = autoCloseAt(record.check_in_at as Date, plan);
      await tx.attendance_records.update({
        where: { id: record.id },
        data: { auto_close_at: at > now ? at : now },
      });
    }
  }

  private async validated(
    tx: AttendanceTx,
    store: AttendanceStore,
    people: StaffMember[],
    dto: SaveAttendanceSettingsDto,
  ): Promise<AttendanceConfig> {
    const schedule = [...dto.schedule]
      .sort((a, b) => a.weekday - b.weekday)
      .map((day) => ({
        weekday: day.weekday,
        works: day.works,
        start: day.start,
        tolerance_minutes: day.tolerance_minutes,
        mark_from: day.mark_from,
        mark_until: day.mark_until,
      }));
    if (schedule.some((day, index) => day.weekday !== index + 1)) {
      throw this.invalid('El horario debe traer los siete días, uno por día.');
    }
    const rules = {
      renewal_time: dto.renewal_time,
      auto_close_hours: dto.auto_close_hours,
      schedule,
    };
    const roles = new Set((await this.roleOptions(tx, store)).map((r) => r.id));
    const staff = new Set(people.map((person) => person.id));
    const config: AttendanceConfig = {
      enabled_at: null,
      place_label: dto.place_label?.trim() || null,
      latitude: dto.latitude ?? null,
      longitude: dto.longitude ?? null,
      radius_m: dto.radius_m,
      rules,
      role_ids: this.known(dto.role_ids, roles, store.config?.role_ids),
      user_ids: this.known(dto.user_ids, staff, store.config?.user_ids),
    };
    if (dto.enabled) {
      const problems = [
        ...(config.latitude === null || config.longitude === null
          ? ['Elige el punto de referencia.']
          : []),
        ...(config.role_ids.length + config.user_ids.length === 0
          ? ['Elige al menos un rol o una persona que marque.']
          : []),
        ...scheduleProblems(rules),
      ];
      if (problems.length > 0) throw this.invalid(problems.join(' '), problems);
    }
    return config;
  }

  /**
   * Un id que ya estaba guardado y dejó de existir (alguien que se fue) se
   * descarta; uno nuevo que no es de la tienda se rechaza.
   */
  private known(ids: number[], valid: Set<number>, saved: number[] = []) {
    const unique = [...new Set(ids)];
    if (unique.some((id) => !valid.has(id) && !saved.includes(id))) {
      throw this.invalid('Hay un rol o una persona que no es de esta tienda.');
    }
    return unique.filter((id) => valid.has(id));
  }

  private roleOptions(
    client: Pick<AttendanceTx, 'roles'>,
    store: Pick<AttendanceStore, 'id' | 'organization_id'>,
  ) {
    return client.roles.findMany({
      where: {
        name: { notIn: [CUSTOMER_ROLE_NAME, 'super_admin'] },
        OR: [
          { organization_id: null, store_id: null },
          { organization_id: store.organization_id, store_id: null },
          { organization_id: store.organization_id, store_id: store.id },
        ],
      },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, is_system_role: true },
    });
  }

  private view({ enabled, config }: AttendanceStore) {
    const rules = config?.rules ?? defaultRules();
    return {
      enabled,
      place_label: config?.place_label ?? null,
      latitude: config?.latitude ?? null,
      longitude: config?.longitude ?? null,
      radius_m: config?.radius_m ?? DEFAULT_RADIUS_M,
      ...rules,
      role_ids: config?.role_ids ?? [],
      user_ids: config?.user_ids ?? [],
    };
  }

  private log(
    actor: AttendanceActor,
    storeId: number,
    oldValues: object | null,
    newValues: object | null,
  ) {
    return this.audit.log({
      userId: actor.id,
      storeId,
      action: AuditAction.UPDATE,
      resource: AuditResource.SETTINGS,
      resourceId: storeId,
      oldValues,
      newValues,
      metadata: { section: 'attendance' },
    });
  }

  private invalid(message: string, problems?: string[]) {
    return new VendixHttpException(
      ErrorCodes.ATTENDANCE_SETTINGS_001,
      message,
      problems && { problems },
    );
  }

  private notFound(message: string) {
    return new VendixHttpException(
      ErrorCodes.ATTENDANCE_NOT_FOUND_001,
      message,
    );
  }
}

function overlaps(
  a: Pick<ExclusionRange, 'starts_on' | 'ends_on'>,
  b: Pick<ExclusionRange, 'starts_on' | 'ends_on'>,
): boolean {
  const start = (r: typeof a) => r.starts_on?.getTime() ?? -Infinity;
  const end = (r: typeof a) => r.ends_on?.getTime() ?? Infinity;
  return start(a) <= end(b) && start(b) <= end(a);
}
