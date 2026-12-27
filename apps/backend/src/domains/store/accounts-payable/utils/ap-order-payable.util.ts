import type { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

/**
 * La cuenta por pagar vigente de una compra, si ya nació (con la primera
 * recepción). Castigada una cuenta, lo que llega después va en otra: se prefiere
 * la que no está castigada y solo si no hay otra se devuelve la castigada más
 * reciente. No castigada hay máximo una: lo garantiza el índice único parcial
 * `accounts_payable_po_active_source_unique`, que Prisma no puede expresar.
 */
export async function findOrderPayable(
  tx: Pick<Prisma.TransactionClient, 'accounts_payable'>,
  purchaseOrderId: number,
): Promise<{ id: number; status: string } | null> {
  const order = { source_type: 'purchase_order', source_id: purchaseOrderId };
  return (
    (await tx.accounts_payable.findFirst({
      where: { ...order, status: { not: 'written_off' } },
      select: { id: true, status: true },
    })) ??
    (await tx.accounts_payable.findFirst({
      where: order,
      orderBy: { id: 'desc' },
      select: { id: true, status: true },
    }))
  );
}

/** Lo castigado de una compra: ya no se le puede pagar al proveedor. */
export async function writtenOffForOrder(
  tx: Pick<Prisma.TransactionClient, 'accounts_payable'>,
  purchaseOrderId: number,
): Promise<number> {
  const { _sum } = await tx.accounts_payable.aggregate({
    where: {
      source_type: 'purchase_order',
      source_id: purchaseOrderId,
      status: 'written_off',
    },
    _sum: { balance: true },
  });
  return Number(_sum.balance ?? 0);
}

const EPS = 0.005;

/**
 * Estado de pago de una compra según lo que todavía se le puede deber: el total
 * menos lo castigado, la misma cuenta del detalle. Con una parte castigada y el
 * resto pagado queda «pagada». Castigada sin ningún pago sigue «sin pagar»:
 * nadie le pagó al proveedor. `null` si la compra no existe.
 */
export async function orderPaymentStatus(
  tx: Pick<
    Prisma.TransactionClient,
    'accounts_payable' | 'purchase_orders' | 'purchase_order_payments'
  >,
  purchaseOrderId: number,
): Promise<'unpaid' | 'partial' | 'paid' | null> {
  const order = await tx.purchase_orders.findUnique({
    where: { id: purchaseOrderId },
    select: { total_amount: true },
  });
  if (!order) return null;
  const { _sum } = await tx.purchase_order_payments.aggregate({
    where: { purchase_order_id: purchaseOrderId },
    _sum: { amount: true },
  });
  const paid = Number(_sum.amount ?? 0);
  const total = Number(order.total_amount);
  if (paid >= total - EPS) return 'paid';
  if (paid <= EPS) return 'unpaid';
  const forgiven = await writtenOffForOrder(tx, purchaseOrderId);
  return paid >= total - forgiven - EPS ? 'paid' : 'partial';
}

/** De estas compras, las que se castigaron completas: no tienen próximo pago. */
export async function fullyWrittenOffOrders(
  prisma: Pick<StorePrismaService, 'accounts_payable'>,
  orders: Array<{ id: number; total_amount?: unknown }>,
): Promise<Set<number>> {
  const priced = orders.filter((o) => o.total_amount != null);
  if (priced.length === 0) return new Set();
  const accounts: Array<{ source_id: number | null; balance: unknown }> =
    await prisma.accounts_payable.findMany({
      where: {
        source_type: 'purchase_order',
        source_id: { in: priced.map((o) => o.id) },
        status: 'written_off',
      },
      select: { source_id: true, balance: true },
    });
  const forgiven = new Map<number, number>();
  for (const a of accounts) {
    const id = Number(a.source_id);
    forgiven.set(id, (forgiven.get(id) ?? 0) + Number(a.balance));
  }
  return new Set(
    priced
      .filter(
        (o) =>
          forgiven.has(o.id) &&
          forgiven.get(o.id)! >= Number(o.total_amount) - EPS,
      )
      .map((o) => o.id),
  );
}
