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
import { FiscalTaxCalendarService } from './fiscal-tax-calendar.service';
import {
  ChangeFiscalObligationStatusDto,
  FiscalListQueryDto,
  GenerateFiscalObligationsDto,
} from '../dto/fiscal-operations.dto';
import { FiscalAuditService } from './fiscal-audit.service';
import {
  VAT_PERIODICITIES,
  VatPeriodicity,
} from '../constants/fiscal-responsibilities.catalog';
import {
  isIncResponsible,
  isVatResponsible,
} from '@common/helpers/vat-responsibility.helper';
import { tryResolveTenantFiscalIdentity } from '@common/helpers/fiscal-identity.helper';
import { normalizeFiscalResponsibilityCode } from '@common/constants/fiscal-responsibilities';

/** Meses en los que vence cada periodicidad de IVA (art. 600 ET). */
const VAT_BIMONTHLY_MONTHS = [2, 4, 6, 8, 10, 12];
const VAT_FOUR_MONTHLY_MONTHS = [4, 8, 12];

interface ContextFiscalData {
  tax_responsibilities?: unknown;
  vat_periodicity?: unknown;
  tax_regime?: unknown;
}

const CALENDAR_BLOCK_PREFIX = '[CALENDAR_UNVERIFIED]';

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

  async generateForContext(
    context: FiscalOperationsContext,
    dto: GenerateFiscalObligationsDto,
  ) {
    let period: ReturnType<typeof resolveFiscalPeriodRange>;
    try {
      period = resolveFiscalPeriodRange(dto);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    const types = dto.types?.length
      ? dto.types
      : await this.defaultTypesForContext(context, period);
    const created_or_updated: any[] = [];

    for (const type of types) {
      const calendar = await this.resolveDeadline(
        context,
        type,
        period,
        dto.periodicity ?? null,
      );
      const blockingReason = calendar.due_date_verified
        ? null
        : `${CALENDAR_BLOCK_PREFIX} ${calendar.warning ?? 'A verified fiscal deadline is not configured.'}`;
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
              periodicity: dto.periodicity ?? null,
              jurisdiction_key: 'CO-DIAN',
              due_date: calendar.due_date,
              due_date_verified: calendar.due_date_verified,
              due_date_source: calendar.due_date_source,
              ...(calendar.due_date_verified &&
              existing.status === 'blocked' &&
              existing.blocking_reason?.startsWith(CALENDAR_BLOCK_PREFIX)
                ? { status: 'pending', blocking_reason: null }
                : !calendar.due_date_verified &&
                    ['pending', 'in_progress', 'ready'].includes(
                      existing.status,
                    )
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
              periodicity: dto.periodicity ?? null,
              due_date_verified: calendar.due_date_verified,
              due_date_source: calendar.due_date_source,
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
          periodicity: dto.periodicity ?? null,
          jurisdiction_key: 'CO-DIAN',
          due_date: calendar.due_date,
          due_date_verified: calendar.due_date_verified,
          due_date_source: calendar.due_date_source,
          status: calendar.due_date_verified ? 'pending' : 'blocked',
          blocking_reason: blockingReason,
          source: 'generated',
          created_by_user_id: RequestContextService.getUserId(),
        },
      });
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
          periodicity: dto.periodicity ?? null,
          due_date_verified: calendar.due_date_verified,
          due_date_source: calendar.due_date_source,
          calendar_warning: calendar.warning,
        },
      });
      created_or_updated.push(created);
    }

    return created_or_updated;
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
    return this.resolveDeadline(context, type, period, dto.periodicity ?? null);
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
    return this.defaultTypesForContext(context, resolveFiscalPeriodRange(dto));
  }

  private async defaultTypesForContext(
    context: FiscalOperationsContext,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Promise<fiscal_obligation_type_enum[]> {
    const { fiscal_status } = await this.fiscalStatus.getStatusBlock(
      context.organization_id,
      context.store_id,
    );
    const types = new Set<fiscal_obligation_type_enum>();

    if (
      fiscal_status.invoicing.state === 'ACTIVE' ||
      fiscal_status.invoicing.state === 'LOCKED'
    ) {
      types.add('electronic_invoice_review');
      types.add('support_document_review');
      // P0.1 — unificación del predicado de responsabilidad. La rama legacy
      // decidía "responsable" sólo con base en `tax_responsibilities`; el
      // helper canónico además considera `tax_regime` (COMUN /
      // GRAN_CONTRIBUYENTE / SIMPLIFICADO) y mantiene la rama
      // anti-regresión pre-F4 (indeterminado ⇒ responsable).
      //
      // DIVERGENCE: con `tax_responsibilities=[]` y `tax_regime=SIMPLIFICADO`
      // este código ahora devuelve `false` (helper dice NO responsable) y NO
      // agrega `vat_return`/`inc_return`. La versión previa los habría
      // agregado de todas formas. Caso previsto pero no validado contra
      // datos reales — registrar como observación post-deploy.
      const fiscalData = await this.fiscalDataForContext(context);
      // QUI-INC — IVA e INC son responsabilidades INDEPENDIENTES, y colgar las
      // dos del mismo predicado costaba la declaración de INC. Un restaurante
      // del art. 426 E.T. (servicio EXCLUIDO de IVA) recauda INC y NO es
      // responsable de IVA: al corregir el predicado de IVA —que antes lo daba
      // por responsable vía el `tax_regime='COMUN'` derogado— habría dejado de
      // generarse `inc_return`, la obligación que ese comercio SÍ tiene.
      // Cada eje se pregunta por su propio código de la casilla 53: O-48 para
      // IVA, O-33 para INC.
      if (isIncResponsible(fiscalData)) {
        types.add('inc_return');
      }
      if (
        isVatResponsible(fiscalData) &&
        this.vatReturnAppliesForPeriod(fiscalData, period)
      ) {
        types.add('vat_return');
      }
      // Si NO es responsable de IVA (O-49/O-50 explícito, o lista declarada sin
      // O-48) no se genera `vat_return`; si no declara O-33, no hay
      // `inc_return`. Ninguno de los dos arrastra al otro.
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
      if (typed.has('retefuente')) types.add('withholding_return');
      if (typed.has('reteiva')) types.add('reteiva_return');
      if (typed.has('reteica')) types.add('reteica_return');
      if (hasUntypedLegacy) {
        // Filas legacy sin withholding_type: no es posible saber a qué retorno
        // pertenecen. Criterio conservador: sobre-generar es recuperable (la
        // obligación se marca not_applicable); sub-generar arriesga plazos
        // DIAN, así que se agregan las tres.
        types.add('withholding_return');
        types.add('reteiva_return');
        types.add('reteica_return');
      }
      types.add('ica_return');
    }

    if (
      fiscal_status.payroll.state === 'ACTIVE' ||
      fiscal_status.payroll.state === 'LOCKED'
    ) {
      const activeEmployees = await this.prisma.employees.count({
        where: { organization_id: context.organization_id, status: 'active' },
      });
      if (activeEmployees > 0) types.add('payroll_electronic_review');
    }

    if (!period.period_month && !period.period_quarter) {
      types.add('exogenous_report');
      types.add('income_tax_precierre');
    }

    return Array.from(types);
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
   * declarada (`vat_periodicity`, default bimonthly). Solo filtra periodos
   * MENSUALES; para periodos anuales/trimestrales conserva el comportamiento
   * actual (siempre aplica).
   */
  private vatReturnAppliesForPeriod(
    fiscalData: ContextFiscalData | null,
    period: { period_month: number | null },
  ): boolean {
    if (!period.period_month) return true;

    const periodicity: VatPeriodicity = VAT_PERIODICITIES.includes(
      fiscalData?.vat_periodicity as VatPeriodicity,
    )
      ? (fiscalData!.vat_periodicity as VatPeriodicity)
      : 'bimonthly';

    if (periodicity === 'monthly') return true;
    if (periodicity === 'four_monthly') {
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

  private async resolveDeadline(
    context: FiscalOperationsContext,
    type: fiscal_obligation_type_enum,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
    periodicity: GenerateFiscalObligationsDto['periodicity'] | null,
  ) {
    const fiscalData = await this.fiscalDataForContext(context);
    const identity = tryResolveTenantFiscalIdentity({
      nit: context.accounting_entity?.tax_id ?? '',
      fiscal_data: fiscalData as Record<string, unknown> | null,
      entity: context.accounting_entity,
    }).identity;
    const responsibilities = Array.isArray(identity.tax_responsibilities)
      ? identity.tax_responsibilities.map(normalizeFiscalResponsibilityCode)
      : [];
    const taxpayer_regime = responsibilities.includes('O-47')
      ? 'SIMPLE'
      : (identity.tax_regime ?? null);

    if (!identity.nit) {
      return {
        due_date: null,
        due_date_verified: false,
        due_date_source: null,
        warning:
          'Tenant NIT is missing from fiscal_data and accounting_entity.tax_id.',
      };
    }

    return this.taxCalendar.resolve({
      type,
      period_year: period.period_year,
      period_month: period.period_month,
      periodicity: periodicity ?? null,
      nit: identity.nit,
      jurisdiction_key: 'CO-DIAN',
      taxpayer_regime,
    });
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
