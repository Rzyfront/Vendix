import type {
  InventoryAction,
  OrderItem,
  ReturnDecision,
  ReturnLineOptions,
} from '../../interfaces/order.interface';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';

/** Lo que se elige en pantalla. «Una parte» del dinero se envía como `partial_refund`. */
export type ReturnChoice = Exclude<ReturnDecision, 'partial_refund'>;

export interface ReturnItemState {
  orderItem: OrderItem;
  selected: boolean;
  quantity: number;
  maxQuantity: number;
  alreadyRefunded: number;
  /** Nada viene marcado: lo elige la persona. */
  decision: ReturnChoice | null;
  inventoryAction: InventoryAction | null;
  locationId: number | null;
  /** Lo que permite el servidor para esta línea. */
  limits: ReturnLineOptions;
  /** El servidor dijo que no alcanza (combos y platos no se saben antes). */
  isOutOfStock: boolean;
  replaceLater: boolean;
  /** Solo se devuelve una parte de su dinero. */
  isPart?: boolean;
  returnedSerialIds: number[];
  replacementSerialIds: number[];
  // CP-REFUND-FLOW-REDESIGN paso 6/8 — un plato ya disparado (`isFiredDish`) devuelve sus
  // insumos a stock, los registra como merma (con motivo) o los deja como costo de venta.
  // `dishReason` solo viaja con la baja.
  isPreparedDish: boolean;
  isFiredDish: boolean;
  dishReason: string;
}

/** Por qué el dinero no se puede devolver, o `null`. */
export interface MoneyBlocks {
  refund: string | null;
  store_credit: string | null;
}

export const RETURN_CHOICES: readonly { value: ReturnChoice; label: string; icon: IconName }[] = [
  { value: 'refund', label: 'Devolver el dinero', icon: 'banknote' },
  { value: 'replace', label: 'Reponer el producto', icon: 'refresh-cw' },
  { value: 'store_credit', label: 'Dejar saldo a favor', icon: 'wallet' },
  { value: 'customer_assumes', label: 'El cliente lo asume', icon: 'user-check' },
];

export const PRODUCT_ACTIONS: readonly { value: InventoryAction; icon: IconName }[] = [
  { value: 'restock', icon: 'package-check' },
  { value: 'write_off', icon: 'trash-2' },
  { value: 'no_return', icon: 'x' },
];

/** Lo que volvió con la ruta lo descuenta el reembolso; lo de una remisión a mano ya viene restado. */
const returnableOf = ({ decision, limits, isPart }: ReturnItemState): number =>
  isPart || decision === 'replace' || decision === 'customer_assumes' ? limits.held : limits.returnable;

export function productActionLabel(item: ReturnItemState, action: InventoryAction): string {
  if (action === 'restock') return 'Vuelve a la venta';
  if (action === 'write_off') return 'Está dañado';
  if (item.isPart && !item.limits.is_delivered) return 'Sigue en el pedido';
  if (item.quantity > returnableOf(item)) return 'Ya está en la tienda';
  return item.decision === 'customer_assumes' ? 'Se lo queda el cliente' : 'No volvió';
}

/** Por qué no se puede elegir esa opción. El motivo de la devolución nunca cuenta. */
export function blockedChoice(
  item: ReturnItemState,
  choice: ReturnChoice,
  money: MoneyBlocks,
): string | null {
  if (choice === 'refund' || choice === 'store_credit') return money[choice];
  if (!item.limits.is_delivered) return 'Todavía no se ha entregado.';
  return item.quantity > item.limits.decidable
    ? 'Ya volvió con una remisión: repónlo desde esa devolución.'
    : null;
}

export function blockedAction(item: ReturnItemState, action: InventoryAction): boolean {
  const is_back = item.quantity > returnableOf(item);
  if (action !== 'no_return') return is_back || (item.isPart === true && !item.limits.is_delivered);
  // Devolver todo el dinero de lo que no ha salido lo deja en la tienda: no puede «no volver».
  return !item.limits.is_delivered && !item.isPart && !item.isPreparedDish && !is_back;
}

/** No alcanza para reponer ahora. Lo que vuelve a la venta cuenta como existencia. */
export function isShort(item: ReturnItemState): boolean {
  if (item.decision !== 'replace') return false;
  if (item.isOutOfStock) return true;
  const { replaceable, is_serialized } = item.limits;
  if (replaceable === null) return false;
  const back = item.inventoryAction === 'restock' && !is_serialized ? item.quantity : 0;
  return replaceable + back < item.quantity;
}

export const serialsNeeded = (item: ReturnItemState): number =>
  item.quantity * item.limits.serials_per_unit;

/** Hay que decir cuáles son: el cliente tiene más de los que devuelve o le reponen. */
export const asksReturnedSerials = (item: ReturnItemState): boolean =>
  (item.isPart || item.decision === 'replace' || item.decision === 'customer_assumes') &&
  item.inventoryAction !== null &&
  (item.decision === 'replace' || item.inventoryAction !== 'no_return') &&
  item.limits.sold_serials.length > serialsNeeded(item);

export const asksReplacementSerials = (item: ReturnItemState): boolean =>
  item.decision === 'replace' && item.limits.is_serialized && !isShort(item);

export function isDecided(item: ReturnItemState, money: MoneyBlocks): boolean {
  if (!item.decision || blockedChoice(item, item.decision, money)) return false;
  if (!item.inventoryAction || blockedAction(item, item.inventoryAction)) return false;
  if (item.inventoryAction !== 'no_return' && item.locationId === null) return false;
  if (isShort(item) && !item.replaceLater) return false;
  const needed = serialsNeeded(item);
  if (asksReturnedSerials(item) && item.returnedSerialIds.length !== needed) return false;
  return !asksReplacementSerials(item) || item.replacementSerialIds.length === needed;
}

/** «2 × Camiseta, 1 × Gorra». */
export const namesOf = (items: readonly ReturnItemState[]): string =>
  items.map((item) => `${item.quantity} × ${item.orderItem.product_name}`).join(', ');
