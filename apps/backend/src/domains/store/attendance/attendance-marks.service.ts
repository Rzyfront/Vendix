import { Injectable } from '@nestjs/common';
import type { attendance_records, attendance_workdays } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import {
  dateOnlyString,
  formatStoreTime,
} from '../../../common/utils/store-timezone.util';
import { ATTENDANCE_CONSENT } from './attendance.constants';
import {
  AttendanceActor,
  AttendanceEngine,
  AttendanceStore,
  AttendanceTx,
} from './attendance.engine';
import {
  autoCloseAt,
  checkPosition,
  distanceText,
  isScored,
  lateMinutes,
  maxAccuracyMeters,
  mustMark,
  Place,
  Position,
  PositionCheck,
  resolveState,
  RowStatus,
  StateResult,
  UnscoredReason,
  unscoredTodayNote,
  workDateAt,
  workedMinutes,
} from './attendance-rules';

export interface AttendanceStatus extends StateResult {
  enabled: boolean;
  needs_consent: boolean;
  server_time: Date;
  /** Con la que el servidor cuenta los días y lee las correcciones. */
  timezone: string;
  workday: {
    work_date: string;
    expected_start_at: Date | null;
    mark_from_at: Date | null;
    mark_until_at: Date | null;
    ends_at: Date;
  } | null;
  record:
    | (Pick<
        attendance_records,
        'id' | 'check_in_at' | 'check_out_at' | 'auto_close_at' | 'late_minutes'
      > & {
        /** Resultado de la entrada: el mismo del reporte. */
        status: RowStatus;
        unscored_reason: UnscoredReason | null;
        /** Por qué hoy no cuenta, listo para leer. */
        unscored_note: string | null;
      })
    | null;
  place: (Place & { label: string | null; max_accuracy_m: number }) | null;
}

export interface MarkResult {
  already_marked: boolean;
  status: AttendanceStatus;
}

type Client = Pick<
  AttendanceTx,
  | 'users'
  | 'attendance_records'
  | 'attendance_exclusions'
  | 'attendance_consents'
>;

/** Lanza el motivo en español cuando la ubicación no sirve para marcar. */
export function assertInRange(check: PositionCheck, place: Place): void {
  const details = {
    distance_m: check.distance_m,
    accuracy_m: check.accuracy_m,
    radius_m: place.radius_m,
  };
  if (check.verdict === 'location_required') {
    throw new VendixHttpException(
      ErrorCodes.ATTENDANCE_LOCATION_REQUIRED_001,
      'Activa la ubicación para poder marcar.',
    );
  }
  if (check.verdict === 'low_accuracy') {
    throw new VendixHttpException(
      ErrorCodes.ATTENDANCE_LOW_ACCURACY_001,
      'Tu ubicación no es precisa todavía. Espera unos segundos e intenta de nuevo.',
      details,
    );
  }
  if (check.verdict === 'out_of_range') {
    throw new VendixHttpException(
      ErrorCodes.ATTENDANCE_OUT_OF_RANGE_001,
      `Estás a ${distanceText(check.distance_m ?? 0)} y el rango es de ${distanceText(place.radius_m)}. Acércate para marcar.`,
      details,
    );
  }
}

/** QUI-1375 · Lo que hace cada persona: ver si debe marcar, aceptar y marcar. */
@Injectable()
export class AttendanceMarksService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly engine: AttendanceEngine,
  ) {}

  async status(actor: AttendanceActor): Promise<AttendanceStatus> {
    const store = await this.engine.storeOf(actor);
    const now = new Date();
    if (!store.enabled) return this.off(store.tz, now);
    const workday = await this.engine.refresh(store, now);
    return this.statusOf(this.prisma, store, actor.id, workday, now);
  }

  async consent(actor: AttendanceActor) {
    const store = await this.engine.storeOf(actor);
    return {
      ...ATTENDANCE_CONSENT,
      accepted: await this.hasConsent(this.prisma, store.id, actor.id),
    };
  }

  async acceptConsent(
    actor: AttendanceActor,
    version: string,
    client: { ip_address?: string; user_agent?: string },
  ) {
    const store = await this.engine.storeOf(actor);
    if (!store.enabled) throw this.disabled();
    if (version !== ATTENDANCE_CONSENT.version) {
      throw new VendixHttpException(
        ErrorCodes.ATTENDANCE_CONSENT_001,
        'El aviso de ubicación cambió. Léelo de nuevo para aceptarlo.',
      );
    }
    // Aceptar dos veces conserva la primera fecha.
    await this.prisma.attendance_consents.createMany({
      data: [
        {
          store_id: store.id,
          user_id: actor.id,
          version,
          ip_address: client.ip_address?.slice(0, 64),
          user_agent: client.user_agent?.slice(0, 500),
        },
      ],
      skipDuplicates: true,
    });
    return { ...ATTENDANCE_CONSENT, accepted: true };
  }

  checkIn(actor: AttendanceActor, position: Position): Promise<MarkResult> {
    return this.mark(actor, async (tx, store, workday, status, now) => {
      if (status.record?.check_in_at) return false;
      this.assertCanCheckIn(status, store.tz);
      if (status.needs_consent) {
        throw new VendixHttpException(
          ErrorCodes.ATTENDANCE_CONSENT_001,
          'Antes de marcar, acepta el uso de tu ubicación.',
        );
      }
      const check = this.checkedPosition(store, position, now);
      const [person] = await this.engine.staff(tx, store, actor.id);
      const expected =
        person && isScored(person, workday) ? workday.expected_start_at : null;
      const values = {
        check_in_at: now,
        expected_start_at: expected,
        tolerance_minutes: workday.tolerance_minutes,
        late_minutes: lateMinutes(now, expected, workday.tolerance_minutes),
        auto_close_at: autoCloseAt(now, workday),
      };
      const record = await tx.attendance_records.upsert({
        where: {
          workday_id_user_id: { workday_id: workday.id, user_id: actor.id },
        },
        create: {
          store_id: store.id,
          workday_id: workday.id,
          user_id: actor.id,
          work_date: workday.work_date,
          ...values,
        },
        update: values,
      });
      await this.addMark(tx, record, 'check_in', actor, now, check);
      return true;
    });
  }

  checkOut(actor: AttendanceActor, position: Position): Promise<MarkResult> {
    return this.mark(actor, async (tx, store, _workday, status, now) => {
      const open = status.record;
      if (!open?.check_in_at) {
        throw new VendixHttpException(
          ErrorCodes.ATTENDANCE_NOT_OPEN_001,
          'Primero marca tu entrada.',
        );
      }
      if (open.check_out_at) return false;
      const check = this.checkedPosition(store, position, now);
      const record = await tx.attendance_records.update({
        where: { id: open.id },
        data: {
          check_out_at: now,
          check_out_source: 'person',
          worked_minutes: workedMinutes(open.check_in_at, now),
        },
      });
      await this.addMark(tx, record, 'check_out', actor, now, check);
      return true;
    });
  }

  /**
   * Con el candado de la tienda tomado: aplica las reglas pendientes, marca y
   * responde el estado. `write` devuelve `false` si la marca ya existía.
   */
  private async mark(
    actor: AttendanceActor,
    write: (
      tx: AttendanceTx,
      store: AttendanceStore,
      workday: attendance_workdays,
      status: AttendanceStatus,
      now: Date,
    ) => Promise<boolean>,
  ): Promise<MarkResult> {
    const { id } = await this.engine.storeOf(actor);
    return this.engine.locked(id, async (tx) => {
      const store = await this.engine.store(id, tx);
      if (!store?.enabled) throw this.disabled();
      // La hora se toma con el candado puesto: quien esperó marca su turno.
      const now = new Date();
      const workday = await this.engine.roll(tx, store, now);
      const status = await this.statusOf(tx, store, actor.id, workday, now);
      if (!workday) {
        this.assertCanCheckIn(status, store.tz);
        throw this.closed();
      }
      const written = await write(tx, store, workday, status, now);
      return {
        already_marked: !written,
        status: written
          ? await this.statusOf(tx, store, actor.id, workday, now)
          : status,
      };
    });
  }

  private async statusOf(
    client: Client,
    store: AttendanceStore,
    userId: number,
    workday: attendance_workdays | null,
    now: Date,
  ): Promise<AttendanceStatus> {
    const config = store.config;
    // Suspendida, ofrecer la marca solo llevaría a un rechazo.
    if (!config || store.suspended) return this.off(store.tz, now);
    const [[person], exclusions, record, consent] = await Promise.all([
      this.engine.staff(client, store, userId),
      this.engine.exclusions(client, store.id, userId),
      workday
        ? client.attendance_records.findUnique({
            where: {
              workday_id_user_id: { workday_id: workday.id, user_id: userId },
            },
            include: { users: { select: { created_at: true } } },
          })
        : null,
      this.hasConsent(client, store.id, userId),
    ]);
    const work_date = workday
      ? dateOnlyString(workday.work_date)
      : workDateAt(now, config.rules, store.tz);
    const state = resolveState({
      now,
      must_mark: !!person && mustMark(person, config, work_date, exclusions),
      workday,
      record,
    });
    const result =
      record &&
      workday &&
      this.engine.judge(
        store,
        record,
        workday,
        record.users.created_at,
        this.engine.excludedDays(store, exclusions),
      );
    const asks = state.state !== 'not_required';
    return {
      enabled: true,
      ...state,
      needs_consent: asks && !consent,
      server_time: now,
      timezone: store.tz,
      workday: workday && {
        work_date,
        expected_start_at: workday.expected_start_at,
        mark_from_at: workday.mark_from_at,
        mark_until_at: workday.mark_until_at,
        ends_at: workday.ends_at,
      },
      record: record &&
        result && {
          id: record.id,
          check_in_at: record.check_in_at,
          check_out_at: record.check_out_at,
          auto_close_at: record.auto_close_at,
          ...result,
          unscored_note: unscoredTodayNote(
            result.unscored_reason,
            config.enabled_at,
            store.tz,
          ),
        },
      place:
        asks && config.latitude !== null && config.longitude !== null
          ? {
              label: config.place_label,
              latitude: config.latitude,
              longitude: config.longitude,
              radius_m: config.radius_m,
              max_accuracy_m: maxAccuracyMeters(config.radius_m),
            }
          : null,
    };
  }

  private off(timezone: string, now: Date): AttendanceStatus {
    return {
      enabled: false,
      state: 'off',
      closed_reason: null,
      next_change_at: null,
      needs_consent: false,
      server_time: now,
      timezone,
      workday: null,
      record: null,
      place: null,
    };
  }

  private async hasConsent(
    client: Pick<AttendanceTx, 'attendance_consents'>,
    storeId: number,
    userId: number,
  ): Promise<boolean> {
    const accepted = await client.attendance_consents.findUnique({
      where: {
        store_id_user_id_version: {
          store_id: storeId,
          user_id: userId,
          version: ATTENDANCE_CONSENT.version,
        },
      },
      select: { id: true },
    });
    return !!accepted;
  }

  private assertCanCheckIn(status: AttendanceStatus, tz: string): void {
    if (status.state === 'can_check_in') return;
    if (status.state === 'not_required') {
      throw new VendixHttpException(
        ErrorCodes.ATTENDANCE_NOT_REQUIRED_001,
        'No tienes que marcar asistencia en esta tienda.',
      );
    }
    const { mark_from_at, mark_until_at } = status.workday ?? {};
    if (status.closed_reason === 'too_early' && mark_from_at) {
      throw this.closed(
        `La entrada se puede marcar desde las ${formatStoreTime(mark_from_at, tz)}.`,
      );
    }
    if (status.closed_reason === 'too_late' && mark_until_at) {
      throw this.closed(
        `La entrada se podía marcar hasta las ${formatStoreTime(mark_until_at, tz)}. Pide a quien administra la tienda que la registre.`,
      );
    }
    throw this.closed();
  }

  private checkedPosition(
    store: AttendanceStore,
    position: Position,
    now: Date,
  ): PositionCheck {
    const { latitude, longitude, radius_m } = store.config ?? {};
    if (latitude == null || longitude == null || radius_m == null) {
      throw this.disabled();
    }
    const place = { latitude, longitude, radius_m };
    const check = checkPosition(position, place, now);
    assertInRange(check, place);
    return check;
  }

  private addMark(
    tx: AttendanceTx,
    record: { id: number; store_id: number },
    kind: 'check_in' | 'check_out',
    actor: AttendanceActor,
    at: Date,
    { distance_m, accuracy_m, risk_flags }: PositionCheck,
  ) {
    return tx.attendance_marks.create({
      data: {
        store_id: record.store_id,
        record_id: record.id,
        kind,
        source: 'person',
        at,
        distance_m,
        accuracy_m,
        risk_flags,
        actor_user_id: actor.id,
      },
    });
  }

  private closed(message = 'Hoy no se marca asistencia en esta tienda.') {
    return new VendixHttpException(ErrorCodes.ATTENDANCE_CLOSED_001, message);
  }

  private disabled() {
    return new VendixHttpException(
      ErrorCodes.ATTENDANCE_DISABLED_001,
      'La asistencia está desactivada en esta tienda.',
    );
  }
}
