import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { withStoreVisibility } from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { QuerySettlementDto } from './dto/query-settlement.dto';

const SETTLEMENT_INCLUDE = {
  employee: {
    select: {
      id: true,
      employee_code: true,
      first_name: true,
      last_name: true,
      document_type: true,
      document_number: true,
      position: true,
      department: true,
    },
  },
  approved_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
};

const SETTLEMENT_DETAIL_INCLUDE = {
  ...SETTLEMENT_INCLUDE,
  accounting_entry: true,
};

@Injectable()
export class SettlementsService {
  constructor(
    private readonly prisma: StorePrismaService,
    // F1 · T1.3 (R7): fiscal_scope para el filtro por tienda.
    @Optional() private readonly fiscalScope?: FiscalScopeService,
  ) {}

  async findAll(query: QuerySettlementDto) {
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      status,
      employee_id,
      date_from,
      date_to,
    } = query;

    const skip = (page - 1) * limit;

    const where: Prisma.payroll_settlementsWhereInput = {
      ...(search && {
        OR: [
          {
            settlement_number: {
              contains: search,
              mode: 'insensitive' as const,
            },
          },
          {
            employee: {
              OR: [
                {
                  first_name: {
                    contains: search,
                    mode: 'insensitive' as const,
                  },
                },
                {
                  last_name: { contains: search, mode: 'insensitive' as const },
                },
              ],
            },
          },
        ],
      }),
      ...(status && { status: status as any }),
      ...(employee_id && { employee_id }),
      ...(date_from && { created_at: { gte: new Date(date_from) } }),
      ...(date_to && {
        created_at: { lte: new Date(date_to + 'T23:59:59.999Z') },
      }),
    };

    const scoped_where = withStoreVisibility(
      where,
      'payroll_settlements',
      await resolveStoreVisibilityContext(this.fiscalScope),
    );

    const [data, total] = await Promise.all([
      this.prisma.payroll_settlements.findMany({
        where: scoped_where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: SETTLEMENT_INCLUDE,
      }),
      this.prisma.payroll_settlements.count({ where: scoped_where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const settlement = await this.prisma.payroll_settlements.findFirst({
      where: withStoreVisibility(
        { id },
        'payroll_settlements',
        await resolveStoreVisibilityContext(this.fiscalScope),
      ),
      include: SETTLEMENT_DETAIL_INCLUDE,
    });

    if (!settlement) {
      throw new VendixHttpException(ErrorCodes.SETTLEMENT_FIND_001);
    }

    return settlement;
  }

  async getStats() {
    const visible = withStoreVisibility(
      {},
      'payroll_settlements',
      await resolveStoreVisibilityContext(this.fiscalScope),
    );
    const [by_status_raw, totals] = await Promise.all([
      this.prisma.payroll_settlements.groupBy({
        by: ['status'],
        where: visible,
        _count: { id: true },
        _sum: { net_settlement: true },
      }),
      this.prisma.payroll_settlements.aggregate({
        where: {
          ...visible,
          status: { in: ['calculated', 'approved', 'paid'] },
        },
        _sum: {
          gross_settlement: true,
          net_settlement: true,
          total_deductions: true,
        },
        _count: { id: true },
      }),
    ]);

    const by_status: Record<string, { count: number; total_net: number }> = {};
    for (const row of by_status_raw) {
      if (row.status) {
        by_status[row.status] = {
          count: row._count.id,
          total_net: Number(row._sum.net_settlement || 0),
        };
      }
    }

    return {
      by_status,
      total_gross: Number(totals._sum.gross_settlement || 0),
      total_net: Number(totals._sum.net_settlement || 0),
      total_deductions: Number(totals._sum.total_deductions || 0),
      total_count: totals._count.id,
    };
  }

  /**
   * Generate a unique settlement number: LIQ-{YEAR}-{PADDED_SEQ}
   */
  async generateSettlementNumber(
    accounting_entity_id?: number | null,
  ): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `LIQ-${year}`;

    const latest = await this.prisma.payroll_settlements.findFirst({
      where: {
        ...(accounting_entity_id && { accounting_entity_id }),
        settlement_number: { startsWith: prefix },
      },
      orderBy: { settlement_number: 'desc' },
      select: { settlement_number: true },
    });

    let sequence = 1;
    if (latest?.settlement_number) {
      const parts = latest.settlement_number.split('-');
      const last_seq = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(last_seq)) {
        sequence = last_seq + 1;
      }
    }

    return `${prefix}-${String(sequence).padStart(4, '0')}`;
  }
}
