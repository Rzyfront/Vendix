import type { Prisma } from '@prisma/client';
import { isRejectedAwaitedTransfer } from '../payment-validation/awaited-transfer.util';

/**
 * QUI-1519 — pago avisado: un mesero o el comensal dice «ya pagó» y adjunta el
 * comprobante. Es un pago `pending` con esta marca: no cobra, no toca la caja y
 * el saldo sigue abierto hasta que caja lo registre o el asistente lo valide.
 */
export type ReportedPaymentSource = 'staff' | 'diner';

export interface ReportedPaymentMark {
  source: ReportedPaymentSource;
  by_user_id: number | null;
  by_name: string | null;
  at: string;
  /** Clave del envío: repetirlo no crea otro aviso. */
  request_key?: string;
}

interface ReportablePayment {
  state?: string | null;
  gateway_response?: unknown;
}

interface ReportableMethod {
  type?: string | null;
  processing_mode?: string | null;
}

/** Los confirma su plataforma, el saldo del cliente o el repartidor: nadie los avisa. */
const NOT_REPORTABLE_TYPES: ReadonlySet<string> = new Set(['wompi', 'wallet', 'addi', 'cash_on_delivery']);

export function isReportableMethod(method: ReportableMethod | null | undefined): boolean {
  return !!method?.type && method.processing_mode !== 'ON_DELIVERY' && !NOT_REPORTABLE_TYPES.has(method.type);
}

export function reportedMark(payment: ReportablePayment | null | undefined): ReportedPaymentMark | null {
  const mark = (payment?.gateway_response as { reported_payment?: ReportedPaymentMark } | null)?.reported_payment;
  return mark?.source ? mark : null;
}

/** Aviso vigente: nadie lo ha registrado ni retirado. */
export function isReportedPayment(payment: ReportablePayment | null | undefined): boolean {
  return payment?.state === 'pending' && reportedMark(payment) !== null;
}

/** El aviso que ya creó este mismo envío. Sin `amount` (pagar todo el saldo) basta la clave y el método. */
export function findRepeatedReport<
  P extends ReportablePayment & { id: number; store_payment_method_id?: number | null; amount?: unknown },
>(
  payments: readonly P[] | null | undefined,
  sent: { idempotency_key?: string; store_payment_method_id: number; amount?: number },
): P | undefined {
  if (!sent.idempotency_key) return undefined;
  return payments?.find(
    (row) =>
      isReportedPayment(row) &&
      reportedMark(row)?.request_key === sent.idempotency_key &&
      row.store_payment_method_id === sent.store_payment_method_id &&
      (sent.amount == null || cents(row.amount) === cents(sent.amount)),
  );
}

/** «Pagaré en efectivo» del comensal: pide que le cobren, aún no hay qué mostrar. */
export function needsReceipt(source: ReportedPaymentSource, methodType: string): boolean {
  return source !== 'diner' || methodType !== 'cash';
}

/** Aviso hecho sobre la cuenta de una mesa. */
export function isReportedAtTable(payment: ReportablePayment | null | undefined): boolean {
  return (
    isReportedPayment(payment) &&
    (payment?.gateway_response as { table_session_id?: number | null }).table_session_id != null
  );
}

const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);

interface MatchableReport {
  id: number;
  store_payment_method_id?: number | null;
  amount?: unknown;
}

/**
 * Qué aviso respalda cada tramo que caja registra: el del mismo método y, entre
 * varios, el del mismo valor. Un tramo con otro método no toma ninguno: lo que
 * vale es lo que caja confirmó.
 */
export function matchReportsToLegs<R extends MatchableReport>(
  reports: readonly R[],
  legs: ReadonlyArray<{ store_payment_method_id: number; amount?: unknown }>,
): Array<R | null> {
  const free = [...reports];
  const result: Array<R | null> = legs.map(() => null);
  const take = (exact: boolean) =>
    legs.forEach((leg, index) => {
      if (result[index]) return;
      const at = free.findIndex(
        (report) =>
          report.store_payment_method_id === leg.store_payment_method_id &&
          (!exact || cents(report.amount) === cents(leg.amount)),
      );
      if (at >= 0) [result[index]] = free.splice(at, 1);
    });
  take(true);
  take(false);
  return result;
}

export interface ReportEvidence extends MatchableReport {
  receipt_s3_key?: string | null;
  receipt_uploaded_at?: Date | string | null;
  gateway_reference?: string | null;
}

/**
 * Lo que el pago registrado hereda del aviso. Comparten el mismo archivo: es la
 * misma subida, no un comprobante reutilizado.
 */
export function evidenceFromReport(
  report: ReportEvidence,
  payment: { receipt_s3_key?: string | null; gateway_reference?: string | null },
): Prisma.paymentsUncheckedUpdateInput {
  return {
    ...(report.receipt_s3_key && !payment.receipt_s3_key
      ? { receipt_s3_key: report.receipt_s3_key, receipt_uploaded_at: report.receipt_uploaded_at ?? null }
      : {}),
    ...(report.gateway_reference && !payment.gateway_reference
      ? { gateway_reference: report.gateway_reference }
      : {}),
  };
}

export type OpenReport = ReportEvidence & { state?: string | null; gateway_response?: unknown };

/** Un aviso que se cerró al cobrar y el pago que lo registró; `null` si caja no lo usó. */
export interface ClosedReport<R> {
  report: R;
  registeredAs: number | null;
}

/** Lo que el historial cuenta de un aviso cerrado al cobrar. */
export function closedReportPayload(registeredAs: number | null): Prisma.InputJsonObject {
  return { reported: true, registered_as_payment_id: registeredAs };
}

/**
 * El cobro crea pagos nuevos: cada uno hereda el comprobante de su aviso y ese aviso
 * se cierra. El que Pagos rechazó no respalda ninguno. Los que no se usaron se anulan
 * aquí con `closeRest`, si el cobro cubre todo el saldo. Devuelve los cerrados.
 */
export async function settleReportsWithPayments<R extends OpenReport>(
  tx: Pick<Prisma.TransactionClient, 'payments'>,
  reports: ReadonlyArray<R>,
  payments: ReadonlyArray<{
    id: number;
    store_payment_method_id: number;
    amount: unknown;
    receipt_s3_key?: string | null;
    gateway_reference?: string | null;
  }>,
  closeRest = false,
): Promise<Array<ClosedReport<R>>> {
  const matched = matchReportsToLegs(
    reports.filter((report) => !isRejectedAwaitedTransfer({ ...report, state: report.state ?? 'pending' })),
    payments,
  );
  const closed: Array<ClosedReport<R>> = [];
  const close = async (report: R, registeredAs: number | null, extra: Prisma.InputJsonObject): Promise<boolean> => {
    const { count } = await tx.payments.updateMany({
      where: { id: report.id, state: 'pending' },
      data: {
        state: 'cancelled',
        updated_at: new Date(),
        gateway_response: { ...((report.gateway_response ?? {}) as Prisma.JsonObject), ...extra },
      },
    });
    if (count === 1) closed.push({ report, registeredAs });
    return count === 1;
  };
  for (const [index, report] of matched.entries()) {
    if (!report) continue;
    const payment = payments[index];
    const taken = await close(report, payment.id, {
      registered_as_payment_id: payment.id,
      cancellation_reason: `Caja lo registró en el pago #${payment.id}`,
    });
    if (!taken) continue;
    const evidence = evidenceFromReport(report, payment);
    if (Object.keys(evidence).length) {
      await tx.payments.update({ where: { id: payment.id }, data: evidence });
    }
  }
  if (closeRest) {
    for (const report of reports.filter((row) => !matched.includes(row))) {
      await close(report, null, { cancellation_reason: 'Caja registró la cuenta de otra forma' });
    }
  }
  return closed;
}
