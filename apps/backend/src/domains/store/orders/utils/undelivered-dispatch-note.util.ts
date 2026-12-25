import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';

/** Remisión de salida que todavía se puede entregar. */
export const UNDELIVERED_DISPATCH_NOTE_WHERE = {
  direction: 'outbound',
  status: { in: ['draft', 'confirmed'] },
} satisfies Prisma.dispatch_notesWhereInput;

/**
 * QUI-1311 — ¿la orden tiene una remisión de salida sin entregar? Esté o no en
 * una planilla de despacho, todavía se puede entregar y recaudar: ni la parada
 * ni la remisión miran el estado de la orden, así que el cobro quedaría en una
 * orden cancelada, o pagaría los ítems nuevos de una que se volvió a usar.
 * Liberar la parada no basta (la remisión puede entrar a otra planilla):
 * anular la remisión sí, y de paso libera su parada.
 */
export async function hasUndeliveredDispatchNote(
  prisma: Pick<StorePrismaService, 'dispatch_notes'>,
  orderId: number,
): Promise<boolean> {
  const note = await prisma.dispatch_notes.findFirst({
    where: { ...UNDELIVERED_DISPATCH_NOTE_WHERE, order_id: orderId },
    select: { id: true },
  });
  return note != null;
}
