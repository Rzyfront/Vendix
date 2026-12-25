import { Prisma } from '@prisma/client';

/** Momento contable de un documento soporte de la plataforma. */
export type SupportDocumentStep = 'approved' | 'paid';

/**
 * QUI-1377 — asientos de un documento soporte de la plataforma. Tienen su propio
 * `source_type`: el id del documento puede coincidir con el de un gasto de la
 * tienda de la misma organización, y con `expense.*` uno tomaba o reversaba el
 * asiento del otro.
 */
export const SUPPORT_DOCUMENT_ENTRIES: Record<
  SupportDocumentStep,
  {
    source_type: string;
    /** Con el que se contabilizaban antes de QUI-1377. */
    legacy_source_type: string;
    reversal: { source_type: string; label: string };
  }
> = {
  approved: {
    source_type: 'vendor_support_document.approved',
    legacy_source_type: 'expense.approved',
    reversal: {
      source_type: 'vendor_support_document.voided',
      label: 'Anulación documento soporte',
    },
  },
  paid: {
    source_type: 'vendor_support_document.paid',
    legacy_source_type: 'expense.paid',
    reversal: {
      source_type: 'vendor_support_document.payment_voided',
      label: 'Anulación pago documento soporte',
    },
  },
};

export function supportDocumentStep(
  source_type: string,
): SupportDocumentStep | null {
  const found = Object.entries(SUPPORT_DOCUMENT_ENTRIES).find(
    ([, entry]) => entry.source_type === source_type,
  );
  return found ? (found[0] as SupportDocumentStep) : null;
}

/**
 * Dónde buscar el asiento, en orden: el propio y, para los documentos
 * anteriores, el que quedó como `expense.*`. Ese último solo vale si no es de
 * una tienda y su total es el del documento; si no, es de un gasto.
 */
export function supportDocumentEntryFilters(
  doc: { id: number; total: Prisma.Decimal | number | string },
  step: SupportDocumentStep,
): Prisma.accounting_entriesWhereInput[] {
  const { source_type, legacy_source_type } = SUPPORT_DOCUMENT_ENTRIES[step];
  return [
    { source_type, source_id: doc.id },
    {
      source_type: legacy_source_type,
      source_id: doc.id,
      store_id: null,
      total_debit: new Prisma.Decimal(doc.total).toDecimalPlaces(2),
    },
  ];
}

/** Código DIAN del documento → el corto que usan los terceros de Vendix. */
const THIRD_PARTY_DOCUMENT_TYPES: Record<string, string> = {
  '21': 'TE',
  '22': 'CE',
  '31': 'NIT',
  '41': 'PASAPORTE',
  '42': 'DIE',
  '47': 'PEP',
};

/** El proveedor vive en el documento, no en `suppliers`: va sin id. */
export function supportDocumentThirdParty(doc: {
  vendor_name: string;
  vendor_nit: string;
  vendor_nit_dv: string | null;
  vendor_document_type: string | null;
}) {
  const type = doc.vendor_document_type;
  return {
    id: null,
    type: 'supplier',
    name: doc.vendor_name,
    tax_id: doc.vendor_nit,
    dv: doc.vendor_nit_dv,
    document_type: type ? (THIRD_PARTY_DOCUMENT_TYPES[type] ?? type) : null,
  };
}

type SupportDocumentVendor = Parameters<typeof supportDocumentThirdParty>[0];

export function sameSupportDocumentVendor(
  a: SupportDocumentVendor,
  b: SupportDocumentVendor,
): boolean {
  return (
    a.vendor_name === b.vendor_name &&
    a.vendor_nit === b.vendor_nit &&
    (a.vendor_nit_dv ?? null) === (b.vendor_nit_dv ?? null) &&
    (a.vendor_document_type ?? null) === (b.vendor_document_type ?? null)
  );
}

/** Asientos ya contabilizados del documento, por si hay que tocarlos juntos. */
export async function findSupportDocumentEntries(
  tx: Pick<Prisma.TransactionClient, 'accounting_entries'>,
  organization_id: number,
  doc: { id: number; total: Prisma.Decimal | number | string },
  steps: SupportDocumentStep[] = ['approved', 'paid'],
) {
  const entries: {
    id: number;
    entry_date: Date;
    accounting_entity_id: number | null;
  }[] = [];
  for (const step of steps) {
    for (const origin of supportDocumentEntryFilters(doc, step)) {
      const found = await tx.accounting_entries.findMany({
        where: { organization_id, ...origin },
        select: { id: true, entry_date: true, accounting_entity_id: true },
      });
      entries.push(...found);
      if (found.length) break;
    }
  }
  return entries;
}

/**
 * Pone al proveedor en todas las líneas de esos asientos. Las cuentas y los
 * valores no cambian: solo de quién es el saldo.
 */
export async function assignSupportDocumentVendor(
  tx: Pick<Prisma.TransactionClient, 'accounting_entry_lines'>,
  entry_ids: number[],
  vendor: SupportDocumentVendor,
): Promise<void> {
  if (!entry_ids.length) return;
  const party = supportDocumentThirdParty(vendor);
  await tx.accounting_entry_lines.updateMany({
    where: { entry_id: { in: entry_ids } },
    data: {
      third_party_id: party.id,
      third_party_type: party.type,
      third_party_name: party.name,
      third_party_tax_id: party.tax_id,
      third_party_dv: party.dv,
      third_party_document_type: party.document_type,
    },
  });
}
