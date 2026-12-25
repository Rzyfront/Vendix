import { Prisma, tax_declaration_type_enum } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { vendorSupportTransmissionOutcome } from '../../superadmin/invoicing/vendor-support-documents/vendor-support-transmission-state';
import {
  ADJUSTMENT_SOURCE_TYPE,
  AdjustmentRecord,
  isAcceptedAdjustment,
  loadAdjustments,
} from '../../superadmin/invoicing/vendor-support-documents/vendor-support-adjustment.records';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
import { LOCKED_DECLARATION_STATUSES } from './fiscal-declaration-status.util';
import { buildDateRangeFilter } from './fiscal-period.util';

/** Una compra de la plataforma, o la nota que la ajusta con valores negativos. */
interface PlatformSupportRow {
  id: number;
  source_type: 'vendor_support_document' | typeof ADJUSTMENT_SOURCE_TYPE;
  /** Cómo se nombra en el renglón de la declaración. */
  label: string;
  invoice_number: string;
  issue_date: Date;
  vendor_name: string;
  vendor_nit: string;
  tax_amount: Prisma.Decimal;
  base_amount: Prisma.Decimal;
  withholdings: Array<WithholdingLine & { name?: string | null }>;
  dian_status: string | null;
  /** Aceptado en producción: una prueba en Sandbox no da derecho a IVA. */
  dian_accepted: boolean;
}

/**
 * QUI-1377 — documentos soporte de la plataforma (compras de Vendix) aprobados
 * y no anulados, con fecha de compra en el período. No crean fila en `invoices`
 * ni en `withholding_calculations`: el borrador los lee de aquí, así que anular
 * uno lo saca solo. Para cualquier otra empresa no hay ninguno.
 *
 * QUI-1381 — uno que anuló o corrigió una nota de ajuste sigue en su período con
 * su valor completo, y la nota resta en el período de su propia fecha: así no
 * cambia lo que ya se declaró.
 */
export async function loadPlatformSupportDocuments(
  prisma: GlobalPrismaService,
  platformOrg: PlatformOrgService,
  context: Pick<
    FiscalOperationsContext,
    'organization_id' | 'accounting_entity_id'
  >,
  period: { period_start: Date; period_end: Date },
): Promise<PlatformSupportRow[]> {
  // Primero solo el id: un comercio no depende de que la plataforma esté completa.
  if (
    (await platformOrg.getPlatformOrganizationId()) !== context.organization_id
  ) {
    return [];
  }
  const platform = await platformOrg.getPlatformContext();
  // La tienda propia de la plataforma tiene otra entidad y otros libros.
  if (platform?.accounting_entity_id !== context.accounting_entity_id) return [];

  const notes = (
    await loadAdjustments(prisma, context.organization_id)
  ).filter(isAcceptedAdjustment);
  const adjusted = new Set(notes.map((note) => note.document_id));

  const found = await prisma.vendor_support_documents.findMany({
    where: {
      organization_id: context.organization_id,
      status: { in: ['approved', 'paid', 'void'] },
      issue_date: buildDateRangeFilter(period.period_start, period.period_end),
    },
    select: {
      id: true,
      status: true,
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
  const documents = found.filter(
    (document) => document.status !== 'void' || adjusted.has(document.id),
  );
  const adjustments = await adjustmentRows(prisma, context, notes, period);
  if (!documents.length) return adjustments;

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

  const purchases = documents.map((document): PlatformSupportRow => {
    const transmission = by_document.get(document.id) ?? null;
    return {
      ...document,
      source_type: 'vendor_support_document',
      label: 'Documento soporte',
      tax_amount: new Prisma.Decimal(document.tax_amount ?? 0),
      base_amount: new Prisma.Decimal(document.subtotal ?? document.total),
      withholdings: (document.withholdings ??
        []) as unknown as PlatformSupportRow['withholdings'],
      dian_status: transmission?.dian_status ?? null,
      dian_accepted:
        vendorSupportTransmissionOutcome(transmission) === 'accepted',
    };
  });
  return [...purchases, ...adjustments];
}

/** Notas aceptadas con fecha en el período, con sus valores en negativo. */
async function adjustmentRows(
  prisma: GlobalPrismaService,
  context: Pick<FiscalOperationsContext, 'organization_id'>,
  notes: Awaited<ReturnType<typeof loadAdjustments>>,
  period: { period_start: Date; period_end: Date },
): Promise<PlatformSupportRow[]> {
  const range = buildDateRangeFilter(period.period_start, period.period_end);
  const day = (note: (typeof notes)[number]) =>
    new Date(`${note.snapshot.issue_date}T00:00:00.000Z`);
  const own = notes.filter(
    (note) => day(note) >= range.gte && day(note) < range.lt,
  );
  if (!own.length) return [];
  const vendors = await prisma.vendor_support_documents.findMany({
    where: {
      organization_id: context.organization_id,
      id: { in: own.map((note) => note.document_id) },
    },
    select: { id: true, vendor_name: true, vendor_nit: true },
  });
  return own.flatMap((note): PlatformSupportRow[] => {
    const vendor = vendors.find((doc) => doc.id === note.document_id);
    if (!vendor) return [];
    const { snapshot } = note;
    return [
      {
        id: note.id,
        source_type: ADJUSTMENT_SOURCE_TYPE,
        label: 'Nota de ajuste a documento soporte',
        invoice_number: note.row.document_number,
        issue_date: day(note),
        vendor_name: vendor.vendor_name,
        vendor_nit: vendor.vendor_nit,
        tax_amount: new Prisma.Decimal(snapshot.tax_amount).negated(),
        base_amount: new Prisma.Decimal(snapshot.subtotal).negated(),
        withholdings: snapshot.withholdings
          .filter((line) => line.amount > 0)
          .map((line) => ({
            ...line,
            base: -line.base,
            amount: -line.amount,
          })),
        dian_status: note.row.dian_status,
        dian_accepted: true,
      },
    ];
  });
}

const closed_declaration_select = {
  id: true,
  declaration_type: true,
  status: true,
  period_start: true,
  period_end: true,
} as const;

/** Qué declaración baja con cada retención de la nota. */
const WITHHOLDING_DECLARATIONS: Record<string, tax_declaration_type_enum> = {
  retefuente: 'withholding',
  reteiva: 'reteiva',
  reteica: 'reteica',
};

/**
 * Declaraciones ya aprobadas o presentadas del período de la nota que no la
 * incluyen: pasa cuando la DIAN la confirma tarde. La nota conserva su fecha,
 * así que su IVA y sus retenciones no restan en ninguna otra.
 */
export async function findClosedDeclarationsMissingAdjustment(
  client: Pick<Prisma.TransactionClient, 'tax_declaration_drafts'>,
  { id, row, snapshot }: AdjustmentRecord,
) {
  const types = snapshot.withholdings
    .filter((line) => line.amount > 0)
    .flatMap((line) => WITHHOLDING_DECLARATIONS[line.withholding_type] ?? []);
  if (Number(snapshot.tax_amount) > 0) types.push('vat');
  if (!types.length) return [];
  const day = new Date(`${snapshot.issue_date}T00:00:00.000Z`);
  return client.tax_declaration_drafts.findMany({
    where: {
      organization_id: row.organization_id,
      accounting_entity_id: row.accounting_entity_id,
      status: { in: LOCKED_DECLARATION_STATUSES },
      declaration_type: { in: types },
      period_start: { lte: day },
      period_end: { gte: day },
      lines: { none: { source_type: ADJUSTMENT_SOURCE_TYPE, source_id: id } },
    },
    select: closed_declaration_select,
    orderBy: [{ period_start: 'asc' }, { id: 'asc' }],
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
    select: closed_declaration_select,
    orderBy: [{ period_start: 'asc' }, { id: 'asc' }],
  });
}
