import { ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';

/** Puerta por la que llega el cierre o la reapertura (queda en la auditoría). */
export type FiscalPeriodLifecycleSource =
  | 'accounting'
  | 'fiscal_close'
  | 'organization'
  | 'superadmin'
  | 'vex';

export const FISCAL_PERIOD_REOPEN_MIN_REASON = 20;

interface LifecycleOptions {
  tx?: Prisma.TransactionClient;
  source: FiscalPeriodLifecycleSource;
  actorUserId?: number | null;
  /** Tienda del evento; por defecto la del contexto de la petición. */
  storeId?: number | null;
}

const PERIOD_INCLUDE = {
  closed_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  _count: { select: { accounting_entries: true } },
} as const;

/**
 * C1 (Parte C) — ÚNICO punto que cambia `fiscal_periods.status` entre
 * `open` y `closed`. Contabilidad, Operación fiscal, organización,
 * superadmin y Vex pasan por aquí: así el cierre emite siempre
 * `fiscal_period.closed` y la reapertura exige admin, motivo y año abierto.
 */
@Injectable()
export class FiscalPeriodLifecycleService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  /** ¿Existe un cierre anual cerrado de la entidad para ese año? */
  async isYearLocked(
    accountingEntityId: number | null | undefined,
    year: number,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    if (!accountingEntityId) return false;
    const client = tx ?? this.prisma;
    const locked = await client.fiscal_close_sessions.findFirst({
      where: {
        accounting_entity_id: accountingEntityId,
        close_type: 'annual',
        status: 'closed',
        period_year: year,
      },
      select: { id: true },
    });
    return Boolean(locked);
  }

  /**
   * Reglas de reapertura que no dependen de una fila de `fiscal_periods`
   * (también las usa la sesión de cierre sin período enlazado): admin, motivo
   * y año no bloqueado.
   */
  async assertCanReopen(params: {
    reason: string | null | undefined;
    source: FiscalPeriodLifecycleSource;
    accountingEntityId: number | null | undefined;
    periodEnd: Date;
    tx?: Prisma.TransactionClient;
  }): Promise<void> {
    this.assertAdminAndReason(params.source, params.reason);
    await this.assertYearOpen(
      params.accountingEntityId,
      params.periodEnd.getUTCFullYear(),
      params.tx,
    );
  }

  private assertAdminAndReason(
    source: FiscalPeriodLifecycleSource,
    reason: string | null | undefined,
  ) {
    if (source !== 'superadmin' && !RequestContextService.isOwnerOrAdmin()) {
      throw new VendixHttpException(ErrorCodes.FISCAL_PERIOD_REOPEN_FORBIDDEN);
    }
    if ((reason ?? '').trim().length < FISCAL_PERIOD_REOPEN_MIN_REASON) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_REOPEN_REASON_REQUIRED,
      );
    }
  }

  private async assertYearOpen(
    accountingEntityId: number | null | undefined,
    year: number,
    tx?: Prisma.TransactionClient,
  ) {
    if (await this.isYearLocked(accountingEntityId, year, tx)) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_YEAR_LOCKED,
        `El año ${year} está cerrado y no se puede reabrir (C. Comercio art. 57)`,
      );
    }
  }

  async closePeriod(periodId: number, options: LifecycleOptions) {
    return this.run(options.tx, async (tx) => {
      const period = await tx.fiscal_periods.findUnique({
        where: { id: periodId },
      });
      if (!period) throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
      if (period.status !== 'open' && period.status !== 'closing') {
        throw new VendixHttpException(ErrorCodes.FISCAL_PERIOD_NOT_OPEN);
      }

      const drafts = await tx.accounting_entries.count({
        where: { fiscal_period_id: periodId, status: 'draft' },
      });
      if (drafts > 0) {
        throw new ConflictException(
          `Cannot close fiscal period: there are ${drafts} draft entries. Post or delete them first.`,
        );
      }

      const actor = options.actorUserId ?? RequestContextService.getUserId();
      // Update condicional: si otro cierre ganó la carrera, 0 filas.
      const updated = await tx.fiscal_periods.updateMany({
        where: { id: periodId, status: { in: ['open', 'closing'] } },
        data: {
          status: 'closed',
          closed_by_user_id: actor ?? null,
          closed_at: new Date(),
        },
      });
      if (updated.count === 0) {
        throw new VendixHttpException(ErrorCodes.FISCAL_PERIOD_NOT_OPEN);
      }

      const closed = await tx.fiscal_periods.findUniqueOrThrow({
        where: { id: periodId },
        include: PERIOD_INCLUDE,
      });
      const storeId = options.storeId ?? RequestContextService.getStoreId();
      // Flujos P1.1: fiscal_period.closed en la misma transacción.
      await recordTriggerEvent(tx as never, 'fiscal_period.closed', {
        store_id: storeId,
        fiscal_period_id: closed.id,
        name: closed.name,
        end_date: closed.end_date,
      });
      await this.audit(tx, closed, storeId, actor, {
        event_type: 'fiscal_period_closed',
        previous_status: period.status,
        new_status: 'closed',
        metadata: { source: options.source },
      });
      return closed;
    });
  }

  async reopenPeriod(
    periodId: number,
    options: LifecycleOptions & { reason: string },
  ) {
    return this.run(options.tx, async (tx) => {
      // Admin y motivo se validan antes de leer nada del período.
      this.assertAdminAndReason(options.source, options.reason);
      const period = await tx.fiscal_periods.findUnique({
        where: { id: periodId },
      });
      if (!period) throw new VendixHttpException(ErrorCodes.ACC_FIND_003);

      await this.assertYearOpen(
        period.accounting_entity_id,
        period.end_date.getUTCFullYear(),
        tx,
      );
      if (period.status !== 'closed') {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          `Cannot reopen fiscal period — current status is '${period.status}'`,
        );
      }

      const updated = await tx.fiscal_periods.updateMany({
        where: { id: periodId, status: 'closed' },
        data: { status: 'open', closed_by_user_id: null, closed_at: null },
      });
      if (updated.count === 0) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          'Cannot reopen fiscal period — it is no longer closed',
        );
      }

      const reopened = await tx.fiscal_periods.findUniqueOrThrow({
        where: { id: periodId },
        include: PERIOD_INCLUDE,
      });
      const actor = options.actorUserId ?? RequestContextService.getUserId();
      await this.audit(
        tx,
        reopened,
        options.storeId ?? RequestContextService.getStoreId(),
        actor,
        {
          event_type: 'fiscal_period_reopened',
          previous_status: 'closed',
          new_status: 'open',
          metadata: { reason: options.reason.trim(), source: options.source },
        },
      );
      return reopened;
    });
  }

  private run<T>(
    tx: Prisma.TransactionClient | undefined,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (tx) return work(tx);
    return this.prisma.$transaction((inner) =>
      work(inner as Prisma.TransactionClient),
    ) as Promise<T>;
  }

  /**
   * Auditoría atómica con el cambio: se escribe con la misma transacción en
   * `fiscal_operation_events` (la misma tabla y forma de `FiscalAuditService`).
   */
  private async audit(
    tx: Prisma.TransactionClient,
    period: {
      id: number;
      organization_id: number;
      accounting_entity_id: number | null;
    },
    storeId: number | null | undefined,
    actor: number | null | undefined,
    event: {
      event_type: string;
      previous_status: string;
      new_status: string;
      metadata: Record<string, unknown>;
    },
  ) {
    // Sin entidad fiscal no hay dónde auditar (columna obligatoria).
    if (!period.accounting_entity_id) return;
    const requestId = RequestContextService.getRequestId();
    await tx.fiscal_operation_events.create({
      data: {
        organization_id: period.organization_id,
        store_id: storeId ?? undefined,
        accounting_entity_id: period.accounting_entity_id,
        event_type: event.event_type,
        resource_type: 'fiscal_period',
        resource_id: period.id,
        previous_status: event.previous_status,
        new_status: event.new_status,
        actor_user_id: actor ?? undefined,
        metadata: JSON.parse(
          JSON.stringify({
            ...event.metadata,
            ...(requestId ? { request_id: requestId } : {}),
          }),
        ) as Prisma.InputJsonObject,
      },
    });
  }
}
