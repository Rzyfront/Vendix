import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  fiscal_obligation_status_enum,
  fiscal_obligation_type_enum,
  Prisma,
  withholding_type_enum,
} from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { FiscalStatusResolverService } from '@common/services/fiscal-status-resolver.service';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
import {
  isStoreViewOfEntity,
  mergeVisibility,
  projectObligationForStore,
  visibilityFragment,
} from './fiscal-store-visibility.util';
import {
  buildDateRangeFilter,
  resolveFiscalPeriodRange,
} from './fiscal-period.util';
import {
  classifyIncomeRegime,
  DIAN_CALENDAR_OBLIGATION_TYPES,
  FiscalTaxCalendarResolution,
  FiscalTaxCalendarService,
  IncomeRegime,
} from './fiscal-tax-calendar.service';
import { FiscalCloseType } from './fiscal-period.util';
import { importUndoneEmployeeIds } from '@common/utils/import-undone-employees.util';
import { ErrorCodes } from '@common/errors/error-codes';
import {
  ChangeFiscalObligationStatusDto,
  FiscalListQueryDto,
  GenerateFiscalObligationsDto,
} from '../dto/fiscal-operations.dto';
import { FiscalAuditService } from './fiscal-audit.service';
import {
  isIncResponsible,
  isVatResponsible,
} from '@common/helpers/vat-responsibility.helper';
import { tryResolveTenantFiscalIdentity } from '@common/helpers/fiscal-identity.helper';
import { normalizeFiscalResponsibilityCode } from '@common/constants/fiscal-responsibilities';
import {
  FiscalPersonType,
  normalizePersonType,
  obligationAppliesToProfile,
} from './fiscal-obligation-applicability.util';

/** Meses en los que vence cada periodicidad de IVA (art. 600 ET). */
const VAT_BIMONTHLY_MONTHS = [2, 4, 6, 8, 10, 12];
const VAT_FOUR_MONTHLY_MONTHS = [4, 8, 12];

interface ContextFiscalData {
  tax_responsibilities?: unknown;
  vat_periodicity?: unknown;
  tax_regime?: unknown;
  person_type?: unknown;
}

const CALENDAR_BLOCK_PREFIX = '[CALENDAR_UNVERIFIED]';

const MONTH_NAMES_ES = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

/** RUT casilla 53: gran contribuyente / Régimen Simple. */
const LARGE_TAXPAYER_CODE = 'O-13';
const SIMPLE_REGIME_CODE = 'O-47';

const IDENTITY_ROUTE = '/admin/fiscal/identity';

/**
 * FQ4 (RQ4.6) — fiscal profile of the context, classified once and used by
 * the obligation detector, the deadline resolution and the preflight.
 */
export interface TaxpayerProfile {
  nit: string | null;
  vat_responsible: boolean;
  inc_responsible: boolean;
  income_regime: IncomeRegime;
  large_taxpayer: boolean;
  /** `fiscal_data.person_type`, or null when not declared. */
  person_type: FiscalPersonType | null;
  /** Declared VAT periodicity, or null when missing or invalid (monthly). */
  vat_periodicity: 'bimonthly' | 'four_monthly' | null;
  /** Raw stored value, to explain an invalid one. */
  raw_vat_periodicity: unknown;
  /** Free-text regime passed to the calendar ('SIMPLE' when O-47). */
  taxpayer_regime: string | null;
}

export type PreflightItemStatus = 'ok' | 'warning' | 'blocking';

export interface PreflightItem {
  key: string;
  label: string;
  status: PreflightItemStatus;
  detail: string;
  code?: string;
  action?: { label: string; route: string };
}

/** FQ4 (RQ4.1, S13 regla 2) — validate before generating, never after. */
export interface GenerateObligationsResult {
  can_proceed: boolean;
  items: PreflightItem[];
  obligations: any[];
  created_count: number;
  message: string | null;
}

const FINAL_STATUSES: fiscal_obligation_status_enum[] = [
  'approved',
  'submitted',
  'accepted',
  'paid',
  'cancelled',
  'not_applicable',
];

const TERMINAL_OBLIGATION_STATUSES: fiscal_obligation_status_enum[] = [
  'paid',
  'cancelled',
  'not_applicable',
];

const EVIDENCE_REQUIRED_STATUSES: fiscal_obligation_status_enum[] = [
  'submitted',
  'accepted',
  'paid',
];

const OBLIGATION_STATUS_TRANSITIONS: Record<
  fiscal_obligation_status_enum,
  fiscal_obligation_status_enum[]
> = {
  pending: ['in_progress', 'blocked', 'ready', 'not_applicable', 'cancelled'],
  in_progress: ['blocked', 'ready', 'not_applicable', 'cancelled'],
  blocked: ['in_progress', 'ready', 'not_applicable', 'cancelled'],
  ready: ['approved', 'submitted', 'blocked', 'not_applicable', 'cancelled'],
  approved: ['submitted', 'cancelled'],
  submitted: ['accepted', 'rejected', 'paid'],
  accepted: ['paid'],
  rejected: ['in_progress', 'submitted', 'cancelled'],
  overdue: ['in_progress', 'ready', 'approved', 'submitted', 'not_applicable'],
  paid: [],
  cancelled: [],
  not_applicable: [],
};

@Injectable()
export class FiscalObligationService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly fiscalStatus: FiscalStatusResolverService,
    private readonly eventEmitter: EventEmitter2,
    private readonly audit: FiscalAuditService,
    private readonly taxCalendar: FiscalTaxCalendarService,
  ) {}

  async getOverview(contexts: FiscalOperationsContext[]) {
    const entityScope = this.scopeWhereForContexts(contexts);
    const where = mergeVisibility(
      entityScope,
      visibilityFragment('fiscal_obligations', contexts),
    );
    const declarationsWhere = mergeVisibility(
      entityScope,
      visibilityFragment('tax_declaration_drafts', contexts),
    );
    const transmissionsWhere = mergeVisibility(
      entityScope,
      visibilityFragment('fiscal_transmissions', contexts),
    );
    const closeSessionsWhere = mergeVisibility(
      entityScope,
      visibilityFragment('fiscal_close_sessions', contexts),
    );
    // F1-R5: una tienda bajo ORGANIZATION no suma los montos del NIT.
    const withAmounts = !isStoreViewOfEntity(contexts);
    const [
      upcoming,
      overdue,
      ready,
      blocked,
      rejectedDocuments,
      openCloseSessions,
      estimated,
      finalAmounts,
    ] = await Promise.all([
      this.prisma.fiscal_obligations.count({
        where: {
          ...where,
          status: { in: ['pending', 'in_progress', 'ready'] },
          due_date: { gte: new Date(), lte: this.daysFromNow(30) },
          due_date_verified: true,
        } as Prisma.fiscal_obligationsWhereInput,
      }),
      this.prisma.fiscal_obligations.count({
        where: {
          ...where,
          status: 'overdue',
          due_date: { not: null },
          due_date_verified: true,
        } as Prisma.fiscal_obligationsWhereInput,
      }),
      this.prisma.tax_declaration_drafts.count({
        where: {
          ...declarationsWhere,
          status: 'ready',
        } as Prisma.tax_declaration_draftsWhereInput,
      }),
      this.prisma.fiscal_obligations.count({
        where: {
          ...where,
          status: 'blocked',
        } as Prisma.fiscal_obligationsWhereInput,
      }),
      this.prisma.fiscal_transmissions.count({
        where: {
          ...transmissionsWhere,
          dian_status: { in: ['rejected', 'error'] },
        } as any,
      }),
      this.prisma.fiscal_close_sessions.count({
        where: {
          ...closeSessionsWhere,
          status: { in: ['draft', 'checking', 'blocked', 'ready'] },
        } as Prisma.fiscal_close_sessionsWhereInput,
      }),
      withAmounts
        ? this.prisma.fiscal_obligations.aggregate({
            where: {
              ...where,
              status: { notIn: ['cancelled', 'not_applicable'] },
            } as Prisma.fiscal_obligationsWhereInput,
            _sum: { estimated_amount: true },
          })
        : Promise.resolve(null),
      withAmounts
        ? this.prisma.fiscal_obligations.aggregate({
            where: {
              ...where,
              status: { in: ['approved', 'submitted', 'accepted', 'paid'] },
            } as Prisma.fiscal_obligationsWhereInput,
            _sum: { final_amount: true },
          })
        : Promise.resolve(null),
    ]);

    const nextObligations = await this.prisma.fiscal_obligations.findMany({
      where: where as Prisma.fiscal_obligationsWhereInput,
      orderBy: [{ due_date: 'asc' }, { id: 'asc' }],
      take: 10,
      include: { accounting_entity: true, store: true },
    });

    return {
      stats: {
        upcoming,
        overdue,
        declarations_ready: ready,
        blocked,
        rejected_documents: rejectedDocuments,
        open_close_sessions: openCloseSessions,
        ...(estimated && finalAmounts
          ? {
              estimated_amount: Number(estimated._sum.estimated_amount || 0),
              final_amount: Number(finalAmounts._sum.final_amount || 0),
            }
          : {}),
      },
      next_obligations: nextObligations.map((obligation) =>
        projectObligationForStore(obligation, contexts),
      ),
    };
  }

  async list(contexts: FiscalOperationsContext[], query: FiscalListQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const where: Prisma.fiscal_obligationsWhereInput = {
      ...this.whereForContexts(contexts),
      ...(query.type ? { type: query.type } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.period_year ? { period_year: query.period_year } : {}),
      ...(query.period_month ? { period_month: query.period_month } : {}),
      ...(query.store_id ? { store_id: query.store_id } : {}),
      ...(query.accounting_entity_id
        ? { accounting_entity_id: query.accounting_entity_id }
        : {}),
      ...(query.status === 'overdue'
        ? { due_date: { not: null }, due_date_verified: true }
        : {}),
    };

    if (query.date_from || query.date_to) {
      where.due_date = {
        ...(query.date_from ? { gte: new Date(query.date_from) } : {}),
        ...(query.date_to ? { lte: new Date(query.date_to) } : {}),
      };
    }

    const [data, total] = await Promise.all([
      this.prisma.fiscal_obligations.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ due_date: 'asc' }, { id: 'asc' }],
        include: { accounting_entity: true, store: true, evidence: true },
      }),
      this.prisma.fiscal_obligations.count({ where }),
    ]);

    return {
      data: data.map((row) => projectObligationForStore(row, contexts)),
      total,
      page,
      limit,
    };
  }

  async findOne(contexts: FiscalOperationsContext[], id: number) {
    return projectObligationForStore(
      await this.loadOne(contexts, id),
      contexts,
    );
  }

  /** Lectura sin proyección: la usan las acciones que necesitan la fila entera. */
  private async loadOne(contexts: FiscalOperationsContext[], id: number) {
    const obligation = await this.prisma.fiscal_obligations.findFirst({
      where: { ...this.whereForContexts(contexts), id },
      include: {
        accounting_entity: true,
        store: true,
        evidence: true,
        declaration_drafts: {
          orderBy: { created_at: 'desc' },
          take: 5,
        },
      },
    });

    if (!obligation) {
      throw new NotFoundException('Fiscal obligation not found');
    }

    return obligation;
  }

  /**
   * FQ4 (RQ4.1) — «Generar obligaciones» from the UI: validates first and
   * creates nothing when something blocking is missing; says so when nothing
   * new was created instead of a silent success.
   */
  async generateWithPreflight(
    context: FiscalOperationsContext,
    dto: GenerateFiscalObligationsDto,
  ): Promise<GenerateObligationsResult> {
    const period = this.resolvePeriodOrBadRequest(dto);
    const profile = await this.taxpayerProfile(context);
    const items = await this.preflightItems(context, dto, period, profile);
    const can_proceed = !items.some((item) => item.status === 'blocking');
    if (!can_proceed) {
      return {
        can_proceed,
        items,
        obligations: [],
        created_count: 0,
        message: null,
      };
    }

    const { obligations, created_count } = await this.generateInternal(
      context,
      dto,
      profile,
    );
    return {
      can_proceed,
      items,
      obligations,
      created_count,
      message:
        created_count === 0
          ? `No hay obligaciones nuevas para ${this.periodLabel(period)}.`
          : null,
    };
  }

  /**
   * Creates or reuses the obligations of a period (internal callers: calendar
   * reminders, AI tools, superadmin). No preflight: see `generateWithPreflight`.
   */
  async generateForContext(
    context: FiscalOperationsContext,
    dto: GenerateFiscalObligationsDto,
  ) {
    this.resolvePeriodOrBadRequest(dto);
    const profile = await this.taxpayerProfile(context);
    const { obligations } = await this.generateInternal(context, dto, profile);
    return obligations;
  }

  private resolvePeriodOrBadRequest(
    dto: Pick<
      GenerateFiscalObligationsDto,
      'period_year' | 'period_month' | 'period_quarter' | 'periodicity'
    >,
  ) {
    try {
      return resolveFiscalPeriodRange(dto);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private async generateInternal(
    context: FiscalOperationsContext,
    dto: GenerateFiscalObligationsDto,
    profile: TaxpayerProfile,
  ): Promise<{ obligations: any[]; created_count: number }> {
    const basePeriod = this.resolvePeriodOrBadRequest(dto);
    const types = dto.types?.length
      ? dto.types
      : await this.defaultTypesForContext(context, basePeriod, profile);
    const created_or_updated: any[] = [];
    let created_count = 0;

    for (const type of types) {
      const { periodicity, period } = this.periodForType(
        type,
        dto,
        basePeriod,
        profile,
      );
      // FQ4 (RQ4.6 · DT-59): explicit `types` (calendar job, AI, superadmin)
      // obey the same regime rule as the default ones.
      if (!obligationAppliesToProfile(type, periodicity, profile)) continue;
      const calendar = this.resolveDeadlineForProfile(
        profile,
        type,
        period,
        periodicity,
      );
      // FQ4 (RQ4.1): only a national DIAN deadline that cannot be resolved
      // blocks the obligation, always with its Spanish reason. Internal tasks
      // and municipal taxes have no DIAN date and stay pending; an estimated
      // date (projected calendar) is a date, not a block.
      const blocksForCalendar =
        calendar.due_date == null &&
        DIAN_CALENDAR_OBLIGATION_TYPES.has(type);
      const blockingReason = blocksForCalendar
        ? `${CALENDAR_BLOCK_PREFIX} ${calendar.warning ?? 'Aún no tenemos el vencimiento oficial de esta obligación.'}`
        : null;
      const dueDateSource = calendar.due_date_source ?? calendar.warning;
      const existing = await this.prisma.fiscal_obligations.findFirst({
        where: {
          organization_id: context.organization_id,
          accounting_entity_id: context.accounting_entity_id,
          type,
          period_start: period.period_start,
          period_end: period.period_end,
          jurisdiction_key: 'CO-DIAN',
        },
      });

      if (existing) {
        if (dto.force_refresh && !FINAL_STATUSES.includes(existing.status)) {
          const updated = await this.prisma.fiscal_obligations.update({
            where: { id: existing.id },
            data: {
              period_start: period.period_start,
              period_end: period.period_end,
              periodicity,
              jurisdiction_key: 'CO-DIAN',
              due_date: calendar.due_date,
              due_date_verified: calendar.due_date_verified,
              due_date_source: dueDateSource,
              ...(!blocksForCalendar &&
              existing.status === 'blocked' &&
              existing.blocking_reason?.startsWith(CALENDAR_BLOCK_PREFIX)
                ? { status: 'pending', blocking_reason: null }
                : blocksForCalendar &&
                    ['pending', 'in_progress', 'ready'].includes(existing.status)
                  ? { status: 'blocked', blocking_reason: blockingReason }
                  : {}),
              source: 'generated',
            },
          });
          await this.audit.logForResource(updated, {
            event_type: 'fiscal.obligation.refreshed',
            resource_type: 'fiscal_obligation',
            obligation_id: updated.id,
            previous_status: existing.status,
            new_status: updated.status,
            metadata: {
              type,
              period_year: period.period_year,
              period_month: period.period_month,
              period_quarter: period.period_quarter,
              periodicity,
              due_date_verified: calendar.due_date_verified,
              due_date_source: dueDateSource,
              calendar_warning: calendar.warning,
              force_refresh: dto.force_refresh ?? false,
            },
          });
          created_or_updated.push(updated);
        } else {
          created_or_updated.push(existing);
        }
        continue;
      }

      const created = await this.prisma.fiscal_obligations.create({
        data: {
          organization_id: context.organization_id,
          store_id: context.store_id,
          accounting_entity_id: context.accounting_entity_id,
          type,
          period_year: period.period_year,
          period_month: period.period_month,
          period_quarter: period.period_quarter,
          period_start: period.period_start,
          period_end: period.period_end,
          periodicity,
          jurisdiction_key: 'CO-DIAN',
          due_date: calendar.due_date,
          due_date_verified: calendar.due_date_verified,
          due_date_source: dueDateSource,
          status: blocksForCalendar ? 'blocked' : 'pending',
          blocking_reason: blockingReason,
          source: 'generated',
          created_by_user_id: RequestContextService.getUserId(),
        },
      });
      created_count += 1;
      await this.audit.logForResource(created, {
        event_type: 'fiscal.obligation.generated',
        resource_type: 'fiscal_obligation',
        obligation_id: created.id,
        new_status: created.status,
        metadata: {
          type,
          period_year: period.period_year,
          period_month: period.period_month,
          period_quarter: period.period_quarter,
          periodicity,
          due_date_verified: calendar.due_date_verified,
          due_date_source: dueDateSource,
          calendar_warning: calendar.warning,
        },
      });
      created_or_updated.push(created);
    }

    return { obligations: created_or_updated, created_count };
  }

  /**
   * Natural periodicity of each obligation type (FQ4 · O-01): «Generar mes»
   * sends no periodicity, and a single one for every type left VAT, INC and
   * withholding without a deadline. An explicit `dto.periodicity` still wins.
   */
  private naturalPeriodicity(
    type: fiscal_obligation_type_enum,
    profile: TaxpayerProfile,
  ): FiscalCloseType | null {
    switch (type as string) {
      case 'vat_return':
        if (profile.income_regime === 'SIMPLE') return 'annual';
        return profile.vat_periodicity ?? 'bimonthly';
      case 'inc_return':
      case 'simple_advance_payment':
        return 'bimonthly';
      case 'withholding_return':
      case 'reteiva_return':
      case 'reteica_return':
        return 'monthly';
      case 'income_tax_return':
      case 'simple_annual_return':
      case 'exogenous_report':
      case 'income_tax_precierre':
        return 'annual';
      default:
        return null;
    }
  }

  private periodForType(
    type: fiscal_obligation_type_enum,
    dto: GenerateFiscalObligationsDto,
    basePeriod: ReturnType<typeof resolveFiscalPeriodRange>,
    profile: TaxpayerProfile,
  ): {
    periodicity: FiscalCloseType | null;
    period: ReturnType<typeof resolveFiscalPeriodRange>;
  } {
    if (dto.periodicity || dto.period_quarter) {
      return { periodicity: dto.periodicity ?? null, period: basePeriod };
    }
    const natural = this.naturalPeriodicity(type, profile);
    if (!natural) return { periodicity: null, period: basePeriod };
    if (natural !== 'annual' && dto.period_month == null) {
      return { periodicity: null, period: basePeriod };
    }
    try {
      return {
        periodicity: natural,
        period: resolveFiscalPeriodRange({
          period_year: dto.period_year,
          period_month: natural === 'annual' ? null : dto.period_month,
          periodicity: natural,
        }),
      };
    } catch (error) {
      if (error instanceof RangeError) {
        // e.g. a bimonthly type requested explicitly for an odd month.
        return { periodicity: null, period: basePeriod };
      }
      throw error;
    }
  }

  private periodLabel(period: ReturnType<typeof resolveFiscalPeriodRange>) {
    return period.period_month
      ? `${MONTH_NAMES_ES[period.period_month - 1]} de ${period.period_year}`
      : String(period.period_year);
  }

  /**
   * FQ4 (RQ4.1, RQ4.6, RQ4.8) — what must be true before generating. Blocking
   * items stop the generation; warnings travel with the result.
   */
  private async preflightItems(
    context: FiscalOperationsContext,
    dto: GenerateFiscalObligationsDto,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
    profile: TaxpayerProfile,
  ): Promise<PreflightItem[]> {
    const items: PreflightItem[] = [];
    const identityAction = {
      label: 'Configurar en Identidad fiscal',
      route: IDENTITY_ROUTE,
    };

    items.push(
      profile.nit
        ? {
            key: 'nit',
            label: 'NIT',
            status: 'ok',
            detail: 'El NIT está registrado.',
          }
        : {
            key: 'nit',
            label: 'NIT',
            status: 'blocking',
            detail:
              'Falta el NIT de tu negocio: sin él no podemos calcular los vencimientos. Regístralo en Identidad fiscal.',
            action: identityAction,
          },
    );

    const { fiscal_status } = await this.fiscalStatus.getStatusBlock(
      context.organization_id,
      context.store_id,
    );
    const invoicingOn =
      fiscal_status.invoicing.state === 'ACTIVE' ||
      fiscal_status.invoicing.state === 'LOCKED';
    const vatPeriodicityApplies =
      profile.vat_responsible &&
      profile.income_regime !== 'SIMPLE' &&
      invoicingOn &&
      !dto.periodicity;
    if (vatPeriodicityApplies) {
      if (profile.vat_periodicity) {
        items.push({
          key: 'vat_periodicity',
          label: 'Periodicidad del IVA',
          status: 'ok',
          detail:
            profile.vat_periodicity === 'bimonthly'
              ? 'Declaras IVA cada dos meses.'
              : 'Declaras IVA cada cuatro meses.',
        });
      } else {
        items.push({
          key: 'vat_periodicity',
          label: 'Periodicidad del IVA',
          status: 'blocking',
          code: ErrorCodes.FISCAL_OBLIGATION_NO_PERIODICITY.code,
          detail:
            profile.raw_vat_periodicity === 'monthly'
              ? 'Tu periodicidad del IVA dice «mensual», pero el IVA se declara cada dos o cada cuatro meses (art. 600 ET). Elige bimestral o cuatrimestral en Identidad fiscal.'
              : ErrorCodes.FISCAL_OBLIGATION_NO_PERIODICITY.devMessage,
          action: identityAction,
        });
      }
    }

    // Calendar coverage of the national returns this generation can create.
    const calendarYears = new Set<number>();
    if (period.period_month) {
      calendarYears.add(period.period_year);
    } else {
      calendarYears.add(period.period_year + 1);
    }
    const missing: number[] = [];
    const projected: number[] = [];
    for (const year of calendarYears) {
      const availability = this.taxCalendar.availabilityFor(
        period.period_month ? 'vat_return' : 'income_tax_return',
        year,
        period.period_month ? 'bimonthly' : 'annual',
      );
      if (availability === 'missing') missing.push(year);
      if (availability === 'projected') projected.push(year);
    }
    for (const year of missing) {
      items.push({
        key: 'tax_calendar',
        label: 'Calendario tributario',
        status: 'blocking',
        detail: `Aún no tenemos el calendario de ${year}. Genera las obligaciones de un periodo con calendario cargado.`,
      });
    }
    for (const year of projected) {
      items.push({
        key: 'tax_calendar',
        label: 'Calendario tributario',
        status: 'warning',
        detail: `Las fechas de ${year} son estimadas con la regla de días hábiles del Decreto 2229 de 2023: confírmalas cuando la DIAN publique el calendario oficial.`,
      });
    }

    if (
      !period.period_month &&
      profile.income_regime === 'ORDINARY' &&
      !profile.large_taxpayer &&
      profile.person_type !== 'JURIDICA'
    ) {
      items.push({
        key: 'income_tax',
        label: 'Renta',
        status: 'warning',
        detail:
          profile.person_type === 'NATURAL'
            ? 'Aún no tenemos el vencimiento de renta para personas naturales: no generamos la declaración de renta. Consúltalo en el calendario de la DIAN.'
            : 'No sabemos si eres persona natural o jurídica: no generamos la declaración de renta. Indícalo en Identidad fiscal.',
        ...(profile.person_type === 'NATURAL'
          ? {}
          : { action: identityAction }),
      });
    }

    if (profile.income_regime === 'SIMPLE') {
      items.push({
        key: 'simple_regime',
        label: 'Régimen Simple',
        status: 'warning',
        detail:
          'Las obligaciones del Régimen Simple aún no se calculan automáticamente: generamos los anticipos bimestrales y la declaración anual con su vencimiento, sin el monto. No se generan ICA independiente, renta ordinaria ni IVA bimestral.',
      });
    }

    return items;
  }

  async updateStatus(
    contexts: FiscalOperationsContext[],
    id: number,
    dto: ChangeFiscalObligationStatusDto,
  ) {
    const obligation = await this.loadOne(contexts, id);
    this.assertStatusTransition(obligation.status, dto.status);
    await this.assertEvidenceForStatus(obligation, dto);
    const now = new Date();
    const data: Prisma.fiscal_obligationsUpdateInput = {
      status: dto.status,
      notes: dto.notes ?? obligation.notes,
      blocking_reason: dto.blocking_reason ?? obligation.blocking_reason,
      ...(dto.evidence_id
        ? { evidence: { connect: { id: dto.evidence_id } } }
        : {}),
    };

    if (dto.status === 'approved') {
      data.approved_at = now;
      data.approved_by_user = RequestContextService.getUserId()
        ? { connect: { id: RequestContextService.getUserId()! } }
        : undefined;
    }
    if (dto.status === 'submitted') data.submitted_at = now;
    if (dto.status === 'accepted') data.accepted_at = now;
    if (dto.status === 'paid') data.paid_at = now;
    if (dto.status === 'not_applicable' && !dto.notes) {
      throw new BadRequestException('notes is required for not_applicable');
    }

    const updated = await this.prisma.fiscal_obligations.update({
      where: { id: obligation.id },
      data,
      include: { accounting_entity: true, store: true, evidence: true },
    });

    this.eventEmitter.emit('fiscal.obligation.status_changed', {
      id: updated.id,
      status: updated.status,
      organization_id: updated.organization_id,
      store_id: updated.store_id,
      accounting_entity_id: updated.accounting_entity_id,
    });
    await this.audit.logForResource(updated, {
      event_type: 'fiscal.obligation.status_changed',
      resource_type: 'fiscal_obligation',
      obligation_id: updated.id,
      evidence_id: updated.evidence_id,
      previous_status: obligation.status,
      new_status: updated.status,
      metadata: {
        notes: dto.notes,
        blocking_reason: dto.blocking_reason,
        payment_info: dto.payment_info as Prisma.InputJsonValue,
      },
    });

    return updated;
  }

  async refreshOverdue() {
    const due = await this.prisma.fiscal_obligations.findMany({
      where: {
        status: { in: ['pending', 'in_progress', 'blocked', 'ready'] },
        due_date: { lt: new Date() },
        due_date_verified: true,
      },
      select: {
        id: true,
        organization_id: true,
        store_id: true,
        accounting_entity_id: true,
        status: true,
      },
    });

    for (const item of due) {
      const updated = await this.prisma.fiscal_obligations.update({
        where: { id: item.id },
        data: { status: 'overdue' },
      });
      this.eventEmitter.emit('fiscal.obligation.overdue', item);
      await this.audit.logForResource(updated, {
        event_type: 'fiscal.obligation.overdue',
        resource_type: 'fiscal_obligation',
        obligation_id: updated.id,
        previous_status: item.status,
        new_status: updated.status,
      });
    }

    return { updated: due.length };
  }

  /**
   * Calendario tributario → bitácora: vencimiento que `generateForContext`
   * asignaría a la obligación, sin escribir nada. Sirve para decidir si un
   * periodo ya venció y si una obligación bloqueada por calendario ya puede
   * refrescarse (calendario DIAN cargado). Misma resolución que la generación.
   */
  async previewDeadline(
    context: FiscalOperationsContext,
    type: fiscal_obligation_type_enum,
    dto: Pick<
      GenerateFiscalObligationsDto,
      'period_year' | 'period_month' | 'periodicity'
    >,
  ) {
    const period = resolveFiscalPeriodRange(dto);
    const profile = await this.taxpayerProfile(context);
    return this.resolveDeadlineForProfile(
      profile,
      type,
      period,
      dto.periodicity ?? null,
    );
  }

  /**
   * Tipos que la generación automática incluiría para el periodo (los mismos
   * de «Generar obligaciones» sin `types`). El calendario tributario los usa
   * solo para saber si el comercio practica retenciones en el mes.
   */
  async detectDefaultTypes(
    context: FiscalOperationsContext,
    dto: Pick<
      GenerateFiscalObligationsDto,
      'period_year' | 'period_month' | 'periodicity'
    >,
  ): Promise<fiscal_obligation_type_enum[]> {
    return this.defaultTypesForContext(
      context,
      resolveFiscalPeriodRange(dto),
      await this.taxpayerProfile(context),
    );
  }

  private async defaultTypesForContext(
    context: FiscalOperationsContext,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
    profile: TaxpayerProfile,
  ): Promise<fiscal_obligation_type_enum[]> {
    const { fiscal_status } = await this.fiscalStatus.getStatusBlock(
      context.organization_id,
      context.store_id,
    );
    const types = new Set<fiscal_obligation_type_enum>();
    const isSimple = profile.income_regime === 'SIMPLE';
    const addType = (type: string) =>
      types.add(type as fiscal_obligation_type_enum);

    if (
      fiscal_status.invoicing.state === 'ACTIVE' ||
      fiscal_status.invoicing.state === 'LOCKED'
    ) {
      types.add('electronic_invoice_review');
      types.add('support_document_review');
      // QUI-INC — IVA e INC son responsabilidades INDEPENDIENTES: cada eje se
      // pregunta por su propio código de la casilla 53 (O-48 IVA, O-33 INC).
      // INC es bimestral: solo en los meses de cierre (FQ4 · O-07).
      if (
        profile.inc_responsible &&
        (!period.period_month || period.period_month % 2 === 0)
      ) {
        types.add('inc_return');
      }
      if (profile.vat_responsible) {
        if (isSimple) {
          // FQ4 (RQ4.6 · DT-59): el IVA del SIMPLE es anual (art. 915 ET),
          // nunca bimestral.
          if (!period.period_month && !period.period_quarter) {
            types.add('vat_return');
          }
        } else if (this.vatReturnAppliesForPeriod(profile, period)) {
          types.add('vat_return');
        }
      }
      // No responsable de IVA (O-49 o lista sin O-48) ⇒ sin `vat_return`.
    }

    if (
      fiscal_status.accounting.state === 'ACTIVE' ||
      fiscal_status.accounting.state === 'LOCKED'
    ) {
      types.add('monthly_close');
      types.add('bank_reconciliation');
      types.add('inventory_valuation');
      // Role-aware: las obligaciones de retención solo se generan cuando
      // existen retenciones role='practiced' en el periodo (lo suffered es
      // crédito a favor, no genera obligación de pago/declaración propia).
      const { typed, hasUntypedLegacy } =
        await this.practicedWithholdingTypesForPeriod(
          context.accounting_entity_id,
          period,
        );
      if (typed.has('retefuente') || hasUntypedLegacy) {
        types.add('withholding_return');
      }
      // FQ4 (RQ4.6): el SIMPLE no practica retenciones salvo las laborales
      // (art. 911 ET) ni declara ICA independiente (art. 907 ET).
      if (!isSimple) {
        if (typed.has('reteiva') || hasUntypedLegacy) {
          types.add('reteiva_return');
        }
        if (typed.has('reteica') || hasUntypedLegacy) {
          types.add('reteica_return');
        }
        types.add('ica_return');
      }
    }

    if (
      fiscal_status.payroll.state === 'ACTIVE' ||
      fiscal_status.payroll.state === 'LOCKED'
    ) {
      const activeEmployees = await this.prisma.employees.count({
        where: { organization_id: context.organization_id, status: 'active' },
      });
      // Quien salió de su tienda al deshacer una importación no tiene nómina.
      if (
        activeEmployees > 0 &&
        activeEmployees > (await importUndoneEmployeeIds(this.prisma.withoutScope(), context.organization_id)).length
      ) {
        types.add('payroll_electronic_review');
      }
    }

    // FQ4 (RQ4.7 · P-FQ4.1 = B): obligaciones propias del SIMPLE con su
    // vencimiento, sin montos (el cálculo va en el bloque contable).
    if (isSimple && period.period_month && period.period_month % 2 === 0) {
      addType('simple_advance_payment');
    }

    if (!period.period_month && !period.period_quarter) {
      types.add('exogenous_report');
      if (isSimple) {
        addType('simple_annual_return');
      } else {
        types.add('income_tax_precierre');
        // FQ4 (RQ4.8): renta de personas jurídicas / grandes contribuyentes;
        // `obligationAppliesToProfile` descarta a las personas naturales.
        addType('income_tax_return');
      }
    }

    return Array.from(types).filter((type) =>
      obligationAppliesToProfile(
        type,
        this.naturalPeriodicity(type, profile),
        profile,
      ),
    );
  }

  /**
   * FQ4 (RQ4.6) — una sola clasificación del contribuyente: responsabilidad de
   * IVA e INC (helpers canónicos), régimen de renta (O-47 ⇒ SIMPLE; el enum
   * `SIMPLIFICADO` = no responsable de IVA y ordinario en renta), gran
   * contribuyente (O-13) y periodicidad del IVA válida (sin «mensual»).
   */
  async taxpayerProfile(
    context: FiscalOperationsContext,
  ): Promise<TaxpayerProfile> {
    const fiscalData = await this.fiscalDataForContext(context);
    const identity = tryResolveTenantFiscalIdentity({
      nit: context.accounting_entity?.tax_id ?? '',
      fiscal_data: fiscalData as Record<string, unknown> | null,
      entity: context.accounting_entity,
    }).identity;
    const responsibilities = Array.isArray(identity.tax_responsibilities)
      ? identity.tax_responsibilities.map(normalizeFiscalResponsibilityCode)
      : [];
    const rawRegime =
      typeof identity.tax_regime === 'string' ? identity.tax_regime : null;
    const taxpayer_regime = responsibilities.includes(SIMPLE_REGIME_CODE)
      ? 'SIMPLE'
      : rawRegime;
    const rawPeriodicity = fiscalData?.vat_periodicity;
    const vat_periodicity =
      rawPeriodicity === 'bimonthly' || rawPeriodicity === 'four_monthly'
        ? rawPeriodicity
        : null;

    return {
      nit: identity.nit ? String(identity.nit) : null,
      vat_responsible: isVatResponsible(fiscalData),
      inc_responsible: isIncResponsible(fiscalData),
      income_regime: classifyIncomeRegime(taxpayer_regime),
      large_taxpayer:
        responsibilities.includes(LARGE_TAXPAYER_CODE) ||
        (rawRegime != null &&
          rawRegime.toUpperCase().replace(/\s+/g, '_') ===
            'GRAN_CONTRIBUYENTE'),
      person_type: normalizePersonType(
        fiscalData?.person_type ?? identity.person_type,
      ),
      vat_periodicity,
      raw_vat_periodicity: rawPeriodicity,
      taxpayer_regime,
    };
  }

  /**
   * Lee `settings.fiscal_data` para el contexto fiscal, scope-aware:
   * organization_settings cuando fiscal_scope=ORGANIZATION, store_settings
   * (por store_id) cuando STORE. Mismo patrón que
   * `FiscalStatusService.readLegalData`. Solo lectura — fiscal-operations
   * jamás escribe settings.
   */
  private async fiscalDataForContext(
    context: FiscalOperationsContext,
  ): Promise<ContextFiscalData | null> {
    const settingsRow =
      context.fiscal_scope === 'ORGANIZATION'
        ? await this.prisma.organization_settings.findUnique({
            where: { organization_id: context.organization_id },
            select: { settings: true },
          })
        : context.store_id
          ? await this.prisma.store_settings.findUnique({
              where: { store_id: context.store_id },
              select: { settings: true },
            })
          : null;

    const settings = settingsRow?.settings;
    const fiscalData =
      settings && typeof settings === 'object' && 'fiscal_data' in settings
        ? settings.fiscal_data
        : null;
    return fiscalData && typeof fiscalData === 'object'
      ? (fiscalData as ContextFiscalData)
      : null;
  }

  /**
   * Decide si la declaración de IVA aplica al periodo según la periodicidad
   * declarada (bimestral o cuatrimestral; sin ella, bimestral para los
   * llamadores internos — la UI la exige en la prevalidación). Solo filtra
   * periodos MENSUALES; un periodo anual/trimestral conserva el comportamiento
   * anterior (siempre aplica).
   */
  private vatReturnAppliesForPeriod(
    profile: TaxpayerProfile,
    period: { period_month: number | null },
  ): boolean {
    if (!period.period_month) return true;
    if (profile.vat_periodicity === 'four_monthly') {
      return VAT_FOUR_MONTHLY_MONTHS.includes(period.period_month);
    }
    return VAT_BIMONTHLY_MONTHS.includes(period.period_month);
  }

  /**
   * Agrupa las retenciones PRACTICADAS de la entidad fiscal en el periodo por
   * withholding_type. Las filas legacy sin tipo (withholding_type null) se
   * reportan aparte para que el caller decida de forma conservadora.
   */
  private async practicedWithholdingTypesForPeriod(
    accountingEntityId: number,
    period: { period_start: Date; period_end: Date },
  ): Promise<{ typed: Set<withholding_type_enum>; hasUntypedLegacy: boolean }> {
    const groups = await this.prisma.withholding_calculations.groupBy({
      by: ['withholding_type'],
      where: {
        accounting_entity_id: accountingEntityId,
        role: 'practiced',
        created_at: buildDateRangeFilter(
          period.period_start,
          period.period_end,
        ),
      },
      _count: { _all: true },
    });

    const typed = new Set<withholding_type_enum>();
    let hasUntypedLegacy = false;
    for (const group of groups) {
      if (group.withholding_type) {
        typed.add(group.withholding_type);
      } else {
        hasUntypedLegacy = true;
      }
    }

    return { typed, hasUntypedLegacy };
  }

  private resolveDeadlineForProfile(
    profile: TaxpayerProfile,
    type: fiscal_obligation_type_enum,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
    periodicity: FiscalCloseType | null,
  ): FiscalTaxCalendarResolution {
    if (!profile.nit) {
      return {
        due_date: null,
        due_date_verified: false,
        due_date_source: null,
        warning:
          'Falta el NIT de tu negocio: regístralo en Identidad fiscal para calcular el vencimiento.',
      };
    }

    try {
      return this.taxCalendar.resolve({
        type,
        period_year: period.period_year,
        period_month: period.period_month,
        periodicity: periodicity ?? null,
        nit: profile.nit,
        jurisdiction_key: 'CO-DIAN',
        taxpayer_regime: profile.taxpayer_regime,
        large_taxpayer: profile.large_taxpayer,
        person_type: profile.person_type,
      });
    } catch (error) {
      if (error instanceof BadRequestException && /NIT/.test(error.message)) {
        return {
          due_date: null,
          due_date_verified: false,
          due_date_source: null,
          warning:
            'El NIT registrado no tiene un formato válido: corrígelo en Identidad fiscal para calcular el vencimiento.',
        };
      }
      throw error;
    }
  }

  private whereForContexts(
    contexts: FiscalOperationsContext[],
  ): Prisma.fiscal_obligationsWhereInput {
    return mergeVisibility(
      this.scopeWhereForContexts(contexts),
      visibilityFragment('fiscal_obligations', contexts),
    ) as Prisma.fiscal_obligationsWhereInput;
  }

  private scopeWhereForContexts(
    contexts: FiscalOperationsContext[],
  ): Record<string, unknown> {
    if (contexts.length === 1) {
      return {
        organization_id: contexts[0].organization_id,
        accounting_entity_id: contexts[0].accounting_entity_id,
      };
    }

    return {
      organization_id: contexts[0].organization_id,
      accounting_entity_id: {
        in: contexts.map((context) => context.accounting_entity_id),
      },
    };
  }

  private daysFromNow(days: number): Date {
    return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  }

  private assertStatusTransition(
    current: fiscal_obligation_status_enum,
    next: fiscal_obligation_status_enum,
  ) {
    if (current === next) return;
    if (TERMINAL_OBLIGATION_STATUSES.includes(current)) {
      throw new BadRequestException(
        `Fiscal obligation in ${current} status cannot transition to ${next}`,
      );
    }

    const allowed = OBLIGATION_STATUS_TRANSITIONS[current] ?? [];
    if (!allowed.includes(next)) {
      throw new BadRequestException(
        `Invalid fiscal obligation status transition from ${current} to ${next}`,
      );
    }
  }

  private async assertEvidenceForStatus(
    obligation: Awaited<ReturnType<FiscalObligationService['findOne']>>,
    dto: ChangeFiscalObligationStatusDto,
  ) {
    const evidenceId = dto.evidence_id ?? obligation.evidence_id;
    if (EVIDENCE_REQUIRED_STATUSES.includes(dto.status) && !evidenceId) {
      throw new BadRequestException(
        `evidence_id is required when marking obligation as ${dto.status}`,
      );
    }

    if (!dto.evidence_id) return;

    const evidence = await this.prisma.fiscal_evidences.findFirst({
      where: {
        id: dto.evidence_id,
        organization_id: obligation.organization_id,
        accounting_entity_id: obligation.accounting_entity_id,
      },
      select: { id: true },
    });

    if (!evidence) {
      throw new BadRequestException(
        'Fiscal evidence does not belong to the obligation fiscal entity',
      );
    }
  }
}
