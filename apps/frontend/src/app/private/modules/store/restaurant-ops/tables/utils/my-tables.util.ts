import { Table } from '../interfaces';

/**
 * Mesas con cuenta abierta por el usuario indicado: las que está atendiendo.
 * Una cuenta abierta por el cliente desde el QR no tiene quien la abrió, así que
 * no es de nadie.
 */
export function tablesOpenedBy(
  tables: Table[],
  userId: number | string | null | undefined,
): Table[] {
  if (userId == null) return [];
  const id = Number(userId);
  return tables.filter((table) => {
    const openedBy = table.active_session?.opened_by;
    return openedBy != null && Number(openedBy) === id;
  });
}
