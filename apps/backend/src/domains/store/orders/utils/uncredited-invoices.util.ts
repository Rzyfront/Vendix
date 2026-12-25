import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { RETAINED_TOLERANCE } from '../shared/emptied-order.util';

export interface UncreditedInvoice {
  id: number;
  invoice_number: string | null;
  /** Valor facturado que ninguna nota crédito aceptada cubre. */
  amount: number;
  /** Numerada o enviada, sin respuesta de la DIAN: solo habrá nota crédito que
   * emitir si la acepta. */
  in_progress: boolean;
}

/**
 * QUI-1311 — facturas de la orden, aceptadas o en trámite con la DIAN, que aún
 * tienen valor sin nota crédito. La usan la confirmación de «Cancelar» y el aviso de después. El
 * documento equivalente POS queda fuera: Vendix no le emite nota crédito.
 */
export async function findUncreditedInvoices(
  prisma: Pick<StorePrismaService, 'invoices'>,
  order: { id: number; store_id: number },
): Promise<UncreditedInvoice[]> {
  const invoices = await prisma.invoices.findMany({
    where: {
      order_id: order.id,
      store_id: order.store_id,
      invoice_type: { in: ['sales_invoice', 'export_invoice'] },
      status: { in: ['accepted', 'validated', 'sent'] },
    },
    select: { id: true, invoice_number: true, total_amount: true, status: true },
  });
  if (invoices.length === 0) return [];
  const notes = await prisma.invoices.findMany({
    where: {
      related_invoice_id: { in: invoices.map((invoice) => invoice.id) },
      invoice_type: 'credit_note',
      status: 'accepted',
    },
    select: { related_invoice_id: true, total_amount: true },
  });
  return invoices.flatMap((invoice) => {
    const open = notes
      .filter((note) => note.related_invoice_id === invoice.id)
      .reduce(
        (rest, note) => rest.minus(note.total_amount ?? 0),
        new Prisma.Decimal(invoice.total_amount ?? 0),
      );
    if (open.lte(RETAINED_TOLERANCE)) return [];
    return [{
      id: invoice.id,
      invoice_number: invoice.invoice_number,
      amount: open.toNumber(),
      in_progress: invoice.status !== 'accepted',
    }];
  });
}
