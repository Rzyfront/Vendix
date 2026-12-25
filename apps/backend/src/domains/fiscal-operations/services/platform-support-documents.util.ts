import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { vendorSupportTransmissionOutcome } from '../../superadmin/invoicing/vendor-support-documents/vendor-support-transmission-state';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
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
