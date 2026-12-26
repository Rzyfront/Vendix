import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { customerDisplayName } from '../../../../common/helpers/customer-display-name.helper';
import { buildAgingBreakdown } from '../utils/aging-breakdown.util';

/** Estados de una cuenta por cobrar que cuentan como cartera abierta. */
export const AR_AGING_OPEN_STATUSES = ['open', 'partial', 'overdue'] as const;

export type ArAgingBucketKey =
  | 'current'
  | 'days_1_30'
  | 'days_31_60'
  | 'days_61_90'
  | 'days_91_120'
  | 'days_120_plus';

/**
 * Cortes de edades de la pantalla de cartera, en orden. Única fuente: el
 * reporte de la pantalla y Vex (FV4) clasifican con `arAgingBucketKey`.
 */
export const AR_AGING_BUCKETS: ReadonlyArray<{
  key: ArAgingBucketKey;
  label: string;
}> = [
  { key: 'current', label: 'Al día' },
  { key: 'days_1_30', label: '1 a 30 días' },
  { key: 'days_31_60', label: '31 a 60 días' },
  { key: 'days_61_90', label: '61 a 90 días' },
  { key: 'days_91_120', label: '91 a 120 días' },
  { key: 'days_120_plus', label: 'Más de 120 días' },
];

/** Días vencidos de una cuenta a la fecha de corte (negativo = por vencer). */
export function arAgingDaysOverdue(due_date: Date | string, now: Date): number {
  return Math.floor(
    (now.getTime() - new Date(due_date).getTime()) / (1000 * 60 * 60 * 24),
  );
}

/** Rango de edad de una cuenta según sus días vencidos. */
export function arAgingBucketKey(days_overdue: number): ArAgingBucketKey {
  if (days_overdue <= 0) return 'current';
  if (days_overdue <= 30) return 'days_1_30';
  if (days_overdue <= 60) return 'days_31_60';
  if (days_overdue <= 90) return 'days_61_90';
  if (days_overdue <= 120) return 'days_91_120';
  return 'days_120_plus';
}

/** Una cuenta abierta con su edad, tal cual la clasifica la pantalla. */
export interface ArAgingDetailRow {
  id: number;
  customer_id: number;
  customer_name: string;
  document_number: string | null;
  issue_date: Date;
  due_date: Date;
  original_amount: number;
  paid_amount: number;
  balance: number;
  status: string;
  days_overdue: number;
  bucket: ArAgingBucketKey;
}

@Injectable()
export class ArAgingService {
  private readonly logger = new Logger(ArAgingService.name);

  constructor(private readonly prisma: StorePrismaService) {}

  // ─── AGING REPORT ──────────────────────────────────────────
  async getAgingReport() {
    const now = new Date();

    const all = await this.prisma.accounts_receivable.findMany({
      where: { status: { in: [...AR_AGING_OPEN_STATUSES] } },
      select: {
        id: true,
        balance: true,
        due_date: true,
        customer_id: true,
        customer: { select: { id: true, first_name: true, last_name: true, legal_name: true } },
      },
    });

    const buckets = {
      current: 0,
      days_1_30: 0,
      days_31_60: 0,
      days_61_90: 0,
      days_91_120: 0,
      days_120_plus: 0,
    };

    const customer_breakdown: Record<
      number,
      { customer_id: number; customer_name: string; total: number }
    > = {};

    for (const ar of all) {
      const days_overdue = arAgingDaysOverdue(ar.due_date, now);
      const amount = Number(ar.balance);

      buckets[arAgingBucketKey(days_overdue)] += amount;

      // Accumulate per customer
      if (!customer_breakdown[ar.customer_id]) {
        customer_breakdown[ar.customer_id] = {
          customer_id: ar.customer_id,
          customer_name:
            customerDisplayName(ar.customer, 'N/A'),
          total: 0,
        };
      }
      customer_breakdown[ar.customer_id].total += amount;
    }

    const total = Object.values(buckets).reduce((sum, val) => sum + val, 0);

    return {
      buckets,
      total,
      record_count: all.length,
      top_customers: Object.values(customer_breakdown)
        .sort((a, b) => b.total - a.total)
        .slice(0, 10),
      // Cada saldo en su rango, por cliente: es lo que pinta «Vencimientos».
      ...buildAgingBreakdown(
        all.map((ar) => ({
          id: ar.customer_id,
          name: customerDisplayName(ar.customer) || null,
          amount: Number(ar.balance),
          bucket: arAgingBucketKey(arAgingDaysOverdue(ar.due_date, now)),
        })),
      ),
    };
  }

  // ─── AGING DETAIL (FV4) ────────────────────────────────────
  /**
   * Cada cuenta abierta con su edad, con las mismas reglas de
   * `getAgingReport` (estados, días vencidos y cortes). Sin filtro, la suma de
   * los saldos es el total de la pantalla.
   */
  async getAgingDetail(
    filter: { customer_id?: number; now?: Date } = {},
  ): Promise<ArAgingDetailRow[]> {
    const now = filter.now ?? new Date();
    const rows = await this.prisma.accounts_receivable.findMany({
      where: {
        status: { in: [...AR_AGING_OPEN_STATUSES] },
        ...(filter.customer_id ? { customer_id: filter.customer_id } : {}),
      },
      select: {
        id: true,
        customer_id: true,
        document_number: true,
        issue_date: true,
        due_date: true,
        original_amount: true,
        paid_amount: true,
        balance: true,
        status: true,
        customer: { select: { first_name: true, last_name: true, legal_name: true } },
      },
      orderBy: [{ due_date: 'asc' }, { id: 'asc' }],
    });

    return rows.map((ar) => {
      const days_overdue = arAgingDaysOverdue(ar.due_date, now);
      return {
        id: ar.id,
        customer_id: ar.customer_id,
        customer_name:
          customerDisplayName(ar.customer, 'N/A'),
        document_number: ar.document_number ?? null,
        issue_date: ar.issue_date,
        due_date: ar.due_date,
        original_amount: Number(ar.original_amount),
        paid_amount: Number(ar.paid_amount),
        balance: Number(ar.balance),
        status: ar.status,
        days_overdue,
        bucket: arAgingBucketKey(days_overdue),
      };
    });
  }

  // ─── UPDATE OVERDUE STATUS ─────────────────────────────────
  async updateOverdueStatus() {
    const now = new Date();

    // Find all open/partial ARs that are past due
    const overdue_records = await this.prisma.accounts_receivable.findMany({
      where: {
        status: { in: ['open', 'partial'] },
        due_date: { lt: now },
      },
      select: { id: true, due_date: true },
    });

    let updated_count = 0;

    for (const ar of overdue_records) {
      const days_overdue = Math.floor(
        (now.getTime() - new Date(ar.due_date).getTime()) /
          (1000 * 60 * 60 * 24),
      );

      await this.prisma.accounts_receivable.update({
        where: { id: ar.id },
        data: {
          status: 'overdue',
          days_overdue,
        },
      });

      updated_count++;
    }

    this.logger.log(
      `Updated overdue status for ${updated_count} accounts receivable records`,
    );

    return { updated_count };
  }
}
