import type { PresetPaymentLeg } from '../../../../shared/components/payment-collector/payment-collector.model';
import type { Payment } from '../orders/interfaces/order.interface';

/** QUI-1519 — quién avisó: alguien del equipo o el comensal desde el QR. */
export type ReportedPaymentSource = 'staff' | 'diner';

/** Pago avisado que caja aún no registra. */
export interface ReportedPayment {
  payment_id: number;
  amount: number;
  store_payment_method_id: number | null;
  method_type: string | null;
  method_name: string;
  reference: string | null;
  has_receipt: boolean;
  source: ReportedPaymentSource;
  reported_by: string | null;
  reported_at: string;
  /** En Pagos marcaron que no llegó y nadie ha enviado otro comprobante. */
  rejected: boolean;
}

export interface OrderReportedPayments {
  order_id: number;
  /** Esta persona puede avisar pagos de esta cuenta. */
  can_report: boolean;
  /** Esta persona registra cobros (caja). */
  can_register: boolean;
  balance_due: number;
  /** Lo que falta por avisar. */
  available: number;
  methods: Array<{ id: number; type: string; name: string }>;
  reports: ReportedPayment[];
}

/** Aviso en la bandeja de Pagos, con su orden y su mesa. */
export interface OpenReportedPayment extends ReportedPayment {
  order_id: number;
  order_number: string;
  table_name: string | null;
  table_session_id: number | null;
}

export interface ReportPaymentInput {
  store_payment_method_id: number;
  amount: number;
  payment_reference?: string;
  /** Repetir el mismo envío no crea otro aviso. */
  idempotency_key?: string;
}

export function reportedByLabel(report: Pick<ReportedPayment, 'source' | 'reported_by'>): string {
  return report.source === 'diner' ? 'el cliente' : report.reported_by || 'un mesero';
}

/** «Mesa 5», también si la mesa ya se llama así. */
export function tableLabel(name: string): string {
  return /^mesa\b/i.test(name.trim()) ? name.trim() : `Mesa ${name.trim()}`;
}

/** Con qué abre el cobro de caja. Lo que no llegó al banco no se pone. */
export function presetsOf(reports: readonly ReportedPayment[]): PresetPaymentLeg[] {
  return reports
    .filter((report) => !report.rejected && report.store_payment_method_id != null && report.amount > 0)
    .map((report) => ({
      storePaymentMethodId: Number(report.store_payment_method_id),
      amount: report.amount,
      reference: report.reference,
    }));
}

/** El aviso vigente de un pago de la orden; `null` si no lo es o caja ya lo confirmó. */
export function reportOf(payment: Payment): ReportedPayment | null {
  const response = payment.gateway_response;
  const mark = response?.reported_payment;
  const rejectedAt = response?.metadata?.bank_rejected_at;
  // Con un comprobante posterior al rechazo, vuelve a estar por revisar.
  const rejected =
    !!rejectedAt &&
    (!payment.receipt_uploaded_at || new Date(payment.receipt_uploaded_at).getTime() <= new Date(rejectedAt).getTime());
  // Caja ya lo confirmó y espera al banco: no se registra otra vez, salvo que no haya llegado.
  const awaiting = response?.metadata?.awaiting_bank === true && !rejected;
  if (payment.state !== 'pending' || !mark?.source || awaiting) return null;
  const method = payment.store_payment_method;
  const system = method?.system_payment_method;
  const methodId = payment.store_payment_method_id ?? method?.id;
  return {
    payment_id: Number(payment.id),
    amount: Number(payment.amount) || 0,
    store_payment_method_id: methodId == null ? null : Number(methodId),
    method_type: system?.type ?? null,
    method_name: method?.display_name || system?.display_name || 'Otro método',
    reference: payment.gateway_reference ?? null,
    has_receipt: !!payment.receipt_s3_key,
    source: mark.source,
    reported_by: mark.by_name ?? null,
    reported_at: mark.at,
    rejected,
  };
}

/** Los avisos vigentes que ya vienen con la orden: no hace falta otra consulta. */
export function reportsOfOrder(payments: readonly Payment[] | null | undefined): ReportedPayment[] {
  return (payments ?? []).map(reportOf).filter((report): report is ReportedPayment => report !== null);
}
