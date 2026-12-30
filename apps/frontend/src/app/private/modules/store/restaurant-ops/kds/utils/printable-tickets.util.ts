interface TicketRow {
  kitchen_ticket_id: number;
  status: string;
  is_delivery_only?: boolean;
  kitchen_ticket?: { status?: string } | null;
}

/**
 * Tickets que imprime «Imprimir comanda»: los de los platos primero y luego las
 * hojas con productos que no se preparan (`kitchen_paper_ticket_ids`, QUI-1507).
 *
 * QUI-1518 — en híbrida, lo que solo está «Por entregar» en el KDS no es una
 * comanda: sale en papel si se eligió para el papel. Si la orden no tiene nada
 * más, se conserva para que quien toque el botón pueda imprimirlo.
 */
export function printableKitchenTicketIds(
  items: ReadonlyArray<{ kitchen_ticket_items?: readonly TicketRow[] | null }>,
  paperTicketIds: readonly number[] | null | undefined,
  isHybridKitchen: boolean,
): number[] {
  const rows = items
    .flatMap((item) => item.kitchen_ticket_items ?? [])
    .filter((row) => row.status !== 'cancelled' && row.kitchen_ticket?.status !== 'cancelled');
  const idsOf = (list: readonly TicketRow[]) => [
    ...new Set([...list.map((row) => row.kitchen_ticket_id), ...(paperTicketIds ?? [])]),
  ];
  const sheets = idsOf(isHybridKitchen ? rows.filter((row) => !row.is_delivery_only) : rows);
  return sheets.length > 0 ? sheets : idsOf(rows);
}
