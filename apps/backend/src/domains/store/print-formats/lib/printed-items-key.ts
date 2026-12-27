import { createHash } from 'crypto';
import { StandardPrintItem } from '../interfaces/standard-print-data.model';

/**
 * Huella de lo que dicen las líneas de una hoja: qué, cuánto y con qué notas.
 * Vendix Print la guarda para no cambiar el contenido al volver a armar una hoja
 * (los platos entregados o cancelados desaparecen de la comanda). Sin imágenes:
 * sus enlaces se renuevan y no cambian lo pedido.
 */
export function printedItemsKey(items: readonly StandardPrintItem[]): string {
  const lines = items.map((item) => [
    item.product_name,
    item.variant_sku ?? null,
    item.variant_attributes ?? null,
    item.quantity,
    item.notes ?? null,
    item.modifiers ?? [],
    item.addons ?? [],
    item.packaging_label ?? null,
  ]);
  return createHash('sha256').update(JSON.stringify(lines)).digest('hex').slice(0, 32);
}
