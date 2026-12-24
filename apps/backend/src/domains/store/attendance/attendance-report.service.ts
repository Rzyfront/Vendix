import { Injectable } from '@nestjs/common';
import type {
  attendance_records,
  attendance_workdays,
  Prisma,
} from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import type { ReportSheet } from '../../../common/reports/report-column.types';
import type { ReportExportContext } from '../../../common/reports/report-export';
import {
  dateOnlyFilter,
  dateOnlyString,
} from '../../../common/utils/store-timezone.util';
import { truncationNotice } from '../analytics/utils/report-export.helpers';
import { EXPORT_MAX_ROWS } from './attendance.constants';
import {
  AttendanceActor,
  AttendanceEngine,
  AttendanceStore,
  AttendanceTx,
  personName,
} from './attendance.engine';
import {
  autoCloseAt,
  dateColumn,
  defaultRules,
  isScored,
  lateMinutes,
  localInstant,
  mustMark,
  workDateAt,
  workedMinutes,
} from './attendance-rules';
import {
  AttendanceFilter,
  AttendanceReportQueryDto,
  CorrectAttendanceDto,
  MyAttendanceQueryDto,
} from './dto';

export type RowStatus = 'on_time' | 'late' | 'absent' | 'pending' | 'unscored';

export interface AttendanceRow {
  /** `null`: hoy aún no marca. */
  record_id: number | null;
  work_date: string;
  user_id: number;
  user_name: string;
  status: RowStatus;
  check_in_at: Date | null;
  check_out_at: Date | null;
  worked_minutes: number | null;
  late_minutes: number;
  is_open: boolean;
  automatic_check_out: boolean;
  corrected: boolean;
}

export interface AttendanceSummary {
  total: number;
  late: number;
  absent: number;
  worked_minutes: number;
}

type Filters = Omit<AttendanceReportQueryDto, 'page' | 'limit'>;

const AUTOMATIC = ['auto_hours', 'auto_renewal'] as const;

export const FILTER_LABELS: Record<AttendanceFilter, string> = {
  on_time: 'A tiempo',
  late: 'Tarde',
  absent: 'Ausente',
  pending: 'Sin marcar',
  unscored: 'Sin evaluar',
  open: 'Sin salida',
  automatic: 'Salida automática',
  corrected: 'Corregida',
};

const PERSON = {
  first_name: true,
  last_name: true,
  username: true,
} satisfies Prisma.usersSelect;

type RecordWithPerson = attendance_records & {
  users: { first_name: string; last_name: string; username: string | null };
};

function isAutomatic(source: string | null): boolean {
  return (AUTOMATIC as readonly string[]).includes(source ?? '');
}

function statusOf(
  record: Pick<
    attendance_records,
    'check_in_at' | 'expected_start_at' | 'late_minutes'
  >,
): RowStatus {
  if (!record.check_in_at) return 'absent';
  if (!record.expected_start_at) return 'unscored';
  return record.late_minutes > 0 ? 'late' : 'on_time';
}

/** Días de una persona cubiertos por una exclusión: se ven, pero no se juzgan. */
interface ExcludedDays {
  user_id: number;
  work_date: { gte: Date; lte?: Date };
}

function toRow(
  record: RecordWithPerson,
  excluded: ExcludedDays[],
): AttendanceRow {
  const unscored =
    !!record.check_in_at &&
    excluded.some(
      ({ user_id, work_date: { gte, lte } }) =>
        user_id === record.user_id &&
        record.work_date >= gte &&
        (!lte || record.work_date <= lte),
    );
  return {
    record_id: record.id,
    work_date: dateOnlyString(record.work_date),
    user_id: record.user_id,
    user_name: personName(record.users),
    status: unscored ? 'unscored' : statusOf(record),
    check_in_at: record.check_in_at,
    check_out_at: record.check_out_at,
    worked_minutes: record.worked_minutes,
    late_minutes: unscored ? 0 : record.late_minutes,
    is_open: !!record.check_in_at && !record.check_out_at,
    automatic_check_out: isAutomatic(record.check_out_source),
    corrected: record.is_corrected,
  };
}

/** QUI-1375 · Reporte, quién está ahora, Excel y correcciones. */
@Injectable()
export class AttendanceReportService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly engine: AttendanceEngine,
  ) {}

  async records(actor: AttendanceActor, query: AttendanceReportQueryDto) {
    const store = await this.engine.storeOf(actor);
    return this.page(store, query);
  }

  /** Solo lo de quien consulta, sin importar qué filtros envíe. */
  async mine(actor: AttendanceActor, query: MyAttendanceQueryDto) {
    const store = await this.engine.storeOf(actor);
    return this.page(store, {
      date_from: query.date_from,
      date_to: query.date_to,
      page: query.page,
      limit: query.limit,
      user_id: actor.id,
    });
  }

  async people(actor: AttendanceActor) {
    const store = await this.engine.storeOf(actor);
    const [staff, marked] = await Promise.all([
      this.engine.staff(this.prisma, store),
      // Quien ya no trabaja aquí conserva sus días y se puede filtrar.
      this.prisma.users.findMany({
        where: { attendance_records: { some: { store_id: store.id } } },
        select: { id: true, ...PERSON },
      }),
    ]);
    const names = new Map(marked.map((user) => [user.id, personName(user)]));
    for (const { id, name } of staff) names.set(id, name);
    return [...names]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'es'));
  }

  async live(actor: AttendanceActor) {
    const store = await this.engine.storeOf(actor);
    const now = new Date();
    const workday = await this.engine.refresh(store, now);
    const [records, unmarked, excluded] = await Promise.all([
      this.prisma.attendance_records.findMany({
        where: {
          store_id: store.id,
          check_in_at: { not: null },
          OR: [
            { check_out_at: null },
            ...(workday ? [{ workday_id: workday.id }] : []),
          ],
        },
        orderBy: [{ check_in_at: 'asc' }, { id: 'asc' }],
        include: { users: { select: PERSON } },
      }),
      this.unmarked(store, workday, now),
      this.excludedDays(this.prisma, store),
    ]);
    const rows = records.map((record) => toRow(record, excluded));
    return {
      enabled: store.enabled,
      server_time: now,
      timezone: store.tz,
      work_date: workday && dateOnlyString(workday.work_date),
      present: rows.filter((row) => row.is_open),
      finished: rows.filter((row) => !row.is_open),
      pending: unmarked.filter((row) => row.status === 'pending'),
      absent: unmarked.filter((row) => row.status === 'absent'),
    };
  }

  async marks(actor: AttendanceActor, recordId: number) {
    const store = await this.engine.storeOf(actor);
    const record = await this.prisma.attendance_records.findFirst({
      where: { id: recordId, store_id: store.id },
      include: {
        users: { select: PERSON },
        attendance_marks: {
          orderBy: { id: 'asc' },
          include: { actor: { select: PERSON } },
        },
      },
    });
    if (!record) {
      throw new VendixHttpException(
        ErrorCodes.ATTENDANCE_NOT_FOUND_001,
        'Esta asistencia no existe en tu tienda.',
      );
    }
    return {
      record: toRow(
        record,
        await this.excludedDays(this.prisma, store, record.user_id),
      ),
      marks: record.attendance_marks.map((mark) => ({
        id: mark.id,
        kind: mark.kind,
        source: mark.source,
        at: mark.at,
        previous_at: mark.previous_at,
        distance_m: mark.distance_m,
        accuracy_m: mark.accuracy_m,
        risk_flags: mark.risk_flags,
        actor_name: mark.actor && personName(mark.actor),
        reason: mark.reason,
        created_at: mark.created_at,
      })),
    };
  }

  /** Mismas filas y totales que la pantalla con los mismos filtros. */
  async workbook(
    actor: AttendanceActor,
    query: AttendanceReportQueryDto,
  ): Promise<{ sheets: ReportSheet[]; context: ReportExportContext }> {
    const store = await this.engine.storeOf(actor);
    const { rows, summary } = await this.rows(store, query, 0, EXPORT_MAX_ROWS);
    const dates = rows.map((row) => row.work_date).sort();
    const person = query.user_id
      ? (await this.people(actor)).find(({ id }) => id === query.user_id)
      : null;
    return {
      sheets: [
        {
          name: 'Asistencia',
          tz: store.tz,
          columns: [
            { key: 'work_date', header: 'Fecha', type: 'date-only' },
            { key: 'user_name', header: 'Persona', type: 'text' },
            { key: 'check_in_at', header: 'Entrada', type: 'datetime' },
            { key: 'check_out_at', header: 'Salida', type: 'datetime' },
            {
              key: 'worked',
              header: 'Tiempo total',
              type: 'number',
              numFmt: '[h]:mm',
            },
            { key: 'status', header: 'Estado', type: 'text' },
            { key: 'late_minutes', header: 'Minutos tarde', type: 'number' },
            { key: 'check_out', header: 'Tipo de salida', type: 'text' },
            { key: 'corrected', header: 'Corregida', type: 'text' },
          ],
          rows: rows.map((row) => ({
            work_date: dateColumn(row.work_date),
            user_name: row.user_name,
            check_in_at: row.check_in_at,
            check_out_at: row.check_out_at,
            worked:
              row.worked_minutes === null ? null : row.worked_minutes / 1_440,
            status: FILTER_LABELS[row.status],
            late_minutes: row.late_minutes,
            check_out: !row.check_in_at
              ? ''
              : row.is_open
                ? 'Sin salida'
                : row.automatic_check_out
                  ? 'Automática'
                  : 'Marcada',
            corrected: row.corrected ? 'Sí' : 'No',
          })),
          totals: {
            user_name: 'Total',
            worked: summary.worked_minutes / 1_440,
          },
        },
      ],
      context: {
        title: 'Asistencia',
        tz: store.tz,
        dayOnly: true,
        // Un extremo abierto se nombra con el primer o el último día del archivo.
        ...(dates.length > 0 && {
          range: {
            date_from: query.date_from ?? dates[0],
            date_to: query.date_to ?? dates[dates.length - 1],
          },
        }),
        filters: [
          {
            label: 'Persona',
            value: query.user_id ? (person?.name ?? 'Usuario') : 'Todas',
          },
          {
            label: 'Estado',
            value: query.status ? FILTER_LABELS[query.status] : 'Todos',
          },
          { label: 'Llegadas tarde', value: String(summary.late) },
          { label: 'Ausencias', value: String(summary.absent) },
          ...(summary.total > rows.length
            ? [truncationNotice(rows.length)]
            : []),
        ],
      },
    };
  }

  /**
   * Corrige una asistencia: cambia el valor vigente y agrega al libro el
   * anterior, quién y por qué. Nada se borra.
   */
  async correct(
    actor: AttendanceActor,
    dto: CorrectAttendanceDto,
  ): Promise<AttendanceRow> {
    const { id: storeId } = await this.engine.storeOf(actor);
    const reason = dto.reason.trim();
    if (!reason) throw this.invalid('Escribe el motivo de la corrección.');
    if (!dto.check_in && !dto.check_out) {
      throw this.invalid('Escribe la entrada o la salida corregida.');
    }
    return this.engine.locked(storeId, async (tx) => {
      const store = (await this.engine.store(storeId, tx)) as AttendanceStore;
      const now = new Date();
      await this.engine.roll(tx, store, now);
      const workday = await tx.attendance_workdays.findUnique({
        where: {
          store_id_work_date: {
            store_id: storeId,
            work_date: dateColumn(dto.work_date),
          },
        },
      });
      if (!workday) {
        throw this.invalid('Ese día la tienda no llevaba asistencia.');
      }
      const existing = await tx.attendance_records.findUnique({
        where: {
          workday_id_user_id: { workday_id: workday.id, user_id: dto.user_id },
        },
      });
      const check_in_at = dto.check_in
        ? this.instant(dto.check_in, store.tz)
        : (existing?.check_in_at ?? null);
      if (!check_in_at) throw this.invalid('Escribe también la entrada.');
      const scheduled = autoCloseAt(check_in_at, workday);
      const previousOut = existing?.check_out_at ?? null;
      // Una salida automática depende de la entrada: si esta cambia, se rehace.
      const redoAutomatic =
        !!dto.check_in &&
        !dto.check_out &&
        !!previousOut &&
        isAutomatic(existing?.check_out_source ?? null);
      const check_out_at = dto.check_out
        ? this.instant(dto.check_out, store.tz)
        : redoAutomatic
          ? null
          : previousOut;
      this.assertTimes(workday, check_in_at, check_out_at, now);

      const expected = existing
        ? existing.expected_start_at
        : await this.expectedFor(tx, store, workday, dto.user_id);
      // Con la tolerancia que regía al marcar, no la que se haya puesto después.
      const { tolerance_minutes } = existing ?? workday;
      const values = {
        check_in_at,
        check_out_at,
        check_out_source: dto.check_out
          ? ('correction' as const)
          : redoAutomatic
            ? null
            : (existing?.check_out_source ?? null),
        late_minutes: lateMinutes(check_in_at, expected, tolerance_minutes),
        worked_minutes: workedMinutes(check_in_at, check_out_at),
        auto_close_at: scheduled,
        is_corrected: true,
      };
      const record = existing
        ? await tx.attendance_records.update({
            where: { id: existing.id },
            data: values,
          })
        : await tx.attendance_records.create({
            data: {
              store_id: storeId,
              workday_id: workday.id,
              user_id: dto.user_id,
              work_date: workday.work_date,
              expected_start_at: expected,
              tolerance_minutes,
              ...values,
            },
          });
      const base = {
        store_id: storeId,
        record_id: record.id,
        source: 'correction' as const,
        actor_user_id: actor.id,
        reason,
      };
      if (dto.check_in) {
        await tx.attendance_marks.create({
          data: {
            ...base,
            kind: 'check_in',
            at: check_in_at,
            previous_at: existing?.check_in_at ?? null,
          },
        });
      }
      if (dto.check_out && check_out_at) {
        await tx.attendance_marks.create({
          data: {
            ...base,
            kind: 'check_out',
            at: check_out_at,
            previous_at: previousOut,
          },
        });
      }
      if (!check_out_at && scheduled <= now) {
        await this.engine.closeAutomatically(
          tx,
          { ...record, check_out_at: previousOut },
          scheduled,
          workday.ends_at,
        );
      }
      const saved = await tx.attendance_records.findUniqueOrThrow({
        where: { id: record.id },
        include: { users: { select: PERSON } },
      });
      return toRow(saved, await this.excludedDays(tx, store, saved.user_id));
    });
  }

  private async page(store: AttendanceStore, query: AttendanceReportQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const { rows, summary } = await this.rows(
      store,
      query,
      (page - 1) * limit,
      limit,
    );
    return {
      data: rows,
      total: summary.total,
      page,
      limit,
      summary,
      timezone: store.tz,
    };
  }

  /**
   * Única fuente de la pantalla y del Excel: primero quien hoy aún no marca
   * (no tiene fila guardada), luego lo registrado, del día más reciente atrás.
   */
  private async rows(
    store: AttendanceStore,
    filters: Filters,
    skip: number,
    take: number,
  ): Promise<{ rows: AttendanceRow[]; summary: AttendanceSummary }> {
    const now = new Date();
    const workday = await this.engine.refresh(store, now);
    const excluded = await this.excludedDays(
      this.prisma,
      store,
      filters.user_id,
    );
    const where = this.where(store, filters, excluded);
    const unmarked = (await this.unmarked(store, workday, now)).filter((row) =>
      this.matches(row, filters),
    );
    const waiting = unmarked.slice(skip, skip + take);
    const [records, count, late, absent, worked] = await Promise.all([
      take > waiting.length
        ? this.prisma.attendance_records.findMany({
            where,
            orderBy: [
              { work_date: 'desc' },
              { check_in_at: { sort: 'asc', nulls: 'last' } },
              { id: 'asc' },
            ],
            skip: Math.max(0, skip - unmarked.length),
            take: take - waiting.length,
            include: { users: { select: PERSON } },
          })
        : [],
      this.prisma.attendance_records.count({ where }),
      this.prisma.attendance_records.count({
        where: { AND: [where, { late_minutes: { gt: 0 }, NOT: excluded }] },
      }),
      this.prisma.attendance_records.count({
        where: { AND: [where, { check_in_at: null }] },
      }),
      this.prisma.attendance_records.aggregate({
        where,
        _sum: { worked_minutes: true },
      }),
    ]);
    return {
      rows: [...waiting, ...records.map((record) => toRow(record, excluded))],
      summary: {
        total: count + unmarked.length,
        late,
        absent:
          absent + unmarked.filter((row) => row.status === 'absent').length,
        worked_minutes: worked._sum.worked_minutes ?? 0,
      },
    };
  }

  private where(
    store: AttendanceStore,
    filters: Filters,
    excluded: ExcludedDays[],
  ): Prisma.attendance_recordsWhereInput {
    const byStatus: Partial<
      Record<AttendanceFilter, Prisma.attendance_recordsWhereInput>
    > = {
      on_time: {
        check_in_at: { not: null },
        expected_start_at: { not: null },
        late_minutes: 0,
        NOT: excluded,
      },
      late: { late_minutes: { gt: 0 }, NOT: excluded },
      absent: { check_in_at: null },
      pending: { id: { in: [] } },
      unscored: {
        check_in_at: { not: null },
        OR: [{ expected_start_at: null }, ...excluded],
      },
      open: { check_in_at: { not: null }, check_out_at: null },
      automatic: { check_out_source: { in: [...AUTOMATIC] } },
      corrected: { is_corrected: true },
    };
    const range = dateOnlyFilter(filters.date_from, filters.date_to);
    return {
      store_id: store.id,
      ...(range && { work_date: range }),
      ...(filters.user_id && { user_id: filters.user_id }),
      AND: filters.status ? [byStatus[filters.status] ?? {}] : [],
      // Una exclusión con fechas pasadas retira esas ausencias del reporte;
      // quitarla las devuelve. Lo marcado se conserva, sin evaluar.
      NOT: excluded.map((days) => ({ ...days, check_in_at: null })),
    };
  }

  /**
   * Sin «Desde», una exclusión vale a partir del día en que se puso: lo ya
   * reportado no cambia.
   */
  private async excludedDays(
    client: Pick<AttendanceTx, 'attendance_exclusions'>,
    store: AttendanceStore,
    userId?: number,
  ): Promise<ExcludedDays[]> {
    const rows = await this.engine.exclusions(client, store.id, userId);
    return rows.map((row) => ({
      user_id: row.user_id,
      work_date: {
        gte: row.starts_on ?? this.dayOf(store, row.created_at),
        ...(row.ends_on && { lte: row.ends_on }),
      },
    }));
  }

  /** Día de trabajo al que pertenece un instante. */
  private dayOf({ config, tz }: AttendanceStore, at: Date): Date {
    return dateColumn(workDateAt(at, config?.rules ?? defaultRules(), tz));
  }

  /** Quien debe marcar en la jornada abierta y aún no lo hace. */
  private async unmarked(
    store: AttendanceStore,
    workday: attendance_workdays | null,
    now: Date,
  ): Promise<AttendanceRow[]> {
    const { config } = store;
    if (!store.enabled || !config || !workday?.is_workday) return [];
    const work_date = dateOnlyString(workday.work_date);
    const [people, exclusions, marked] = await Promise.all([
      this.engine.staff(this.prisma, store),
      this.engine.exclusions(this.prisma, store.id),
      this.prisma.attendance_records.findMany({
        where: { workday_id: workday.id },
        select: { user_id: true },
      }),
    ]);
    const done = new Set(marked.map(({ user_id }) => user_id));
    const tooLate = !!workday.mark_until_at && now > workday.mark_until_at;
    return people
      .filter(
        (person) =>
          !done.has(person.id) &&
          mustMark(person, config, work_date, exclusions) &&
          (!tooLate || (store.can_mark && isScored(person, workday))),
      )
      .map((person) => ({
        record_id: null,
        work_date,
        user_id: person.id,
        user_name: person.name,
        status: tooLate ? 'absent' : 'pending',
        check_in_at: null,
        check_out_at: null,
        worked_minutes: null,
        late_minutes: 0,
        is_open: false,
        automatic_check_out: false,
        corrected: false,
      }));
  }

  private matches(row: AttendanceRow, filters: Filters): boolean {
    return (
      (!filters.user_id || row.user_id === filters.user_id) &&
      (!filters.status || row.status === filters.status) &&
      (!filters.date_from || row.work_date >= filters.date_from) &&
      (!filters.date_to || row.work_date <= filters.date_to)
    );
  }

  /** Hora de entrada con la que se juzga a quien no tenía fila ese día. */
  private async expectedFor(
    tx: AttendanceTx,
    store: AttendanceStore,
    workday: attendance_workdays,
    userId: number,
  ): Promise<Date | null> {
    const [person] = await this.engine.staff(tx, store, userId);
    if (!person) {
      throw new VendixHttpException(
        ErrorCodes.ATTENDANCE_NOT_FOUND_001,
        'Esa persona no trabaja en esta tienda.',
      );
    }
    const exclusions = await this.engine.exclusions(tx, store.id, userId);
    const judged =
      !!store.config &&
      isScored(person, workday) &&
      mustMark(
        person,
        store.config,
        dateOnlyString(workday.work_date),
        exclusions,
      );
    return judged ? workday.expected_start_at : null;
  }

  private assertTimes(
    workday: Pick<attendance_workdays, 'starts_at' | 'ends_at'>,
    checkIn: Date,
    checkOut: Date | null,
    now: Date,
  ): void {
    if (checkIn > now || (checkOut && checkOut > now)) {
      throw this.invalid('La hora corregida no puede quedar en el futuro.');
    }
    if (checkIn < workday.starts_at || checkIn >= workday.ends_at) {
      throw this.invalid('La entrada queda por fuera de esa jornada.');
    }
    if (checkOut && checkOut <= checkIn) {
      throw this.invalid('La salida debe ser después de la entrada.');
    }
    if (checkOut && checkOut > workday.ends_at) {
      throw this.invalid('La salida queda por fuera de esa jornada.');
    }
  }

  private instant(value: string, tz: string): Date {
    const [date, time] = value.split('T');
    return localInstant(date, time, tz);
  }

  private invalid(message: string) {
    return new VendixHttpException(
      ErrorCodes.ATTENDANCE_CORRECTION_001,
      message,
    );
  }
}
