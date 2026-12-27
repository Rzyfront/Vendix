import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  fiscal_obligation_type_enum,
  tax_declaration_status_enum,
  tax_declaration_type_enum,
  withholding_type_enum,
} from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
import {
  isStoreViewOfEntity,
  mergeVisibility,
  projectDeclarationForStore,
  visibilityFragment,
} from './fiscal-store-visibility.util';
import {
  FISCAL_CLOSE_TYPES,
  FiscalCloseType,
  buildDateRangeFilter,
  resolveFiscalPeriodRange,
} from './fiscal-period.util';
import {
  CreateTaxDeclarationDraftDto,
  FiscalListQueryDto,
  MarkFiscalSubmittedDto,
} from '../dto/fiscal-operations.dto';
import { FiscalAuditService } from './fiscal-audit.service';
import { FiscalRulesService } from './fiscal-rules.service';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { LOCKED_DECLARATION_STATUSES } from './fiscal-declaration-status.util';
import {
  declaredEntityIds,
  entityIdFilter,
  undocumentedSaleDeclaredElsewhere,
} from './declared-entities.util';
import { loadPlatformSupportDocuments } from './platform-support-documents.util';
import {
  BLOCKED_FORMAT_NOTICE,
  EXOGENOUS_DRAFT_NOTICE,
  ExogenousGeneratorService,
  isBlockedLegacyFormat,
} from '../../store/exogenous/exogenous-generator.service';
import { ExogenousLineData } from '../../store/exogenous/interfaces/exogenous.interface';
import { UNBOOKED_REFUND_KEY } from '../../store/accounting/auto-entries/manual-refund-accounting.util';
import { readDiscountedTaxes } from '../../store/payments/utils/returned-charge-parts.util';
import { prorateShippingTaxRefundCents } from '../../store/shipping/utils/shipping-tax.util';
import { resolveCiiu } from '@common/helpers/fiscal-identity.helper';

interface DeclarationCalculation {
  totals: Record<string, number>;
  lines: Prisma.tax_declaration_linesCreateManyInput[];
  rules_snapshot: Prisma.InputJsonObject;
  source_snapshot: Prisma.InputJsonObject;
  validation_summary: Prisma.InputJsonObject;
}

interface PreparedDeclarationCalculation {
  effectiveDto: CreateTaxDeclarationDraftDto;
  periodicity: FiscalCloseType | null;
  period: ReturnType<typeof resolveFiscalPeriodRange>;
  calculation: DeclarationCalculation;
}

/** Contexto con las entidades del NIT cuyos documentos se declaran (QUI-1451). */
type DeclarationContext = FiscalOperationsContext & {
  declared_entities: number | { in: number[] };
};

const DEFAULT_FISCAL_JURISDICTION_KEY = 'CO-DIAN';

/** Invoice statuses that never count toward any tax declaration. */
const NON_COUNTING_INVOICE_STATUSES = ['cancelled', 'voided', 'rejected'];

/** Order states in which a sale is recognized (paid or delivered). */
const RECOGNIZED_ORDER_STATES = [
  'processing',
  'shipped',
  'delivered',
  'finished',
  'pending_delivery',
] as const;

/** Qualification outcomes that leave a received invoice out of deductible VAT. */
const PENDING_QUALIFICATION_OUTCOMES = new Set(['', 'pending']);

/**
 * Document date of a sale that has no electronic document (art. 429 ET: the
 * VAT is caused on the date of the sale, not on the accounting entry date).
 */
function resolveSaleDocumentDate(order: {
  completed_at?: Date | null;
  placed_at?: Date | null;
  created_at?: Date | null;
}): Date | null {
  return order.completed_at ?? order.placed_at ?? order.created_at ?? null;
}

const DECLARATION_OBLIGATION_TYPE: Partial<
  Record<tax_declaration_type_enum, fiscal_obligation_type_enum>
> = {
  vat: 'vat_return',
  inc: 'inc_return',
  withholding: 'withholding_return',
  reteiva: 'reteiva_return',
  reteica: 'reteica_return',
  ica: 'ica_return',
  exogenous: 'exogenous_report',
  income_tax_precierre: 'income_tax_precierre',
};

function isFiscalCloseType(value: unknown): value is FiscalCloseType {
  return (
    typeof value === 'string' &&
    FISCAL_CLOSE_TYPES.some((periodicity) => periodicity === value)
  );
}

function sameDateOnly(left: Date, right: Date): boolean {
  return (
    left.getUTCFullYear() === right.getUTCFullYear() &&
    left.getUTCMonth() === right.getUTCMonth() &&
    left.getUTCDate() === right.getUTCDate()
  );
}

const TERMINAL_DECLARATION_STATUSES: tax_declaration_status_enum[] = [
  'accepted',
  'paid',
  'voided',
];

const DECLARATION_STATUS_TRANSITIONS: Record<
  tax_declaration_status_enum,
  tax_declaration_status_enum[]
> = {
  draft: ['calculating', 'ready', 'needs_review', 'voided'],
  calculating: ['ready', 'needs_review', 'voided'],
  ready: ['needs_review', 'approved', 'voided'],
  needs_review: ['ready', 'approved', 'voided'],
  approved: ['submitted', 'voided'],
  submitted: ['accepted', 'rejected', 'paid'],
  rejected: ['ready', 'submitted', 'voided'],
  accepted: ['paid'],
  paid: [],
  voided: [],
};

/** Tax rows of a sale line, to tell its IVA from its other taxes. */
const SALE_LINE_TAXES = {
  cancelled_at: true,
  order_item_taxes: { select: { tax_type: true, tax_rate: true, tax_amount: true } },
} satisfies Prisma.order_itemsSelect;
type SaleLineTaxes = Prisma.order_itemsGetPayload<{ select: typeof SALE_LINE_TAXES }>;

/** Refunds that return money, already completed or still in progress. */
const LIVE_REFUND = {
  state: { notIn: ['failed', 'cancelled'] },
} satisfies Prisma.refundsWhereInput;

/** Shipping of a sale and what its refunds returned of it, both gross. */
const SALE_SHIPPING = {
  shipping_cost: true,
  shipping_tax_type: true,
  shipping_tax_rate: true,
  shipping_tax_amount: true,
  refunds: {
    where: LIVE_REFUND,
    select: { id: true, shipping_refund: true },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.ordersSelect;
type SaleShipping = Partial<Prisma.ordersGetPayload<{ select: typeof SALE_SHIPPING }>>;

/** What a refund says about the taxes it returns. */
const REFUND_TAXES = {
  id: true,
  subtotal_refund: true,
  tax_refund: true,
  shipping_refund: true,
  gateway_response: true,
  refund_items: { select: { tax_amount: true, order_items: { select: SALE_LINE_TAXES } } },
} satisfies Prisma.refundsSelect;
type RefundTaxes = Prisma.refundsGetPayload<{ select: typeof REFUND_TAXES }>;

/** States of a sale still waiting for its payment: no draft counts it yet. */
const UNPAID_ORDER_STATES = ['draft', 'created', 'pending_payment'];

const toCents = (value: Prisma.Decimal | number | null | undefined): number =>
  Math.round(Number(value ?? 0) * 100);

/** Evidence of a cancelled sale's life before the cancellation. */
const SALE_RECOGNITION = {
  state: true,
  internal_notes: true,
  order_events: {
    where: {
      OR: [
        { from_state: { in: [...RECOGNIZED_ORDER_STATES] } },
        { to_state: { in: [...RECOGNIZED_ORDER_STATES] } },
      ],
    },
    select: { id: true },
    take: 1,
  },
} satisfies Prisma.ordersSelect;

/**
 * QUI-1361 — a sale waiting for its payment, or cancelled while waiting, was never
 * in a recognized state: no draft added its VAT and its return takes none back.
 * Without proof of that, the sale counts as declared.
 */
function wasNeverRecognized(order: {
  state: string;
  internal_notes?: string | null;
  order_events?: unknown[];
}): boolean {
  if (order.order_events?.length) return false;
  if (UNPAID_ORDER_STATES.includes(order.state)) return true;
  if (order.state !== 'cancelled') return false;
  try {
    const previous = JSON.parse(order.internal_notes ?? '')?._flow_metadata?.previous_state;
    return UNPAID_ORDER_STATES.includes(previous);
  } catch {
    return false;
  }
}

const isRecognizedState = (state: string | null): boolean =>
  state != null && (RECOGNIZED_ORDER_STATES as readonly string[]).includes(state);

/**
 * QUI-1361 — when the uncollected part of a sale left the VAT (each
 * cancellation, −1) and came back to it (+1: reactivated and again in a
 * recognized state), oldest first. Both sides of a pair share `until`, the date
 * it came back: the refunds after it subtract by themselves. `out`: the last
 * cancellation still stands.
 *
 * `writtenOffAt`: what was written off is not reversed in the books either.
 * `null` = written off on an unknown date.
 */
function cancelledVatSteps(
  order: {
    state: string;
    internal_notes: string | null;
    order_events: Array<{ from_state: string | null; to_state: string | null; created_at: Date }>;
  },
  soldAt: Date,
  writtenOffAt?: Date | null,
): { steps: Array<{ at: Date; sign: 1 | -1; until?: Date }>; out: boolean } {
  const steps: Array<{ at: Date; sign: 1 | -1; until?: Date }> = [];
  const last = order.order_events.map((event) => event.to_state).lastIndexOf('cancelled');
  let recognized = false;
  let out = false;
  order.order_events.forEach((event, index) => {
    recognized ||= isRecognizedState(event.from_state) || isRecognizedState(event.to_state);
    if (out && isRecognizedState(event.to_state)) {
      steps[steps.length - 1].until = event.created_at;
      steps.push({ at: event.created_at, sign: 1, until: event.created_at });
      out = false;
      return;
    }
    if (out || event.to_state !== 'cancelled' || event.created_at < soldAt) return;
    const standing = index === last && order.state === 'cancelled';
    const neverCounted =
      !recognized &&
      (standing
        ? wasNeverRecognized({ ...order, order_events: [] })
        : UNPAID_ORDER_STATES.includes(event.from_state ?? ''));
    if (neverCounted) return;
    if (
      writtenOffAt !== undefined &&
      (standing || writtenOffAt === null || writtenOffAt <= event.created_at)
    ) {
      return;
    }
    steps.push({ at: event.created_at, sign: -1 });
    out = true;
  });
  return { steps, out };
}

interface MixedInvoiceForExcludedBase {
  invoice_items?: Array<{
    iva_excluded: boolean;
    tax_amount: unknown;
    total_amount: unknown;
  }>;
}

/**
 * QUI-1208 — base EXCLUIDA dentro de una factura que además lleva impuestos: los
 * productos que estaban marcados «Excluido de IVA» al facturar. Una línea sin
 * impuesto que nadie marcó no se adivina.
 */
export function mixedInvoiceExcludedBase(
  invoice: MixedInvoiceForExcludedBase,
): Prisma.Decimal {
  return (invoice.invoice_items ?? [])
    .filter((item) => item.iva_excluded && Number(item.tax_amount) === 0)
    .reduce(
      (sum, item) => sum.plus(new Prisma.Decimal(String(item.total_amount))),
      new Prisma.Decimal(0),
    );
}

@Injectable()
export class TaxDeclarationDraftService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly audit: FiscalAuditService,
    private readonly exogenousGenerator: ExogenousGeneratorService,
    private readonly fiscalRules: FiscalRulesService,
    private readonly eventEmitter: EventEmitter2,
    private readonly platformOrg: PlatformOrgService,
  ) {}

  /**
   * F5 — Payload compartido del ciclo de liquidación de IVA. Los montos van
   * congelados (una declaración aprobada está LOCKED y no se puede recalcular,
   * así que generado/descontable no cambian entre liquidar y reversar). El
   * asiento se fecha en `period_end` tanto en la liquidación como en su espejo.
   */
  private buildVatSettlementEventPayload(draft: {
    id: number;
    organization_id: number;
    store_id: number | null;
    accounting_entity_id: number;
    generated_tax_amount: Prisma.Decimal | number | null;
    deductible_tax_amount: Prisma.Decimal | number | null;
    period_end: Date;
  }) {
    return {
      declaration_id: draft.id,
      organization_id: draft.organization_id,
      store_id: draft.store_id,
      accounting_entity_id: draft.accounting_entity_id,
      generated_tax_amount: Number(draft.generated_tax_amount || 0),
      deductible_tax_amount: Number(draft.deductible_tax_amount || 0),
      period_end: draft.period_end,
      user_id: RequestContextService.getUserId(),
    };
  }

  async list(contexts: FiscalOperationsContext[], query: FiscalListQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 25;
    const where: Prisma.tax_declaration_draftsWhereInput = {
      ...this.whereForContexts(contexts),
      ...(query.period_year ? { period_year: query.period_year } : {}),
      ...(query.period_month ? { period_month: query.period_month } : {}),
      ...(query.store_id ? { store_id: query.store_id } : {}),
      ...(query.accounting_entity_id
        ? { accounting_entity_id: query.accounting_entity_id }
        : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.tax_declaration_drafts.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ period_end: 'desc' }, { id: 'desc' }],
        include: {
          accounting_entity: true,
          store: true,
          obligation: true,
          evidence: true,
        },
      }),
      this.prisma.tax_declaration_drafts.count({ where }),
    ]);

    return {
      data: data.map((row) => projectDeclarationForStore(row, contexts)),
      total,
      page,
      limit,
    };
  }

  async findOne(contexts: FiscalOperationsContext[], id: number) {
    return projectDeclarationForStore(
      await this.loadOne(contexts, id),
      contexts,
    );
  }

  /** Lectura sin proyección: la usan las acciones que necesitan la fila entera. */
  private async loadOne(contexts: FiscalOperationsContext[], id: number) {
    const draft = await this.prisma.tax_declaration_drafts.findFirst({
      where: { ...this.whereForContexts(contexts), id },
      include: {
        accounting_entity: true,
        store: true,
        obligation: true,
        evidence: true,
        lines: { orderBy: { id: 'asc' }, take: 100 },
      },
    });

    if (!draft) throw new NotFoundException('Tax declaration draft not found');
    return draft;
  }

  async getLines(contexts: FiscalOperationsContext[], id: number) {
    const draft = await this.loadOne(contexts, id);
    // F1-R5: las líneas traen bases e impuestos; una tienda no las ve en un
    // borrador del NIT (lista vacía, no 403).
    if (isStoreViewOfEntity(contexts) && draft.store_id == null) return [];
    return this.prisma.tax_declaration_lines.findMany({
      where: { declaration_id: id },
      orderBy: { id: 'asc' },
    });
  }

  async createDraft(
    context: FiscalOperationsContext,
    dto: CreateTaxDeclarationDraftDto,
    opts?: {
      allowLegacyExogenous?: boolean;
      /**
       * r1 H9 — recálculo de un borrador histórico: se actualiza SOLO este id.
       * Si ya no está editable (p. ej. anulado), no se crea una copia.
       */
      legacyDraftId?: number;
    },
  ) {
    this.assertExogenousNotMoved(dto, opts);
    const prepared = await this.prepareCalculation(context, dto);
    const { effectiveDto, periodicity, period, calculation } = prepared;

    const existing =
      opts?.legacyDraftId != null
        ? await this.findEditableLegacyDraft(context, dto, opts.legacyDraftId)
        : await this.prisma.tax_declaration_drafts.findFirst({
            where: {
              organization_id: context.organization_id,
              accounting_entity_id: context.accounting_entity_id,
              declaration_type: dto.declaration_type,
              period_year: period.period_year,
              period_month: period.period_month,
              period_quarter: period.period_quarter,
              periodicity: periodicity ?? null,
              jurisdiction_key: DEFAULT_FISCAL_JURISDICTION_KEY,
              status: {
                notIn: [...LOCKED_DECLARATION_STATUSES, 'voided'],
              },
            },
            orderBy: { id: 'desc' },
          });

    const draft = await this.prisma.$transaction(async (tx) => {
      const data = this.buildDraftData(
        context,
        effectiveDto,
        period,
        calculation,
      );
      const status =
        Array.isArray(calculation.validation_summary.errors) &&
        calculation.validation_summary.errors.length > 0
          ? 'needs_review'
          : 'ready';
      const draft = existing
        ? await tx.tax_declaration_drafts.update({
            where: { id: existing.id },
            data: { ...data, status },
          })
        : await tx.tax_declaration_drafts.create({
            data: { ...data, status },
          });

      await tx.tax_declaration_lines.deleteMany({
        where: { declaration_id: draft.id },
      });

      if (calculation.lines.length > 0) {
        await tx.tax_declaration_lines.createMany({
          data: calculation.lines.map((line) => ({
            ...line,
            declaration_id: draft.id,
          })),
        });
      }

      return tx.tax_declaration_drafts.findUnique({
        where: { id: draft.id },
        include: { lines: true, obligation: true, evidence: true },
      });
    });

    if (draft) {
      await this.audit.logForResource(draft, {
        event_type: existing
          ? 'fiscal.declaration.refreshed'
          : 'fiscal.declaration.generated',
        resource_type: 'tax_declaration_draft',
        declaration_id: draft.id,
        obligation_id: draft.obligation_id,
        previous_status: existing?.status,
        new_status: draft.status,
        metadata: {
          declaration_type: dto.declaration_type,
          period_year: period.period_year,
          period_month: period.period_month,
          period_quarter: period.period_quarter,
          periodicity: periodicity ?? null,
          jurisdiction_key: DEFAULT_FISCAL_JURISDICTION_KEY,
          line_count: calculation.lines.length,
          total_payable: Number(draft.total_payable || 0),
        },
      });
    }

    return draft;
  }

  /**
   * Calculates a reviewable estimate through the same period, obligation, and
   * calculation path as createDraft, without persisting or transitioning state.
   */
  async preview(
    context: FiscalOperationsContext,
    dto: CreateTaxDeclarationDraftDto,
  ) {
    this.assertExogenousNotMoved(dto);
    const { periodicity, period, calculation } = await this.prepareCalculation(
      context,
      dto,
    );
    return {
      declaration_type: dto.declaration_type,
      organization_id: context.organization_id,
      store_id: context.store_id,
      accounting_entity_id: context.accounting_entity_id,
      period_year: period.period_year,
      period_month: period.period_month,
      period_quarter: period.period_quarter,
      period_start: period.period_start,
      period_end: period.period_end,
      periodicity,
      jurisdiction_key: DEFAULT_FISCAL_JURISDICTION_KEY,
      totals: calculation.totals,
      lines: calculation.lines.map((line) => {
        const { declaration_id, ...previewLine } = line;
        // Calculation lines use 0 only as a createMany placeholder. A preview
        // is not a persisted declaration and must not expose that sentinel.
        void declaration_id;
        return previewLine;
      }),
      rules_snapshot: calculation.rules_snapshot,
      source_snapshot: calculation.source_snapshot,
      validation_summary: calculation.validation_summary,
      is_estimate: true,
      label:
        'Estimación preliminar; el motor fiscal completo está pendiente. No apta para presentar a DIAN.',
    };
  }

  /**
   * r1 H9 — el borrador histórico que se recalcula, solo si sigue editable.
   * Para la exógena, no encontrarlo (anulado o bloqueado en paralelo) es un
   * rechazo: crear uno nuevo abriría una segunda puerta fuera de Retenciones y
   * declaraciones.
   */
  private async findEditableLegacyDraft(
    context: FiscalOperationsContext,
    dto: CreateTaxDeclarationDraftDto,
    id: number,
  ) {
    const draft = await this.prisma.tax_declaration_drafts.findFirst({
      where: {
        id,
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
        declaration_type: dto.declaration_type,
        status: { notIn: [...LOCKED_DECLARATION_STATUSES, 'voided'] },
      },
    });
    if (!draft && dto.declaration_type === 'exogenous') {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_DECLARATION_EXOGENOUS_VOIDED,
      );
    }
    return draft;
  }

  /**
   * C2 (Parte C) — la exógena se prepara solo en Contabilidad › Retenciones y
   * declaraciones. Los borradores históricos siguen recalculables vía
   * `allowLegacyExogenous`.
   */
  private assertExogenousNotMoved(
    dto: CreateTaxDeclarationDraftDto,
    opts?: { allowLegacyExogenous?: boolean },
  ): void {
    if (dto.declaration_type !== 'exogenous' || opts?.allowLegacyExogenous) {
      return;
    }
    throw new VendixHttpException(
      ErrorCodes.FISCAL_DECLARATION_EXOGENOUS_MOVED,
      undefined,
      {
        suggested_action: {
          label: 'Ir a Retenciones y declaraciones',
          route: `/admin/accounting/taxes/exogenous?year=${dto.period_year}`,
        },
      },
    );
  }

  private async prepareCalculation(
    context: FiscalOperationsContext,
    dto: CreateTaxDeclarationDraftDto,
  ): Promise<PreparedDeclarationCalculation> {
    // Validate the caller's explicit period fields before any database read.
    // A linked obligation may supply a missing periodicity below, which can
    // require resolving the normalized range a second time.
    this.resolveDeclarationPeriod(dto);
    const obligation = await this.resolveLinkedObligation(context, dto);
    const periodicity = this.resolveDeclarationPeriodicity(
      dto.periodicity,
      obligation?.periodicity,
    );
    const effectiveDto: CreateTaxDeclarationDraftDto = {
      ...dto,
      periodicity: periodicity ?? undefined,
    };
    const period = this.resolveDeclarationPeriod(effectiveDto);
    if (obligation) this.assertObligationPeriodMatches(obligation, period);

    const calculation = await this.calculate(
      context,
      dto.declaration_type,
      period,
    );
    return { effectiveDto, periodicity, period, calculation };
  }

  async recalculateDraft(contexts: FiscalOperationsContext[], id: number) {
    const draft = await this.loadOne(contexts, id);
    const isExogenous = draft.declaration_type === 'exogenous';
    // r1 H9 — una exógena anulada no se recalcula: recalcularla creaba una
    // copia nueva fuera de Retenciones y declaraciones.
    if (isExogenous && draft.status === 'voided') {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_DECLARATION_EXOGENOUS_VOIDED,
      );
    }
    if (LOCKED_DECLARATION_STATUSES.includes(draft.status)) {
      throw new BadRequestException(
        'Approved/submitted declarations cannot be recalculated in place',
      );
    }

    if (draft.periodicity != null && !isFiscalCloseType(draft.periodicity)) {
      throw new BadRequestException(
        'Stored declaration has an unsupported periodicity and cannot be recalculated',
      );
    }

    const context = contexts.find(
      (item) => item.accounting_entity_id === draft.accounting_entity_id,
    );
    if (!context) throw new NotFoundException('Fiscal context not found');

    const recalculated = await this.createDraft(
      context,
      {
        declaration_type: draft.declaration_type,
        period_year: draft.period_year,
        period_month: draft.period_month ?? undefined,
        period_quarter: draft.period_quarter ?? undefined,
        periodicity: draft.periodicity ?? undefined,
        obligation_id: draft.obligation_id ?? undefined,
        store_id: draft.store_id ?? undefined,
      },
      isExogenous
        ? { allowLegacyExogenous: true, legacyDraftId: draft.id }
        : { allowLegacyExogenous: true },
    );
    if (recalculated) {
      await this.audit.logForResource(recalculated, {
        event_type: 'fiscal.declaration.recalculated',
        resource_type: 'tax_declaration_draft',
        declaration_id: recalculated.id,
        obligation_id: recalculated.obligation_id,
        previous_status: draft.status,
        new_status: recalculated.status,
      });
    }
    return recalculated;
  }

  async approveDraft(contexts: FiscalOperationsContext[], id: number) {
    const draft = await this.loadOne(contexts, id);
    if (draft.status === 'approved') return draft;
    const summary = draft.validation_summary;
    const blockingErrors =
      summary && typeof summary === 'object' && !Array.isArray(summary)
        ? (summary as Record<string, unknown>).errors
        : undefined;
    if (Array.isArray(blockingErrors) && blockingErrors.length > 0) {
      throw new BadRequestException(
        'Draft has blocking fiscal validation errors and cannot be approved',
      );
    }
    if (draft.declaration_type === 'vat') {
      await this.assertReceivedVatCoverageCurrent(draft);
    }
    this.assertStatusTransition(draft.status, 'approved');
    if (draft.status !== 'ready' && draft.status !== 'needs_review') {
      throw new BadRequestException('Only ready drafts can be approved');
    }

    const approved = await this.prisma.tax_declaration_drafts.update({
      where: { id },
      data: {
        status: 'approved',
        approved_at: new Date(),
        approved_by_user_id: RequestContextService.getUserId(),
      },
    });
    await this.audit.logForResource(approved, {
      event_type: 'fiscal.declaration.approved',
      resource_type: 'tax_declaration_draft',
      declaration_id: approved.id,
      obligation_id: approved.obligation_id,
      previous_status: draft.status,
      new_status: approved.status,
    });

    // F5 (paso 17): al aprobar una declaración de IVA con el período AÚN
    // abierto, disparamos la liquidación contable (netea generado vs
    // descontable → neto a pagar/favor). El listener de contabilidad postea el
    // asiento; los montos ya están congelados (aprobada = LOCKED, sin
    // recálculo). El fallo contable NUNCA revierte la aprobación (el asiento es
    // idempotente por source en createAutoEntry). El early-return de
    // status==='approved' evita re-emitir en aprobaciones repetidas.
    if (approved.declaration_type === 'vat') {
      this.eventEmitter.emit(
        'vat.declaration.approved',
        this.buildVatSettlementEventPayload(approved),
      );
    }
    return approved;
  }

  private async assertReceivedVatCoverageCurrent(draft: {
    organization_id: number;
    store_id: number | null;
    accounting_entity_id: number;
    period_start: Date;
    period_end: Date;
    source_snapshot: Prisma.JsonValue;
  }): Promise<void> {
    const recalculateMessage =
      'Received supplier documents changed or the VAT source snapshot is missing; recalculate the draft before approval';
    const snapshot = draft.source_snapshot;
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
      throw new BadRequestException(recalculateMessage);
    }
    const coverage = (snapshot as Record<string, unknown>)[
      'received_vat_coverage'
    ];
    if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) {
      throw new BadRequestException(recalculateMessage);
    }
    const coverageRecord = coverage as Record<string, unknown>;
    const sources = coverageRecord['in_period_received_sources'];
    const undatedCount = coverageRecord['undated_received_document_count'];
    if (
      coverageRecord['version'] !== 1 ||
      !Array.isArray(sources) ||
      !Number.isInteger(undatedCount) ||
      (undatedCount as number) < 0 ||
      !sources.every((source) => {
        if (!source || typeof source !== 'object' || Array.isArray(source))
          return false;
        const item = source as Record<string, unknown>;
        return (
          Number.isInteger(item['id']) &&
          Number.isInteger(item['version']) &&
          (item['source_hash'] === null ||
            typeof item['source_hash'] === 'string')
        );
      })
    ) {
      throw new BadRequestException(recalculateMessage);
    }

    // Las mismas entidades que leyó el cálculo del borrador.
    const declared_entities = entityIdFilter(
      await declaredEntityIds(this.prisma.withoutScope(), {
        organization_id: draft.organization_id,
        accounting_entity_id: draft.accounting_entity_id,
        fiscal_scope: draft.store_id == null ? 'ORGANIZATION' : 'STORE',
        declaration_type: 'vat',
        period_start: draft.period_start,
        period_end: draft.period_end,
      }),
    );
    const [currentSources, currentUndatedCount] = await Promise.all([
      this.prisma.received_documents.findMany({
        where: {
          organization_id: draft.organization_id,
          accounting_entity_id: declared_entities,
          issue_date: buildDateRangeFilter(
            draft.period_start,
            draft.period_end,
          ),
        },
        select: { id: true, version: true, source_hash: true },
      }),
      this.prisma.received_documents.count({
        where: {
          organization_id: draft.organization_id,
          accounting_entity_id: declared_entities,
          issue_date: null,
        },
      }),
    ]);
    const sortSources = (
      values: Array<{
        id: number;
        version: number;
        source_hash: string | null;
      }>,
    ) =>
      values
        .map(({ id, version, source_hash }) => ({ id, version, source_hash }))
        .sort((left, right) => left.id - right.id);
    const frozenSources = sortSources(
      sources as Array<{
        id: number;
        version: number;
        source_hash: string | null;
      }>,
    );
    const current = sortSources(currentSources);
    if (
      currentUndatedCount !== undatedCount ||
      JSON.stringify(current) !== JSON.stringify(frozenSources)
    ) {
      throw new BadRequestException(recalculateMessage);
    }
  }

  async voidDraft(
    contexts: FiscalOperationsContext[],
    id: number,
    reason?: string,
  ) {
    const draft = await this.loadOne(contexts, id);
    this.assertStatusTransition(draft.status, 'voided');
    if (draft.status === 'accepted' || draft.status === 'paid') {
      throw new BadRequestException(
        'Accepted or paid declarations cannot be voided',
      );
    }

    const voided = await this.prisma.tax_declaration_drafts.update({
      where: { id: draft.id },
      data: {
        status: 'voided',
        notes: reason ?? draft.notes,
      },
    });
    await this.audit.logForResource(voided, {
      event_type: 'fiscal.declaration.voided',
      resource_type: 'tax_declaration_draft',
      declaration_id: voided.id,
      obligation_id: voided.obligation_id,
      previous_status: draft.status,
      new_status: voided.status,
      metadata: { reason },
    });

    // F5 (paso 18): al anular una declaración de IVA que pudo haber sido
    // liquidada (pasó por 'approved'), disparamos la reversa contable (asiento
    // espejo). El listener SÓLO reversa si existe la liquidación original, así
    // que anular una declaración nunca aprobada es inocuo. El fallo contable
    // NUNCA revierte la anulación.
    if (voided.declaration_type === 'vat') {
      this.eventEmitter.emit(
        'vat.declaration.reversed',
        this.buildVatSettlementEventPayload(voided),
      );
    }
    return voided;
  }

  async markSubmitted(
    contexts: FiscalOperationsContext[],
    id: number,
    dto: MarkFiscalSubmittedDto,
  ) {
    const draft = await this.loadOne(contexts, id);
    this.assertStatusTransition(draft.status, 'submitted');
    const filingNumber = dto.external_reference?.trim() || undefined;
    await this.assertEvidenceForDeclaration(
      draft,
      dto.evidence_id,
      'submitted',
      filingNumber,
    );
    const noteParts = [
      filingNumber ? `Radicado: ${filingNumber}` : null,
      dto.notes?.trim() || null,
    ].filter((part): part is string => !!part);
    const submitted = await this.prisma.tax_declaration_drafts.update({
      where: { id },
      data: {
        status: 'submitted',
        submitted_at: new Date(dto.submitted_at),
        notes: noteParts.length > 0 ? noteParts.join('\n') : draft.notes,
        evidence_id: dto.evidence_id,
      },
    });
    await this.audit.logForResource(submitted, {
      event_type: 'fiscal.declaration.submitted',
      resource_type: 'tax_declaration_draft',
      declaration_id: submitted.id,
      obligation_id: submitted.obligation_id,
      evidence_id: submitted.evidence_id,
      previous_status: draft.status,
      new_status: submitted.status,
      metadata: {
        submitted_at: dto.submitted_at,
        external_reference: dto.external_reference,
        notes: dto.notes,
      },
    });
    return submitted;
  }

  async markAccepted(contexts: FiscalOperationsContext[], id: number) {
    const draft = await this.loadOne(contexts, id);
    this.assertStatusTransition(draft.status, 'accepted');
    await this.assertEvidenceForDeclaration(draft, undefined, 'accepted');
    const accepted = await this.prisma.tax_declaration_drafts.update({
      where: { id },
      data: { status: 'accepted', accepted_at: new Date() },
    });
    await this.audit.logForResource(accepted, {
      event_type: 'fiscal.declaration.accepted',
      resource_type: 'tax_declaration_draft',
      declaration_id: accepted.id,
      obligation_id: accepted.obligation_id,
      previous_status: draft.status,
      new_status: accepted.status,
    });
    return accepted;
  }

  /**
   * Marca una declaración como RECHAZADA (p.ej. la DIAN rechazó la presentación
   * ya realizada). Sólo aplica desde 'submitted' (ver
   * DECLARATION_STATUS_TRANSITIONS).
   *
   * El rechazo es TRANSITORIO, no terminal: un rechazo de la DIAN NO extingue la
   * obligación de IVA del período — la declaración se corrige y se re-presenta
   * (`rejected → ready/submitted → approved` es un ciclo alcanzable). Por eso el
   * rechazo YA NO reversa el asiento de liquidación de IVA. Reversar aquí y luego
   * re-aprobar dejaba la liquidación en neto 0 (la reversa `R` cancelaba la
   * liquidación original `L`) subvalorando el IVA por pagar en el mayor
   * (240802/240804/240810), porque `onVatSettlement` deduplica por
   * `declaration_id` y NO re-postea al re-aprobar viniendo de `ready`. SÓLO el
   * `void` (estado TERMINAL 'voided', sin ruta de regreso a 'approved') reversa
   * la liquidación — ver `voidDraft`.
   *
   * El fallo de auditoría NUNCA revierte el rechazo.
   */
  async markRejected(
    contexts: FiscalOperationsContext[],
    id: number,
    reason?: string,
  ) {
    const draft = await this.loadOne(contexts, id);
    if (draft.status === 'rejected') return draft;
    this.assertStatusTransition(draft.status, 'rejected');

    const rejected = await this.prisma.tax_declaration_drafts.update({
      where: { id: draft.id },
      data: {
        status: 'rejected',
        notes: reason ?? draft.notes,
      },
    });
    await this.audit.logForResource(rejected, {
      event_type: 'fiscal.declaration.rejected',
      resource_type: 'tax_declaration_draft',
      declaration_id: rejected.id,
      obligation_id: rejected.obligation_id,
      previous_status: draft.status,
      new_status: rejected.status,
      metadata: { reason },
    });

    // El rechazo es transitorio (se corrige y re-presenta): NO reversa la
    // liquidación de IVA. Sólo el `void` terminal la reversa (ver voidDraft).
    return rejected;
  }

  private buildDraftData(
    context: FiscalOperationsContext,
    dto: CreateTaxDeclarationDraftDto,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
    calculation: DeclarationCalculation,
  ): Prisma.tax_declaration_draftsUncheckedCreateInput {
    return {
      organization_id: context.organization_id,
      store_id: context.store_id,
      accounting_entity_id: context.accounting_entity_id,
      obligation_id: dto.obligation_id,
      declaration_type: dto.declaration_type,
      period_year: period.period_year,
      period_month: period.period_month,
      period_quarter: period.period_quarter,
      period_start: period.period_start,
      period_end: period.period_end,
      periodicity: dto.periodicity ?? null,
      jurisdiction_key: DEFAULT_FISCAL_JURISDICTION_KEY,
      currency: 'COP',
      gross_base_amount: calculation.totals.gross_base_amount ?? 0,
      taxable_base_amount: calculation.totals.taxable_base_amount ?? 0,
      exempt_amount: calculation.totals.exempt_amount ?? 0,
      excluded_amount: calculation.totals.excluded_amount ?? 0,
      generated_tax_amount: calculation.totals.generated_tax_amount ?? 0,
      deductible_tax_amount: calculation.totals.deductible_tax_amount ?? 0,
      withholding_amount: calculation.totals.withholding_amount ?? 0,
      credit_amount: calculation.totals.credit_amount ?? 0,
      balance_due: calculation.totals.balance_due ?? 0,
      balance_favor: calculation.totals.balance_favor ?? 0,
      penalties_amount: 0,
      interest_amount: 0,
      total_payable: calculation.totals.total_payable ?? 0,
      rules_snapshot: calculation.rules_snapshot,
      source_snapshot: calculation.source_snapshot,
      validation_summary: calculation.validation_summary,
      created_by_user_id: RequestContextService.getUserId(),
    };
  }

  private async resolveLinkedObligation(
    context: FiscalOperationsContext,
    dto: CreateTaxDeclarationDraftDto,
  ) {
    if (dto.obligation_id == null) return null;

    const obligation = await this.prisma.fiscal_obligations.findFirst({
      where: {
        id: dto.obligation_id,
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
        jurisdiction_key: DEFAULT_FISCAL_JURISDICTION_KEY,
      },
    });
    if (!obligation) {
      throw new BadRequestException(
        'Linked fiscal obligation was not found in this accounting entity',
      );
    }

    const expectedObligationType =
      DECLARATION_OBLIGATION_TYPE[dto.declaration_type];
    if (!expectedObligationType || obligation.type !== expectedObligationType) {
      throw new BadRequestException(
        'Declaration type does not match the linked fiscal obligation',
      );
    }
    return obligation;
  }

  private resolveDeclarationPeriodicity(
    requested: unknown,
    obligationPeriodicity: unknown,
  ): FiscalCloseType | null {
    if (requested != null && !isFiscalCloseType(requested)) {
      throw new BadRequestException('Unsupported declaration periodicity');
    }
    if (
      obligationPeriodicity != null &&
      !isFiscalCloseType(obligationPeriodicity)
    ) {
      throw new BadRequestException(
        'Linked fiscal obligation has an unsupported periodicity',
      );
    }

    if (
      requested != null &&
      obligationPeriodicity != null &&
      requested !== obligationPeriodicity
    ) {
      throw new BadRequestException(
        'Declaration periodicity conflicts with the linked fiscal obligation',
      );
    }

    if (requested != null) return requested;
    if (obligationPeriodicity != null) return obligationPeriodicity;
    return null;
  }

  private resolveDeclarationPeriod(
    dto: CreateTaxDeclarationDraftDto,
  ): ReturnType<typeof resolveFiscalPeriodRange> {
    try {
      return resolveFiscalPeriodRange(dto);
    } catch (error) {
      if (error instanceof RangeError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private assertObligationPeriodMatches(
    obligation: {
      period_start: Date;
      period_end: Date;
    },
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): void {
    if (
      !sameDateOnly(obligation.period_start, period.period_start) ||
      !sameDateOnly(obligation.period_end, period.period_end)
    ) {
      throw new BadRequestException(
        'Declaration period does not match the linked fiscal obligation',
      );
    }
  }

  private async calculate(
    context: FiscalOperationsContext,
    type: tax_declaration_type_enum,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Promise<DeclarationCalculation> {
    if (type !== 'exogenous' && type !== 'income_tax_precierre') {
      const declared: DeclarationContext = {
        ...context,
        declared_entities: entityIdFilter(
          await declaredEntityIds(this.prisma.withoutScope(), {
            ...context,
            declaration_type: type,
            period_start: period.period_start,
            period_end: period.period_end,
          }),
        ),
      };
      if (type === 'vat') return this.calculateVat(declared, period);
      if (type === 'inc') return this.calculateInc(declared, period);
      if (type === 'ica') return this.calculateIca(declared, period);
      return this.calculateWithholding(declared, type, period);
    }
    if (type === 'exogenous') return this.calculateExogenous(context, period);
    return this.calculateIncomePreclose(context, period);
  }

  private async calculateVat(
    context: DeclarationContext,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Promise<DeclarationCalculation> {
    // Received supplier documents are deliberately coverage-only until their
    // fiscal eligibility is immutable and formally qualified. They must never
    // be added to the legacy invoice-derived VAT totals below.
    const receivedDocuments = await this.prisma.received_documents.findMany({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: context.declared_entities,
        issue_date: buildDateRangeFilter(
          period.period_start,
          period.period_end,
        ),
      },
      select: {
        id: true,
        version: true,
        source_hash: true,
        document_type: true,
        processing_status: true,
        validation_status: true,
        review_status: true,
        fiscal_status: true,
        issue_date: true,
        tax_amount: true,
        invoice_number: true,
        issuer_name: true,
        issuer_tax_id: true,
        supplier: { select: { name: true, tax_id: true } },
        taxes: {
          select: { id: true, tax_type: true, amount: true, treatment: true },
        },
      },
      orderBy: { issue_date: 'asc' },
    });
    // DT-42: only the latest IVA qualification of each received document counts;
    // a missing or pending outcome leaves the document out of the deductible VAT.
    const qualifications =
      receivedDocuments.length > 0
        ? await this.prisma.received_tax_qualifications.findMany({
            where: {
              organization_id: context.organization_id,
              accounting_entity_id: context.declared_entities,
              tax_type: 'iva',
              document_id: { in: receivedDocuments.map((document) => document.id) },
            },
            select: { document_id: true, outcome: true, revision: true },
            orderBy: { revision: 'desc' },
          })
        : [];
    const latestOutcomeByDocument = new Map<number, string>();
    for (const qualification of qualifications) {
      if (!latestOutcomeByDocument.has(qualification.document_id)) {
        latestOutcomeByDocument.set(
          qualification.document_id,
          (qualification.outcome ?? '').trim().toLowerCase(),
        );
      }
    }
    const isQualified = (documentId: number) => {
      const outcome = latestOutcomeByDocument.get(documentId);
      return outcome !== undefined && !PENDING_QUALIFICATION_OUTCOMES.has(outcome);
    };
    const undatedReceivedDocumentCount = await this.prisma.received_documents.count({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: context.declared_entities,
        issue_date: null,
      },
    });

    const invoices = await this.prisma.invoices.findMany({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: context.declared_entities,
        issue_date: buildDateRangeFilter(
          period.period_start,
          period.period_end,
        ),
        OR: [
          { status: { notIn: ['cancelled', 'voided'] } },
          // POS equivalents are fetched even after cancellation/voiding only
          // so the strict accepted+DIAN-accepted gate can report them as
          // excluded; no other document family changes its legacy query set.
          { invoice_type: 'pos_equivalent_document' },
        ],
      },
      include: {
        invoice_taxes: true,
        supplier: true,
        // QUI-1208: líneas excluidas dentro de una factura con otros impuestos.
        invoice_items: {
          select: {
            iva_excluded: true,
            tax_amount: true,
            total_amount: true,
          },
        },
      },
      orderBy: { issue_date: 'asc' },
    });

    let generated = new Prisma.Decimal(0);
    let deductible = new Prisma.Decimal(0);
    let taxableBase = new Prisma.Decimal(0);
    let exemptBase = new Prisma.Decimal(0);
    let excludedBase = new Prisma.Decimal(0);
    const lines: Prisma.tax_declaration_linesCreateManyInput[] = [];
    const validationErrors: Prisma.InputJsonObject[] = [];
    const receivedQualificationPendingTaxIds = new Set<number>();
    const receivedQualificationPendingItems: Array<{
      document_number: string | null;
      supplier_name: string | null;
      supplier_nit: string | null;
    }> = [];
    for (const document of receivedDocuments) {
      // Qualified documents are accounted through their signed IVA effects
      // (`received_tax_effects`, read below), never through this raw-row scan.
      if (isQualified(document.id)) continue;
      const positiveUnqualifiedTaxes = document.taxes.filter((tax) => {
        const amount = this.parseFiniteMoney(tax.amount);
        const taxType = tax.tax_type as string | null;
        const isUnclassified = taxType == null || taxType === 'unclassified';
        if (
          !amount ||
          amount.lte(0) ||
          (taxType !== 'iva' && !isUnclassified)
        ) {
          return false;
        }
        receivedQualificationPendingTaxIds.add(tax.id);
        return true;
      });
      const invalidOrNegativeVatTaxes = document.taxes.filter((tax) => {
        const taxType = tax.tax_type as string | null;
        if (
          taxType !== 'iva' &&
          taxType !== null &&
          taxType !== 'unclassified'
        ) {
          return false;
        }
        const amount = this.parseFiniteMoney(tax.amount);
        return !amount || amount.lt(0);
      });
      const headerTaxAmount = this.parseFiniteMoney(document.tax_amount);
      const hasUnrepresentedPositiveHeaderTax =
        document.taxes.length === 0 &&
        !!headerTaxAmount &&
        headerTaxAmount.gt(0);
      if (
        positiveUnqualifiedTaxes.length > 0 ||
        invalidOrNegativeVatTaxes.length > 0 ||
        hasUnrepresentedPositiveHeaderTax
      ) {
        // RQ4.10: readable identification only (number, supplier name and NIT).
        receivedQualificationPendingItems.push({
          document_number: document.invoice_number ?? null,
          supplier_name: document.issuer_name ?? document.supplier?.name ?? null,
          supplier_nit: document.issuer_tax_id ?? document.supplier?.tax_id ?? null,
        });
      }
    }
    const receivedQualificationWarnings: Prisma.InputJsonObject[] =
      receivedQualificationPendingItems.length > 0
        ? [
            {
              code: 'RECEIVED_VAT_QUALIFICATION_PENDING',
              message:
                receivedQualificationPendingItems.length === 1
                  ? '1 factura recibida quedó fuera porque no está calificada'
                  : `${receivedQualificationPendingItems.length} facturas recibidas quedaron fuera porque no están calificadas`,
              items: receivedQualificationPendingItems,
            },
          ]
        : [];
    const skippedTaxIds = new Set<number>();
    const skippedInvoiceIds = new Set<number>();
    const requiresDianAcceptance = (invoiceType: string) =>
      [
        'sales_invoice',
        'debit_note',
        'credit_note',
        'export_invoice',
        'purchase_invoice',
        'support_document',
        'support_adjustment_note',
        'pos_equivalent_document',
        'equivalent_adjustment_note',
      ].includes(invoiceType);
    const isAcceptedForTax = (invoice: (typeof invoices)[number]) => {
      if (
        invoice.invoice_type === 'pos_equivalent_document' ||
        invoice.invoice_type === 'equivalent_adjustment_note'
      ) {
        return (
          invoice.status === 'accepted' && invoice.dian_status === 'accepted'
        );
      }
      return (
        !requiresDianAcceptance(invoice.invoice_type) ||
        invoice.dian_status === 'accepted' ||
        invoice.dian_status === 'not_applicable'
      );
    };
    const nonAccepted = invoices.filter(
      (invoice) => !isAcceptedForTax(invoice),
    );

    for (const invoice of invoices) {
      const direction = (() => {
        switch (invoice.invoice_type as string) {
          case 'sales_invoice':
          case 'debit_note':
          case 'export_invoice':
          case 'pos_equivalent_document':
            return { line_type: 'vat_generated' as const, sign: 1 };
          case 'credit_note':
            return { line_type: 'vat_generated' as const, sign: -1 };
          case 'purchase_invoice':
          case 'support_document':
            return { line_type: 'vat_deductible' as const, sign: 1 };
          case 'support_adjustment_note':
            return { line_type: 'vat_deductible' as const, sign: -1 };
          default:
            return null;
        }
      })();

      if (invoice.invoice_type === 'equivalent_adjustment_note') {
        if (isAcceptedForTax(invoice)) {
          validationErrors.push({
            code: 'UNSUPPORTED_EQUIVALENT_ADJUSTMENT_DIRECTION',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            invoice_type: invoice.invoice_type,
            message:
              'Accepted equivalent adjustment cannot be classified without a reliable 93/94 direction.',
          });
          skippedInvoiceIds.add(invoice.id);
        }
        continue;
      }

      if (!direction) {
        validationErrors.push({
          code: 'UNSUPPORTED_VAT_DOCUMENT_TYPE',
          invoice_id: invoice.id,
          invoice_number: invoice.invoice_number,
          invoice_type: String(invoice.invoice_type),
        });
        skippedInvoiceIds.add(invoice.id);
        continue;
      }

      if (!isAcceptedForTax(invoice)) continue;

      let invoiceTax = new Prisma.Decimal(0);
      let invoiceBase = new Prisma.Decimal(0);
      let invoiceExemptBase = new Prisma.Decimal(0);
      let hasUsableVatRow = false;
      for (const tax of invoice.invoice_taxes) {
        const taxType = tax.tax_type as string | null;
        if (taxType == null || taxType === 'unclassified') {
          validationErrors.push({
            code: 'UNCLASSIFIED_INVOICE_TAX',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            tax_id: tax.id,
            tax_type: taxType,
          });
          if (typeof tax.id === 'number') skippedTaxIds.add(tax.id);
          continue;
        }
        if (taxType !== 'iva') continue;

        const taxBase = this.parseFiniteMoney(tax.taxable_amount);
        const taxAmount = this.parseFiniteMoney(tax.tax_amount);
        if (!taxBase || !taxAmount) {
          const invalidField = !taxBase ? 'taxable_amount' : 'tax_amount';
          validationErrors.push({
            code: !taxBase
              ? 'INVALID_INVOICE_TAX_BASE'
              : 'INVALID_INVOICE_TAX_AMOUNT',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            tax_id: tax.id,
            field: invalidField,
          });
          if (typeof tax.id === 'number') skippedTaxIds.add(tax.id);
          continue;
        }
        invoiceBase = invoiceBase.plus(taxBase);
        invoiceTax = invoiceTax.plus(taxAmount);
        // 0 % IVA row on the sales side = exempt sale (own line of the form).
        if (Number((tax as { tax_rate?: unknown }).tax_rate ?? NaN) === 0) {
          invoiceExemptBase = invoiceExemptBase.plus(taxBase);
        }
        hasUsableVatRow = true;
      }

      // Sales without any tax row are excluded from IVA (own line of the form).
      if (
        direction.line_type === 'vat_generated' &&
        invoice.invoice_taxes.length === 0
      ) {
        const subtotal = this.parseFiniteMoney(invoice.subtotal_amount);
        if (subtotal) excludedBase = excludedBase.plus(subtotal.mul(direction.sign));
      } else if (direction.line_type === 'vat_generated') {
        excludedBase = excludedBase.plus(
          mixedInvoiceExcludedBase(invoice).mul(direction.sign),
        );
      }
      if (!hasUsableVatRow) continue;
      const signedTax = invoiceTax.mul(direction.sign);
      const signedBase = invoiceBase.mul(direction.sign);
      if (direction.line_type === 'vat_generated') {
        exemptBase = exemptBase.plus(invoiceExemptBase.mul(direction.sign));
      }
      taxableBase = taxableBase.plus(signedBase);
      if (direction.line_type === 'vat_generated') {
        generated = generated.plus(signedTax);
      } else {
        deductible = deductible.plus(signedTax);
      }
      lines.push({
        declaration_id: 0,
        line_type: direction.line_type,
        source_type: 'invoice',
        source_id: invoice.id,
        third_party_id: invoice.supplier_id ?? invoice.customer_id ?? undefined,
        third_party_name:
          invoice.customer_name ?? invoice.supplier?.name ?? undefined,
        third_party_tax_id:
          invoice.customer_tax_id ?? invoice.supplier?.tax_id ?? undefined,
        description: `${invoice.invoice_type} ${invoice.invoice_number}`,
        base_amount: this.moneyNumber(signedBase),
        tax_amount: this.moneyNumber(signedTax),
        metadata: {
          dian_status: invoice.dian_status,
          issue_date: invoice.issue_date,
        },
      });
    }

    // FQ4 (DT-42): a qualified received document counts through its signed
    // IVA effects (recognition, adjustment, reversal) dated in the period, never
    // through the raw-row scan above. FQ11 produces the effects; this draft only
    // consumes them, so the deductible VAT does not vanish once it qualifies.
    const qualifiedReceivedEffects =
      await this.prisma.received_tax_effects.findMany({
        where: {
          organization_id: context.organization_id,
          accounting_entity_id: context.declared_entities,
          tax_type: 'iva',
          effective_date: buildDateRangeFilter(
            period.period_start,
            period.period_end,
          ),
        },
        select: {
          id: true,
          qualification_id: true,
          effect_kind: true,
          effective_date: true,
          signed_base_amount: true,
          signed_tax_amount: true,
          qualification: {
            select: {
              document: {
                select: {
                  invoice_number: true,
                  issuer_name: true,
                  issuer_tax_id: true,
                  supplier: { select: { name: true, tax_id: true } },
                },
              },
            },
          },
        },
        orderBy: [{ effective_date: 'asc' }, { id: 'asc' }],
      });
    for (const effect of qualifiedReceivedEffects) {
      const signedTax = this.parseFiniteMoney(effect.signed_tax_amount);
      if (!signedTax || signedTax.isZero()) continue;
      const signedBase =
        this.parseFiniteMoney(effect.signed_base_amount) ??
        new Prisma.Decimal(0);
      const document = effect.qualification?.document;
      deductible = deductible.plus(signedTax);
      taxableBase = taxableBase.plus(signedBase);
      lines.push({
        declaration_id: 0,
        line_type: 'vat_deductible',
        source_type: 'received_tax_effect',
        source_id: effect.id,
        third_party_name:
          document?.issuer_name ?? document?.supplier?.name ?? undefined,
        third_party_tax_id:
          document?.issuer_tax_id ?? document?.supplier?.tax_id ?? undefined,
        description: `Factura recibida ${document?.invoice_number ?? ''}`.trim(),
        base_amount: this.moneyNumber(signedBase),
        tax_amount: this.moneyNumber(signedTax),
        metadata: {
          effect_kind: effect.effect_kind,
          qualification_id: effect.qualification_id,
          effective_date: effect.effective_date,
        },
      });
    }

    // QUI-1377: compras de Vendix con documento soporte. Como el de una tienda,
    // su IVA solo es descontable cuando la DIAN lo aceptó.
    const platformSupport = await this.platformSupportDocuments(context, period);
    const supportWithVat = platformSupport.filter(
      (document) => !document.tax_amount.isZero(),
    );
    for (const document of supportWithVat) {
      if (!document.dian_accepted) continue;
      deductible = deductible.plus(document.tax_amount);
      taxableBase = taxableBase.plus(document.base_amount);
      lines.push({
        declaration_id: 0,
        line_type: 'vat_deductible',
        source_type: document.source_type,
        source_id: document.id,
        third_party_name: document.vendor_name,
        third_party_tax_id: document.vendor_nit,
        description: `${document.label} ${document.invoice_number}`,
        base_amount: this.moneyNumber(document.base_amount),
        tax_amount: this.moneyNumber(document.tax_amount),
        metadata: {
          dian_status: document.dian_status,
          issue_date: document.issue_date,
        },
      });
    }

    // RQ4.9 (art. 429 ET): sales with no counted tax document (POS plan without
    // emission, hospitality "not eligible", ACTIVE area with the document still
    // pending) cause VAT on the date of the SALE, so they enter the draft of the
    // period of their own document date, not of the accounting entry date.
    const orderWhere = this.buildUndocumentedSaleWhere(context);
    const periodRange = buildDateRangeFilter(period.period_start, period.period_end);
    // Same fallback as `resolveSaleDocumentDate`.
    const saleDateInPeriod: Prisma.ordersWhereInput[] = [
      { completed_at: periodRange },
      { completed_at: null, placed_at: periodRange },
      { completed_at: null, placed_at: null, created_at: periodRange },
    ];
    // QUI-1451 — lo que ya declaró la otra entidad del NIT antes de un cambio de
    // modo no se repite: cada movimiento es de quien llevaba los libros ese día.
    const declaredElsewhere = await undocumentedSaleDeclaredElsewhere(
      this.prisma.withoutScope(),
      {
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
        declaration_type: 'vat',
        period_start: period.period_start,
        period_end: period.period_end,
      },
    );
    const undocumentedOrders = await this.prisma.orders.findMany({
      where: {
        ...orderWhere,
        state: { in: [...RECOGNIZED_ORDER_STATES] },
        OR: saleDateInPeriod,
      },
      select: {
        id: true,
        store_id: true,
        order_number: true,
        completed_at: true,
        placed_at: true,
        created_at: true,
        customer_alias: true,
        shipping_tax_type: true,
        shipping_tax_amount: true,
        shipping_tax_rate: true,
        order_items: {
          select: {
            id: true,
            order_item_taxes: {
              select: { id: true, tax_type: true, tax_rate: true, tax_amount: true },
            },
          },
        },
      },
      orderBy: { id: 'asc' },
    });
    for (const order of undocumentedOrders) {
      if (declaredElsewhere(order.store_id, resolveSaleDocumentDate(order))) continue;
      const { tax: orderTax, base: orderBase } = this.saleVat(order);
      if (orderTax.isZero()) continue;
      generated = generated.plus(orderTax);
      taxableBase = taxableBase.plus(orderBase);
      lines.push({
        declaration_id: 0,
        line_type: 'vat_generated',
        source_type: 'order',
        source_id: order.id,
        third_party_name: order.customer_alias ?? undefined,
        description: `Venta sin documento electrónico ${order.order_number}`,
        base_amount: this.moneyNumber(orderBase),
        tax_amount: this.moneyNumber(orderTax),
        metadata: {
          document_date: resolveSaleDocumentDate(order),
          without_electronic_document: true,
        },
      });
    }
    // Returns of those sales reduce the VAT of the period in which they are made.
    const undocumentedRefunds = await this.prisma.refunds.findMany({
      where: {
        state: 'completed',
        processed_at: periodRange,
        orders: orderWhere,
      },
      select: {
        ...REFUND_TAXES,
        processed_at: true,
        orders: {
          select: {
            store_id: true,
            order_items: { select: SALE_LINE_TAXES },
            order_number: true,
            ...SALE_SHIPPING,
            ...SALE_RECOGNITION,
            completed_at: true,
            placed_at: true,
            created_at: true,
          },
        },
      },
      orderBy: { id: 'asc' },
    });
    // QUI-1361 — a sale returned or cancelled in full leaves the recognized
    // states, so this period does not add its VAT: subtracting its return too
    // would leave a negative VAT instead of zero.
    const saleLeftOutOfPeriod = (order: (typeof undocumentedRefunds)[number]['orders']) => {
      if ((RECOGNIZED_ORDER_STATES as readonly string[]).includes(order.state)) return false;
      const saleDate = resolveSaleDocumentDate(order);
      return (
        saleDate != null &&
        saleDate >= periodRange.gte &&
        saleDate < periodRange.lt &&
        // Its VAT was declared by the other entity: the return does subtract.
        !declaredElsewhere(order.store_id, saleDate)
      );
    };
    for (const refund of undocumentedRefunds) {
      if (declaredElsewhere(refund.orders.store_id, refund.processed_at)) continue;
      if (saleLeftOutOfPeriod(refund.orders) || wasNeverRecognized(refund.orders)) continue;
      const { tax: refundTax, base: refundBase } = this.refundVat(refund);
      if (refundTax.isZero()) continue;
      generated = generated.minus(refundTax);
      taxableBase = taxableBase.minus(refundBase);
      lines.push({
        declaration_id: 0,
        line_type: 'vat_generated',
        source_type: 'refund',
        source_id: refund.id,
        description: `Devolución de venta sin documento electrónico ${refund.orders.order_number}`,
        base_amount: this.moneyNumber(refundBase.neg()),
        tax_amount: this.moneyNumber(refundTax.neg()),
        metadata: { without_electronic_document: true },
      });
    }
    // The other side of the same rule: a sale of this period returned in another
    // one still causes its VAT here, because its return is subtracted there. A
    // refund in progress is not subtracted anywhere yet, so its part stays too.
    const refundsElsewhere = await this.prisma.refunds.findMany({
      where: {
        OR: [
          { state: 'completed', processed_at: { gte: periodRange.lt } },
          { state: 'completed', processed_at: { lt: periodRange.gte } },
          { state: { notIn: ['completed', ...LIVE_REFUND.state.notIn] } },
        ],
        orders: {
          ...orderWhere,
          state: { notIn: [...RECOGNIZED_ORDER_STATES] },
          OR: saleDateInPeriod,
        },
      },
      select: {
        ...REFUND_TAXES,
        state: true,
        order_id: true,
        orders: {
          select: {
            store_id: true,
            completed_at: true,
            placed_at: true,
            created_at: true,
            order_number: true,
            order_items: { select: SALE_LINE_TAXES },
            ...SALE_SHIPPING,
            ...SALE_RECOGNITION,
          },
        },
      },
      orderBy: { id: 'asc' },
    });
    for (const refund of refundsElsewhere) {
      if (wasNeverRecognized(refund.orders)) continue;
      if (declaredElsewhere(refund.orders.store_id, resolveSaleDocumentDate(refund.orders))) continue;
      const { tax: saleTax, base: saleBase } = this.refundVat(refund);
      if (saleTax.isZero()) continue;
      generated = generated.plus(saleTax);
      taxableBase = taxableBase.plus(saleBase);
      lines.push({
        declaration_id: 0,
        line_type: 'vat_generated',
        source_type: 'order',
        source_id: refund.order_id,
        description: `Venta sin documento electrónico ${refund.orders.order_number}, ${
          refund.state === 'completed' ? 'devuelta en otro período' : 'con devolución en proceso'
        }`,
        base_amount: this.moneyNumber(saleBase),
        tax_amount: this.moneyNumber(saleTax),
        metadata: { without_electronic_document: true, later_refund_id: refund.id },
      });
    }
    // QUI-1397 — money given back that stayed as a discount lowered the taxes of the
    // sale itself. Same rule: the sale keeps the VAT it had in its own period and the
    // discount subtracts where it was given. Before the sale date, the sale was
    // already made for less. Whatever happened to the order later counts apart.
    const discounts = await this.prisma.refunds.findMany({
      where: {
        state: 'completed',
        order_discount_amount: { gt: 0 },
        OR: [{ order_effect_at: periodRange }, { orders: { OR: saleDateInPeriod } }],
        orders: orderWhere,
      },
      select: {
        id: true,
        order_id: true,
        order_effect_at: true,
        gateway_response: true,
        orders: {
          select: {
            store_id: true,
            order_number: true,
            customer_alias: true,
            completed_at: true,
            placed_at: true,
            created_at: true,
            ...SALE_RECOGNITION,
          },
        },
      },
      orderBy: { id: 'asc' },
    });
    const inPeriod = (date: Date) => date >= periodRange.gte && date < periodRange.lt;
    for (const discount of discounts) {
      const soldAt = resolveSaleDocumentDate(discount.orders);
      const givenAt = discount.order_effect_at;
      if (!soldAt || !givenAt || givenAt < soldAt || wasNeverRecognized(discount.orders)) continue;
      const { store_id } = discount.orders;
      const soldHere = inPeriod(soldAt) && !declaredElsewhere(store_id, soldAt);
      const givenHere = inPeriod(givenAt) && !declaredElsewhere(store_id, givenAt);
      if (soldHere === givenHere) continue;
      const { tax, base } = this.vatOf(readDiscountedTaxes(discount.gateway_response));
      if (tax.isZero()) continue;
      const sign = soldHere ? 1 : -1;
      generated = generated.plus(tax.mul(sign));
      taxableBase = taxableBase.plus(base.mul(sign));
      lines.push({
        declaration_id: 0,
        line_type: 'vat_generated',
        source_type: soldHere ? 'order' : 'refund',
        source_id: soldHere ? discount.order_id : discount.id,
        third_party_name: discount.orders.customer_alias ?? undefined,
        description: soldHere
          ? `Venta sin documento electrónico ${discount.orders.order_number}, con descuento en otro período`
          : `Descuento de venta sin documento electrónico ${discount.orders.order_number}`,
        base_amount: this.moneyNumber(base.mul(sign)),
        tax_amount: this.moneyNumber(tax.mul(sign)),
        metadata: { without_electronic_document: true, discount_refund_id: discount.id },
      });
    }
    // Returning every product closes the sale as refunded even if the store kept
    // the shipping: the IVA of that part was charged and stays in its period.
    const refundedWithShipping = await this.prisma.orders.findMany({
      where: {
        ...orderWhere,
        state: 'refunded',
        shipping_tax_amount: { gt: 0 },
        OR: saleDateInPeriod,
      },
      select: {
        id: true,
        store_id: true,
        completed_at: true,
        placed_at: true,
        created_at: true,
        order_number: true,
        customer_alias: true,
        grand_total: true,
        ...SALE_SHIPPING,
        refunds: { ...SALE_SHIPPING.refunds, select: { id: true, shipping_refund: true, amount: true, order_discount_amount: true } },
      },
      orderBy: { id: 'asc' },
    });
    for (const order of refundedWithShipping) {
      if (declaredElsewhere(order.store_id, resolveSaleDocumentDate(order))) continue;
      // What stayed as a discount already left `grand_total`.
      const returned = order.refunds.reduce(
        (sum, row) => sum + toCents(row.amount) - toCents(row.order_discount_amount),
        0,
      );
      const shippingReturned = order.refunds.reduce(
        (sum, row) => sum + toCents(row.shipping_refund),
        0,
      );
      const kept = Math.min(
        toCents(order.shipping_cost) - shippingReturned,
        toCents(order.grand_total) - returned,
      );
      const { tax, base } = this.shippingVat(order, order.refunds, kept);
      if (tax.isZero()) continue;
      generated = generated.plus(tax);
      taxableBase = taxableBase.plus(base);
      lines.push({
        declaration_id: 0,
        line_type: 'vat_generated',
        source_type: 'order',
        source_id: order.id,
        third_party_name: order.customer_alias ?? undefined,
        description: `Envío no devuelto de venta sin documento electrónico ${order.order_number}`,
        base_amount: this.moneyNumber(base),
        tax_amount: this.moneyNumber(tax),
        metadata: { without_electronic_document: true, kept_shipping: true },
      });
    }

    // QUI-1361 — a sale cancelled in a later period also takes back the part the
    // customer never paid, which has no refund: it is subtracted where the sale
    // was cancelled and, for that reason, still counts where it was made. If it
    // is reactivated, it is added back where it counts again. A cash sale needs
    // its history to say that it once counted.
    const cancelledSales = await this.prisma.orders.findMany({
      where: {
        ...orderWhere,
        AND: [
          { order_events: { some: { to_state: 'cancelled' } } },
          { OR: [{ payment_form: '2' }, { order_events: { some: SALE_RECOGNITION.order_events.where } }] },
        ],
        OR: [
          {
            order_events: {
              some: {
                to_state: { in: ['cancelled', ...RECOGNIZED_ORDER_STATES] },
                created_at: periodRange,
              },
            },
          },
          { state: { notIn: [...RECOGNIZED_ORDER_STATES] }, OR: saleDateInPeriod },
        ],
      },
      select: {
        id: true,
        store_id: true,
        order_number: true,
        customer_alias: true,
        completed_at: true,
        placed_at: true,
        created_at: true,
        payment_form: true,
        ...SALE_SHIPPING,
        ...SALE_RECOGNITION,
        order_events: {
          where: { OR: [...SALE_RECOGNITION.order_events.where.OR, { to_state: 'cancelled' }] },
          select: { from_state: true, to_state: true, created_at: true },
          orderBy: { id: 'asc' },
        },
        order_items: { select: SALE_LINE_TAXES },
        refunds: {
          ...SALE_SHIPPING.refunds,
          select: { ...REFUND_TAXES, created_at: true },
        },
      },
      orderBy: { id: 'asc' },
    });
    const writtenOff = await this.creditWriteOffDates(cancelledSales.map((order) => order.id));
    for (const order of cancelledSales) {
      const soldAt = resolveSaleDocumentDate(order);
      if (!soldAt) continue;
      const sale = this.saleVat(order);
      /** What was not returned to the customer until `until` (always, without it). */
      const uncollected = (until?: Date) => {
        let { tax, base } = sale;
        for (const refund of order.refunds) {
          if (until && refund.created_at && refund.created_at >= until) continue;
          const returned = this.refundVat({ ...refund, orders: order });
          tax = tax.minus(returned.tax);
          base = base.minus(returned.base);
        }
        return tax.gt(0)
          ? { tax, base: Prisma.Decimal.max(base, 0) }
          : { tax: new Prisma.Decimal(0), base: new Prisma.Decimal(0) };
      };
      const { steps, out } = cancelledVatSteps(order, soldAt, writtenOff.get(order.id));
      const sold = `${order.payment_form === '2' ? 'a crédito ' : ''}sin documento electrónico ${order.order_number}`;
      const movements = steps.map((step) => ({
        at: step.at,
        sign: step.sign,
        ...uncollected(step.until),
        description:
          step.sign < 0
            ? `Cancelación de venta ${sold}`
            : `Reactivación de venta ${sold}`,
      }));
      if (out) {
        // The recognized sales above already count theirs.
        if (isRecognizedState(order.state)) continue;
        movements.unshift({
          at: soldAt,
          sign: 1,
          ...uncollected(),
          description: `Venta ${sold}, cancelada en un período posterior`,
        });
      }
      const here = movements.filter(
        ({ at }) => inPeriod(at) && !declaredElsewhere(order.store_id, at),
      );
      const net = here.reduce((sum, row) => sum.plus(row.tax.mul(row.sign)), new Prisma.Decimal(0));
      if (net.isZero()) continue;
      for (const row of here) {
        if (row.tax.isZero()) continue;
        generated = generated.plus(row.tax.mul(row.sign));
        taxableBase = taxableBase.plus(row.base.mul(row.sign));
        lines.push({
          declaration_id: 0,
          line_type: 'vat_generated',
          source_type: 'order',
          source_id: order.id,
          third_party_name: order.customer_alias ?? undefined,
          description: row.description,
          base_amount: this.moneyNumber(row.base.mul(row.sign)),
          tax_amount: this.moneyNumber(row.tax.mul(row.sign)),
          metadata: {
            without_electronic_document: true,
            uncollected_credit: order.payment_form === '2',
          },
        });
      }
    }

    // ReteIVA suffered (practiced on our sales) is a credit against the VAT payable.
    const sufferedReteiva = await this.prisma.withholding_calculations.findMany({
      where: {
        accounting_entity_id: context.declared_entities,
        role: 'suffered',
        withholding_type: 'reteiva',
        OR: this.documentDateWindow(period),
      },
      select: { id: true, withholding_amount: true },
    });
    const reteivaCredit = sufferedReteiva.reduce(
      (sum, row) => sum.plus(this.parseFiniteMoney(row.withholding_amount) ?? 0),
      new Prisma.Decimal(0),
    );

    const roundedGenerated = this.moneyNumber(generated);
    const roundedDeductible = this.moneyNumber(deductible);
    const roundedBase = this.moneyNumber(taxableBase);
    const balance = this.moneyNumber(
      generated.minus(deductible).minus(reteivaCredit),
    );
    return {
      totals: {
        gross_base_amount: roundedBase,
        taxable_base_amount: roundedBase,
        exempt_amount: this.moneyNumber(exemptBase),
        excluded_amount: this.moneyNumber(excludedBase),
        generated_tax_amount: roundedGenerated,
        deductible_tax_amount: roundedDeductible,
        credit_amount: this.moneyNumber(reteivaCredit),
        balance_due: Math.max(balance, 0),
        balance_favor: Math.max(balance * -1, 0),
        total_payable: Math.max(balance, 0),
      },
      lines,
      rules_snapshot: await this.resolveRulesSnapshot(
        context,
        'vat',
        period.period_year,
      ),
      source_snapshot: {
        received_vat_coverage: {
          version: 1,
          state: 'unknown',
          definitive_payable: null,
          counted_received_tax_ids: [],
          in_period_received_document_ids: receivedDocuments.map(
            (document) => document.id,
          ),
          in_period_received_sources: receivedDocuments.map((document) => ({
            id: document.id,
            version: document.version,
            source_hash: document.source_hash,
            document_type: document.document_type,
            validation_status: document.validation_status,
            fiscal_status: document.fiscal_status,
          })),
          undated_received_document_count: undatedReceivedDocumentCount,
          pending_or_unclassified_positive_tax_ids: [
            ...receivedQualificationPendingTaxIds,
          ],
        },
        invoice_count: invoices.length,
        counted_invoice_ids: lines
          .map((line) => line.source_id)
          .filter((id): id is number => typeof id === 'number'),
        skipped_invoice_ids: [
          ...new Set([
            ...nonAccepted.map((invoice) => invoice.id),
            ...skippedInvoiceIds,
          ]),
        ],
        skipped_tax_ids: [...skippedTaxIds],
      },
      validation_summary: {
        warnings: [
          ...nonAccepted.map((invoice) => ({
            code: 'DIAN_NOT_ACCEPTED',
            invoice_id: invoice.id,
            invoice_number: invoice.invoice_number,
            invoice_type: invoice.invoice_type,
            dian_status: invoice.dian_status,
          })),
          ...supportWithVat
            .filter((document) => !document.dian_accepted)
            .map((document) => ({
              code: 'DIAN_NOT_ACCEPTED',
              vendor_support_document_id: document.id,
              invoice_number: document.invoice_number,
              invoice_type: 'support_document',
              dian_status: document.dian_status,
            })),
          ...receivedQualificationWarnings,
          { code: 'SOURCE_COVERAGE_UNKNOWN' },
          ...(undatedReceivedDocumentCount > 0
            ? [
                {
                  code: 'SOURCE_COVERAGE_UNDATED',
                  undated_received_document_count: undatedReceivedDocumentCount,
                },
              ]
            : []),
        ],
        errors: [...validationErrors],
      },
    };
  }

  /** Orders whose sale has no counted tax document (see calculateVat). */
  private buildUndocumentedSaleWhere(
    context: FiscalOperationsContext,
  ): Prisma.ordersWhereInput {
    const scope: Prisma.ordersWhereInput =
      context.fiscal_scope === 'STORE' && context.store_id
        ? { store_id: context.store_id }
        : { stores: { organization_id: context.organization_id } };
    return {
      ...scope,
      invoices: {
        none: {
          status: { notIn: NON_COUNTING_INVOICE_STATUSES as never },
          dian_status: { in: ['accepted', 'not_applicable'] },
        },
      },
    };
  }

  /**
   * Document-date window for withholding rows: the date of the source invoice;
   * rows without invoice (payroll) fall back to their own creation date.
   */
  private documentDateWindow(
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Prisma.withholding_calculationsWhereInput[] {
    const range = buildDateRangeFilter(period.period_start, period.period_end);
    return [
      { invoice: { issue_date: range } },
      { invoice_id: null, created_at: range },
    ];
  }

  private platformSupportDocuments(
    context: FiscalOperationsContext,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ) {
    return loadPlatformSupportDocuments(
      this.prisma,
      this.platformOrg,
      context,
      period,
    );
  }

  private parseFiniteMoney(
    value: Prisma.Decimal | string | number | null | undefined,
  ): Prisma.Decimal | null {
    if (value == null) return null;
    try {
      const parsed = new Prisma.Decimal(value);
      return parsed.isFinite() ? parsed : null;
    } catch {
      return null;
    }
  }

  /** Credit sales written off, with the date of that entry (`null` if unknown). */
  private async creditWriteOffDates(order_ids: number[]): Promise<Map<number, Date | null>> {
    const dates = new Map<number, Date | null>();
    if (!order_ids.length) return dates;
    const receivables = await this.prisma.accounts_receivable.findMany({
      where: {
        source_type: { in: ['credit_sale', 'order'] },
        source_id: { in: order_ids },
        status: 'written_off',
      },
      select: { id: true, source_id: true, organization_id: true },
    });
    for (const row of receivables) {
      if (row.source_id == null) continue;
      const entry = await this.prisma.accounting_entries.findFirst({
        where: {
          organization_id: row.organization_id,
          source_type: 'ar_write_off',
          source_id: row.id,
          status: 'posted',
        },
        select: { created_at: true },
      });
      dates.set(row.source_id, entry?.created_at ?? null);
    }
    return dates;
  }

  /** IVA of a sale without electronic document: its lines and its shipping. */
  private saleVat(order: {
    shipping_tax_type: string | null;
    shipping_tax_rate: Prisma.Decimal | null;
    shipping_tax_amount: Prisma.Decimal | null;
    order_items: Array<Pick<SaleLineTaxes, 'order_item_taxes'>>;
  }): { tax: Prisma.Decimal; base: Prisma.Decimal } {
    return this.vatOf([
      ...order.order_items.flatMap((item) => item.order_item_taxes),
      {
        tax_type: order.shipping_tax_type,
        tax_rate: order.shipping_tax_rate,
        tax_amount: order.shipping_tax_amount,
      },
    ]);
  }

  /** IVA inside some tax rows, with its base. */
  private vatOf(
    rows: ReadonlyArray<{
      tax_type: string | null;
      tax_rate: Prisma.Decimal | number | null;
      tax_amount: Prisma.Decimal | number | null;
    }>,
  ): { tax: Prisma.Decimal; base: Prisma.Decimal } {
    let tax = new Prisma.Decimal(0);
    let base = new Prisma.Decimal(0);
    for (const row of rows) {
      // Untyped rows mean IVA (vendix-tax-typing).
      if (row.tax_type != null && row.tax_type !== 'iva') continue;
      const amount = this.parseFiniteMoney(row.tax_amount);
      const rate = this.parseFiniteMoney(row.tax_rate);
      if (!amount) continue;
      tax = tax.plus(amount);
      if (rate?.gt(0)) base = base.plus(amount.div(rate));
    }
    return { tax, base: base.toDecimalPlaces(2) };
  }

  /**
   * IVA that a refund takes back. `refunds.tax_refund` adds up every tax of the
   * sale (IVA, INC, ICA): each returned line counts by the share of IVA in its
   * own taxes, and a refund without lines by the share in the whole sale. The
   * IVA of the shipping is not in `tax_refund`: it goes inside `shipping_refund`.
   */
  private refundVat(
    refund: RefundTaxes & { orders: SaleShipping & { order_items?: SaleLineTaxes[] } },
  ): { tax: Prisma.Decimal; base: Prisma.Decimal } {
    const products = this.refundProductsVat(refund);
    const shipping = this.shippingVat(
      refund.orders,
      (refund.orders.refunds ?? []).filter((row) => row.id < refund.id),
      toCents(refund.shipping_refund),
    );
    return {
      tax: products.tax.plus(shipping.tax),
      base: products.base.plus(shipping.base),
    };
  }

  /**
   * IVA inside `cents` of the shipping of a sale, prorated as the refund and its
   * accounting entry do: the last part takes what the `prior` ones left.
   */
  private shippingVat(
    order: SaleShipping,
    prior: Array<{ shipping_refund: Prisma.Decimal | null }>,
    cents: number,
  ): { tax: Prisma.Decimal; base: Prisma.Decimal } {
    // Untyped rows mean IVA, as in `saleVat`.
    const isVat = order.shipping_tax_type == null || order.shipping_tax_type === 'iva';
    const tax = new Prisma.Decimal(
      isVat
        ? prorateShippingTaxRefundCents(
            toCents(order.shipping_cost),
            toCents(order.shipping_tax_amount),
            prior.map((row) => toCents(row.shipping_refund)),
            cents,
          )
        : 0,
    ).div(100);
    const rate = this.parseFiniteMoney(order.shipping_tax_rate);
    return {
      tax,
      base: rate?.gt(0) ? tax.div(rate).toDecimalPlaces(2) : new Prisma.Decimal(0),
    };
  }

  private refundProductsVat(
    refund: RefundTaxes & { orders: { order_items?: SaleLineTaxes[] } },
  ): { tax: Prisma.Decimal; base: Prisma.Decimal } {
    const zero = new Prisma.Decimal(0);
    const tax = this.parseFiniteMoney(refund.tax_refund) ?? zero;
    // Money never booked as a sale (QUI-1397) is in the subtotal and is not a VAT base.
    const unbooked = Number(
      (refund.gateway_response as Prisma.JsonObject | null)?.[UNBOOKED_REFUND_KEY] ?? 0,
    );
    const base = Prisma.Decimal.max(
      (this.parseFiniteMoney(refund.subtotal_refund) ?? zero).minus(unbooked),
      zero,
    );
    const lineTaxes = (line: SaleLineTaxes | null | undefined) => {
      const totals = { all: zero, vat: zero, vatBase: zero };
      for (const row of line?.order_item_taxes ?? []) {
        const amount = this.parseFiniteMoney(row.tax_amount) ?? zero;
        totals.all = totals.all.plus(amount);
        // Untyped rows mean IVA (vendix-tax-typing).
        if (row.tax_type != null && row.tax_type !== 'iva') continue;
        const rate = this.parseFiniteMoney(row.tax_rate);
        totals.vat = totals.vat.plus(amount);
        if (rate?.gt(0)) totals.vatBase = totals.vatBase.plus(amount.div(rate));
      }
      return totals;
    };
    const lines = refund.orders.order_items ?? [];
    const live = lines.filter((line) => line.cancelled_at == null);
    const returned = (refund.refund_items ?? [])
      .map((item) => ({
        weight: this.parseFiniteMoney(item.tax_amount) ?? zero,
        taxes: lineTaxes(item.order_items),
      }))
      .filter((item) => item.weight.gt(0) && item.taxes.all.gt(0));
    const parts = returned.length
      ? returned
      : (live.length ? live : lines)
          .map((line) => lineTaxes(line))
          .filter((taxes) => taxes.all.gt(0))
          .map((taxes) => ({ weight: taxes.all, taxes }));

    let all = zero;
    let vat = zero;
    let vatBase = zero;
    for (const { weight, taxes } of parts) {
      const factor = weight.div(taxes.all);
      all = all.plus(weight);
      vat = vat.plus(taxes.vat.mul(factor));
      vatBase = vatBase.plus(taxes.vatBase.mul(factor));
    }
    // Only IVA, or no detail of the taxes: the refund as it was recorded.
    if (all.isZero() || vat.eq(all)) return { tax, base };
    const scale = tax.div(all);
    return {
      tax: vat.mul(scale).toDecimalPlaces(2),
      base: vatBase.mul(scale).toDecimalPlaces(2),
    };
  }

  private moneyNumber(value: Prisma.Decimal): number {
    return Number(
      value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_EVEN).toString(),
    );
  }

  /**
   * Impuesto Nacional al Consumo (INC) declaration. INC is a sales-side
   * consumption tax (not deductible like IVA), so it only accrues on sale
   * documents. Reads the typed `inc` rows from invoice_taxes using each row's
   * own taxable_amount as the base (more precise than the invoice subtotal,
   * since INC usually applies to a subset of lines).
   */
  private async calculateInc(
    context: DeclarationContext,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Promise<DeclarationCalculation> {
    const invoices = await this.prisma.invoices.findMany({
      where: {
        accounting_entity_id: context.declared_entities,
        invoice_type: {
          in: [
            'sales_invoice',
            'debit_note',
            'credit_note',
            'export_invoice',
            // INC also falls on electronic POS sales and their adjustment notes.
            'pos_equivalent_document',
            'equivalent_adjustment_note',
          ],
        },
        issue_date: buildDateRangeFilter(
          period.period_start,
          period.period_end,
        ),
        status: { notIn: ['cancelled', 'voided'] },
      },
      include: { invoice_taxes: true, supplier: true },
      orderBy: { issue_date: 'asc' },
    });

    const requiresDianAcceptance = (invoiceType: string) =>
      ['sales_invoice', 'debit_note', 'credit_note'].includes(invoiceType);
    const isAcceptedForTax = (invoice: (typeof invoices)[number]) => {
      // POS equivalents follow the same strict gate as the VAT draft.
      if (
        invoice.invoice_type === 'pos_equivalent_document' ||
        invoice.invoice_type === 'equivalent_adjustment_note'
      ) {
        return (
          invoice.status === 'accepted' && invoice.dian_status === 'accepted'
        );
      }
      return (
        !requiresDianAcceptance(invoice.invoice_type) ||
        invoice.dian_status === 'accepted' ||
        invoice.dian_status === 'not_applicable'
      );
    };
    const nonAccepted = invoices.filter(
      (invoice) => !isAcceptedForTax(invoice),
    );

    let generated = 0;
    let taxableBase = 0;
    const lines: Prisma.tax_declaration_linesCreateManyInput[] = [];

    for (const invoice of invoices) {
      if (!isAcceptedForTax(invoice)) continue;
      // Returns and credit notes reduce the INC; equivalent adjustment notes of
      // an INC sale are credits (93/94 direction is not derivable here, so the
      // note is treated as the return it almost always is).
      const sign =
        invoice.invoice_type === 'credit_note' ||
        invoice.invoice_type === 'support_adjustment_note' ||
        invoice.invoice_type === 'equivalent_adjustment_note'
          ? -1
          : 1;

      const incRows = invoice.invoice_taxes.filter(
        (tax) => (tax as any).tax_type === 'inc',
      );
      if (incRows.length === 0) continue;

      const incTax =
        incRows.reduce((sum, tax) => sum + Number(tax.tax_amount || 0), 0) *
        sign;
      const incBase =
        incRows.reduce((sum, tax) => sum + Number(tax.taxable_amount || 0), 0) *
        sign;

      generated += incTax;
      taxableBase += incBase;

      lines.push({
        declaration_id: 0,
        line_type: 'inc_generated',
        source_type: 'invoice',
        source_id: invoice.id,
        third_party_id: invoice.customer_id ?? undefined,
        third_party_name: invoice.customer_name ?? undefined,
        third_party_tax_id: invoice.customer_tax_id ?? undefined,
        description: `${invoice.invoice_type} ${invoice.invoice_number}`,
        base_amount: incBase,
        tax_amount: incTax,
        metadata: {
          dian_status: invoice.dian_status,
          issue_date: invoice.issue_date,
        },
      });
    }

    return {
      totals: {
        gross_base_amount: taxableBase,
        taxable_base_amount: taxableBase,
        generated_tax_amount: generated,
        balance_due: Math.max(generated, 0),
        balance_favor: Math.max(generated * -1, 0),
        total_payable: Math.max(generated, 0),
      },
      lines,
      rules_snapshot: await this.resolveRulesSnapshot(
        context,
        'inc',
        period.period_year,
      ),
      source_snapshot: {
        invoice_count: invoices.length,
        counted_invoice_ids: lines
          .map((line) => line.source_id)
          .filter((id): id is number => typeof id === 'number'),
        skipped_invoice_ids: nonAccepted.map((invoice) => invoice.id),
      },
      validation_summary: {
        warnings: nonAccepted.map((invoice) => ({
          code: 'DIAN_NOT_ACCEPTED',
          invoice_id: invoice.id,
          invoice_number: invoice.invoice_number,
          invoice_type: invoice.invoice_type,
          dian_status: invoice.dian_status,
        })),
      },
    };
  }

  private async calculateWithholding(
    context: DeclarationContext,
    type: tax_declaration_type_enum,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Promise<DeclarationCalculation> {
    // La declaración de retención en la fuente (DIAN form 350) reporta SOLO lo
    // que YO PRACTIQUÉ (role='practiced'). Las retenciones que me practicaron
    // (role='suffered') son un crédito a mi favor — NO son obligación de pago
    // mía y por tanto NO deben entrar al balance_due/total_payable de esta
    // declaración. Se filtran de raíz aquí.
    const calculations = await this.prisma.withholding_calculations.findMany({
      where: {
        accounting_entity_id: context.declared_entities,
        role: 'practiced',
        // The retention belongs to the period of its source document date;
        // rows without invoice (payroll) use their own creation date.
        OR: this.documentDateWindow(period),
      },
      include: { concept: true, supplier: true, invoice: true },
      orderBy: { created_at: 'asc' },
    });

    // Mapeo declaración -> tipo de retención. `withholding` (retefuente,
    // form 350) corresponde al withholding_type 'retefuente'.
    const targetWithholdingType: withholding_type_enum =
      type === 'reteiva'
        ? 'reteiva'
        : type === 'reteica'
          ? 'reteica'
          : 'retefuente';

    const filtered = calculations.filter((calculation) => {
      // Fuente confiable: el withholding_type tipado en la fila. Si está
      // ausente (filas legacy), se cae a la heurística histórica por nombre
      // de concepto para no perder retenciones ya registradas.
      if (calculation.withholding_type) {
        return calculation.withholding_type === targetWithholdingType;
      }
      const conceptName =
        `${calculation.concept.code} ${calculation.concept.name}`.toLowerCase();
      if (type === 'reteiva') return conceptName.includes('iva');
      if (type === 'reteica') return conceptName.includes('ica');
      return !conceptName.includes('iva') && !conceptName.includes('ica');
    });

    // QUI-1377: lo retenido en los documentos soporte de la plataforma. Se debe
    // aunque la DIAN no haya aceptado el documento: ya se le retuvo al proveedor.
    const platformSupport = (
      await this.platformSupportDocuments(context, period)
    ).flatMap((document) =>
      document.withholdings
        .filter(
          (line) =>
            line.role === 'practiced' &&
            line.withholding_type === targetWithholdingType,
        )
        .map((line) => ({ document, line })),
    );

    const supportLines = platformSupport.map(
      ({ document, line }): Prisma.tax_declaration_linesCreateManyInput => ({
        declaration_id: 0,
        line_type: 'withholding_practiced',
        source_type: document.source_type,
        source_id: document.id,
        third_party_name: document.vendor_name,
        third_party_tax_id: document.vendor_nit,
        concept_code: line.concept_code,
        description: `${line.concept_code} - ${line.name ?? 'Retención'} · ${document.label} ${document.invoice_number}`,
        base_amount: line.base,
        withholding_amount: line.amount,
        metadata: {
          counterparty_type: 'supplier',
          withholding_rate: line.rate,
          issue_date: document.issue_date.toISOString().slice(0, 10),
        },
      }),
    );

    const withholding = this.moneyNumber(
      [
        ...filtered.map((item) => item.withholding_amount),
        ...platformSupport.map(({ line }) => line.amount),
      ].reduce<Prisma.Decimal>(
        (sum, amount) => sum.plus(amount || 0),
        new Prisma.Decimal(0),
      ),
    );
    const base = this.moneyNumber(
      [
        ...filtered.map((item) => item.base_amount),
        ...platformSupport.map(({ line }) => line.base),
      ].reduce<Prisma.Decimal>(
        (sum, amount) => sum.plus(amount || 0),
        new Prisma.Decimal(0),
      ),
    );
    // Una nota de ajuste puede restar más de lo que se retuvo en su mes.
    const favor = Math.max(withholding * -1, 0);

    return {
      totals: {
        gross_base_amount: base,
        taxable_base_amount: base,
        withholding_amount: withholding,
        balance_due: Math.max(withholding, 0),
        balance_favor: favor,
        total_payable: Math.max(withholding, 0),
      },
      lines: filtered.map<Prisma.tax_declaration_linesCreateManyInput>((item) => {
        // Retención laboral (nómina): invoice_id=null y counterparty_type=
        // 'employee'. Debe ser distinguible de las retenciones de compras en
        // la declaración (descripción y metadata propias).
        const isLabor = item.counterparty_type === 'employee';
        return {
          declaration_id: 0,
          line_type: 'withholding_practiced',
          source_type: 'withholding_calculation',
          source_id: item.id,
          third_party_id: item.supplier_id ?? undefined,
          third_party_name: item.supplier?.name,
          third_party_tax_id: item.supplier?.tax_id,
          concept_code: item.concept.code,
          description: isLabor
            ? `Retefuente laboral - ${item.concept.name}`
            : `${item.concept.code} - ${item.concept.name}`,
          base_amount: Number(item.base_amount || 0),
          withholding_amount: Number(item.withholding_amount || 0),
          metadata: {
            invoice_id: item.invoice_id,
            counterparty_type: item.counterparty_type,
            withholding_rate: item.withholding_rate,
            uvt_value_used: item.uvt_value_used,
          },
        };
      }).concat(supportLines),
      rules_snapshot: await this.resolveRulesSnapshot(
        context,
        type,
        period.period_year,
      ),
      source_snapshot: {
        withholding_calculation_count: filtered.length,
        withholding_calculation_ids: filtered.map((item) => item.id),
        vendor_support_document_ids: [
          ...new Set(
            platformSupport
              .filter(
                ({ document }) =>
                  document.source_type === 'vendor_support_document',
              )
              .map(({ document }) => document.id),
          ),
        ],
      },
      validation_summary: {
        warnings: [
          ...(favor > 0
            ? [
                {
                  code: 'WITHHOLDING_BALANCE_IN_FAVOR',
                  amount: favor,
                  message: `Las notas de ajuste restan más de lo retenido en este período: quedan $${favor.toLocaleString('es-CO')} a favor. Vendix no los pasa al período siguiente: revisa con tu contador cómo descontarlos.`,
                },
              ]
            : []),
          ...filtered
            // Las filas laborales (nómina) no tienen proveedor por diseño:
            // no deben generar la advertencia SUPPLIER_WITHOUT_TAX_ID.
            .filter(
              (item) =>
                item.counterparty_type !== 'employee' && !item.supplier?.tax_id,
            )
            .map((item) => ({
              code: 'SUPPLIER_WITHOUT_TAX_ID',
              supplier_id: item.supplier_id,
              supplier_name: item.supplier?.name ?? null,
            })),
        ],
      },
    };
  }

  private async calculateIca(
    context: DeclarationContext,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Promise<DeclarationCalculation> {
    // El ICA se declara en el municipio donde se ejerce la actividad → código
    // DANE del MUNICIPIO de la TIENDA (no de la dirección del cliente).
    //
    // Multi-municipio: cuando la org tiene tiendas en varios municipios
    // (fiscal_scope=STORE ⇒ varios accounting_entity uno por tienda; o
    // fiscal_scope=ORGANIZATION + operating_scope=ORGANIZATION ⇒ varios stores
    // consolidados), cada municipio genera SU PROPIO renglón de declaración.
    //
    // CIIU con la regla única `resolveCiiu` (r1 H6), la misma de las tarifas
    // ICA: la tienda (fiscal_data `ciiu` > `ciiu_code` > columna > legado
    // `ica.ciiu_code`) y, si no tiene ninguno, la organización. La búsqueda en ica_municipal_rates primero intenta match
    // (municipality+CIIU); si no hay, fallback a (municipality+NULL = tarifa
    // genérica municipal); si tampoco, NO se inventa tarifa — warning
    // `ICA_RATE_NOT_CONFIGURED` y sin renglón para ese municipio.
    //
    // Normalización: el seed usa códigos DANE de 5 chars (Divipola), pero la
    // columna stores.municipality_code admite hasta 10. Para tolerar captura
    // de 5/8/10 chars (la api-colombia usa IDs numéricos no-DANE, y los
    // formularios a veces incluyen dígitos extra), el match contra la tabla
    // de tarifas intenta el código tal cual; si no hay match, intenta con
    // los primeros 5 chars (Divipola). Documentado en el plan: usar
    // `LEFT(?, 5)` para no replanificar.
    const invoices = await this.prisma.invoices.findMany({
      where: {
        accounting_entity_id: context.declared_entities,
        invoice_type: {
          in: [
            'sales_invoice',
            'debit_note',
            'credit_note',
            'pos_equivalent_document',
            'equivalent_adjustment_note',
          ],
        },
        issue_date: buildDateRangeFilter(
          period.period_start,
          period.period_end,
        ),
        // Drafts have no tax effect yet.
        status: { notIn: ['draft', 'cancelled', 'voided', 'rejected'] },
      },
      orderBy: { issue_date: 'asc' },
    });

    const organization = await this.prisma.organizations.findUnique({
      where: { id: context.organization_id },
      select: {
        ciiu_code: true,
        organization_settings: { select: { settings: true } },
      },
    });
    const orgCiiu = resolveCiiu({
      fiscal_data: (organization?.organization_settings?.settings as any)
        ?.fiscal_data,
      ciiu_code: organization?.ciiu_code,
      ica_ciiu_code: (organization?.organization_settings?.settings as any)
        ?.ica?.ciiu_code,
    });

    // Resolución de tiendas a iterar:
    // - STORE scope → solo la tienda dueña del accounting_entity.
    // - ORGANIZATION scope → todas las tiendas activas de la org (multi-municipio).
    let storesToIterate: Array<{
      id: number;
      municipality_code: string | null;
      ciiu_code: string | null;
      store_settings?: { settings: Prisma.JsonValue } | null;
    }> = [];
    if (context.fiscal_scope === 'STORE' && context.store_id) {
      const store = await this.prisma.stores.findUnique({
        where: { id: context.store_id },
        select: {
          id: true,
          municipality_code: true,
          ciiu_code: true,
          store_settings: { select: { settings: true } },
        },
      });
      storesToIterate = store ? [store] : [];
    } else {
      storesToIterate = await this.prisma.stores.findMany({
        where: { organization_id: context.organization_id, is_active: true },
        select: {
          id: true,
          municipality_code: true,
          ciiu_code: true,
          store_settings: { select: { settings: true } },
        },
      });
    }

    // Agrupar facturas por tienda: `invoices.store_id` es NOT NULL (columna
    // Int obligatoria en schema.prisma, siempre poblada por invoicing.service
    // y credit-notes.service antes de escribir), así que cada factura se
    // atribuye SIEMPRE a la tienda que la emitió — sin excepción, tanto en
    // STORE scope (una sola tienda) como en ORGANIZATION scope multi-tienda
    // consolidada. Esto evita contar la misma factura más de una vez cuando
    // la org tiene facturas de 2+ tiendas/municipios.
    //
    // Mapa de líneas por tienda para asignar correctamente en STORE scope y
    // en ORGANIZATION scope multi-tienda.
    type StoreBucket = {
      storeId: number | null;
      municipalityCode: string | null;
      municipalityNormalized: string | null;
      ciiuCode: string | null;
      ratePerMil: number;
      rateMunicipalityName: string | null;
      rateCiiuDescription: string | null;
      rateMatchKind: 'municipality_ciiu' | 'municipality_only' | 'none';
      base: number;
      tax: number;
      invoiceCount: number;
      lines: Prisma.tax_declaration_linesCreateManyInput[];
    };
    const bucketsByStoreId = new Map<number, StoreBucket>();
    const unconfiguredWarnings: Array<{
      code: string;
      store_id?: number | null;
      municipality_code?: string | null;
    }> = [];

    for (const store of storesToIterate) {
      const storeSettings = store.store_settings?.settings as
        | Record<string, any>
        | null
        | undefined;
      const storeCiiu =
        resolveCiiu({
          fiscal_data: storeSettings?.fiscal_data,
          ciiu_code: store.ciiu_code,
          ica_ciiu_code: storeSettings?.ica?.ciiu_code,
        }) ?? orgCiiu;
      const municipalityCode = store.municipality_code
        ? String(store.municipality_code).trim()
        : null;
      const municipalityNormalized =
        municipalityCode && municipalityCode.length >= 5
          ? municipalityCode.slice(0, 5)
          : municipalityCode;

      let rate: {
        rate_per_mil: any;
        municipality_code: string;
        municipality_name: string;
        ciiu_code: string | null;
        ciiu_description: string | null;
      } | null = null;
      let matchKind: StoreBucket['rateMatchKind'] = 'none';

      if (municipalityCode) {
        // 1) Match exacto por (municipality_code, ciiu_code).
        if (storeCiiu) {
          rate = await this.prisma.ica_municipal_rates.findFirst({
            where: {
              municipality_code: municipalityCode,
              ciiu_code: storeCiiu,
              is_active: true,
            },
            orderBy: { effective_date: 'desc' },
            select: {
              rate_per_mil: true,
              municipality_code: true,
              municipality_name: true,
              ciiu_code: true,
              ciiu_description: true,
            },
          });
          if (rate) matchKind = 'municipality_ciiu';
        }

        // 2) Fallback: tarifa genérica municipal (ciiu_code IS NULL).
        if (!rate) {
          rate = await this.prisma.ica_municipal_rates.findFirst({
            where: {
              municipality_code: municipalityCode,
              ciiu_code: null,
              is_active: true,
            },
            orderBy: { effective_date: 'desc' },
            select: {
              rate_per_mil: true,
              municipality_code: true,
              municipality_name: true,
              ciiu_code: true,
              ciiu_description: true,
            },
          });
          if (rate) matchKind = 'municipality_only';
        }

        // 3) Último intento: si municipality_code tiene >5 chars y no matchea,
        // intentar con los primeros 5 (Divipola). Esto cubre casos donde la
        // captura devuelve 8/10 chars pero la tabla tarifaria usa 5.
        if (
          !rate &&
          municipalityNormalized &&
          municipalityNormalized !== municipalityCode
        ) {
          if (storeCiiu) {
            rate = await this.prisma.ica_municipal_rates.findFirst({
              where: {
                municipality_code: municipalityNormalized,
                ciiu_code: storeCiiu,
                is_active: true,
              },
              orderBy: { effective_date: 'desc' },
              select: {
                rate_per_mil: true,
                municipality_code: true,
                municipality_name: true,
                ciiu_code: true,
                ciiu_description: true,
              },
            });
            if (rate) matchKind = 'municipality_ciiu';
          }
          if (!rate) {
            rate = await this.prisma.ica_municipal_rates.findFirst({
              where: {
                municipality_code: municipalityNormalized,
                ciiu_code: null,
                is_active: true,
              },
              orderBy: { effective_date: 'desc' },
              select: {
                rate_per_mil: true,
                municipality_code: true,
                municipality_name: true,
                ciiu_code: true,
                ciiu_description: true,
              },
            });
            if (rate) matchKind = 'municipality_only';
          }
        }
      }

      if (!rate || !municipalityCode) {
        // Store sin municipio configurado, o sin tarifa en la tabla → warning.
        // NUNCA inventar tarifa: emitir warning y no agregar renglón.
        if (!municipalityCode) {
          unconfiguredWarnings.push({
            code: 'ICA_RATE_NOT_CONFIGURED',
            store_id: store.id,
            municipality_code: null,
          });
        } else {
          unconfiguredWarnings.push({
            code: 'ICA_RATE_NOT_CONFIGURED',
            store_id: store.id,
            municipality_code: municipalityCode,
          });
        }
        continue;
      }

      const ratePerMil = Number(rate.rate_per_mil || 0);

      // Filtrar facturas atribuibles a esta tienda: `store_id` es NOT NULL en
      // `invoices`, así que cada factura pertenece a exactamente una tienda.
      // Nunca reasignar el pool completo aquí — eso duplicaría la base/tax
      // por cada tienda del loop cuando la org tiene 2+ tiendas.
      const storeInvoices = invoices.filter(
        (invoice) => (invoice as any).store_id === store.id,
      );

      const base = storeInvoices.reduce((sum, invoice) => {
        const sign =
        invoice.invoice_type === 'credit_note' ||
        invoice.invoice_type === 'equivalent_adjustment_note'
          ? -1
          : 1;
        return sum + Number(invoice.subtotal_amount || 0) * sign;
      }, 0);

      const tax = (base * ratePerMil) / 1000;

      const bucket: StoreBucket = {
        storeId: store.id,
        municipalityCode,
        municipalityNormalized,
        ciiuCode: storeCiiu,
        ratePerMil,
        rateMunicipalityName: rate.municipality_name,
        rateCiiuDescription: rate.ciiu_description,
        rateMatchKind: matchKind,
        base,
        tax,
        invoiceCount: storeInvoices.length,
        lines: storeInvoices.map((invoice) => {
          const sign =
        invoice.invoice_type === 'credit_note' ||
        invoice.invoice_type === 'equivalent_adjustment_note'
          ? -1
          : 1;
          const invoiceBase = Number(invoice.subtotal_amount || 0) * sign;
          return {
            declaration_id: 0,
            line_type: 'ica_base',
            source_type: 'invoice',
            source_id: invoice.id,
            description: `${invoice.invoice_type} ${invoice.invoice_number}`,
            base_amount: invoiceBase,
            tax_amount: (invoiceBase * ratePerMil) / 1000,
            metadata: {
              store_id: store.id,
              municipality_code: municipalityCode,
              municipality_name: rate.municipality_name,
              ciiu_code: storeCiiu,
              ciiu_description: rate.ciiu_description,
              rate_per_mil: ratePerMil,
              rate_match_kind: matchKind,
            },
          };
        }),
      };
      bucketsByStoreId.set(store.id, bucket);
    }

    // Consolidar líneas + totales a partir de los buckets.
    const allLines: Prisma.tax_declaration_linesCreateManyInput[] = [];
    let totalBase = 0;
    let totalTax = 0;
    for (const bucket of bucketsByStoreId.values()) {
      allLines.push(...bucket.lines);
      totalBase += bucket.base;
      totalTax += bucket.tax;
    }

    // ReteICA suffered (withheld by our customers) is a credit against the ICA.
    const sufferedReteica = await this.prisma.withholding_calculations.findMany({
      where: {
        accounting_entity_id: context.declared_entities,
        role: 'suffered',
        withholding_type: 'reteica',
        OR: this.documentDateWindow(period),
      },
      select: { id: true, withholding_amount: true },
    });
    const reteicaCredit = sufferedReteica.reduce(
      (sum, row) => sum + Number(row.withholding_amount || 0),
      0,
    );
    const icaBalance = totalTax - reteicaCredit;

    return {
      totals: {
        gross_base_amount: totalBase,
        taxable_base_amount: totalBase,
        generated_tax_amount: totalTax,
        credit_amount: reteicaCredit,
        balance_due: Math.max(icaBalance, 0),
        balance_favor: Math.max(icaBalance * -1, 0),
        total_payable: Math.max(icaBalance, 0),
      },
      lines: allLines,
      rules_snapshot: await this.resolveRulesSnapshot(
        context,
        'ica',
        period.period_year,
      ),
      source_snapshot: {
        invoice_count: invoices.length,
        stores_with_rate: Array.from(bucketsByStoreId.values()).map(
          (bucket) => ({
            store_id: bucket.storeId,
            municipality_code: bucket.municipalityCode,
            ciiu_code: bucket.ciiuCode,
            rate_per_mil: bucket.ratePerMil,
            rate_match_kind: bucket.rateMatchKind,
            base: bucket.base,
            tax: bucket.tax,
            invoice_count: bucket.invoiceCount,
          }),
        ),
        stores_without_rate: unconfiguredWarnings.map((warning) => ({
          store_id: warning.store_id,
          municipality_code: warning.municipality_code,
        })),
      },
      validation_summary: {
        warnings: unconfiguredWarnings,
      },
    };
  }

  /**
   * Exógena: una sola fuente de cálculo. Delega en ExogenousGeneratorService
   * (los 8 formatos que expone el generator) y materializa sus agregados como
   * tax_declaration_lines trazables por formato:
   *   - 1001: pagos y retenciones practicadas a terceros.
   *   - 1003: retenciones que le practicaron al tenant (sufridas).
   *   - 1005: IVA descontable (impuesto a las ventas por pagar).
   *   - 1006: IVA generado / retenciones en la fuente por IVA.
   *   - 1007: ingresos recibidos (terceros).
   *   - 1008: saldo de cuentas por cobrar (deudores) al cierre.
   *   - 1009: saldo de cuentas por pagar (acreedores) al cierre.
   *   - 2276: rentas de trabajo y de pensiones (nómina).
   *
   * La información exógena es ANUAL: el generator solo recibe el año, así que
   * el draft usa siempre period_year de la obligación (con period_month null
   * el rango ya cubre el año completo).
   */
  private async calculateExogenous(
    context: FiscalOperationsContext,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Promise<DeclarationCalculation> {
    const formats: Array<{
      code: string;
      generate: () => Promise<ExogenousLineData[]>;
    }> = [
      {
        code: '1001',
        generate: () =>
          this.exogenousGenerator.generateFormat1001(
            context.organization_id,
            context.store_id,
            period.period_year,
          ),
      },
      {
        code: '1003',
        generate: () =>
          this.exogenousGenerator.generateFormat1003(
            context.organization_id,
            context.store_id,
            period.period_year,
          ),
      },
      {
        code: '1005',
        generate: () =>
          this.exogenousGenerator.generateFormat1005(
            context.organization_id,
            context.store_id,
            period.period_year,
          ),
      },
      {
        code: '1006',
        generate: () =>
          this.exogenousGenerator.generateFormat1006(
            context.organization_id,
            context.store_id,
            period.period_year,
          ),
      },
      {
        code: '1007',
        generate: () =>
          this.exogenousGenerator.generateFormat1007(
            context.organization_id,
            context.store_id,
            period.period_year,
          ),
      },
      {
        code: '1008',
        generate: () =>
          this.exogenousGenerator.generateFormat1008(
            context.organization_id,
            context.store_id,
            period.period_year,
          ),
      },
      {
        code: '1009',
        generate: () =>
          this.exogenousGenerator.generateFormat1009(
            context.organization_id,
            context.store_id,
            period.period_year,
          ),
      },
      {
        code: '2276',
        generate: () =>
          this.exogenousGenerator.generateFormat2276(
            context.organization_id,
            context.store_id,
            period.period_year,
          ),
      },
    ];

    const lines: Prisma.tax_declaration_linesCreateManyInput[] = [];
    const lineCountByFormat: Record<string, number> = {};
    // FQ5 (RQ5.6): 1005, 1006, 1008 y 1009 del generador actual tienen errores
    // conocidos; no se generan aquí tampoco. Quedan como aviso en el borrador.
    const blockedFormats = formats
      .map((format) => format.code)
      .filter(isBlockedLegacyFormat);

    for (const format of formats) {
      if (isBlockedLegacyFormat(format.code)) continue;
      const generated = await format.generate();
      lineCountByFormat[format.code] = generated.length;

      for (const line of generated) {
        lines.push({
          declaration_id: 0,
          line_type: 'exogenous_third_party',
          source_type: 'exogenous_generator',
          third_party_name: line.third_party_name,
          third_party_tax_id:
            line.third_party_nit === 'SIN_NIT'
              ? undefined
              : line.third_party_nit,
          concept_code: line.concept_code,
          description: `Formato ${format.code} - ${line.concept_code}`,
          base_amount: Number(line.payment_amount || 0),
          tax_amount: Number(line.tax_amount || 0),
          withholding_amount: Number(line.withholding_amount || 0),
          metadata: {
            format_code: format.code,
            ...(line.role ? { role: line.role } : {}),
            ...(line.third_party_dv
              ? { third_party_dv: line.third_party_dv }
              : {}),
            ...(line.line_data ? { line_data: line.line_data } : {}),
          },
        });
      }
    }

    const total = lines.reduce(
      (sum, line) => sum + Number(line.base_amount || 0),
      0,
    );
    const totalWithholding = lines.reduce(
      (sum, line) => sum + Number(line.withholding_amount || 0),
      0,
    );

    return {
      // La exógena es informativa: no genera saldo a pagar.
      totals: {
        gross_base_amount: total,
        taxable_base_amount: total,
        withholding_amount: totalWithholding,
      },
      lines,
      rules_snapshot: await this.resolveRulesSnapshot(
        context,
        'exogenous',
        period.period_year,
      ),
      source_snapshot: {
        generator: 'ExogenousGeneratorService',
        fiscal_year: period.period_year,
        formats: formats
          .map((format) => format.code)
          .filter((code) => !isBlockedLegacyFormat(code)),
        blocked_formats: blockedFormats,
        draft_notice: EXOGENOUS_DRAFT_NOTICE,
        line_count_by_format: lineCountByFormat,
      },
      validation_summary: {
        warnings: [
          ...blockedFormats.map((format_code) => ({
            code: 'EXOGENOUS_FORMAT_UNAVAILABLE',
            format_code,
            message: BLOCKED_FORMAT_NOTICE,
          })),
          ...lines
            .filter((line) => !line.third_party_tax_id)
            .map((line) => ({
              code: 'THIRD_PARTY_WITHOUT_TAX_ID',
              concept_code: line.concept_code,
              format_code: (line.metadata as any)?.format_code,
            })),
        ],
      },
    };
  }

  private async calculateIncomePreclose(
    context: FiscalOperationsContext,
    period: ReturnType<typeof resolveFiscalPeriodRange>,
  ): Promise<DeclarationCalculation> {
    const lines = await this.prisma.accounting_entry_lines.findMany({
      where: {
        entry: {
          accounting_entity_id: context.accounting_entity_id,
          entry_date: buildDateRangeFilter(
            period.period_start,
            period.period_end,
          ),
          status: 'posted',
        },
      },
      include: { account: true, entry: true },
    });
    let revenue = 0;
    let costsAndExpenses = 0;
    const declarationLines: Prisma.tax_declaration_linesCreateManyInput[] = [];

    for (const line of lines) {
      const amount =
        Number(line.credit_amount || 0) - Number(line.debit_amount || 0);
      if (line.account.account_type === 'revenue') revenue += amount;
      if (line.account.account_type === 'expense') {
        costsAndExpenses +=
          Number(line.debit_amount || 0) - Number(line.credit_amount || 0);
      }
      if (
        line.account.account_type === 'revenue' ||
        line.account.account_type === 'expense'
      ) {
        declarationLines.push({
          declaration_id: 0,
          line_type:
            line.account.account_type === 'revenue'
              ? 'income_revenue'
              : 'income_expense',
          source_type: 'accounting_entry_line',
          source_id: line.id,
          account_id: line.account_id,
          description: line.description || line.account.name,
          base_amount: Math.abs(amount),
          debit_amount: Number(line.debit_amount || 0),
          credit_amount: Number(line.credit_amount || 0),
          metadata: {
            entry_id: line.entry_id,
            account_code: line.account.code,
          },
        });
      }
    }

    // Tarifa de renta desde reglas efectivas (entidad → org → global →
    // default Vendix 35%, Art. 240 ET).
    const rulesSnapshot = await this.fiscalRules.resolveEffectiveRules(
      {
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
      },
      'income_tax',
      period.period_year,
    );
    const rawRate = rulesSnapshot['general_rate_percent'];
    const ratePercent =
      typeof rawRate === 'number' && Number.isFinite(rawRate) ? rawRate : 35;
    const legalBasis = rulesSnapshot['legal_basis'];

    // Retenciones que ME practicaron (role='suffered') = crédito a favor en
    // renta. Se filtran por el campo semántico `year` (año fiscal de la
    // retención), NO por created_at: una retención del año fiscal puede
    // registrarse en fechas posteriores al cierre del periodo.
    const suffered = await this.prisma.withholding_calculations.findMany({
      where: {
        organization_id: context.organization_id,
        accounting_entity_id: context.accounting_entity_id,
        role: 'suffered',
        year: period.period_year,
      },
    });
    const incomeTaxWithholdings = suffered.filter(
      (item) => item.withholding_type === 'retefuente',
    );
    const unclassifiedSuffered = suffered.filter(
      (item) => item.withholding_type == null,
    );

    const netTaxable = revenue - costsAndExpenses;
    // Base gravable estimada: una pérdida contable no genera impuesto.
    const taxableBase = Math.max(netTaxable, 0);
    const estimatedTax = this.round2((taxableBase * ratePercent) / 100);
    const sufferedCredit = this.round2(
      incomeTaxWithholdings.reduce(
        (sum, item) => sum + Number(item.withholding_amount || 0),
        0,
      ),
    );

    declarationLines.push({
      declaration_id: 0,
      line_type: 'income_tax_estimate',
      source_type: 'fiscal_rule',
      description: `Renta estimada ${period.period_year} (${ratePercent}%)`,
      base_amount: taxableBase,
      tax_amount: estimatedTax,
      metadata: {
        rate_percent: ratePercent,
        revenue,
        costs_and_expenses: costsAndExpenses,
        ...(typeof legalBasis === 'string' ? { legal_basis: legalBasis } : {}),
      },
    });

    // Solo retefuente sufrida se acredita a renta. ReteIVA/reteICA pertenecen
    // a otras obligaciones; filas legacy sin tipo no se adivinan por concepto.
    const sufferedByType = new Map<string, { total: number; count: number }>();
    for (const item of incomeTaxWithholdings) {
      const key = 'retefuente';
      const bucket = sufferedByType.get(key) ?? { total: 0, count: 0 };
      bucket.total += Number(item.withholding_amount || 0);
      bucket.count += 1;
      sufferedByType.set(key, bucket);
    }
    for (const [withholdingType, bucket] of sufferedByType) {
      declarationLines.push({
        declaration_id: 0,
        line_type: 'withholding_suffered_credit',
        source_type: 'withholding_calculation',
        description: `Retenciones sufridas (${withholdingType})`,
        withholding_amount: this.round2(bucket.total),
        metadata: {
          withholding_type: withholdingType,
          calculation_count: bucket.count,
        },
      });
    }

    const unclassifiedAmount = this.round2(
      unclassifiedSuffered.reduce(
        (sum, item) => sum + Number(item.withholding_amount || 0),
        0,
      ),
    );
    const warnings: Prisma.InputJsonObject[] = [
      // El precierre SIEMPRE es una estimación interna, nunca el formulario 110.
      { code: 'INCOME_TAX_PRECLOSE_ESTIMATE' },
    ];
    if (netTaxable < 0) warnings.push({ code: 'NEGATIVE_TAXABLE_BASE' });
    if (unclassifiedSuffered.length > 0) {
      warnings.push({
        code: 'UNCLASSIFIED_SUFFERED_WITHHOLDING',
        withholding_calculation_ids: unclassifiedSuffered.map(
          (item) => item.id,
        ),
        excluded_amount: unclassifiedAmount,
        message:
          'Withholdings without withholding_type were excluded from income-tax credits and require classification.',
      });
    }

    return {
      totals: {
        gross_base_amount: revenue,
        // Informativo: puede ser negativo si hay pérdida contable.
        taxable_base_amount: netTaxable,
        generated_tax_amount: estimatedTax,
        withholding_amount: sufferedCredit,
        balance_due: Math.max(estimatedTax - sufferedCredit, 0),
        balance_favor: Math.max(sufferedCredit - estimatedTax, 0),
        // El precierre es estimación, no obligación de pago: total_payable=0.
        total_payable: 0,
      },
      lines: declarationLines,
      rules_snapshot: rulesSnapshot as Prisma.InputJsonObject,
      source_snapshot: {
        accounting_line_count: lines.length,
        suffered_calculation_ids: suffered.map((item) => item.id),
        income_tax_credit_calculation_ids: incomeTaxWithholdings.map(
          (item) => item.id,
        ),
        excluded_suffered_calculation_ids: suffered
          .filter((item) => item.withholding_type !== 'retefuente')
          .map((item) => item.id),
        unclassified_suffered_calculation_ids: unclassifiedSuffered.map(
          (item) => item.id,
        ),
        unclassified_suffered_withholding_amount: unclassifiedAmount,
      },
      validation_summary: { warnings },
    };
  }

  private round2(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private async resolveRulesSnapshot(
    context: FiscalOperationsContext,
    ruleType: string,
    year: number,
  ): Promise<Prisma.InputJsonObject> {
    const rule = await this.prisma.fiscal_rule_sets.findFirst({
      where: {
        country_code: 'CO',
        year,
        rule_type: String(ruleType),
        status: 'active',
        OR: [
          { accounting_entity_id: context.accounting_entity_id },
          {
            organization_id: context.organization_id,
            accounting_entity_id: null,
          },
          { organization_id: null, accounting_entity_id: null },
        ],
      },
      orderBy: [
        { accounting_entity_id: 'desc' },
        { organization_id: 'desc' },
        { version: 'desc' },
      ],
    });

    if (
      rule?.rules &&
      typeof rule.rules === 'object' &&
      !Array.isArray(rule.rules)
    ) {
      return rule.rules as Prisma.InputJsonObject;
    }

    return {
      country_code: 'CO',
      year,
      rule_type: ruleType,
      source: 'vendix_default_fallback',
      disclaimer: 'Borrador interno; validar con contador antes de presentar.',
    };
  }

  private whereForContexts(
    contexts: FiscalOperationsContext[],
  ): Prisma.tax_declaration_draftsWhereInput {
    const fragment = visibilityFragment('tax_declaration_drafts', contexts);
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

  private assertStatusTransition(
    current: tax_declaration_status_enum,
    next: tax_declaration_status_enum,
  ) {
    if (current === next) return;
    if (TERMINAL_DECLARATION_STATUSES.includes(current)) {
      throw new BadRequestException(
        `Tax declaration in ${current} status cannot transition to ${next}`,
      );
    }

    const allowed = DECLARATION_STATUS_TRANSITIONS[current] ?? [];
    if (!allowed.includes(next)) {
      throw new BadRequestException(
        `Invalid tax declaration status transition from ${current} to ${next}`,
      );
    }
  }

  /**
   * «Presentar» y «Aceptada» exigen un soporte: el archivo (evidence_id) o el
   * número de radicado. El radicado queda guardado en las notas como
   * «Radicado: <número>».
   */
  private async assertEvidenceForDeclaration(
    draft: Awaited<ReturnType<TaxDeclarationDraftService['findOne']>>,
    evidenceId: number | undefined,
    targetStatus: tax_declaration_status_enum,
    filingNumber?: string,
  ) {
    const effectiveEvidenceId = evidenceId ?? draft.evidence_id;
    const hasFilingNumber =
      !!filingNumber?.trim() || /^Radicado:\s*\S+/m.test(draft.notes ?? '');
    if (
      (targetStatus === 'submitted' || targetStatus === 'accepted') &&
      !effectiveEvidenceId &&
      !hasFilingNumber
    ) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_DECLARATION_EVIDENCE_REQUIRED,
      );
    }

    if (!evidenceId) return;

    const evidence = await this.prisma.fiscal_evidences.findFirst({
      where: {
        id: evidenceId,
        organization_id: draft.organization_id,
        accounting_entity_id: draft.accounting_entity_id,
      },
      select: { id: true },
    });

    if (!evidence) {
      throw new BadRequestException(
        'El archivo seleccionado no pertenece a la entidad fiscal de esta declaración. Súbelo de nuevo desde esta declaración.',
      );
    }
  }
}
