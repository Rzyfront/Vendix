import type { Prisma } from '@prisma/client';
import {
  applyPaymentToPoSchedulesInTx,
  syncApSchedulesFromPoInTx,
} from '../../orders/purchase-orders/purchase-order-schedule-payment';
import { toCents } from '../../orders/purchase-orders/purchase-order-schedule-allocation';
import { PurchaseDueTerms, refreshInstallmentDueDate } from './ap-due-date.util';
import {
  findOrderPayable,
  orderPaymentStatus,
  writtenOffForOrder,
} from './ap-order-payable.util';

/** Medios de un descuento de la compra: bajan la deuda y no sacan dinero. */
export const PURCHASE_DISCOUNT_METHODS = ['withholding', 'adjustment_note'] as const;
export type PurchaseDiscountMethod = (typeof PURCHASE_DISCOUNT_METHODS)[number];

/** `purchase_order_payments.source` de los descuentos de un documento soporte. */
export const SUPPORT_DISCOUNT_SOURCE = 'support_document';

export interface PurchaseDiscount {
  purchase_order_id: number;
  amount: Prisma.Decimal | number;
  method: PurchaseDiscountMethod;
  /** Número del documento que lo causa. */
  reference: string | null;
  notes: string;
  date: Date;
  user_id?: number | null;
  /** Lo que devolvió `lockPurchaseOrderRow`. */
  due_terms?: PurchaseDueTerms;
}

/**
 * QUI-1421 — descuenta de la deuda de una compra lo que retiene su documento
 * soporte o devuelve su nota de ajuste. Se guarda como un pago del que no sale
 * dinero (`withholding_amount` = `amount`) y no avisa a contabilidad: el asiento
 * lo hace el documento.
 *
 * La deuda de una compra vive en una sola cuenta. Si aún no nace, el descuento
 * queda en la compra y la primera recepción lo copia, igual que un anticipo.
 *
 * Corre con la compra bloqueada (`lockPurchaseOrderRow`). Lo que pase de lo que
 * se debe no se descuenta: es saldo a favor de la tienda.
 */
export async function discountPurchaseInTx(
  tx: Prisma.TransactionClient,
  discount: PurchaseDiscount,
): Promise<{ written_off: number; in_favor: number }> {
  const { purchase_order_id } = discount;
  const asked = Math.max(toCents(Number(discount.amount)), 0);
  if (asked === 0) return { written_off: 0, in_favor: 0 };

  const order = await tx.purchase_orders.findUniqueOrThrow({
    where: { id: purchase_order_id },
    select: { total_amount: true },
  });
  const { _sum } = await tx.purchase_order_payments.aggregate({
    where: { purchase_order_id },
    _sum: { amount: true },
  });
  const found = await findOrderPayable(tx, purchase_order_id);
  // Bloqueada antes de leerla: la tarea de mora no bloquea la compra.
  const [payable] = found
    ? await tx.$queryRaw<
        Array<{
          id: number;
          paid_amount: Prisma.Decimal;
          balance: Prisma.Decimal;
          status: string;
          notes: string | null;
        }>
      >`
        SELECT id, paid_amount, balance, status::text AS status, notes
        FROM accounts_payable
        WHERE id = ${found.id}
        FOR NO KEY UPDATE`
    : [];
  const owed = Math.max(
    toCents(Number(order.total_amount)) -
      toCents(Number(_sum.amount ?? 0)) -
      toCents(await writtenOffForOrder(tx, purchase_order_id)),
    0,
  );
  const is_written_off = payable?.status === 'written_off';
  // De una cuenta castigada baja lo castigado; lo que falte por recibir nacerá
  // en otra cuenta, así que su parte va aparte y sin copiar.
  const forgiven = is_written_off
    ? Math.min(asked, toCents(Number(payable.balance)))
    : 0;
  const rest = Math.min(asked - forgiven, owed);
  const in_favor = (asked - forgiven - rest) / 100;

  const book = async (cents: number, on_payable: boolean) => {
    if (cents <= 0) return;
    const amount = cents / 100;
    const row = {
      amount,
      payment_date: discount.date,
      payment_method: discount.method,
      reference: discount.reference,
      notes: discount.notes,
    };
    const payment = await tx.purchase_order_payments.create({
      data: {
        ...row,
        purchase_order_id,
        withholding_amount: amount,
        source: SUPPORT_DISCOUNT_SOURCE,
        created_by_user_id: discount.user_id ?? null,
      },
    });
    const touched = await applyPaymentToPoSchedulesInTx(
      tx,
      purchase_order_id,
      payment.id,
      amount,
      [],
    );
    if (!on_payable) return;
    await tx.ap_payments.create({
      data: {
        ...row,
        accounts_payable_id: payable.id,
        purchase_order_payment_id: payment.id,
        source: 'po_bridge',
        created_by: discount.user_id ?? null,
      },
    });
    await syncApSchedulesFromPoInTx(tx, payable.id, touched);
    const balance = Math.max(toCents(Number(payable.balance)) - cents, 0) / 100;
    await tx.accounts_payable.update({
      where: { id: payable.id },
      data: {
        paid_amount: (toCents(Number(payable.paid_amount)) + cents) / 100,
        balance,
        status: is_written_off
          ? 'written_off'
          : balance === 0
            ? 'paid'
            : payable.status === 'overdue'
              ? 'overdue'
              : 'partial',
      },
    });
    await refreshInstallmentDueDate(tx, payable.id, discount.due_terms);
  };
  await book(forgiven, true);
  await book(rest, !!payable && !is_written_off);

  if (payable && in_favor > 0) {
    const remark = `${discount.notes}: saldo a favor ${in_favor.toFixed(2)}, cóbralo o crúzalo con el proveedor`;
    await tx.accounts_payable.update({
      where: { id: payable.id },
      data: { notes: [payable.notes, remark].filter(Boolean).join('\n') },
    });
  }
  const payment_status = await orderPaymentStatus(tx, purchase_order_id);
  if (payment_status) {
    await tx.purchase_orders.update({
      where: { id: purchase_order_id },
      data: { payment_status },
    });
  }
  return { written_off: forgiven / 100, in_favor };
}
