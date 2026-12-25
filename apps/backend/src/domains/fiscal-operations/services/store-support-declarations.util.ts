import { Prisma } from '@prisma/client';
import { LOCKED_DECLARATION_STATUSES } from './fiscal-declaration-status.util';

/**
 * Declaraciones aprobadas o presentadas que ya incluyen el documento soporte de
 * una tienda: una nota de ajuste no las recalcula. Se buscan por sus renglones
 * guardados: el IVA guarda el documento, las retenciones su fila y la renta las
 * líneas del asiento.
 */
export async function findClosedDeclarationsOfInvoice(
  client: Pick<
    Prisma.TransactionClient,
    | 'tax_declaration_drafts'
    | 'withholding_calculations'
    | 'accounting_entry_lines'
  >,
  invoice: { id: number; organization_id: number; accounting_entity_id: number },
) {
  const [withholdings, entry_lines] = await Promise.all([
    client.withholding_calculations.findMany({
      where: { invoice_id: invoice.id },
      select: { id: true },
    }),
    client.accounting_entry_lines.findMany({
      where: {
        entry: {
          organization_id: invoice.organization_id,
          source_type: 'support_document.accepted',
          source_id: invoice.id,
        },
      },
      select: { id: true },
    }),
  ]);
  const ids = (rows: { id: number }[]) => ({ in: rows.map((row) => row.id) });
  return client.tax_declaration_drafts.findMany({
    where: {
      organization_id: invoice.organization_id,
      accounting_entity_id: invoice.accounting_entity_id,
      status: { in: LOCKED_DECLARATION_STATUSES },
      lines: {
        some: {
          OR: [
            { source_type: 'invoice', source_id: invoice.id },
            {
              source_type: 'withholding_calculation',
              source_id: ids(withholdings),
            },
            { source_type: 'accounting_entry_line', source_id: ids(entry_lines) },
          ],
        },
      },
    },
    select: {
      id: true,
      declaration_type: true,
      status: true,
      period_start: true,
      period_end: true,
    },
    orderBy: [{ period_start: 'asc' }, { id: 'asc' }],
  });
}
