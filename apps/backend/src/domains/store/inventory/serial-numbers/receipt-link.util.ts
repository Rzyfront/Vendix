import { sales_document_item_type_enum } from '@prisma/client';

interface SerialLinkReader {
  sales_document_serials: { findMany: (args: any) => Promise<any[]> };
  dispatch_note_items: { findMany: (args: any) => Promise<any[]> };
}

/**
 * QUI-1424 — documentos a los que están enlazados unos seriales. El de la compra
 * con la que entraron (`receipt`) solo dice de dónde vienen: no los compromete.
 * Cualquier otro (`committed`) sí: venta, remisión de salida, traslado.
 */
export async function splitSerialLinks(
  db: SerialLinkReader,
  serial_ids: number[],
): Promise<{ receipt: number[]; committed: number[] }> {
  const links: Array<{
    id: number;
    document_item_type: sales_document_item_type_enum;
    document_item_id: number;
  }> = serial_ids.length
    ? await db.sales_document_serials.findMany({
        where: { serial_number_id: { in: serial_ids } },
        select: { id: true, document_item_type: true, document_item_id: true },
      })
    : [];
  const isNoteLink = (link: (typeof links)[number]) =>
    link.document_item_type === sales_document_item_type_enum.dispatch_note_item;
  const note_item_ids = links.filter(isNoteLink).map((l) => l.document_item_id);
  const receiptLines: Array<{ id: number }> = note_item_ids.length
    ? await db.dispatch_note_items.findMany({
        where: {
          id: { in: note_item_ids },
          dispatch_note: { direction: 'inbound', subtype: 'purchase_receipt' },
        },
        select: { id: true },
      })
    : [];
  const lineIds = new Set(receiptLines.map((line) => line.id));
  const receipt: number[] = [];
  const committed: number[] = [];
  for (const link of links) {
    const fromReceipt = isNoteLink(link) && lineIds.has(link.document_item_id);
    (fromReceipt ? receipt : committed).push(link.id);
  }
  return { receipt, committed };
}
