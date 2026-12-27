import type { Prisma } from '@prisma/client';

/**
 * La cuenta por pagar vigente de una compra, si ya nació (con la primera
 * recepción). Castigada una cuenta, lo que llega después va en otra: se prefiere
 * la que no está castigada y solo si no hay otra se devuelve la castigada.
 */
export async function findOrderPayable(
  tx: Pick<Prisma.TransactionClient, 'accounts_payable'>,
  purchaseOrderId: number,
): Promise<{ id: number } | null> {
  const order = { source_type: 'purchase_order', source_id: purchaseOrderId };
  return (
    (await tx.accounts_payable.findFirst({
      where: { ...order, status: { not: 'written_off' } },
      select: { id: true },
    })) ??
    (await tx.accounts_payable.findFirst({
      where: order,
      select: { id: true },
    }))
  );
}
