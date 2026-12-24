import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { findUncreditedInvoices } from './uncredited-invoices.util';

/**
 * Bloqueo por factura — con un documento de venta VIGENTE (`validated`,
 * `sent`, `accepted`, `rejected`) las líneas, precios, descuentos y envío de
 * la orden quedan congelados: la corrección es la nota crédito. Borradores
 * (sin número) y `cancelled`/`voided` no bloquean. Abonos, despacho y notas
 * no pasan por aquí.
 */
export async function assertOrderNotInvoiceLocked(
  prisma: Pick<StorePrismaService, 'invoices'>,
  orderId: number,
): Promise<void> {
  const invoice = await findOrderInvoiceLock(prisma, orderId);
  if (invoice) {
    throw new VendixHttpException(
      ErrorCodes.ORD_INVOICED_LOCKED_001,
      undefined,
      { invoice_id: invoice.id, invoice_status: invoice.status },
    );
  }
}

/** Read-only twin of {@link assertOrderNotInvoiceLocked} for action hints. */
export async function isOrderInvoiceLocked(
  prisma: Pick<StorePrismaService, 'invoices'>,
  orderId: number,
): Promise<boolean> {
  return (await findOrderInvoiceLock(prisma, orderId)) != null;
}

function findOrderInvoiceLock(
  prisma: Pick<StorePrismaService, 'invoices'>,
  orderId: number,
) {
  return prisma.invoices.findFirst({
    where: {
      order_id: orderId,
      invoice_type: {
        in: ['sales_invoice', 'export_invoice', 'pos_equivalent_document'],
      },
      status: { in: ['validated', 'sent', 'accepted', 'rejected'] },
      financial_account_id: null,
    },
    select: { id: true, status: true },
    orderBy: { id: 'desc' },
  });
}

/**
 * QUI-1311 — factura que impide volver a abrir una orden sin ítems activos.
 * Además de las vigentes cuenta el borrador: tiene los ítems que ya se
 * cancelaron o devolvieron. La usan el botón «Modificar» y el guardado.
 */
export async function findReopenInvoiceBlock(
  prisma: Pick<StorePrismaService, 'invoices'>,
  orderId: number,
): Promise<'issued' | 'draft' | null> {
  const invoices = await prisma.invoices.findMany({
    where: {
      order_id: orderId,
      invoice_type: {
        in: ['sales_invoice', 'export_invoice', 'pos_equivalent_document'],
      },
      status: { notIn: ['voided', 'cancelled'] },
      financial_account_id: null,
    },
    select: { status: true },
  });
  if (invoices.length === 0) return null;
  return invoices.some((invoice) => invoice.status !== 'draft') ? 'issued' : 'draft';
}

export type ReplacementInvoiceBlock = 'issued' | 'not_creditable' | 'draft';

/**
 * QUI-1341 — factura que impide reemplazar una venta a crédito sin ítems
 * activos. Una factura que su nota crédito ya cubrió completa no está vigente y
 * no bloquea. La rechazada por la DIAN y el documento equivalente POS sí, con su
 * propio motivo (`not_creditable`): no tienen nota crédito que los cierre.
 */
export async function findReplacementInvoiceBlock(
  prisma: Pick<StorePrismaService, 'invoices'>,
  order: { id: number; store_id: number },
): Promise<ReplacementInvoiceBlock | null> {
  const invoices = await prisma.invoices.findMany({
    where: {
      order_id: order.id,
      invoice_type: {
        in: ['sales_invoice', 'export_invoice', 'pos_equivalent_document'],
      },
      status: { notIn: ['voided', 'cancelled'] },
    },
    select: { status: true, invoice_type: true },
  });
  const issued = invoices.filter((invoice) => invoice.status !== 'draft');
  const creditable = (invoice: (typeof invoices)[number]) =>
    invoice.invoice_type !== 'pos_equivalent_document' &&
    ['accepted', 'validated', 'sent'].includes(invoice.status);
  if (issued.some((invoice) => !creditable(invoice))) return 'not_creditable';
  if (issued.length > 0 && (await findUncreditedInvoices(prisma, order)).length > 0) return 'issued';
  return invoices.length > issued.length ? 'draft' : null;
}
