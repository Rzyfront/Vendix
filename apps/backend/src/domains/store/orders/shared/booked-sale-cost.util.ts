import type { Prisma } from '@prisma/client';
import { lineAddonsNote, lineAddonsSold } from '../../kitchen-fire/addon-return';

/** Notas del movimiento de las ventas que sacan inventario sin asiento de costo. */
export const ITEM_DELIVERY_NOTE = 'Entrega de item de orden';
export const DIGITAL_PAYMENT_SALE_NOTE = 'POS Sale (pago digital confirmado)';
export const SPLIT_ACCOUNTS_SALE_NOTE = 'POS Sale (cuentas financieras cobradas)';
const UNBOOKED_SALE_NOTES = [
  ITEM_DELIVERY_NOTE,
  DIGITAL_PAYMENT_SALE_NOTE,
  SPLIT_ACCOUNTS_SALE_NOTE,
];

/** ¿Esta línea salió del inventario sin que su costo llegara a Contabilidad? */
async function leftWithoutCostEntry(
  tx: Prisma.TransactionClient,
  line: { id: number; addons_consumed_at: Date | null },
): Promise<boolean> {
  const notesOf = async (where: Prisma.inventory_transactionsWhereInput) =>
    (
      await tx.inventory_transactions.findMany({
        where: { ...where, quantity_change: { lt: 0 } },
        select: { notes: true },
      })
    ).map((row) => row.notes ?? '');

  const own = await notesOf({ order_item_id: line.id });
  // Un combo agrega su nombre después de la nota.
  if (own.some((note) => UNBOOKED_SALE_NOTES.some((sale) => note.startsWith(sale)))) return true;
  if (!line.addons_consumed_at) return false;
  const addon_notes = UNBOOKED_SALE_NOTES.map((sale) => lineAddonsNote(line.id, sale));
  return (await notesOf(lineAddonsSold(line))).some((note) => addon_notes.includes(note));
}

/**
 * QUI-1419 — del costo de lo que vuelve a la bodega, la parte que Contabilidad sí tiene
 * como costo de venta. Se mira por línea: en un mismo pedido unas salen con asiento y
 * otras no, y restar un costo que nunca se cargó dejaría el costo de ventas negativo.
 *
 * Una reposición (QUI-1402) siempre lleva su asiento, aunque la venta no lo tuviera: esas
 * unidades sí devuelven su costo. Se toman de últimas, después de las de la venta.
 */
export async function bookedPartOfReturnedCost(
  tx: Prisma.TransactionClient,
  line: { id: number; quantity: unknown; addons_consumed_at: Date | null },
  back: {
    units: number;
    /** Unidades de la línea que ya habían vuelto a la bodega y no se repusieron. */
    units_before: number;
    cost: number;
  },
): Promise<number> {
  if (back.cost <= 0 || back.units <= 0 || !(await leftWithoutCostEntry(tx, line))) {
    return back.cost;
  }
  const replacements =
    (await tx.order_return_decisions?.findMany({
      where: { order_item_id: line.id, replacement_status: 'delivered' },
      select: { quantity: true },
    })) ?? [];
  const replaced = replacements.reduce((sum, row) => sum + row.quantity, 0);
  const from_sale = Math.max(0, Number(line.quantity) - replaced - back.units_before);
  return (back.cost * Math.max(0, back.units - from_sale)) / back.units;
}
