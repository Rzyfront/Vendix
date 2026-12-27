import { ConflictException, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { fiscal_scope_scheduled_changes } from '@prisma/client';

import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  ErrorCodes,
  FiscalScopeBlockerCodes,
  VendixHttpException,
} from '../errors';
import type { FiscalScopeBlocker, FiscalScopeTransferOptions } from './fiscal-scope-transfer';
import { FiscalScopeMigrationService } from './fiscal-scope-migration.service';

export const FISCAL_SCOPE_SCHEDULE_EVENT = 'organization.fiscal_scope_schedule_notice';

export type FiscalScopeScheduleNoticeKind =
  | 'scheduled'
  | 'reminder'
  | 'blocked'
  | 'failed'
  | 'cancelled';

export interface FiscalScopeScheduleNotice {
  kind: FiscalScopeScheduleNoticeKind;
  organization_id: number;
  /** `AAAA-MM-DD`, fecha de Colombia. */
  scheduled_for: string;
  /** Qué falta, en frases listas para mostrar. */
  pending: string[];
  /** Qué queda por hacer después del cambio. */
  afterwards: string[];
}

export interface PublicScheduledChange {
  id: number;
  scheduled_for: string;
  status: string;
  nit: string | null;
  principal_store_name: string | null;
  requested_by: string | null;
  created_at: Date;
  /** Lo que lo impidió en el último intento. */
  pending: Array<{ message: string; link: string | null }>;
}

const FISCAL_SCOPE_WRITE = 'organization:settings:fiscal_scope:write';
const BOGOTA_OFFSET_MS = 5 * 60 * 60 * 1000;
/** Hora de Colombia desde la que sale el aviso del día anterior. */
const REMINDER_HOUR = 8;

const dateOnly = (value: Date): string => value.toISOString().slice(0, 10);

function bogotaClock(now: Date): { today: string; tomorrow: string; hour: number } {
  const local = new Date(now.getTime() - BOGOTA_OFFSET_MS);
  const tomorrow = new Date(local.getTime() + 24 * 60 * 60 * 1000);
  return {
    today: dateOnly(local),
    tomorrow: dateOnly(tomorrow),
    hour: local.getUTCHours(),
  };
}

const blockersOf = (error: unknown): FiscalScopeBlocker[] | null => {
  if (!(error instanceof ConflictException)) return null;
  const body = error.getResponse() as { blockers?: FiscalScopeBlocker[] };
  return Array.isArray(body?.blockers) ? body.blockers : null;
};

/**
 * QUI-1451 · Deja listo el paso al modo de la organización para el primer día
 * del mes siguiente. Hasta entonces nada cambia.
 *
 * Ese día se vuelve a comprobar TODO (los mismos bloqueos DT-79 del cambio a
 * mano) y se intenta varias veces mientras dure el día, porque el mes anterior
 * solo se puede cerrar cuando termina. Si algo lo impide no se cambia nada y se
 * avisa. Una vez que la organización ya facturó ese mes, o si pasa el día, el
 * programado termina sin aplicarse.
 */
@Injectable()
export class FiscalScopeScheduleService {
  private readonly logger = new Logger(FiscalScopeScheduleService.name);

  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly migration: FiscalScopeMigrationService,
    private readonly audit: AuditService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  async getLatest(organization_id: number): Promise<PublicScheduledChange | null> {
    const row = await this.db.fiscal_scope_scheduled_changes.findFirst({
      where: { organization_id },
      orderBy: { id: 'desc' },
      include: {
        principal_store: { select: { name: true } },
        requested_by: { select: { first_name: true, last_name: true } },
      },
    });
    // Aplicado o cancelado: ya no hay nada que mostrar.
    if (!row || !['pending', 'failed'].includes(row.status)) return null;
    const blockers = (row.last_blockers ?? []) as unknown as FiscalScopeBlocker[];
    return {
      id: row.id,
      scheduled_for: dateOnly(row.scheduled_for),
      status: row.status,
      nit: row.nit,
      principal_store_name: row.principal_store?.name ?? null,
      requested_by:
        `${row.requested_by?.first_name ?? ''} ${row.requested_by?.last_name ?? ''}`.trim() ||
        null,
      created_at: row.created_at,
      pending: blockers.map((b) => ({
        message: b.message,
        link: b.details?.remediation_link ?? null,
      })),
    };
  }

  async schedule(
    organization_id: number,
    user_id: number,
    options: FiscalScopeTransferOptions,
    reason?: string,
  ): Promise<PublicScheduledChange> {
    const preview = await this.migration.proposeChange(
      organization_id,
      'ORGANIZATION',
      user_id,
      reason,
      options,
    );
    if (!preview.schedulable_for) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_SCOPE_SCHEDULE_UNAVAILABLE,
        preview.can_apply
          ? 'El cambio se puede hacer hoy mismo: no hace falta programarlo.'
          : 'Todavía no se puede programar. Resuelve primero lo que está marcado.',
        { blockers: preview.blockers },
      );
    }
    const platform = await this.db.organizations.findUnique({
      where: { id: organization_id },
      select: { is_platform: true },
    });
    if (platform?.is_platform) {
      throw new VendixHttpException(ErrorCodes.ORG_PLATFORM_SCOPE_FORBIDDEN);
    }

    let created: fiscal_scope_scheduled_changes;
    try {
      created = await this.db.fiscal_scope_scheduled_changes.create({
        data: {
          organization_id,
          target_scope: 'ORGANIZATION',
          scheduled_for: new Date(`${preview.schedulable_for}T00:00:00.000Z`),
          principal_store_id: preview.transfer?.principal_store_id ?? null,
          nit: preview.transfer?.nit ?? null,
          reason: reason?.trim() || null,
          requested_by_user_id: user_id,
        },
      });
    } catch (error) {
      // Índice único parcial: ya hay un cambio pendiente.
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      throw new VendixHttpException(
        ErrorCodes.FISCAL_SCOPE_SCHEDULE_UNAVAILABLE,
        'Ya hay un cambio programado. Cancélalo si quieres programar otro.',
      );
    }
    await this.audit.log({
      userId: user_id,
      organizationId: organization_id,
      action: 'FISCAL_SCOPE_CHANGE_SCHEDULED',
      resource: 'organizations',
      resourceId: organization_id,
      newValues: {
        fiscal_scope: 'ORGANIZATION',
        scheduled_for: preview.schedulable_for,
      },
      metadata: { scheduled_change_id: created.id, reason: reason ?? null },
    });
    this.notify('scheduled', created);
    return (await this.getLatest(organization_id))!;
  }

  async cancel(organization_id: number, user_id: number): Promise<{ cancelled: true }> {
    const pending = await this.db.fiscal_scope_scheduled_changes.findFirst({
      where: { organization_id, status: 'pending' },
    });
    const now = new Date();
    // `status: 'pending'` en el `where`: si se aplicó mientras tanto, no se cancela.
    const { count } = pending
      ? await this.db.fiscal_scope_scheduled_changes.updateMany({
          where: { id: pending.id, status: 'pending' },
          data: {
            status: 'cancelled',
            cancelled_at: now,
            cancelled_by_user_id: user_id,
            updated_at: now,
          },
        })
      : { count: 0 };
    if (!pending || count !== 1) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_SCOPE_SCHEDULE_NOT_FOUND,
        'No hay ningún cambio programado para cancelar.',
      );
    }
    await this.audit.log({
      userId: user_id,
      organizationId: organization_id,
      action: 'FISCAL_SCOPE_CHANGE_SCHEDULE_CANCELLED',
      resource: 'organizations',
      resourceId: organization_id,
      metadata: { scheduled_change_id: pending.id },
    });
    this.notify('cancelled', pending);
    return { cancelled: true };
  }

  /** Aviso del día anterior. Sale una sola vez aunque corran dos procesos. */
  async sendReminders(now: Date = new Date()): Promise<number> {
    const { tomorrow, hour } = bogotaClock(now);
    if (hour < REMINDER_HOUR) return 0;
    const due = await this.db.fiscal_scope_scheduled_changes.findMany({
      where: {
        status: 'pending',
        reminder_sent_at: null,
        scheduled_for: new Date(`${tomorrow}T00:00:00.000Z`),
      },
      orderBy: { id: 'asc' },
    });
    let sent = 0;
    for (const row of due) {
      try {
        const preview = await this.migration.proposeChange(
          row.organization_id,
          'ORGANIZATION',
          row.requested_by_user_id,
          undefined,
          { principal_store_id: row.principal_store_id, nit: row.nit },
        );
        const { count } = await this.db.fiscal_scope_scheduled_changes.updateMany({
          where: { id: row.id, status: 'pending', reminder_sent_at: null },
          data: { reminder_sent_at: now, updated_at: now },
        });
        if (count !== 1) continue;
        this.notify(
          'reminder',
          row,
          // Los documentos de este mes no cuentan mañana.
          preview.blockers.filter(
            (b) => b.code !== FiscalScopeBlockerCodes.NOT_PERIOD_START,
          ),
          preview.transfer?.missing.map((m) => m.message),
        );
        sent += 1;
      } catch (error) {
        this.logger.error(
          `fiscal scope reminder failed for scheduled change #${row.id}: ${(error as Error)?.message}`,
        );
      }
    }
    return sent;
  }

  /** Aplica lo programado para hoy y cierra lo que ya no puede aplicarse. */
  async applyDue(now: Date = new Date()): Promise<void> {
    const { today } = bogotaClock(now);
    const due = await this.db.fiscal_scope_scheduled_changes.findMany({
      where: {
        status: 'pending',
        scheduled_for: { lte: new Date(`${today}T00:00:00.000Z`) },
      },
      orderBy: { id: 'asc' },
    });
    for (const row of due) {
      try {
        await this.attempt(row, dateOnly(row.scheduled_for) === today, now);
      } catch (error) {
        // Una falla pasajera (base ocupada) se reintenta en la siguiente vuelta.
        this.logger.error(
          `scheduled fiscal scope change #${row.id} failed: ${(error as Error)?.message}`,
        );
      }
    }
  }

  private async attempt(
    row: fiscal_scope_scheduled_changes,
    on_date: boolean,
    now: Date,
  ): Promise<void> {
    if (!on_date) {
      await this.fail(
        row,
        (row.last_blockers ?? []) as unknown as FiscalScopeBlocker[],
        now,
      );
      return;
    }
    if (!(await this.requesterCanStillChange(row))) {
      await this.fail(
        row,
        [
          {
            code: FiscalScopeBlockerCodes.REQUESTER_WITHOUT_PERMISSION,
            message:
              'Quien lo programó ya no tiene permiso para cambiar la forma de facturar.',
          },
        ],
        now,
      );
      return;
    }
    try {
      const result = await this.migration.applyChange(
        row.organization_id,
        'ORGANIZATION',
        row.requested_by_user_id,
        row.reason ?? 'Cambio programado',
        false,
        {
          principal_store_id: row.principal_store_id,
          nit: row.nit,
          scheduled_change_id: row.id,
        },
      );
      if (result.noop) {
        // Ya estaba en ese modo: no queda nada por aplicar.
        await this.db.fiscal_scope_scheduled_changes.updateMany({
          where: { id: row.id, status: 'pending' },
          data: { status: 'cancelled', cancelled_at: now, updated_at: now },
        });
      }
    } catch (error) {
      const blockers = blockersOf(error);
      if (!blockers) throw error;
      // Con facturas del mes nuevo ya no es inicio de periodo: no tiene arreglo hoy.
      if (blockers.some((b) => b.code === FiscalScopeBlockerCodes.NOT_PERIOD_START)) {
        await this.fail(row, blockers, now);
        return;
      }
      const { count } = await this.db.fiscal_scope_scheduled_changes.updateMany({
        where: { id: row.id, status: 'pending', blocked_notified_at: null },
        data: { blocked_notified_at: now },
      });
      await this.db.fiscal_scope_scheduled_changes.updateMany({
        where: { id: row.id, status: 'pending' },
        data: {
          last_blockers: JSON.parse(JSON.stringify(blockers)),
          last_attempt_at: now,
          updated_at: now,
        },
      });
      if (count === 1) this.notify('blocked', row, blockers);
    }
  }

  /** El permiso se comprueba el día del cambio, no solo al programarlo. */
  private async requesterCanStillChange(
    row: fiscal_scope_scheduled_changes,
  ): Promise<boolean> {
    const requester = await this.db.users.findFirst({
      where: {
        id: row.requested_by_user_id,
        state: { notIn: ['inactive', 'suspended', 'archived'] },
        OR: [
          { user_roles: { some: { roles: { name: 'super_admin' } } } },
          {
            organization_id: row.organization_id,
            user_roles: {
              some: {
                roles: {
                  role_permissions: {
                    some: {
                      granted: true,
                      permissions: { name: FISCAL_SCOPE_WRITE, status: 'active' },
                    },
                  },
                },
              },
            },
          },
        ],
      },
      select: { id: true },
    });
    return requester != null;
  }

  private async fail(
    row: fiscal_scope_scheduled_changes,
    blockers: FiscalScopeBlocker[],
    now: Date,
  ): Promise<void> {
    const { count } = await this.db.fiscal_scope_scheduled_changes.updateMany({
      where: { id: row.id, status: 'pending' },
      data: {
        status: 'failed',
        failed_at: now,
        last_blockers: JSON.parse(JSON.stringify(blockers)),
        updated_at: now,
      },
    });
    if (count === 1) this.notify('failed', row, blockers);
  }

  private notify(
    kind: FiscalScopeScheduleNoticeKind,
    row: Pick<fiscal_scope_scheduled_changes, 'organization_id' | 'scheduled_for'>,
    blockers: Array<{ message: string }> = [],
    /** Lo que habrá que hacer después del cambio: no lo impide. */
    afterwards: string[] = [],
  ): void {
    const notice: FiscalScopeScheduleNotice = {
      kind,
      organization_id: row.organization_id,
      scheduled_for: dateOnly(row.scheduled_for),
      pending: blockers.map((b) => b.message),
      afterwards,
    };
    this.eventEmitter?.emit(FISCAL_SCOPE_SCHEDULE_EVENT, notice);
  }

  private get db() {
    return this.globalPrisma.withoutScope();
  }
}
