import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { dateOnlyString } from '@common/utils/store-timezone.util';
import {
  allocatePaymentToSchedules,
  RequestedAllocation,
  toCents,
} from './purchase-order-schedule-allocation';

/**
 * QUI-714 / QUI-1087 — aplicación de un pago a las cuotas del plan de una OC.
 *
 * Vive fuera de `PurchaseOrdersService` para que el pago desde la OC y el pago
 * desde Cuentas por Pagar (que no puede inyectar el servicio de OC: dependencia
 * circular) usen exactamente el mismo reparto y la misma sincronía con CxP.
 */

/**
 * QUI-714 — estados de una cuota del plan de la OC que aún se deben:
 * `planned` (sin CxP), `materialized` (copiada a CxP, QUI-713) y `partial`
 * (con un abono). `paid` está saldada.
 */
export const PO_SCHEDULE_PENDING_STATUSES = ['planned', 'materialized', 'partial'];

/** QUI-714 — cuota de la OC tal como quedó tras aplicarle un pago. */
export interface PaidScheduleState {
  id: number;
  scheduled_date: Date;
  amount: number;
  paid_amount: number;
  status: 'paid' | 'partial';
  ap_payment_schedule_id: number | null;
}

/**
 * QUI-714 — aplica un pago a las cuotas del plan de la OC dentro de la
 * transacción del pago: guarda el vínculo pago ↔ cuota
 * (`purchase_order_payment_allocations`) y deja cada cuota `paid` o
 * `partial` con su `paid_amount`. El reparto (elegidas, sobrante a la
 * siguiente, sin elegir → más antiguas) vive en
 * `allocatePaymentToSchedules`.
 *
 * Las cuotas de la orden se leen con `FOR UPDATE`, después del bloqueo de
 * la fila de la orden (`lockPurchaseOrderRow`, mismo orden que la
 * materialización del plan en CxP): dos pagos simultáneos de la misma orden
 * no pueden repartir el mismo saldo dos veces.
 *
 * Una cuota pedida explícitamente que ya no está pendiente (pagada o
 * cancelada, p. ej. un reenvío o dos pestañas) se rechaza con 409: su
 * dinero no se desvía a otra cuota. El pago sin cuota elegida sigue D1/D2.
 *
 * @returns las cuotas que cambiaron, con su estado nuevo (para D3).
 */
export async function applyPaymentToPoSchedulesInTx(
  tx: Prisma.TransactionClient,
  purchaseOrderId: number,
  paymentId: number,
  paymentAmount: number,
  requested: RequestedAllocation[],
): Promise<PaidScheduleState[]> {
  const rows = await tx.$queryRaw<
    Array<{
      id: number;
      scheduled_date: Date;
      amount: unknown;
      paid_amount: unknown;
      status: string;
      ap_payment_schedule_id: number | null;
    }>
  >`
    SELECT id, scheduled_date, amount, paid_amount, status, ap_payment_schedule_id
    FROM purchase_order_payment_schedules
    WHERE purchase_order_id = ${purchaseOrderId}
    ORDER BY scheduled_date ASC, id ASC
    FOR UPDATE`;

  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  const seen = new Set<number>();
  let requestedCents = 0;
  for (const r of requested) {
    if (!byId.has(r.payment_schedule_id)) {
      throw new BadRequestException(
        `La cuota #${r.payment_schedule_id} no pertenece a esta orden de compra`,
      );
    }
    if (seen.has(r.payment_schedule_id)) {
      throw new BadRequestException(
        `La cuota #${r.payment_schedule_id} está repetida en el pago`,
      );
    }
    seen.add(r.payment_schedule_id);
    requestedCents += toCents(r.amount);
  }
  for (const r of requested) {
    const row = byId.get(r.payment_schedule_id)!;
    if (PO_SCHEDULE_PENDING_STATUSES.includes(row.status)) continue;
    const number = rows.indexOf(row) + 1;
    const [y, m, d] = dateOnlyString(row.scheduled_date).split('-');
    const due = `${d}/${m}/${y}`;
    const state = row.status === 'paid' ? 'ya está pagada' : 'ya no está pendiente';
    throw new ConflictException(
      `La cuota #${number} (vence ${due}) ${state}. Actualiza la orden para ver su estado y vuelve a registrar el pago.`,
    );
  }
  if (requestedCents > toCents(paymentAmount)) {
    throw new BadRequestException(
      'Lo asignado a las cuotas supera el monto del pago',
    );
  }

  const pending = rows
    .filter((r) => PO_SCHEDULE_PENDING_STATUSES.includes(r.status))
    .map((r) => ({
      id: Number(r.id),
      amount: Number(r.amount),
      paid_amount: Number(r.paid_amount ?? 0),
    }));
  const allocations = allocatePaymentToSchedules(
    paymentAmount,
    pending,
    requested,
  );
  if (allocations.length === 0) return [];

  await tx.purchase_order_payment_allocations.createMany({
    data: allocations.map((a) => ({
      purchase_order_payment_id: paymentId,
      payment_schedule_id: a.payment_schedule_id,
      amount: a.amount,
    })),
  });

  const touched: PaidScheduleState[] = [];
  for (const a of allocations) {
    const row = byId.get(a.payment_schedule_id)!;
    const amountCents = toCents(Number(row.amount));
    const paidCents = Math.min(
      toCents(Number(row.paid_amount ?? 0)) + toCents(a.amount),
      amountCents,
    );
    const status = paidCents >= amountCents ? 'paid' : 'partial';
    await tx.purchase_order_payment_schedules.update({
      where: { id: row.id },
      data: { paid_amount: paidCents / 100, status },
    });
    touched.push({
      id: Number(row.id),
      scheduled_date: row.scheduled_date,
      amount: Number(row.amount),
      paid_amount: paidCents / 100,
      status,
      ap_payment_schedule_id: row.ap_payment_schedule_id ?? null,
    });
  }
  return touched;
}

/**
 * QUI-714 (D3) — refleja en Cuentas por Pagar lo que el pago dejó en las
 * cuotas de la OC: la cuota de CxP queda con el mismo `paid_amount`; si la
 * de la OC quedó pagada pasa a `processed` (el «Procesado» del módulo CxP),
 * si no sigue `scheduled` (aún se debe y sigue avisando su vencimiento).
 *
 * El vínculo nace al materializar (`upsertPayableForReception`). Las cuotas
 * materializadas antes de QUI-714 no lo tienen: se enlazan aquí con la
 * cuota de CxP de la misma orden con igual fecha y monto que aún no esté
 * enlazada. Sin coincidencia no se toca CxP (como antes). Una cuota de CxP
 * cancelada o ya procesada tampoco se toca.
 */
export async function syncApSchedulesFromPoInTx(
  tx: Prisma.TransactionClient,
  accountsPayableId: number,
  touched: PaidScheduleState[],
): Promise<void> {
  for (const s of touched) {
    let apScheduleId = s.ap_payment_schedule_id;
    if (!apScheduleId) {
      const match = await tx.ap_payment_schedules.findFirst({
        where: {
          accounts_payable_id: accountsPayableId,
          scheduled_date: s.scheduled_date,
          amount: s.amount,
          purchase_order_schedule: { is: null },
        },
        orderBy: { id: 'asc' },
        select: { id: true },
      });
      if (!match) continue;
      apScheduleId = match.id;
      await tx.purchase_order_payment_schedules.update({
        where: { id: s.id },
        data: { ap_payment_schedule_id: apScheduleId },
      });
    }
    const apSchedule = await tx.ap_payment_schedules.findUnique({
      where: { id: apScheduleId },
      select: { id: true, amount: true, status: true },
    });
    if (!apSchedule || apSchedule.status !== 'scheduled') continue;
    const settled = s.status === 'paid';
    await tx.ap_payment_schedules.update({
      where: { id: apSchedule.id },
      data: settled
        ? {
            paid_amount: apSchedule.amount,
            status: 'processed',
            processed_at: new Date(),
          }
        : {
            paid_amount: Math.min(s.paid_amount, Number(apSchedule.amount)),
          },
    });
  }
}
