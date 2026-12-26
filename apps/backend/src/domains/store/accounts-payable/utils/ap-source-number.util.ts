import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

interface PayableSource {
  organization_id: number;
  source_type: string;
  source_id: number | null;
  document_number: string | null;
}

/**
 * La cuenta por pagar de una compra no guarda el número de la orden. Lo agrega
 * en `source_number`, leído de la orden enlazada, sin tocar `document_number`.
 *
 * Va sin el alcance por tienda a propósito: una compra recibida en la bodega
 * central no es de ninguna tienda y su cuenta sí es visible. Solo se consultan
 * órdenes de cuentas que quien pregunta YA puede ver, y de su misma organización.
 */
export async function withPurchaseOrderNumber<T extends PayableSource>(
  prisma: StorePrismaService,
  payables: T[],
): Promise<Array<T & { source_number: string | null }>> {
  const needs_number = (p: T) =>
    p.source_type === 'purchase_order' && p.source_id != null && !p.document_number;
  const pending = payables.filter(needs_number);

  const orders =
    pending.length > 0
      ? await prisma.withoutScope().purchase_orders.findMany({
          where: {
            id: { in: [...new Set(pending.map((p) => p.source_id as number))] },
            organization_id: { in: [...new Set(pending.map((p) => p.organization_id))] },
          },
          select: { id: true, organization_id: true, order_number: true },
        })
      : [];

  return payables.map((p) => ({
    ...p,
    source_number: needs_number(p)
      ? (orders.find((o) => o.id === p.source_id && o.organization_id === p.organization_id)
          ?.order_number ?? null)
      : null,
  }));
}
