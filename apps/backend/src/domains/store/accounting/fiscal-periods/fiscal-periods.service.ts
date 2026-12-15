import { Injectable, ConflictException, Optional } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { CreateFiscalPeriodDto } from './dto/create-fiscal-period.dto';
import { UpdateFiscalPeriodDto } from './dto/update-fiscal-period.dto';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import {
  FiscalPeriodLifecycleService,
  FiscalPeriodLifecycleSource,
  yearsOfRange,
} from './fiscal-period-lifecycle.service';
import { UnpostedDocumentsService } from '../reports/unposted-documents.service';
import { PreflightCheck, PreflightResult } from './close-preflight';

@Injectable()
export class FiscalPeriodsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScopeService: FiscalScopeService,
    private readonly lifecycle: FiscalPeriodLifecycleService,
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

    const periods = await this.prisma.fiscal_periods.findMany({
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
    // C1 (Parte C) — aditivo: el año del mes ya tiene cierre anual.
    // r2 H1: a period crossing the year is locked when ANY of its years is.
    const lockedYears = await this.lockedYears(accountingEntity.id);
    return periods.map((period) => ({
      ...period,
      year_locked: yearsOfRange(period.start_date, period.end_date).some(
        (year) => lockedYears.has(year),
      ),
    }));
  }

  private async lockedYears(accountingEntityId: number): Promise<Set<number>> {
    const sessions = await this.prisma.fiscal_close_sessions.findMany({
      where: {
        accounting_entity_id: accountingEntityId,
        close_type: 'annual',
        status: 'closed',
      },
      select: { period_year: true },
    });
    return new Set(sessions.map((session) => session.period_year));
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

    return {
      ...period,
      year_locked: await this.lifecycle.isRangeLocked(
        accountingEntity.id,
        period.start_date,
        period.end_date,
      ),
    };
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

    // r1 H2 + r4 H4: un año con cierre anual no admite meses nuevos. El lock
    // del año y la comprobación van en la misma transacción que la escritura
    // (igual que `closePeriod`), para serializarse con un cierre anual.
    return this.lifecycle.runInOpenYears(
      accountingEntity.id,
      [{ start: start_date, end: end_date }],
      async (tx) => {
        // Check for overlapping periods
        const overlapping = await tx.fiscal_periods.findFirst({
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
        const existing_name = await tx.fiscal_periods.findFirst({
          where: {
            name: create_dto.name,
            accounting_entity_id: accountingEntity.id,
          },
        });

        if (existing_name) {
          throw new ConflictException(
            `Fiscal period with name '${create_dto.name}' already exists`,
          );
        }

        return tx.fiscal_periods.create({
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
      },
    );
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

    // r1 H2 + r4 H4: mover las fechas no puede sacar un mes de un año cerrado
    // ni meterlo en uno. Lock del año y comprobación dentro de la transacción
    // de la escritura (rango viejo y nuevo, en orden ascendente).
    const movesDates = Boolean(update_dto.start_date || update_dto.end_date);
    return this.lifecycle.runInOpenYears(
      period.accounting_entity_id,
      movesDates
        ? [
            { start: period.start_date, end: period.end_date },
            { start: start_date, end: end_date },
          ]
        : [],
      async (tx) => {
        // Check overlapping (excluding current period)
        if (movesDates) {
          const overlapping = await tx.fiscal_periods.findFirst({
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
          const existing_name = await tx.fiscal_periods.findFirst({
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

        // r5 H4: el estado se re-evalúa en la escritura, no con la lectura previa
        // a la transacción: un cierre concurrente no deja mover un mes cerrado.
        const written = await tx.fiscal_periods.updateMany({
          where: { id, status: 'open' },
          data: {
            ...(update_dto.name && { name: update_dto.name }),
            ...(update_dto.start_date && { start_date }),
            ...(update_dto.end_date && { end_date }),
          },
        });
        if (written.count === 0) {
          throw new ConflictException(
            'El mes ya no está abierto (se cerró mientras se editaba); no se puede editar.',
          );
        }
        return tx.fiscal_periods.findFirst({
          where: { id },
          include: {
            _count: {
              select: { accounting_entries: true },
            },
          },
        });
      },
    );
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

  /**
   * C1 (Parte C) — capa delgada: valida el alcance y delega en el único
   * cierre (`FiscalPeriodLifecycleService.closePeriod`).
   */
  async close(id: number, source: FiscalPeriodLifecycleSource = 'accounting') {
    const period = await this.findOne(id);
    return this.lifecycle.closePeriod(id, {
      source,
      actorUserId: this.getContext().user_id,
      accountingEntityId: period.accounting_entity_id,
    });
  }

  /** C1 (Parte C) — reapertura: solo owner/admin, motivo y año no cerrado. */
  async reopen(
    id: number,
    reason: string,
    source: FiscalPeriodLifecycleSource = 'accounting',
  ) {
    const period = await this.findOne(id);
    return this.lifecycle.reopenPeriod(id, {
      source,
      reason,
      actorUserId: this.getContext().user_id,
      accountingEntityId: period.accounting_entity_id,
    });
  }

  /**
   * r1 H3: borrar un mes que no está abierto, o de un año con cierre anual,
   * sería reabrirlo sin admin, motivo ni auditoría (el siguiente asiento lo
   * volvería a crear abierto). Solo se borra un mes abierto, vacío y de un
   * año abierto.
   */
  async remove(id: number) {
    const period = await this.findOne(id);

    // r4 H4: same lock + check + write transaction as create/update.
    await this.lifecycle.runInOpenYears(
      period.accounting_entity_id,
      [{ start: period.start_date, end: period.end_date }],
      async (tx) => {
        if (period.status !== 'open') {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_PERIOD_DELETE_NOT_OPEN,
          );
        }

        // Check if period has any entries
        const entries_count = await tx.accounting_entries.count({
          where: { fiscal_period_id: id },
        });

        if (entries_count > 0) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            `Cannot delete fiscal period with ${entries_count} associated entries`,
          );
        }

        // r5 H4: borrado condicional al estado actual (no al leído antes).
        const removed = await tx.fiscal_periods.deleteMany({
          where: { id, status: 'open' },
        });
        if (removed.count === 0) {
          throw new VendixHttpException(
            ErrorCodes.FISCAL_PERIOD_DELETE_NOT_OPEN,
            'El mes ya no está abierto (se cerró mientras se borraba); no se puede borrar.',
          );
        }
      },
    );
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
