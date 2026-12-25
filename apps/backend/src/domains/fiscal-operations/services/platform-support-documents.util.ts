import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { vendorSupportTransmissionOutcome } from '../../superadmin/invoicing/vendor-support-documents/vendor-support-transmission-state';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
import { LOCKED_DECLARATION_STATUSES } from './fiscal-declaration-status.util';
import { buildDateRangeFilter } from './fiscal-period.util';

/**
 * QUI-1377 — documentos soporte de la plataforma (compras de Vendix) aprobados
 * y no anulados, con fecha de compra en el período. No crean fila en `invoices`
 * ni en `withholding_calculations`: el borrador los lee de aquí, así que anular
 * uno lo saca solo. Para cualquier otra empresa no hay ninguno.
 */
export async function loadPlatformSupportDocuments(
  prisma: GlobalPrismaService,
  platformOrg: PlatformOrgService,
  context: Pick<
    FiscalOperationsContext,
    'organization_id' | 'accounting_entity_id'
  >,
  period: { period_start: Date; period_end: Date },
) {
  // Primero solo el id: un comercio no depende de que la plataforma esté completa.
  if (
    (await platformOrg.getPlatformOrganizationId()) !== context.organization_id
  ) {
    return [];
  }
  const platform = await platformOrg.getPlatformContext();
  // La tienda propia de la plataforma tiene otra entidad y otros libros.
  if (platform?.accounting_entity_id !== context.accounting_entity_id) return [];

  const documents = await prisma.vendor_support_documents.findMany({
    where: {
      organization_id: context.organization_id,
      status: { in: ['approved', 'paid'] },
      issue_date: buildDateRangeFilter(period.period_start, period.period_end),
    },
    select: {
      id: true,
      invoice_number: true,
      issue_date: true,
      vendor_name: true,
      vendor_nit: true,
      subtotal: true,
      tax_amount: true,
      total: true,
      withholdings: true,
    },
    orderBy: [{ issue_date: 'asc' }, { id: 'asc' }],
  });
  if (!documents.length) return [];

  const transmissions = await prisma.fiscal_transmissions.findMany({
    where: {
      organization_id: context.organization_id,
      source_type: 'vendor_support_document',
      source_id: { in: documents.map((document) => document.id) },
    },
    select: {
      source_id: true,
      transmission_status: true,
      dian_status: true,
      error_code: true,
      sent_at: true,
      provider_response: true,
    },
    orderBy: { created_at: 'asc' },
  });
  const by_document = new Map(transmissions.map((row) => [row.source_id, row]));

  return documents.map((document) => {
    const transmission = by_document.get(document.id) ?? null;
    return {
      ...document,
      tax_amount: new Prisma.Decimal(document.tax_amount ?? 0),
      base_amount: new Prisma.Decimal(document.subtotal ?? document.total),
      withholdings: (document.withholdings ??
        []) as unknown as Array<WithholdingLine & { name?: string | null }>,
      dian_status: transmission?.dian_status ?? null,
      /** Aceptado en producción: una prueba en Sandbox no da derecho a IVA. */
      dian_accepted:
        vendorSupportTransmissionOutcome(transmission) === 'accepted',
    };
  });
}

/**
 * Declaraciones aprobadas o presentadas que ya incluyen la compra: anularla no
 * las recalcula. Se buscan por sus renglones guardados, no por la fecha. IVA y
 * retenciones guardan el documento; la renta, las líneas de su asiento.
 */
export async function findClosedDeclarationsOfSupportDocument(
  client: Pick<
    Prisma.TransactionClient,
    'tax_declaration_drafts' | 'accounting_entry_lines'
  >,
  document: { id: number; organization_id: number },
  approved_entry_id: number | null,
) {
  const entry_lines = approved_entry_id
    ? await client.accounting_entry_lines.findMany({
        where: { entry_id: approved_entry_id },
        select: { id: true },
      })
    : [];
  return client.tax_declaration_drafts.findMany({
    where: {
      organization_id: document.organization_id,
      status: { in: LOCKED_DECLARATION_STATUSES },
      lines: {
        some: {
          OR: [
            { source_type: 'vendor_support_document', source_id: document.id },
            ...(entry_lines.length
              ? [
                  {
                    source_type: 'accounting_entry_line',
                    source_id: { in: entry_lines.map((line) => line.id) },
                  },
                ]
              : []),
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
