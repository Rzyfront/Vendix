import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { CreateFiscalPeriodDto } from './dto/create-fiscal-period.dto';
import { UpdateFiscalPeriodDto } from './dto/update-fiscal-period.dto';
import { FiscalPeriodLifecycleService } from '../../../store/accounting/fiscal-periods/fiscal-period-lifecycle.service';

@Injectable()
export class FiscalPeriodsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformOrg: PlatformOrgService,
    private readonly lifecycle: FiscalPeriodLifecycleService,
  ) {}

  private async requireContext() {
    return this.platformOrg.requirePlatformContext();
  }

  async findAll() {
    const ctx = await this.requireContext();
    return this.prisma.withoutScope().fiscal_periods.findMany({
      where: {
        accounting_entity_id: ctx.accounting_entity_id,
        organization_id: ctx.organization_id,
      },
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
    const ctx = await this.requireContext();
    const period = await this.prisma.withoutScope().fiscal_periods.findFirst({
      where: {
        id,
        accounting_entity_id: ctx.accounting_entity_id,
        organization_id: ctx.organization_id,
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
    if (!period) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
    }
    return period;
  }

  async create(create_dto: CreateFiscalPeriodDto) {
    const ctx = await this.requireContext();
    const start_date = new Date(create_dto.start_date);
    const end_date = new Date(create_dto.end_date);

    if (start_date >= end_date) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_002,
        'Start date must be before end date',
      );
    }

    // r1 H2 + r4 H4: lock del año y comprobación en la misma transacción que
    // la escritura (igual que `closePeriod`).
    return this.lifecycle.runInOpenYears(
      ctx.accounting_entity_id,
      [{ start: start_date, end: end_date }],
      async (tx) => {
        const overlapping = await tx.fiscal_periods.findFirst({
          where: {
            accounting_entity_id: ctx.accounting_entity_id,
            organization_id: ctx.organization_id,
            OR: [
              {
                start_date: { lte: end_date },
                end_date: { gte: start_date },
              },
            ],
          },
        });

        if (overlapping) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            `Fiscal period overlaps with existing period '${overlapping.name}' (${overlapping.start_date.toISOString().split('T')[0]} to ${overlapping.end_date.toISOString().split('T')[0]})`,
          );
        }

        const existing_name = await tx.fiscal_periods.findFirst({
          where: {
            name: create_dto.name,
            accounting_entity_id: ctx.accounting_entity_id,
            organization_id: ctx.organization_id,
          },
        });

        if (existing_name) {
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
            `Fiscal period with name '${create_dto.name}' already exists`,
          );
        }

        return tx.fiscal_periods.create({
          data: {
            name: create_dto.name,
            start_date,
            end_date,
            status: 'open',
            organization_id: ctx.organization_id,
            accounting_entity_id: ctx.accounting_entity_id,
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

    if (period.status !== 'open') {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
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
    // ni meterlo en uno; lock del año y comprobación dentro de la transacción
    // de la escritura.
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
        if (movesDates) {
          const overlapping = await tx.fiscal_periods.findFirst({
            where: {
              id: { not: id },
              accounting_entity_id: period.accounting_entity_id ?? undefined,
              organization_id: period.organization_id,
              OR: [
                {
                  start_date: { lte: end_date },
                  end_date: { gte: start_date },
                },
              ],
            },
          });

          if (overlapping) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              `Fiscal period overlaps with existing period '${overlapping.name}'`,
            );
          }
        }

        if (update_dto.name && update_dto.name !== period.name) {
          const existing_name = await tx.fiscal_periods.findFirst({
            where: {
              name: update_dto.name,
              accounting_entity_id: period.accounting_entity_id,
              organization_id: period.organization_id,
              id: { not: id },
            },
          });

          if (existing_name) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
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
          throw new VendixHttpException(
            ErrorCodes.SYS_CONFLICT_001,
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

  /** C1 (Parte C) — el cierre es el único del ciclo de vida de períodos. */
  async close(id: number, user_id: number | null) {
    await this.findOne(id);
    return this.lifecycle.closePeriod(id, {
      source: 'superadmin',
      actorUserId: user_id,
    });
  }

  /**
   * C1 (Parte C) — reapertura con motivo obligatorio (≥20), auditada y sin
   * poder tocar un año cerrado. El origen superadmin está exento de la regla
   * de owner/admin porque ya pasa por su guard de plataforma.
   */
  async reopen(id: number, reason: string, user_id: number | null = null) {
    await this.findOne(id);
    return this.lifecycle.reopenPeriod(id, {
      source: 'superadmin',
      reason,
      actorUserId: user_id,
    });
  }
}
