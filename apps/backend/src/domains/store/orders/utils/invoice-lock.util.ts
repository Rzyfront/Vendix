import type { Prisma, invoice_status_enum, invoice_type_enum } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { findUncreditedInvoices } from './uncredited-invoices.util';

/** Documentos que llevan el titular de la venta. */
const TITULAR_INVOICE_TYPES = [
  'sales_invoice',
  'export_invoice',
  'pos_equivalent_document',
] satisfies invoice_type_enum[];
const LOCKING_INVOICE_STATUSES = [
  'validated',
  'sent',
  'accepted',
  'rejected',
] satisfies invoice_status_enum[];

/** Para contar las que bloquean dentro de la lectura de la orden (`_count`), sin otra consulta. */
export const LOCKING_INVOICE_WHERE = {
  invoice_type: { in: TITULAR_INVOICE_TYPES },
  status: { in: LOCKING_INVOICE_STATUSES },
  financial_account_id: null,
} satisfies Prisma.invoicesWhereInput;

/** La factura viva del titular, también en borrador: ya lleva escrito quién compró. */
export const LIVE_TITULAR_INVOICE_WHERE = {
  invoice_type: { in: TITULAR_INVOICE_TYPES },
  status: { notIn: ['voided', 'cancelled'] },
  financial_account_id: null,
} satisfies Prisma.invoicesWhereInput;

type InvoiceRow = {
  invoice_type: string;
  status: string;
  financial_account_id: number | null;
};

/** Factura del titular; las de una cuenta dividida no cuentan. */
export function isTitularInvoice(row: InvoiceRow): boolean {
  return (
    row.financial_account_id == null &&
    (TITULAR_INVOICE_TYPES as string[]).includes(row.invoice_type)
  );
}

/** Mismo criterio que {@link isOrderInvoiceLocked}, sobre una fila ya leída. */
export function isLockingInvoice(row: InvoiceRow): boolean {
  return (
    isTitularInvoice(row) &&
    (LOCKING_INVOICE_STATUSES as string[]).includes(row.status)
  );
}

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
    where: { order_id: orderId, ...LOCKING_INVOICE_WHERE },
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
    where: { order_id: orderId, ...LIVE_TITULAR_INVOICE_WHERE },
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
      invoice_type: { in: TITULAR_INVOICE_TYPES },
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
