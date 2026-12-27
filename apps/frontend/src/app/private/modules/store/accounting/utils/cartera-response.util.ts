import { storeToday } from '../../../../../shared/utils/date.util';
import {
  AccountPayable,
  AccountReceivable,
  AgingReport,
  ApPaymentSchedule,
  CarteraDashboard,
  UpcomingPayable,
} from '../interfaces/cartera.interface';

/**
 * Lo que el servidor envía a Cartera, y su paso a lo que pinta la pantalla.
 * Lo usan la Cartera de la tienda y la de la organización.
 */
interface AmountCount {
  amount: number;
  count: number;
}

export interface CarteraDashboardResponse {
  total_pending: AmountCount;
  total_overdue: AmountCount;
  due_soon: AmountCount;
  /** Solo cuentas por pagar. */
  total_scheduled?: AmountCount;
  collected_this_month?: number;
  paid_this_month?: number;
}

const AGING_RANGES = [
  { key: 'current', label: 'Al día' },
  { key: 'days_1_30', label: '1 a 30 días' },
  { key: 'days_31_60', label: '31 a 60 días' },
  { key: 'days_61_90', label: '61 a 90 días' },
  { key: 'days_91_120', label: '91 a 120 días' },
  { key: 'days_120_plus', label: 'Más de 120 días' },
] as const;

type AgingRanges = Record<(typeof AGING_RANGES)[number]['key'], number>;

export interface AgingReportResponse {
  buckets: AgingRanges;
  bucket_counts: AgingRanges;
  total: number;
  record_count: number;
  breakdown: Array<{ id: number; name: string | null; buckets: AgingRanges; total: number }>;
}

export interface UpcomingScheduleResponse {
  id: number;
  scheduled_date: string;
  amount: number | string;
  paid_amount?: number | string | null;
  /** Lo que falta de la cuota, sin pasar del saldo de su cuenta. */
  pending_amount?: number;
  accounts_payable: Pick<AccountPayable, 'supplier' | 'document_number' | 'source_number'>;
}

export const NO_CUSTOMER_NAME = 'Sin cliente registrado';
export const NO_SUPPLIER_NAME = 'Sin proveedor registrado';

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_STATUSES = ['open', 'partial', 'overdue'];

export function toCarteraDashboard(data: CarteraDashboardResponse): CarteraDashboard {
  return {
    total_pending: data.total_pending.amount,
    total_overdue: data.total_overdue.amount,
    due_soon: data.due_soon.amount,
    total_scheduled: data.total_scheduled?.amount,
    collected_this_month: data.collected_this_month,
    paid_this_month: data.paid_this_month,
  };
}

export function toAgingReport(data: AgingReportResponse, noName: string): AgingReport {
  return {
    buckets:
      data.record_count > 0
        ? AGING_RANGES.map(({ key, label }) => ({
            label,
            count: data.bucket_counts[key],
            total: data.buckets[key],
          }))
        : [],
    breakdown: data.breakdown.map(({ id, name, buckets, total }) => ({
      id,
      name: name || noName,
      ...buckets,
      total,
    })),
    totals: { ...data.buckets, grand_total: data.total },
  };
}

/**
 * El servidor guarda `days_overdue` el día en que la cuenta vence y no lo
 * vuelve a subir. En una cuenta abierta se calcula igual que «Vencimientos».
 */
function daysOverdue(row: { status: string; due_date: string; days_overdue: number }): number {
  if (!OPEN_STATUSES.includes(row.status) || !row.due_date) return row.days_overdue;
  return Math.max(0, Math.floor((Date.now() - new Date(row.due_date).getTime()) / DAY_MS));
}

export function toReceivable(row: AccountReceivable): AccountReceivable {
  return { ...row, days_overdue: daysOverdue(row) };
}

export function toPayable(row: AccountPayable): AccountPayable {
  return {
    ...row,
    days_overdue: daysOverdue(row),
    // Una compra no guarda número en la cuenta: se muestra el de su orden.
    document_number: row.document_number || row.source_number || undefined,
    // El servidor envía los pagos del más reciente al más antiguo.
    last_payment_date: row.last_payment_date ?? row.ap_payments?.[0]?.payment_date,
  };
}

/** Lo que falta de una cuota programada, solo si no es la cuota completa. */
export function installmentRemaining(schedule: ApPaymentSchedule): number | null {
  const { status, pending_amount } = schedule;
  if (status !== 'scheduled' || pending_amount === undefined) return null;
  return pending_amount === Number(schedule.amount) ? null : pending_amount;
}

/** El día con el que el servidor decide la mora de una cuenta por pagar. */
const PAYABLES_TIMEZONE = 'America/Bogota';

/** QUI-1453 — una cuota por pagar está al día hasta el final de su fecha. */
export function installmentDue(
  schedule: ApPaymentSchedule,
  today = storeToday(PAYABLES_TIMEZONE),
): 'current' | 'overdue' | null {
  const pending = schedule.pending_amount ?? Number(schedule.amount) - Number(schedule.paid_amount ?? 0);
  if (schedule.status !== 'scheduled' || pending <= 0) return null;
  return schedule.scheduled_date.slice(0, 10) < today ? 'overdue' : 'current';
}

/** «Próximos vencimientos» de CxP llega como cuotas, con la cuenta adentro. */
export function toUpcomingPayable(schedule: UpcomingScheduleResponse): UpcomingPayable {
  const account = schedule.accounts_payable;
  return {
    id: schedule.id,
    supplier: account.supplier,
    document_number: account.document_number || account.source_number || undefined,
    due_date: schedule.scheduled_date,
    balance: schedule.pending_amount ?? Number(schedule.amount) - Number(schedule.paid_amount ?? 0),
  };
}
