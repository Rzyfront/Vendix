import {
  formatOrderLinePackage,
  formatOrderLineQuantity,
  type OrderLineQuantitySource,
} from '../../orders/utils/order-line-quantity.util';
import { bookingNoteText } from '../../../../../shared/utils/booking-note.util';
import { formatVariantAttributes } from '../../../../../shared/utils/variant-attributes.util';
import type { DispatchTicketItem } from '../models/dispatch-ticket-data.model';

type DispatchLineSource = OrderLineQuantitySource & {
  variant_attributes?: unknown;
  notes?: string | null;
  order_item_options?: ReadonlyArray<{
    option_name?: string | null;
    note?: string | null;
  }> | null;
};

/** El cobro guarda la variante como cadena JSON (`"Talla: M"`, con comillas). */
function unquote(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw.trim().startsWith('"')) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Lo que el respaldo local del tiquete dice de cada línea además del nombre:
 * los mismos textos que arma `dispatch-ticket.provider.ts` en el backend.
 */
export function dispatchTicketLineTexts(
  item: DispatchLineSource,
): Pick<DispatchTicketItem, 'quantityText' | 'details'> {
  const note = bookingNoteText(item.notes);
  const details = [
    formatVariantAttributes(unquote(item.variant_attributes)),
    formatOrderLinePackage(item),
    ...(item.order_item_options ?? [])
      .filter((option) => !!option.option_name?.trim())
      .map((option) => {
        const optionNote = option.note?.trim();
        return `+ ${option.option_name?.trim()}${optionNote ? ` — ${optionNote}` : ''}`;
      }),
    note ? `Nota: ${note}` : '',
  ].filter((line) => line !== '');
  // Solo con unidad («750 g»); una línea por pieza imprime el número de siempre.
  const quantity = formatOrderLineQuantity(item);
  return {
    ...(quantity.includes(' ') ? { quantityText: quantity } : {}),
    details,
  };
}
