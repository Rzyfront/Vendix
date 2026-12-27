import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';

export interface LineSerial {
  id: number;
  serial_number: string;
}

/** Serials dispatched on each remisión line; lines without serials are absent. */
export async function loadLineSerials(
  prisma: Pick<StorePrismaService, 'sales_document_serials'>,
  item_ids: number[],
): Promise<Map<number, LineSerial[]>> {
  const byLine = new Map<number, LineSerial[]>();
  if (item_ids.length === 0) return byLine;
  const links = await prisma.sales_document_serials.findMany({
    where: {
      document_item_type: 'dispatch_note_item',
      document_item_id: { in: item_ids },
    },
    select: {
      document_item_id: true,
      serial: { select: { id: true, serial_number: true } },
    },
    orderBy: { id: 'asc' },
  });
  for (const link of links) {
    const own = byLine.get(link.document_item_id);
    if (own) own.push(link.serial);
    else byLine.set(link.document_item_id, [link.serial]);
  }
  return byLine;
}
