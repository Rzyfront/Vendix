import { Prisma } from '@prisma/client';

import {
  AdjustableDocument,
  AdjustmentSnapshot,
  remainingOf,
} from './vendor-support-adjustment.rules';
import {
  VendorSupportTransmissionOutcome,
  vendorSupportTransmissionOutcome,
} from './vendor-support-transmission-state';

/** Transmisiones de nota de ajuste; su `source_id` es el documento soporte. */
export const ADJUSTMENT_SOURCE_TYPE = 'vendor_support_adjustment';

export interface AdjustmentRecord {
  id: number;
  document_id: number;
  row: Prisma.fiscal_transmissionsGetPayload<object>;
  evidence_id: number;
  snapshot: AdjustmentSnapshot;
  /** `accepted` es solo producción: una prueba en Sandbox no cambia nada. */
  outcome: VendorSupportTransmissionOutcome;
}

/** Notas de ajuste de esos documentos, de la primera a la última. */
export async function loadAdjustments(
  client: Pick<Prisma.TransactionClient, 'fiscal_transmissions'>,
  organization_id: number,
  document_ids?: number[],
): Promise<AdjustmentRecord[]> {
  const rows = await client.fiscal_transmissions.findMany({
    where: {
      organization_id,
      source_type: ADJUSTMENT_SOURCE_TYPE,
      ...(document_ids && { source_id: { in: document_ids } }),
    },
    include: {
      evidences: {
        where: { evidence_type: 'manual_support' },
        select: { id: true, metadata: true },
      },
    },
    orderBy: { id: 'asc' },
  });
  return rows.flatMap((row) => {
    if (row.source_type !== ADJUSTMENT_SOURCE_TYPE) return [];
    const { evidences, ...transmission } = row;
    const evidence = evidences.find(
      ({ metadata }) =>
        (metadata as { kind?: string } | null)?.kind ===
        'vendor_support_adjustment',
    );
    return evidence
      ? [
          {
            id: row.id,
            document_id: row.source_id,
            row: transmission,
            evidence_id: evidence.id,
            snapshot: evidence.metadata as unknown as AdjustmentSnapshot,
            outcome: vendorSupportTransmissionOutcome(row),
          },
        ]
      : [];
  });
}

export const isAcceptedAdjustment = (note: AdjustmentRecord) =>
  note.outcome === 'accepted';

/**
 * Lleva al documento las notas que la DIAN ya aceptó: queda anulado cuando no le
 * resta valor. Se llama con la fila del documento bloqueada; repetirlo no hace
 * nada. `paid` se guarda aquí porque después el documento puede cambiar.
 */
export async function applyAcceptedAdjustments(
  tx: Prisma.TransactionClient,
  doc: AdjustableDocument & {
    id: number;
    organization_id: number;
    status: string;
  },
): Promise<void> {
  const accepted = (
    await loadAdjustments(tx, doc.organization_id, [doc.id])
  ).filter(isAcceptedAdjustment);
  const pending = accepted.filter((note) => !note.snapshot.applied);
  if (!pending.length) return;
  for (const note of pending) {
    const snapshot: AdjustmentSnapshot = {
      ...note.snapshot,
      applied: {
        at: new Date().toISOString(),
        paid: doc.status === 'paid',
      },
    };
    await tx.fiscal_evidences.update({
      where: { id: note.evidence_id },
      data: { metadata: snapshot as unknown as Prisma.InputJsonValue },
    });
  }
  const { is_zero } = remainingOf(
    doc,
    accepted.map((note) => note.snapshot),
  );
  if (is_zero && (doc.status === 'approved' || doc.status === 'paid')) {
    await tx.vendor_support_documents.update({
      where: { id: doc.id },
      data: { status: 'void', updated_at: new Date() },
    });
  }
}
