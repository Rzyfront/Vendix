import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
import {
  isStoreViewOfEntity,
  mergeVisibility,
  projectCloseSessionForStore,
  visibilityFragment,
} from './fiscal-store-visibility.util';
import {
  buildDateRangeFilter,
  calendarMonthsInRange,
  coversByUtcDay,
  monthsNotClosed,
  periodHasEnded,
  resolveFiscalPeriodRange,
  utcDayStart,
  utcNextDay,
  withinByUtcDay,
  yearNotEndedMessage,
  type CalendarMonth,
  type FiscalCloseType,
} from './fiscal-period.util';
import {
  FISCAL_CLOSE_CHECKS,
  withCheckFixLinks,
  withFixLinkHint,
} from '../constants/fiscal-close-checks';
import {
  FiscalPeriodLifecycleService,
  FiscalPeriodLifecycleSource,
  lockFiscalYear,
} from '../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { AP_OWED_STATUSES } from '../../store/accounts-payable/utils/ap-due-window.util';
import {
  CreateFiscalCloseSessionDto,
  FiscalCloseQueryDto,
  OverrideFiscalCloseCheckDto,
  ReopenFiscalCloseDto,
} from '../dto/fiscal-operations.dto';
import { FiscalAuditService } from './fiscal-audit.service';
import {
  REPORT_ENTRY_STATUSES,
  accountSection,
  isProfitAndLoss,
  signedBySection,
} from '../../store/accounting/reports/accounting-reports.service';

export interface FiscalClosePreviewCheck {
  /** C1 (Parte C): pista de la pantalla donde se arregla el punto. */
  fix_link_hint?: string;
  check_key: string;
  title: string;
  blocking: boolean;
  status: string;
  result_summary: string | null;
}

export interface FiscalClosePreview {
  session_id: number | null;
  session_status: string | null;
  checks: FiscalClosePreviewCheck[];
}

export type AnnualCloseSection =
  | 'revenue'
  | 'cost_of_sales'
  | 'production_cost'
  | 'operating_expense';

export interface AnnualCloseAccountRow {
  account_code: string;
  account_name: string;
  section: AnnualCloseSection;
  /** Signed like the income statement (revenue on the credit side). */
  balance: number;
}

export interface AnnualCloseResults extends Record<AnnualCloseSection, number> {
  net_income: number;
  accounts: AnnualCloseAccountRow[];
}

export interface AnnualCloseSimulation {
  period_year: number;
  period_start: Date;
  period_end: Date;
  session: {
    status: string;
    closed_at: Date | null;
    reopened_at: Date | null;
    reopen_reason: string | null;
  } | null;
  fiscal_period: { name: string; status: string } | null;
  checks: FiscalClosePreviewCheck[];
  already_closed: boolean;
  /** `false` mientras el año no haya terminado en Colombia: no se puede cerrar. */
  year_ended: boolean;
  store_view_of_entity: boolean;
  can_close: boolean;
  /** `null` when a store reads the organization's NIT (no amounts). */
  results: AnnualCloseResults | null;
  /** The module's close records no closing entry today. */
  closing_entries: never[];
}

type EvaluatedFiscalCloseCheckStatus = 'failed' | 'warning' | 'passed';

interface EvaluatedFiscalCloseCheck {
  check_key: string;
  title: string;
  description: string;
  blocking: boolean;
  status: EvaluatedFiscalCloseCheckStatus;
  result_summary: string;
  metadata: Prisma.InputJsonObject;
}

/** A check result after keeping its audited manual override. */
interface FiscalCloseCheckWithOverride {
  check_key: string;
  title: string;
  description: string;
  blocking: boolean;
  status: EvaluatedFiscalCloseCheckStatus | 'manually_overridden';
  result_summary: string;
  metadata: Prisma.InputJsonObject;
  preserveOverride: boolean;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Mes contable (`fiscal_periods`) resuelto para una sesión de cierre. */
interface ResolvedFiscalPeriod {
  id: number;
  status: string;
  start_date: Date;
  end_date: Date;
}

/** Lo mínimo de la sesión para resolver sus meses contables. */
interface SessionPeriodScope {
  organization_id: number;
  accounting_entity_id: number;
  close_type: string;
  period_start: Date;
  period_end: Date;
}

/** Mismo patrón que el ciclo de vida: `tx ?? this.prisma`. */
type FiscalPeriodsReader = Prisma.TransactionClient | GlobalPrismaService;

@Injectable()
export class FiscalCloseService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly eventEmitter: EventEmitter2,
    private readonly audit: FiscalAuditService,
    private readonly lifecycle: FiscalPeriodLifecycleService,
  ) {}

  async list(contexts: FiscalOperationsContext[], query: FiscalCloseQueryDto) {
    const sessions = await this.prisma.fiscal_close_sessions.findMany({
      where: {
        ...this.whereForContexts(contexts),
        ...(query.status ? { status: query.status } : {}),
        ...(query.period_year ? { period_year: query.period_year } : {}),
        ...(query.store_id ? { store_id: query.store_id } : {}),
      },
      orderBy: [{ period_end: 'desc' }, { id: 'desc' }],
      include: {
        accounting_entity: true,
        store: true,
        checks: { orderBy: { id: 'asc' } },
      },
    });
    const withStatus = await this.projectStatusFromPeriods(sessions);
    return withStatus.map((session) =>
      projectCloseSessionForStore(withCheckFixLinks(session), contexts),
    );
  }

  async findOne(contexts: FiscalOperationsContext[], id: number) {
    const [session] = await this.projectStatusFromPeriods([
      await this.loadOne(contexts, id),
    ]);
    return projectCloseSessionForStore(session, contexts);
  }

  /**
   * C1 (r4 H11) — read-side projection: reopening a month from Accounting
   * goes through the lifecycle and never writes the session, so a monthly
   * session still `closed` whose month is no longer closed would show
   * «Cerrado» while the month accepts entries. Such a session is shown as
   * `reopened`. The annual close is irreversible and is never projected;
   * the stored row is never touched and the write paths (`loadOne`) keep
   * reading the real status.
   */
  private async projectStatusFromPeriods<
    T extends {
      status: unknown;
      close_type: unknown;
      accounting_entity_id: number;
      period_start: Date;
      period_end: Date;
    },
  >(sessions: T[]): Promise<T[]> {
    const candidates = sessions.filter(
      (session) =>
        String(session.status) === 'closed' &&
        String(session.close_type) !== 'annual',
    );
    if (candidates.length === 0) return sessions;
    const rows = await this.prisma.fiscal_periods.findMany({
      where: {
        accounting_entity_id: {
          in: [...new Set(candidates.map((s) => s.accounting_entity_id))],
        },
        start_date: {
          lt: utcNextDay(
            new Date(Math.max(...candidates.map((s) => s.period_end.getTime()))),
          ),
        },
        end_date: {
          gte: utcDayStart(
            new Date(Math.min(...candidates.map((s) => s.period_start.getTime()))),
          ),
        },
      },
      select: {
        id: true,
        accounting_entity_id: true,
        status: true,
        start_date: true,
        end_date: true,
      },
    });
    return sessions.map((session) => {
      if (!candidates.includes(session)) return session;
      const mine = rows.filter(
        (row) => row.accounting_entity_id === session.accounting_entity_id,
      );
      const reopened = calendarMonthsInRange(
        session.period_start,
        session.period_end,
      ).some((month) => {
        const narrowest = this.narrowestCovering(
          mine.map((row) => ({ ...row, status: String(row.status) })),
          month,
        );
        return narrowest !== null && narrowest.status !== 'closed';
      });
      return reopened ? { ...session, status: 'reopened' } : session;
    });
  }

  /** Narrowest period row that covers the calendar month (by UTC day). */
  private narrowestCovering<
    R extends { id: number; start_date: Date; end_date: Date },
  >(rows: R[], month: CalendarMonth): R | null {
    const span = (row: R) => row.end_date.getTime() - row.start_date.getTime();
    const covering = rows
      .filter((row) => coversByUtcDay(row, month.start, month.end))
      .sort((a, b) => span(a) - span(b) || a.id - b.id);
    return covering[0] ?? null;
  }

  /** Lectura sin proyección: la usan las acciones que necesitan la fila entera. */
  private async loadOne(contexts: FiscalOperationsContext[], id: number) {
    const session = await this.prisma.fiscal_close_sessions.findFirst({
      where: { ...this.whereForContexts(contexts), id },
      include: {
        accounting_entity: true,
        store: true,
        fiscal_period: true,
        checks: { orderBy: { id: 'asc' } },
      },
    });

    if (!session) throw new NotFoundException('Fiscal close session not found');
    return withCheckFixLinks(session);
  }

  async createCloseSession(
    context: FiscalOperationsContext,
    dto: CreateFiscalCloseSessionDto,
  ) {
    const userId = RequestContextService.getUserId();
    if (!userId) throw new BadRequestException('User context is required');

    // Default a 'monthly' para preservar el comportamiento previo. El rango se
    // resuelve con el close_type ya normalizado, de modo que bimonthly y
    // four_monthly produzcan periodos multi-mes correctos.
    const closeType: FiscalCloseType = dto.close_type ?? 'monthly';
    const period = resolveFiscalPeriodRange({ ...dto, close_type: closeType });
    // C1 (r1 H1): enlace por cobertura de día UTC (el mes del motor termina a
    // las 23:59:59.999). Es solo una pista: `close()` y `reopen()` vuelven a
    // resolver el mes dentro de su transacción. El cierre anual no enlaza mes.
    const lookups = await this.lookupMonthPeriods(this.prisma, {
      organization_id: context.organization_id,
      accounting_entity_id: context.accounting_entity_id,
      close_type: closeType,
      period_start: period.period_start,
      period_end: period.period_end,
    });
    const linkable = lookups.filter(
      (lookup) =>
        lookup.period &&
        withinByUtcDay(lookup.period, period.period_start, period.period_end),
    );
    const fiscalPeriod =
      lookups.length === 1 && linkable.length === 1 ? linkable[0].period : null;

    const existing = await this.prisma.fiscal_close_sessions.findFirst({
      where: {
        accounting_entity_id: context.accounting_entity_id,
        close_type: closeType,
        period_year: period.period_year,
        period_month: period.period_month,
      },
      include: { checks: true },
    });
    if (existing) return existing;

    const session = await this.prisma.fiscal_close_sessions.create({
      data: {
        organization_id: context.organization_id,
        store_id: context.store_id,
        accounting_entity_id: context.accounting_entity_id,
        fiscal_period_id: fiscalPeriod?.id,
        close_type: closeType,
        period_year: period.period_year,
        period_month: period.period_month,
        period_start: period.period_start,
        period_end: period.period_end,
        started_by_user_id: userId,
      },
    });

    this.eventEmitter.emit('fiscal.close.created', {
      id: session.id,
      organization_id: session.organization_id,
      store_id: session.store_id,
      accounting_entity_id: session.accounting_entity_id,
    });
    await this.audit.logForResource(session, {
      event_type: 'fiscal.close.created',
      resource_type: 'fiscal_close_session',
      close_session_id: session.id,
      new_status: session.status,
      metadata: {
        close_type: session.close_type,
        period_year: session.period_year,
        period_month: session.period_month,
      },
    });

    return this.runChecks([context], session.id);
  }

  async runChecks(contexts: FiscalOperationsContext[], sessionId: number) {
    const session = await this.loadOne(contexts, sessionId);
    if (session.status === 'closed' || session.status === 'cancelled')
      throw new BadRequestException(
        'Closed or cancelled fiscal close sessions cannot be rechecked',
      );
    const results = await this.evaluateChecks(session);
    const existingChecks = await this.prisma.fiscal_close_checks.findMany({
      where: { close_session_id: session.id },
      select: {
        check_key: true,
        status: true,
        metadata: true,
      },
    });
    const persistedResults = this.withPersistedOverrides(
      results,
      existingChecks,
    );
    const hasBlockingFailure = persistedResults.some(
      (result) => result.blocking && result.status === 'failed',
    );

    await this.prisma.$transaction(async (tx) => {
      for (const result of persistedResults) {
        await tx.fiscal_close_checks.upsert({
          where: {
            close_session_id_check_key: {
              close_session_id: session.id,
              check_key: result.check_key,
            },
          },
          create: {
            close_session_id: session.id,
            check_key: result.check_key,
            title: result.title,
            description: result.description,
            status: result.status,
            severity: result.blocking ? 'blocking' : 'warning',
            result_summary: result.result_summary,
            blocking: result.blocking,
            metadata: result.metadata,
          },
          update: {
            title: result.title,
            description: result.description,
            status: result.status,
            severity: result.blocking ? 'blocking' : 'warning',
            result_summary: result.result_summary,
            blocking: result.blocking,
            metadata: result.metadata,
            ...(result.preserveOverride
              ? {}
              : {
                  override_reason: null,
                  resolved_by_user_id: null,
                  resolved_at: null,
                }),
          },
        });
      }

      // C1 (r1 H17): update condicional sobre el estado leído; si la sesión
      // cambió en paralelo (p. ej. se cerró), no se pisa.
      const updated = await tx.fiscal_close_sessions.updateMany({
        where: { id: session.id, status: session.status },
        data: {
          status: hasBlockingFailure ? 'blocked' : 'ready',
          summary: {
            checked_at: new Date().toISOString(),
            failures: persistedResults.filter(
              (item) => item.status === 'failed',
            ).length,
            warnings: persistedResults.filter(
              (item) => item.status === 'warning',
            ).length,
            overrides: persistedResults.filter(
              (item) => item.status === 'manually_overridden',
            ).length,
          },
        },
      });
      if (updated.count === 0) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_CLOSE_SESSION_STATE_CHANGED,
        );
      }
    });

    const updated = await this.loadOne(contexts, session.id);
    await this.audit.logForResource(updated, {
      event_type: 'fiscal.close.checks_run',
      resource_type: 'fiscal_close_session',
      close_session_id: updated.id,
      previous_status: session.status,
      new_status: updated.status,
      metadata: {
        total_checks: results.length,
        failures: persistedResults.filter((item) => item.status === 'failed')
          .length,
        warnings: persistedResults.filter((item) => item.status === 'warning')
          .length,
        overrides: persistedResults.filter(
          (item) => item.status === 'manually_overridden',
        ).length,
      },
    });
    return updated;
  }

  /**
   * Dry-run read-only de los checks de cierre para un período mensual.
   *
   * - Si ya existe una sesión de cierre del período para la entidad fiscal del
   *   contexto, devuelve sus checks PERSISTIDOS (incluyendo overrides) en lugar
   *   de re-evaluar, para no divergir de lo que el flujo de cierre ya decidió.
   * - Si no existe sesión, evalúa los checks en memoria sin crear sesión ni
   *   escribir nada en la base de datos.
   */
  async previewChecks(
    context: FiscalOperationsContext,
    period_year: number,
    period_month: number,
  ): Promise<FiscalClosePreview> {
    const existing = await this.prisma.fiscal_close_sessions.findFirst({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
        close_type: 'monthly',
        period_year,
        period_month,
      },
      orderBy: { id: 'desc' },
      include: { checks: { orderBy: { id: 'asc' } } },
    });

    if (existing) {
      return {
        session_id: existing.id,
        session_status: String(existing.status),
        checks: existing.checks.map((check) =>
          withFixLinkHint({
            check_key: check.check_key,
            title: check.title,
            blocking: check.blocking,
            status: String(check.status),
            result_summary: check.result_summary ?? null,
          }),
        ),
      };
    }

    const period = resolveFiscalPeriodRange({ period_year, period_month });
    const results = await this.evaluateChecks({
      organization_id: context.organization_id,
      store_id: context.store_id,
      accounting_entity_id: context.accounting_entity_id,
      period_year,
      period_month,
      period_start: period.period_start,
      period_end: period.period_end,
    });

    return {
      session_id: null,
      session_status: null,
      checks: results.map((result) => ({
        check_key: result.check_key,
        title: result.title,
        blocking: result.blocking,
        status: result.status,
        result_summary: result.result_summary,
      })),
    };
  }

  async overrideCheck(
    contexts: FiscalOperationsContext[],
    sessionId: number,
    checkId: number,
    dto: OverrideFiscalCloseCheckDto,
  ) {
    const session = await this.loadOne(contexts, sessionId);
    const check = await this.prisma.fiscal_close_checks.findFirst({
      where: { id: checkId, close_session_id: sessionId },
    });
    if (!check) throw new NotFoundException('Fiscal close check not found');
    // C1 (Parte C, D2): el año solo se cierra con todos sus meses cerrados.
    // Este control no se puede forzar: el año cerrado es irreversible.
    if (check.check_key === 'year_months_closed') {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_CLOSE_CHECK_NOT_OVERRIDABLE,
        'Este control no se puede forzar: cierra primero todos los meses del año en Contabilidad › Meses contables.',
        { check_key: check.check_key },
      );
    }

    const overridden = await this.prisma.fiscal_close_checks.update({
      where: { id: check.id },
      data: {
        status: 'manually_overridden',
        override_reason: dto.reason,
        resolved_by_user_id: RequestContextService.getUserId(),
        resolved_at: new Date(),
        metadata: {
          ...((check.metadata as Record<string, unknown> | null) ?? {}),
          evidence_id: dto.evidence_id,
        },
      },
    });
    await this.audit.logForResource(session, {
      event_type: 'fiscal.close.check_overridden',
      resource_type: 'fiscal_close_check',
      resource_id: overridden.id,
      close_session_id: session.id,
      previous_status: check.status,
      new_status: overridden.status,
      evidence_id: dto.evidence_id,
      metadata: {
        check_key: overridden.check_key,
        reason: dto.reason,
      },
    });
    return overridden;
  }

  async approveClose(contexts: FiscalOperationsContext[], sessionId: number) {
    const session = await this.loadOne(contexts, sessionId);
    if (session.status === 'closed' || session.status === 'cancelled')
      throw new BadRequestException(
        'Closed or cancelled fiscal close sessions cannot be approved',
      );
    const blockingFailures = session.checks.filter(
      (check) => check.blocking && check.status === 'failed',
    );
    if (blockingFailures.length > 0) {
      throw new BadRequestException(
        'Blocking checks must pass or be overridden',
      );
    }

    // C1 (r1 H17): update condicional sobre el estado leído.
    const claimed = await this.prisma.fiscal_close_sessions.updateMany({
      where: { id: session.id, status: session.status },
      data: {
        status: 'approved',
        approved_by_user_id: RequestContextService.getUserId(),
        approved_at: new Date(),
      },
    });
    if (claimed.count === 0) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_CLOSE_SESSION_STATE_CHANGED,
      );
    }
    const approved = await this.prisma.fiscal_close_sessions.findUniqueOrThrow({
      where: { id: session.id },
    });
    await this.audit.logForResource(approved, {
      event_type: 'fiscal.close.approved',
      resource_type: 'fiscal_close_session',
      close_session_id: approved.id,
      previous_status: session.status,
      new_status: approved.status,
    });
    return approved;
  }

  async close(
    contexts: FiscalOperationsContext[],
    sessionId: number,
    options: { source?: FiscalPeriodLifecycleSource } = {},
  ) {
    const session = await this.loadOne(contexts, sessionId);
    if (session.status !== 'approved' && session.status !== 'ready') {
      throw new BadRequestException('Fiscal close must be approved or ready');
    }

    // C1/C5 (r5 H2): el cierre anual es irreversible (C. Comercio art. 57):
    // solo dueño o admin (superadmin de plataforma queda fuera de la regla).
    // Se valida antes de evaluar controles; el cierre mensual sigue abierto
    // al contador. Toda puerta (tienda, organización, Vex) pasa por aquí.
    if (
      session.close_type === 'annual' &&
      !RequestContextService.isSuperAdmin() &&
      !RequestContextService.isOwnerOrAdmin()
    ) {
      throw new VendixHttpException(ErrorCodes.FISCAL_ANNUAL_CLOSE_FORBIDDEN);
    }

    // P1-2: un año sin terminar (fecha de Colombia) no se cierra: lo que se
    // venda después quedaría sin asiento ni factura, y no hay reapertura.
    // Aplica también a superadmin. El cierre mensual no cambia.
    if (
      session.close_type === 'annual' &&
      !periodHasEnded(session.period_end)
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_ANNUAL_CLOSE_YEAR_NOT_ENDED,
        yearNotEndedMessage(session.period_year),
      );
    }

    // Re-validación en caliente: entre approve y close pueden entrar asientos
    // draft u otros cambios que invaliden los resultados persistidos. Se reusa
    // runChecks (evalúa + persiste y preserva overrides manuales auditados)
    // para que el cierre nunca se apoye en checks stale.
    const revalidated = await this.runChecks(contexts, session.id);
    const blockingFailures = revalidated.checks.filter(
      (check) => check.blocking && check.status === 'failed',
    );
    if (blockingFailures.length > 0) {
      throw new BadRequestException({
        error_code: 'FISCAL_CLOSE_BLOCKING_CHECKS_FAILED',
        message: 'Blocking checks must pass or be overridden',
        details: {
          failed_checks: blockingFailures.map((check) => check.check_key),
        },
      });
    }

    const { closed, fiscalPeriodIds } = await this.prisma.$transaction(
      async (tx) => {
        // C1 (r1 H17): el cierre anual se serializa por (entidad, año) con la
        // misma clave que cierra/reabre meses en el ciclo de vida.
        if (session.close_type === 'annual') {
          await lockFiscalYear(
            tx,
            session.accounting_entity_id,
            session.period_year,
          );
        }

        // C1 (Parte C): el estado de la sesión se relee DENTRO de la
        // transacción (update condicional): un segundo cierre no pasa.
        const claimed = await tx.fiscal_close_sessions.updateMany({
          where: { id: session.id, status: { in: ['approved', 'ready'] } },
          data: {
            status: 'closed',
            closed_by_user_id: RequestContextService.getUserId(),
            closed_at: new Date(),
          },
        });
        if (claimed.count === 0) {
          throw new BadRequestException(
            'Fiscal close must be approved or ready',
          );
        }

        if (session.close_type === 'annual') {
          // C1 (r1 H2): defensa en la misma transacción — el año no se cierra
          // (irreversible) si alguno de sus 12 meses no existe o no está
          // cerrado, aunque el control se hubiera marcado como resuelto. El
          // cierre anual no enlaza ni cierra meses (decisión D2).
          await this.assertYearMonthsClosed(tx, session);
          return {
            closed: await tx.fiscal_close_sessions.findUniqueOrThrow({
              where: { id: session.id },
            }),
            fiscalPeriodIds: [] as number[],
          };
        }

        // C1 (r1 H1): cada mes calendario de la sesión se resuelve por
        // cobertura dentro de la transacción (o se crea con el motor) y se
        // cierra con el MISMO cierre de Contabilidad (evento
        // `fiscal_period.closed`). Nunca se cierra solo la sesión. Si
        // Contabilidad ya cerró un mes, no se cierra de nuevo.
        const periods = await this.resolveSessionPeriods(tx, session, {
          create: true,
        });
        for (const period of periods) {
          if (period.status === 'closed') continue;
          await this.lifecycle.closePeriod(period.id, {
            tx,
            source: options.source ?? 'fiscal_close',
            storeId: session.store_id,
          });
        }
        const linkedId = this.linkedPeriodId(periods);
        if (linkedId != null && linkedId !== session.fiscal_period_id) {
          await tx.fiscal_close_sessions.update({
            where: { id: session.id },
            data: { fiscal_period_id: linkedId },
          });
        }

        return {
          closed: await tx.fiscal_close_sessions.findUniqueOrThrow({
            where: { id: session.id },
          }),
          fiscalPeriodIds: periods.map((period) => period.id),
        };
      },
    );

    this.eventEmitter.emit('fiscal.close.closed', {
      id: closed.id,
      organization_id: closed.organization_id,
      store_id: closed.store_id,
      accounting_entity_id: closed.accounting_entity_id,
    });
    await this.audit.logForResource(closed, {
      event_type: 'fiscal.close.closed',
      resource_type: 'fiscal_close_session',
      close_session_id: closed.id,
      previous_status: session.status,
      new_status: closed.status,
      metadata: {
        fiscal_period_id:
          this.linkedPeriodIdFromIds(fiscalPeriodIds) ??
          session.fiscal_period_id,
        fiscal_period_ids: fiscalPeriodIds,
      },
    });

    return closed;
  }

  async reopen(
    contexts: FiscalOperationsContext[],
    sessionId: number,
    dto: ReopenFiscalCloseDto,
    options: { source?: FiscalPeriodLifecycleSource } = {},
  ) {
    const session = await this.loadOne(contexts, sessionId);
    if (session.status !== 'closed') {
      throw new BadRequestException('Only closed sessions can be reopened');
    }

    // C1 (Parte C): un año cerrado es irreversible (C. Comercio art. 57).
    if (session.close_type === 'annual') {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_YEAR_LOCKED,
        `El año ${session.period_year} está cerrado y no se puede reabrir (C. Comercio art. 57)`,
      );
    }

    // C1 (Parte C): desde la consola de plataforma (super admin) la regla de
    // owner/admin no aplica: ya la protege el guard de plataforma.
    const source = RequestContextService.isSuperAdmin()
      ? 'superadmin'
      : (options.source ?? 'fiscal_close');

    const { reopened, fiscalPeriodIds } = await this.prisma.$transaction(
      async (tx) => {
        // C1 (r1 H1): los meses se resuelven por cobertura dentro de la
        // transacción (sin crear: no hay nada que reabrir en un mes que no
        // existe). Cada mes cerrado se reabre con el ciclo de vida.
        const periods = await this.resolveSessionPeriods(tx, session, {
          create: false,
        });
        const closedPeriods = periods.filter(
          (period) => period.status === 'closed',
        );
        if (closedPeriods.length > 0) {
          for (const period of closedPeriods) {
            await this.lifecycle.reopenPeriod(period.id, {
              tx,
              reason: dto.reason,
              source,
              storeId: session.store_id,
              exceptSessionId: session.id,
            });
          }
        } else {
          // Sin mes cerrado: misma regla de admin, motivo y año.
          await this.lifecycle.assertCanReopen({
            reason: dto.reason,
            source,
            accountingEntityId: session.accounting_entity_id,
            // r2 H1: every year of the session range, not only the last.
            periodStart: session.period_start,
            periodEnd: session.period_end,
            tx,
          });
        }

        // C1 (r1 H17): update condicional; si la sesión ya no está cerrada,
        // la transacción (incluida la reapertura del mes) se deshace.
        const linkedId = this.linkedPeriodId(periods);
        const claimed = await tx.fiscal_close_sessions.updateMany({
          where: { id: session.id, status: 'closed' },
          data: {
            status: 'reopened',
            reopened_at: new Date(),
            reopen_reason: dto.reason,
            ...(linkedId != null ? { fiscal_period_id: linkedId } : {}),
          },
        });
        if (claimed.count === 0) {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_CLOSE_SESSION_STATE_CHANGED,
          );
        }

        return {
          reopened: await tx.fiscal_close_sessions.findUniqueOrThrow({
            where: { id: session.id },
          }),
          fiscalPeriodIds: periods.map((period) => period.id),
        };
      },
    );
    await this.audit.logForResource(reopened, {
      event_type: 'fiscal.close.reopened',
      resource_type: 'fiscal_close_session',
      close_session_id: reopened.id,
      previous_status: session.status,
      new_status: reopened.status,
      metadata: {
        reason: dto.reason,
        fiscal_period_id:
          this.linkedPeriodIdFromIds(fiscalPeriodIds) ??
          session.fiscal_period_id,
        fiscal_period_ids: fiscalPeriodIds,
      },
    });
    return reopened;
  }

  /**
   * C1 (r1 H1) — meses contables de cada mes calendario de la sesión, por
   * cobertura de día UTC (misma organización y entidad), eligiendo la fila
   * más estrecha que cubre el mes. Una sola consulta por sesión.
   * El cierre anual no se enlaza a meses (r1 H2): devuelve `[]`.
   */
  private async lookupMonthPeriods(
    client: FiscalPeriodsReader,
    scope: SessionPeriodScope,
  ): Promise<
    Array<{ month: CalendarMonth; period: ResolvedFiscalPeriod | null }>
  > {
    if (scope.close_type === 'annual') return [];
    const months = calendarMonthsInRange(scope.period_start, scope.period_end);
    const rows: ResolvedFiscalPeriod[] = await client.fiscal_periods.findMany({
      where: {
        organization_id: scope.organization_id,
        accounting_entity_id: scope.accounting_entity_id,
        // Filas que tocan algún día de la sesión.
        start_date: { lt: utcNextDay(scope.period_end) },
        end_date: { gte: utcDayStart(scope.period_start) },
      },
      select: { id: true, status: true, start_date: true, end_date: true },
    });
    return months.map((month) => ({
      month,
      period: this.narrowestCovering(rows, month),
    }));
  }

  /**
   * C1 (r1 H1) — meses contables que cierra/reabre una sesión, dentro de su
   * transacción. Con `create`, el mes que falta se crea con el motor
   * (`ensureMonthPeriod`, mismo nombre y bordes; rechaza un año cerrado).
   *
   * Decisión conservadora: si la fila más estrecha que cubre un mes se sale
   * del rango de la sesión (p. ej. un período anual creado a mano), se
   * rechaza con `FISCAL_CLOSE_PERIOD_UNRESOLVED` en lugar de cerrar meses que
   * la sesión no revisó; y nunca se cierra solo la sesión.
   */
  private async resolveSessionPeriods(
    tx: Prisma.TransactionClient,
    session: SessionPeriodScope & { period_year: number },
    options: { create: boolean },
  ): Promise<ResolvedFiscalPeriod[]> {
    const lookups = await this.lookupMonthPeriods(tx, session);
    const resolved = new Map<number, ResolvedFiscalPeriod>();
    for (const { month, period } of lookups) {
      if (period) {
        if (
          !withinByUtcDay(period, session.period_start, session.period_end)
        ) {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_CLOSE_PERIOD_UNRESOLVED,
            `El mes contable que cubre ${this.monthLabel(month)} abarca más que este cierre. Revisa los meses en Contabilidad › Meses contables.`,
            { month: this.monthLabel(month), fiscal_period_id: period.id },
          );
        }
        resolved.set(period.id, period);
        continue;
      }
      if (!options.create) continue;
      const created = await this.lifecycle.ensureMonthPeriod({
        organization_id: session.organization_id,
        accounting_entity_id: session.accounting_entity_id,
        year: month.year,
        month: month.month,
        tx,
      });
      resolved.set(created.id, created);
    }
    if (options.create && resolved.size === 0) {
      throw new VendixHttpException(ErrorCodes.FISCAL_CLOSE_PERIOD_UNRESOLVED);
    }
    return [...resolved.values()];
  }

  /**
   * La sesión guarda un solo `fiscal_period_id`: se persiste cuando la sesión
   * resuelve un único mes (cierre mensual). Las multi-mes cierran todos sus
   * meses y dejan los ids en la auditoría.
   */
  private linkedPeriodId(periods: ResolvedFiscalPeriod[]): number | null {
    return this.linkedPeriodIdFromIds(periods.map((period) => period.id));
  }

  private linkedPeriodIdFromIds(ids: number[]): number | null {
    return ids.length === 1 ? ids[0] : null;
  }

  private monthLabel(month: CalendarMonth): string {
    return `${month.year}-${String(month.month).padStart(2, '0')}`;
  }

  /** Meses (`YYYY-MM`) del rango que faltan o no están cerrados (r1 H2). */
  private async yearMonthsNotClosed(
    client: FiscalPeriodsReader,
    scope: Omit<SessionPeriodScope, 'close_type'>,
  ): Promise<string[]> {
    const rows = await client.fiscal_periods.findMany({
      where: {
        organization_id: scope.organization_id,
        // r4 H3: legacy periods without accounting entity are never closable
        // by the lifecycle, so an OPEN one must keep the year from closing.
        OR: [
          { accounting_entity_id: scope.accounting_entity_id },
          { accounting_entity_id: null },
        ],
        start_date: { lt: utcNextDay(scope.period_end) },
        end_date: { gte: utcDayStart(scope.period_start) },
      },
      select: {
        accounting_entity_id: true,
        start_date: true,
        end_date: true,
        status: true,
      },
    });
    return monthsNotClosed(
      scope.period_start,
      scope.period_end,
      rows
        // A closed NULL-entity row proves nothing about the entity's month.
        .filter(
          (row) =>
            row.accounting_entity_id !== null || String(row.status) !== 'closed',
        )
        .map((row) => ({
          start_date: row.start_date,
          end_date: row.end_date,
          status: String(row.status),
        })),
    );
  }

  private async assertYearMonthsClosed(
    tx: Prisma.TransactionClient,
    session: Omit<SessionPeriodScope, 'close_type'>,
  ): Promise<void> {
    const missing = await this.yearMonthsNotClosed(tx, session);
    if (missing.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_YEAR_MONTHS_OPEN,
        `Faltan ${missing.length} meses del año por crear o cerrar (${missing.join(', ')}). Ciérralos en Contabilidad › Meses contables antes de cerrar el año.`,
        { failed_checks: ['year_months_closed'], months: missing },
      );
    }
  }

  /**
   * A blocking check that still fails keeps its audited manual override
   * (same rule for the persisted re-check and for the annual simulation).
   */
  private withPersistedOverrides(
    results: EvaluatedFiscalCloseCheck[],
    existingChecks: Array<{
      check_key: string;
      status: string;
      metadata: unknown;
    }>,
  ): FiscalCloseCheckWithOverride[] {
    const existingByKey = new Map(
      existingChecks.map((check) => [check.check_key, check]),
    );
    return results.map((result): FiscalCloseCheckWithOverride => {
      const existing = existingByKey.get(result.check_key);
      const preserveOverride =
        existing?.status === 'manually_overridden' &&
        result.blocking &&
        result.status === 'failed';

      if (!preserveOverride) {
        return {
          ...result,
          preserveOverride: false,
        };
      }

      return {
        ...result,
        status: 'manually_overridden',
        preserveOverride: true,
        metadata: {
          ...((existing.metadata as Record<string, unknown> | null) ?? {}),
          latest_check_result: {
            status: result.status,
            result_summary: result.result_summary,
            metadata: result.metadata,
            checked_at: new Date().toISOString(),
          },
        } as Prisma.InputJsonObject,
      };
    });
  }

  /**
   * FV7 · TV7 — read-only simulation of the year-end close («cierre anual»).
   *
   * Never writes: no session, no checks, no audit. It answers what the annual
   * close of the module does today, with real data only:
   *  - the annual session of the year (if any) and its status;
   *  - the accounting period that covers the whole year (if any), the one the
   *    close marks as closed;
   *  - the close checks evaluated in memory, keeping audited overrides;
   *  - the year's profit-and-loss balances (PUC classes 4-7) from posted and
   *    voided entries, as the reports read them.
   *
   * The close records no closing entry: `closing_entries` is always empty
   * because the module does not generate one (nothing is invented here).
   * Under a store view of the organization's NIT the amounts are not shown.
   */
  async simulateAnnualClose(
    context: FiscalOperationsContext,
    period_year: number,
  ): Promise<AnnualCloseSimulation> {
    const period = resolveFiscalPeriodRange({
      period_year,
      close_type: 'annual',
    });
    const storeView = isStoreViewOfEntity([context]);

    const existing = await this.prisma.fiscal_close_sessions.findFirst({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
        close_type: 'annual',
        period_year,
        period_month: null,
      },
      orderBy: { id: 'desc' },
      include: {
        checks: { orderBy: { id: 'asc' } },
        fiscal_period: { select: { name: true, status: true } },
      },
    });

    const evaluated = await this.evaluateChecks({
      organization_id: context.organization_id,
      store_id: context.store_id,
      accounting_entity_id: context.accounting_entity_id,
      close_type: 'annual',
      period_year,
      period_month: null,
      period_start: period.period_start,
      period_end: period.period_end,
    });
    const checks = this.withPersistedOverrides(
      evaluated,
      (existing?.checks ?? []).map((check) => ({
        check_key: check.check_key,
        status: String(check.status),
        metadata: check.metadata,
      })),
    ).map((check) =>
      withFixLinkHint({
        check_key: check.check_key,
        title: check.title,
        blocking: check.blocking,
        status: String(check.status),
        result_summary: storeView ? null : (check.result_summary ?? null),
      }),
    );

    // C1 (r1 H2, D2): el cierre anual no enlaza ni cierra ningún período
    // contable (exige los 12 meses ya cerrados), así que la simulación no
    // anuncia un período que el cierre no tocaría. Solo una sesión anual
    // heredada que ya estaba enlazada lo muestra.
    const closedPeriod = existing?.fiscal_period ?? null;
    const already_closed = existing?.status === 'closed';
    const cancelled = existing?.status === 'cancelled';
    const year_ended = periodHasEnded(period.period_end);
    const blocking_failed = checks.some(
      (check) => check.blocking && check.status === 'failed',
    );

    return {
      period_year,
      period_start: period.period_start,
      period_end: period.period_end,
      session: existing
        ? {
            status: String(existing.status),
            closed_at: existing.closed_at ?? null,
            reopened_at: existing.reopened_at ?? null,
            reopen_reason: existing.reopen_reason ?? null,
          }
        : null,
      fiscal_period: closedPeriod
        ? { name: closedPeriod.name, status: String(closedPeriod.status) }
        : null,
      checks,
      already_closed,
      year_ended,
      store_view_of_entity: storeView,
      can_close:
        !storeView &&
        !already_closed &&
        !cancelled &&
        year_ended &&
        !blocking_failed,
      results: storeView
        ? null
        : await this.profitAndLossForRange(
            context.accounting_entity_id,
            period.period_start,
            period.period_end,
          ),
      closing_entries: [],
    };
  }

  /** P&L balances of a range, signed like the income statement. */
  private async profitAndLossForRange(
    accounting_entity_id: number,
    from: Date,
    to: Date,
  ): Promise<AnnualCloseResults> {
    const grouped = await this.prisma.accounting_entry_lines.groupBy({
      by: ['account_id'],
      where: {
        entry: {
          accounting_entity_id,
          entry_date: buildDateRangeFilter(from, to),
          status: { in: REPORT_ENTRY_STATUSES },
        },
      },
      _sum: { debit_amount: true, credit_amount: true },
    });
    const accounts = grouped.length
      ? await this.prisma.chart_of_accounts.findMany({
          where: { id: { in: grouped.map((row) => row.account_id) } },
          select: { id: true, code: true, name: true, account_type: true },
        })
      : [];
    const byId = new Map(accounts.map((account) => [account.id, account]));

    const totals: Record<AnnualCloseSection, number> = {
      revenue: 0,
      cost_of_sales: 0,
      production_cost: 0,
      operating_expense: 0,
    };
    const rows: AnnualCloseAccountRow[] = [];
    for (const line of grouped) {
      const account = byId.get(line.account_id);
      if (!account) continue;
      const section = accountSection(account.code, account.account_type);
      if (!isProfitAndLoss(section)) continue;
      const balance = signedBySection(
        section,
        Number(line._sum.debit_amount ?? 0),
        Number(line._sum.credit_amount ?? 0),
      );
      if (balance === 0) continue;
      const key = section as AnnualCloseSection;
      totals[key] = round2(totals[key] + balance);
      rows.push({
        account_code: account.code,
        account_name: account.name,
        section: key,
        balance,
      });
    }
    rows.sort((a, b) => a.account_code.localeCompare(b.account_code));

    return {
      ...totals,
      net_income: round2(
        totals.revenue -
          totals.cost_of_sales -
          totals.production_cost -
          totals.operating_expense,
      ),
      accounts: rows,
    };
  }

  private async evaluateChecks(
    session: any,
  ): Promise<EvaluatedFiscalCloseCheck[]> {
    const periodRange = buildDateRangeFilter(
      session.period_start,
      session.period_end,
    );
    const [
      pendingInvoices,
      pendingNotes,
      pendingSupportDocuments,
      pendingPayroll,
      incompleteBanks,
      inventorySnapshots,
      openDeclarationObligations,
      draftEntries,
      postedLines,
      overdueAr,
      overdueAp,
      inventoryTrackedProducts,
      yearMonthsNotClosed,
    ] = await Promise.all([
      this.prisma.fiscal_transmissions.count({
        where: {
          accounting_entity_id: session.accounting_entity_id,
          document_type: 'sales_invoice',
          created_at: periodRange,
          dian_status: { in: ['pending', 'rejected', 'error'] },
        },
      }),
      this.prisma.fiscal_transmissions.count({
        where: {
          accounting_entity_id: session.accounting_entity_id,
          document_type: { in: ['credit_note', 'debit_note'] },
          created_at: periodRange,
          dian_status: { in: ['pending', 'rejected', 'error'] },
        },
      }),
      this.prisma.fiscal_transmissions.count({
        where: {
          accounting_entity_id: session.accounting_entity_id,
          document_type: {
            in: ['support_document', 'support_adjustment_note'],
          },
          created_at: periodRange,
          dian_status: { in: ['pending', 'rejected', 'error'] },
        },
      }),
      this.prisma.payroll_runs.count({
        where: {
          accounting_entity_id: session.accounting_entity_id,
          period_start: { lte: session.period_end },
          period_end: { gte: session.period_start },
          dian_status: { in: ['pending', 'rejected', 'error'] },
        },
      }),
      this.prisma.bank_reconciliations.count({
        where: {
          period_start: { lte: session.period_end },
          period_end: { gte: session.period_start },
          status: { not: 'completed' },
          bank_account: {
            organization_id: session.organization_id,
            ...(session.store_id ? { store_id: session.store_id } : {}),
          },
        } as any,
      }),
      this.prisma.inventory_valuation_snapshots.count({
        where: {
          accounting_entity_id: session.accounting_entity_id,
          snapshot_at: periodRange,
        },
      }),
      this.prisma.fiscal_obligations.count({
        where: {
          accounting_entity_id: session.accounting_entity_id,
          period_year: session.period_year,
          period_month: session.period_month,
          type: {
            in: [
              'vat_return',
              'inc_return',
              'withholding_return',
              'reteiva_return',
              'reteica_return',
              'ica_return',
            ],
          },
          status: {
            notIn: [
              'approved',
              'submitted',
              'accepted',
              'paid',
              'not_applicable',
            ],
          },
        },
      }),
      this.prisma.accounting_entries.count({
        where: {
          accounting_entity_id: session.accounting_entity_id,
          entry_date: periodRange,
          status: 'draft',
        },
      }),
      this.prisma.accounting_entry_lines.findMany({
        where: {
          entry: {
            accounting_entity_id: session.accounting_entity_id,
            entry_date: periodRange,
            status: 'posted',
          },
        },
        select: { debit_amount: true, credit_amount: true },
      }),
      this.prisma.accounts_receivable.count({
        where: {
          organization_id: session.organization_id,
          ...(session.store_id ? { store_id: session.store_id } : {}),
          status: 'open',
          due_date: { lt: session.period_end },
        },
      }),
      this.prisma.accounts_payable.count({
        where: {
          organization_id: session.organization_id,
          ...(session.store_id ? { store_id: session.store_id } : {}),
          // Con un abono («parcial») o ya marcada vencida se sigue debiendo.
          status: { in: AP_OWED_STATUSES },
          due_date: { lt: session.period_end },
        },
      }),
      // Service-only businesses (no inventory-tracked products) have nothing
      // to value, so the valuation check must not block their close.
      this.prisma.products.count({
        where: {
          track_inventory: true,
          product_type: { not: 'service' },
          state: { not: 'archived' },
          stores: {
            organization_id: session.organization_id,
            ...(session.store_id ? { id: session.store_id } : {}),
          },
        },
      }),
      // C1 (Parte C): solo el cierre anual exige los meses del año cerrados.
      // r1 H2: los 12 meses calendario deben existir y estar cerrados.
      session.close_type === 'annual'
        ? this.yearMonthsNotClosed(this.prisma, session)
        : Promise.resolve([] as string[]),
    ]);

    const debit = postedLines.reduce(
      (sum, line) => sum + Number(line.debit_amount || 0),
      0,
    );
    const credit = postedLines.reduce(
      (sum, line) => sum + Number(line.credit_amount || 0),
      0,
    );
    const byKey: Record<
      string,
      { count?: number; passed: boolean; metadata?: Prisma.InputJsonObject }
    > = {
      dian_invoices_all_accepted: {
        count: pendingInvoices,
        passed: pendingInvoices === 0,
      },
      dian_credit_notes_all_accepted: {
        count: pendingNotes,
        passed: pendingNotes === 0,
      },
      support_documents_complete: {
        count: pendingSupportDocuments,
        passed: pendingSupportDocuments === 0,
      },
      payroll_electronic_complete: {
        count: pendingPayroll,
        passed: pendingPayroll === 0,
      },
      bank_reconciliations_complete: {
        count: incompleteBanks,
        passed: incompleteBanks === 0,
      },
      inventory_valuation_complete: {
        count: inventorySnapshots,
        passed: inventoryTrackedProducts === 0 || inventorySnapshots > 0,
      },
      tax_declarations_ready: {
        count: openDeclarationObligations,
        passed: openDeclarationObligations === 0,
      },
      journal_entries_posted: {
        count: draftEntries,
        passed: draftEntries === 0,
      },
      trial_balance_balanced: {
        passed: Math.abs(debit - credit) < 0.01,
        metadata: { debit, credit, difference: debit - credit },
      },
      accounts_receivable_reviewed: {
        count: overdueAr,
        passed: overdueAr === 0,
      },
      accounts_payable_reviewed: { count: overdueAp, passed: overdueAp === 0 },
      year_months_closed: {
        count: yearMonthsNotClosed.length,
        passed: yearMonthsNotClosed.length === 0,
        metadata: {
          count: yearMonthsNotClosed.length,
          months: yearMonthsNotClosed,
        },
      },
    };

    const applicableChecks = FISCAL_CLOSE_CHECKS.filter(
      (definition) =>
        !definition.annual_only || session.close_type === 'annual',
    );
    return applicableChecks.map((definition) => {
      const result = byKey[definition.key] ?? { passed: true };
      const failed = !result.passed;
      return {
        check_key: definition.key,
        title: definition.title,
        description: definition.description,
        blocking: definition.blocking,
        status: failed
          ? definition.blocking
            ? 'failed'
            : 'warning'
          : 'passed',
        result_summary: failed
          ? `Revisión pendiente: ${result.count ?? 'diferencia detectada'}`
          : 'Sin hallazgos bloqueantes',
        metadata: result.metadata ?? { count: result.count ?? 0 },
      };
    });
  }

  private whereForContexts(
    contexts: FiscalOperationsContext[],
  ): Prisma.fiscal_close_sessionsWhereInput {
    const fragment = visibilityFragment('fiscal_close_sessions', contexts);
    if (contexts.length === 1) {
      return mergeVisibility(
        {
          organization_id: contexts[0].organization_id,
          accounting_entity_id: contexts[0].accounting_entity_id,
        },
        fragment,
      );
    }

    return mergeVisibility(
      {
        organization_id: contexts[0].organization_id,
        accounting_entity_id: {
          in: contexts.map((context) => context.accounting_entity_id),
        },
      },
      fragment,
    );
  }
}
