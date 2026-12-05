import { Injectable, ConflictException, Optional } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { CreateFiscalPeriodDto } from './dto/create-fiscal-period.dto';
import { UpdateFiscalPeriodDto } from './dto/update-fiscal-period.dto';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { UnpostedDocumentsService } from '../reports/unposted-documents.service';
import { PreflightCheck, PreflightResult } from './close-preflight';

@Injectable()
export class FiscalPeriodsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScopeService: FiscalScopeService,
    @Optional()
    private readonly unpostedDocuments?: UnpostedDocumentsService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  async findAll() {
    const context = this.getContext();
    const accountingEntity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });

    return this.prisma.fiscal_periods.findMany({
      where: { accounting_entity_id: accountingEntity.id },
      orderBy: { start_date: 'desc' },
      include: {
        closed_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
        _count: {
          select: { accounting_entries: true },
        },
      },
    });
  }

  async findOne(id: number) {
    const context = this.getContext();
    const accountingEntity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });

    const period = await this.prisma.fiscal_periods.findFirst({
      where: { id, accounting_entity_id: accountingEntity.id },
      include: {
        closed_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
        _count: {
          select: { accounting_entries: true },
        },
      },
    });

    if (!period) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
    }

    return period;
  }

  async create(create_dto: CreateFiscalPeriodDto) {
    const context = this.getContext();
    const accountingEntity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });
    const start_date = new Date(create_dto.start_date);
    const end_date = new Date(create_dto.end_date);

    // Validate date range
    if (start_date >= end_date) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_002,
        'Start date must be before end date',
      );
    }

    // Check for overlapping periods
    const overlapping = await this.prisma.fiscal_periods.findFirst({
      where: {
        accounting_entity_id: accountingEntity.id,
        OR: [
          {
            start_date: { lte: end_date },
            end_date: { gte: start_date },
          },
        ],
      },
    });

    if (overlapping) {
      throw new ConflictException(
        `Fiscal period overlaps with existing period '${overlapping.name}' (${overlapping.start_date.toISOString().split('T')[0]} to ${overlapping.end_date.toISOString().split('T')[0]})`,
      );
    }

    // Check name uniqueness (handled by @@unique but give better error)
    const existing_name = await this.prisma.fiscal_periods.findFirst({
      where: { name: create_dto.name, accounting_entity_id: accountingEntity.id },
    });

    if (existing_name) {
      throw new ConflictException(
        `Fiscal period with name '${create_dto.name}' already exists`,
      );
    }

    return this.prisma.fiscal_periods.create({
      data: {
        name: create_dto.name,
        start_date,
        end_date,
        status: 'open',
        organization_id: context.organization_id!,
        accounting_entity_id: accountingEntity.id,
      },
      include: {
        _count: {
          select: { accounting_entries: true },
        },
      },
    });
  }

  async update(id: number, update_dto: UpdateFiscalPeriodDto) {
    const period = await this.findOne(id);

    // Only allow updating open periods
    if (period.status !== 'open') {
      throw new ConflictException(
        `Cannot edit fiscal period in '${period.status}' status. Only open periods can be edited.`,
      );
    }

    const start_date = update_dto.start_date
      ? new Date(update_dto.start_date)
      : period.start_date;
    const end_date = update_dto.end_date
      ? new Date(update_dto.end_date)
      : period.end_date;

    if (start_date >= end_date) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_002,
        'Start date must be before end date',
      );
    }

    // Check overlapping (excluding current period)
    if (update_dto.start_date || update_dto.end_date) {
      const overlapping = await this.prisma.fiscal_periods.findFirst({
        where: {
          id: { not: id },
          accounting_entity_id: period.accounting_entity_id,
          OR: [
            {
              start_date: { lte: end_date },
              end_date: { gte: start_date },
            },
          ],
        },
      });

      if (overlapping) {
        throw new ConflictException(
          `Fiscal period overlaps with existing period '${overlapping.name}'`,
        );
      }
    }

    // Check name uniqueness if changing name
    if (update_dto.name && update_dto.name !== period.name) {
      const existing_name = await this.prisma.fiscal_periods.findFirst({
        where: {
          name: update_dto.name,
          accounting_entity_id: period.accounting_entity_id,
          id: { not: id },
        },
      });

      if (existing_name) {
        throw new ConflictException(
          `Fiscal period with name '${update_dto.name}' already exists`,
        );
      }
    }

    return this.prisma.fiscal_periods.update({
      where: { id },
      data: {
        ...(update_dto.name && { name: update_dto.name }),
        ...(update_dto.start_date && { start_date }),
        ...(update_dto.end_date && { end_date }),
      },
      include: {
        _count: {
          select: { accounting_entries: true },
        },
      },
    });
  }

  /**
   * RQ6.7: what «Cerrar periodo» shows before closing. Drafts block (the
   * close rejects them as well); documents without entry, unfinished bank
   * reconciliations and an unapproved VAT draft of the period are warnings.
   */
  async closePreflight(id: number): Promise<PreflightResult> {
    const period = await this.findOne(id);
    const overlaps = {
      period_start: { lte: period.end_date },
      period_end: { gte: period.start_date },
    };

    const [draft_entries, unposted, reconciliations, vat_drafts] =
      await Promise.all([
        this.prisma.accounting_entries.count({
          where: { fiscal_period_id: id, status: 'draft' },
        }),
        this.unpostedDocuments
          ? this.unpostedDocuments.summarize({
              from: period.start_date,
              to: period.end_date,
            })
          : Promise.resolve(null),
        this.prisma.bank_reconciliations.count({
          where: { status: { in: ['draft', 'in_progress'] }, ...overlaps },
        }),
        this.prisma.tax_declaration_drafts.count({
          where: {
            declaration_type: 'vat',
            status: { in: ['draft', 'calculating', 'ready', 'needs_review'] },
            ...(period.accounting_entity_id && {
              accounting_entity_id: period.accounting_entity_id,
            }),
            ...overlaps,
          },
        }),
      ]);

    const checks: PreflightCheck[] = [];
    if (draft_entries > 0) {
      checks.push({
        code: 'draft_entries',
        severity: 'blocking',
        count: draft_entries,
        message: `Hay ${draft_entries} asientos en borrador en ${period.name}. Contabilízalos o elimínalos antes de cerrar.`,
      });
    }
    if (unposted && unposted.total > 0) {
      checks.push({
        code: 'unposted_documents',
        severity: 'warning',
        count: unposted.total,
        message:
          `Hay documentos del periodo sin asiento: ${unposted.sales} ventas, ` +
          `${unposted.purchases} compras y ${unposted.payments} pagos. ` +
          'Al cerrar, ya no se podrán contabilizar en este mes.',
      });
    }
    if (reconciliations > 0) {
      checks.push({
        code: 'unfinished_reconciliations',
        severity: 'warning',
        count: reconciliations,
        message: `Hay ${reconciliations} conciliaciones bancarias del periodo sin terminar.`,
      });
    }
    if (vat_drafts > 0) {
      checks.push({
        code: 'vat_draft_pending',
        severity: 'warning',
        count: vat_drafts,
        message: `El borrador de IVA que cubre ${period.name} no está aprobado.`,
      });
    }

    return {
      can_proceed:
        period.status === 'open' &&
        !checks.some((c) => c.severity === 'blocking'),
      checks,
    };
  }

  async close(id: number) {
    const period = await this.findOne(id);
    const context = this.getContext();

    if (period.status !== 'open') {
      throw new ConflictException(
        `Cannot close fiscal period — current status is '${period.status}'`,
      );
    }

    // Check for draft entries in this period
    const draft_entries_count = await this.prisma.accounting_entries.count({
      where: {
        fiscal_period_id: id,
        status: 'draft',
      },
    });

    if (draft_entries_count > 0) {
      throw new ConflictException(
        `Cannot close fiscal period: there are ${draft_entries_count} draft entries. Post or delete them first.`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const closed = await tx.fiscal_periods.update({
        where: { id },
        data: {
          status: 'closed',
          closed_by_user_id: context.user_id,
          closed_at: new Date(),
        },
        include: {
          closed_by_user: {
            select: { id: true, first_name: true, last_name: true },
          },
          _count: {
            select: { accounting_entries: true },
          },
        },
      });
      // Flujos P1.1: fiscal_period.closed in the same transaction
      await recordTriggerEvent(tx, 'fiscal_period.closed', {
        store_id: context.store_id,
        fiscal_period_id: closed.id,
        name: closed.name,
        end_date: closed.end_date,
      });
      return closed;
    });
  }

  async remove(id: number) {
    const period = await this.findOne(id);

    // Check if period has any entries
    const entries_count = await this.prisma.accounting_entries.count({
      where: { fiscal_period_id: id },
    });

    if (entries_count > 0) {
      throw new ConflictException(
        `Cannot delete fiscal period with ${entries_count} associated entries`,
      );
    }

    await this.prisma.fiscal_periods.delete({
      where: { id },
    });
  }

  /**
   * Find the open fiscal period that contains a given date
   */
  async findOpenPeriodForDate(date: Date) {
    const context = this.getContext();
    const accountingEntity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });

    return this.prisma.fiscal_periods.findFirst({
      where: {
        accounting_entity_id: accountingEntity.id,
        status: 'open',
        start_date: { lte: date },
        end_date: { gte: date },
      },
    });
  }
}
