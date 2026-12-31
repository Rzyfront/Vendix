import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { periodWaitsForInitialStock } from '../../imports/accounting/initial-stock-period';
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
  /**
   * r2 H13 — defense in depth: when the caller already resolved the
   * accounting entity, the period is read only within it.
   */
  accountingEntityId?: number | null;
  /**
   * C1 (r5 H1) — sesión de Operación fiscal que la reapertura ya está
   * resolviendo por su cuenta: no se reabre aquí (el llamador la actualiza).
   */
  exceptSessionId?: number | null;
}

const PERIOD_INCLUDE = {
  closed_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  _count: { select: { accounting_entries: true } },
} as const;

/** Mes contable devuelto por `ensureMonthPeriod`. */
export interface FiscalMonthPeriod {
  id: number;
  status: string;
  start_date: Date;
  end_date: Date;
}

export interface EnsureMonthPeriodParams {
  organization_id: number;
  accounting_entity_id: number;
  year: number;
  /** 1-12 */
  month: number;
}

/**
 * C1 (Parte C, r1 H17) — bloqueo por entidad y año dentro de la transacción.
 * El cierre anual usa la MISMA clave, así que reabrir, cerrar o crear un mes
 * se serializa con él. Sin transacción el bloqueo se soltaría al instante:
 * llámalo siempre con un `tx`.
 */
export async function lockFiscalYear(
  tx: Prisma.TransactionClient,
  accountingEntityId: number,
  year: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('fiscal_year_lock'), hashtext(${accountingEntityId}::text || ':' || ${year}::text))`;
}

/** ¿Alguno de esos años tiene un cierre anual cerrado en la entidad? */
export async function findLockedYear(
  client: Pick<Prisma.TransactionClient, 'fiscal_close_sessions'>,
  accountingEntityId: number | null | undefined,
  years: number[],
): Promise<number | null> {
  if (!accountingEntityId || years.length === 0) return null;
  const locked = await client.fiscal_close_sessions.findFirst({
    where: {
      accounting_entity_id: accountingEntityId,
      close_type: 'annual',
      status: 'closed',
      period_year: years.length === 1 ? years[0] : { in: years },
    },
    select: { id: true, period_year: true },
  });
  return locked ? locked.period_year : null;
}

/** Día UTC (00:00:00.000) de una fecha: la misma normalización del motor automático. */
function utcDay(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

export type ClosedPeriodCovering =
  | { kind: 'period'; id: number; name: string }
  | { kind: 'year'; year: number };

/**
 * C1 (r5 H1) — ÚNICA lectura de "¿esta fecha está cerrada?" para quien no
 * contabiliza (facturación). Replica la regla del motor automático
 * (`AutoEntryService`): organización, entidad propia o sin entidad, mes
 * `closed` que cubre el día UTC (la fila con entidad gana), más el año con
 * cierre anual (bloqueado aunque no exista el mes).
 */
export async function findClosedPeriodCovering(
  client: Pick<
    Prisma.TransactionClient,
    'fiscal_periods' | 'fiscal_close_sessions'
  >,
  params: {
    organization_id: number;
    accounting_entity_id: number;
    date: Date;
  },
): Promise<ClosedPeriodCovering | null> {
  const day = utcDay(params.date);
  const period = await client.fiscal_periods.findFirst({
    where: {
      organization_id: params.organization_id,
      OR: [
        { accounting_entity_id: params.accounting_entity_id },
        { accounting_entity_id: null },
      ],
      status: 'closed',
      start_date: { lte: day },
      end_date: { gte: day },
    },
    orderBy: { accounting_entity_id: 'desc' },
    select: { id: true, name: true },
  });
  if (period) return { kind: 'period', id: period.id, name: period.name };
  const year = await findLockedYear(client, params.accounting_entity_id, [
    day.getUTCFullYear(),
  ]);
  return year != null ? { kind: 'year', year } : null;
}

/**
 * C1 (r5 H1) — guardia de facturación: rechaza con `FISCAL_ACCOUNTING_BLOCKED`
 * cuando el mes (o el año) de la fecha está cerrado en Contabilidad.
 */
export async function assertFiscalDateOpenForInvoicing(
  client: Pick<
    Prisma.TransactionClient,
    'fiscal_periods' | 'fiscal_close_sessions'
  >,
  params: {
    organization_id: number;
    accounting_entity_id: number;
    issue_date: Date;
    action: string;
  },
): Promise<void> {
  const closed = await findClosedPeriodCovering(client, {
    organization_id: params.organization_id,
    accounting_entity_id: params.accounting_entity_id,
    date: params.issue_date,
  });
  if (!closed) return;
  throw new VendixHttpException(
    ErrorCodes.FISCAL_ACCOUNTING_BLOCKED,
    `Cannot ${params.action} fiscal document because the fiscal period is closed.`,
    {
      accounting_entity_id: params.accounting_entity_id,
      ...(closed.kind === 'period'
        ? { fiscal_period_id: closed.id, fiscal_period_name: closed.name }
        : { locked_year: closed.year }),
      issue_date: utcDay(params.issue_date).toISOString().split('T')[0],
    },
  );
}

function yearLockedError(year: number) {
  return new VendixHttpException(
    ErrorCodes.FISCAL_PERIOD_YEAR_LOCKED,
    `El año ${year} está cerrado y no se puede reabrir (C. Comercio art. 57)`,
  );
}

/**
 * r2 H1 — takes the entity+year lock for EVERY year of [start, end], in
 * ascending order (same order everywhere, so two ranges never deadlock).
 */
async function lockRangeYears(
  tx: Prisma.TransactionClient,
  accountingEntityId: number,
  start: Date,
  end: Date,
): Promise<void> {
  for (const year of yearsOfRange(start, end)) {
    await lockFiscalYear(tx, accountingEntityId, year);
  }
}

/** Años calendario (UTC) que toca el rango [start, end]. */
export function yearsOfRange(start: Date, end: Date): number[] {
  const years: number[] = [];
  for (let y = start.getUTCFullYear(); y <= end.getUTCFullYear(); y++) {
    years.push(y);
  }
  return years;
}

/**
 * C1 (Parte C, r1 H2) — ÚNICO creador de meses contables. Devuelve el
 * período de la entidad que cubre el mes calendario (contiene su primer y su
 * último día) o lo crea `open` con bordes UTC 00:00:00.000 → último día
 * 23:59:59.999 y nombre `YYYY-MM`. Antes de crear exige que el año no tenga
 * cierre anual (`FISCAL_PERIOD_YEAR_LOCKED`).
 *
 * Debe correr dentro de una transacción: toma el bloqueo de la entidad y el
 * año (el del cierre anual), así que dos creadores concurrentes del mismo mes
 * se serializan y el segundo encuentra por cobertura el que creó el primero.
 * Si el nombre `YYYY-MM` ya existe con un rango que no cubre el mes, se
 * rechaza antes del INSERT (un error de único abortaría la transacción).
 */
export async function ensureFiscalMonthPeriodInTx(
  tx: Prisma.TransactionClient,
  params: EnsureMonthPeriodParams,
): Promise<FiscalMonthPeriod> {
  const { organization_id, accounting_entity_id, year, month } = params;
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new VendixHttpException(
      ErrorCodes.ACC_VALIDATE_002,
      `Invalid fiscal month ${year}-${month}`,
    );
  }
  const start_date = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const end_date = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
  // Un mes creado a mano puede terminar a las 00:00 del último día: la
  // cobertura se mide por día, no por milisegundo.
  const last_day = new Date(Date.UTC(year, month, 0, 0, 0, 0, 0));
  const name = `${year}-${String(month).padStart(2, '0')}`;
  const select = { id: true, status: true, start_date: true, end_date: true };
  const findCovering = () =>
    tx.fiscal_periods.findFirst({
      where: {
        accounting_entity_id,
        start_date: { lte: start_date },
        end_date: { gte: last_day },
      },
      orderBy: { start_date: 'desc' },
      select,
    });

  await lockFiscalYear(tx, accounting_entity_id, year);
  const existing = await findCovering();
  if (existing) return existing;

  if ((await findLockedYear(tx, accounting_entity_id, [year])) !== null) {
    throw yearLockedError(year);
  }

  // El nombre `YYYY-MM` ya existe en la entidad con otro rango: no se
  // inventa un segundo mes ni se postea en uno que no cubre la fecha.
  const sameName = await tx.fiscal_periods.findFirst({
    where: { accounting_entity_id, name },
    select: { id: true, status: true },
  });
  if (sameName) {
    throw new VendixHttpException(
      ErrorCodes.SYS_CONFLICT_001,
      `Fiscal period '${name}' already exists (id ${sameName.id}, status ${sameName.status}) but does not cover the month`,
    );
  }

  return tx.fiscal_periods.create({
    data: {
      organization_id,
      accounting_entity_id,
      name,
      start_date,
      end_date,
      status: 'open',
    },
    select,
  });
}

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
    const client = tx ?? this.prisma;
    return (await findLockedYear(client, accountingEntityId, [year])) !== null;
  }

  /**
   * r2 H1 — does any year of [start, end] have a closed annual close? A
   * period that crosses the year is locked when ANY of its years is.
   */
  async isRangeLocked(
    accountingEntityId: number | null | undefined,
    start: Date,
    end: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const client = tx ?? this.prisma;
    return (
      (await findLockedYear(client, accountingEntityId, yearsOfRange(start, end))) !==
      null
    );
  }

  /**
   * C1 (Parte C, r1 H2/H3) — crear, editar fechas o borrar un período exige
   * que ningún año del rango tenga cierre anual.
   */
  async assertRangeYearsOpen(
    accountingEntityId: number | null | undefined,
    start: Date,
    end: Date,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;
    const locked = await findLockedYear(
      client,
      accountingEntityId,
      yearsOfRange(start, end),
    );
    if (locked !== null) throw yearLockedError(locked);
  }

  /**
   * C1 (Parte C, r4 H4) — runs a manual period write (create / move dates /
   * delete) inside ONE transaction that first takes the entity+year lock of
   * EVERY year of every range (ascending, so two writers never deadlock) and
   * only then checks that none of them has a closed annual close. Same order
   * as `closePeriod`: an annual close running at the same time serializes
   * with the write instead of leaving an open month inside a closed year.
   */
  async runInOpenYears<T>(
    accountingEntityId: number | null | undefined,
    ranges: Array<{ start: Date; end: Date }>,
    work: (tx: Prisma.TransactionClient) => Promise<T>,
    tx?: Prisma.TransactionClient,
  ): Promise<T> {
    return this.run(tx, async (inner) => {
      if (accountingEntityId) {
        const years = [
          ...new Set(ranges.flatMap((r) => yearsOfRange(r.start, r.end))),
        ].sort((a, b) => a - b);
        for (const year of years) {
          await lockFiscalYear(inner, accountingEntityId, year);
        }
      }
      for (const range of ranges) {
        await this.assertRangeYearsOpen(
          accountingEntityId,
          range.start,
          range.end,
          inner,
        );
      }
      return work(inner);
    });
  }

  /**
   * C1 (Parte C, r1 H2) — el mes contable de `year`/`month` (1-12) de la
   * entidad: lo reutiliza por cobertura o lo crea `open`. Rechaza crear en un
   * año cerrado con `FISCAL_PERIOD_YEAR_LOCKED`.
   */
  async ensureMonthPeriod(params: {
    organization_id: number;
    accounting_entity_id: number;
    year: number;
    month: number;
    tx?: Prisma.TransactionClient;
  }): Promise<{ id: number; status: string; start_date: Date; end_date: Date }> {
    const { tx, ...month } = params;
    return this.run(tx, (inner) => ensureFiscalMonthPeriodInTx(inner, month));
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
    /** r2 H1 — start of the range; when given, every year is checked. */
    periodStart?: Date | null;
    periodEnd: Date;
    tx?: Prisma.TransactionClient;
  }): Promise<void> {
    this.assertAdminAndReason(params.source, params.reason);
    await this.assertRangeYearsOpen(
      params.accountingEntityId,
      params.periodStart ?? params.periodEnd,
      params.periodEnd,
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

  /**
   * r2 H13 — defense in depth: reads the period within the tenant. Filters
   * by the entity the caller resolved and by the organization of the request
   * context. The super admin (platform guard) is not bound to its own
   * organization, and a context-less call (job) keeps the caller's scoping.
   */
  private findScopedPeriod(
    tx: Prisma.TransactionClient,
    periodId: number,
    options: LifecycleOptions,
  ) {
    const where: Prisma.fiscal_periodsWhereInput = { id: periodId };
    if (options.accountingEntityId) {
      where.accounting_entity_id = options.accountingEntityId;
    }
    const organizationId = RequestContextService.getOrganizationId();
    if (
      organizationId &&
      options.source !== 'superadmin' &&
      !RequestContextService.isSuperAdmin()
    ) {
      where.organization_id = organizationId;
    }
    return tx.fiscal_periods.findFirst({ where });
  }

  async closePeriod(periodId: number, options: LifecycleOptions) {
    return this.run(options.tx, async (tx) => {
      const period = await this.findScopedPeriod(tx, periodId, options);
      if (!period) throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
      if (period.status !== 'open' && period.status !== 'closing') {
        throw new VendixHttpException(ErrorCodes.FISCAL_PERIOD_NOT_OPEN);
      }
      // r3 H11: same rule as reopen. Without an accounting entity the close
      // could neither be checked against the annual close nor audited.
      if (!period.accounting_entity_id) {
        throw new VendixHttpException(
          ErrorCodes.MISSING_ACCOUNTING_ENTITY,
          'El período no tiene entidad fiscal: no se puede cerrar sin auditoría',
        );
      }
      // r1 H17 + r2 H1: serializes with the annual close of EVERY year of
      // the range, then refuses to touch a range with a closed year.
      await lockRangeYears(
        tx,
        period.accounting_entity_id,
        period.start_date,
        period.end_date,
      );
      await this.assertRangeYearsOpen(
        period.accounting_entity_id,
        period.start_date,
        period.end_date,
        tx,
      );

      const drafts = await tx.accounting_entries.count({
        where: { fiscal_period_id: periodId, status: 'draft' },
      });
      if (drafts > 0) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_PERIOD_HAS_DRAFT_ENTRIES,
          `El mes tiene ${drafts} asientos en borrador. Publícalos o elimínalos antes de cerrarlo.`,
          { draft_entries: drafts },
        );
      }

      // An import took the initial stock of this month out and has not
      // published the entries that replace it (importer §6.5.1).
      const waits = await periodWaitsForInitialStock(tx, period.organization_id, periodId);
      if (waits) {
        throw new VendixHttpException(
          ErrorCodes.ACC_CONFLICT_001,
          waits.kind === 'incomplete'
            ? `Inventario inicial revertido, falta publicar los asientos: a la importación #${waits.run_number} le ${waits.missing.isNegative() ? 'sobran' : 'faltan'} $${waits.missing.abs().toNumber().toLocaleString('es-CO', { maximumFractionDigits: 2 })} de inventario. ${waits.way_out}.`
            : waits.way_out
              ? `Inventario inicial revertido y sin asientos que lo reemplacen. ${waits.way_out}.`
              : 'Inventario inicial revertido, falta publicar los asientos: espera a que termine la importación para cerrar el mes. Si ya terminó y anulaste sus asientos a mano, deshaz la importación en el Importador o, en Contabilidad, anula la reversión de la carga inicial.',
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
      const period = await this.findScopedPeriod(tx, periodId, options);
      if (!period) throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
      // r2 H13: without an accounting entity the reopening could neither be
      // checked against the annual close nor audited (mandatory column).
      if (!period.accounting_entity_id) {
        throw new VendixHttpException(
          ErrorCodes.MISSING_ACCOUNTING_ENTITY,
          'El período no tiene entidad fiscal: no se puede reabrir sin auditoría',
        );
      }

      // r1 H17 + r2 H1: lock EVERY year of the range BEFORE checking whether
      // any is closed, so no reopening races a concurrent annual close.
      await lockRangeYears(
        tx,
        period.accounting_entity_id,
        period.start_date,
        period.end_date,
      );
      await this.assertRangeYearsOpen(
        period.accounting_entity_id,
        period.start_date,
        period.end_date,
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
      // C1 (r5 H1): un solo cierre. Las sesiones de Operación fiscal no
      // anuales que dependen de este mes dejan de figurar como cerradas, en
      // la misma transacción y con la misma auditoría. El año nunca se toca.
      const reopenedSessions = await tx.fiscal_close_sessions.findMany({
        where: {
          accounting_entity_id: period.accounting_entity_id,
          status: 'closed',
          close_type: { not: 'annual' },
          period_start: { lte: period.end_date },
          period_end: { gte: period.start_date },
          ...(options.exceptSessionId != null
            ? { id: { not: options.exceptSessionId } }
            : {}),
        },
        select: { id: true },
      });
      const reopenedSessionIds = reopenedSessions.map((row) => row.id);
      if (reopenedSessionIds.length > 0) {
        await tx.fiscal_close_sessions.updateMany({
          where: { id: { in: reopenedSessionIds }, status: 'closed' },
          data: {
            status: 'reopened',
            reopened_at: new Date(),
            reopen_reason: options.reason.trim(),
          },
        });
      }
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
          metadata: {
            reason: options.reason.trim(),
            source: options.source,
            reopened_close_session_ids: reopenedSessionIds,
          },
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
