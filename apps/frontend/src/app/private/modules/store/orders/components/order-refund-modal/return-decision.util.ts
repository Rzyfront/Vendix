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
  /** Las que faltan y la persona dijo que no van a volver: su dinero sale junto con las demás. */
  lostUnits?: number;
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

/** De las que se pueden elegir, las que ya están en la tienda. */
const inStoreOf = (item: ReturnItemState): number =>
  (!item.isPart && (item.decision === 'replace' || item.decision === 'customer_assumes')
    ? item.limits.decidable
    : item.limits.available) - returnableOf(item);

/** Unas ya están en la tienda y otras no: ninguna respuesta sirve para todas a la vez. */
export interface ReturnSplit {
  in_store: number;
  missing: number;
  /** Las que van en esta devolución. */
  now: number;
  /** Las que necesitan otra devolución. Si no sale su dinero ni se reponen, ninguna. */
  later: number;
  /** Al reponer van primero las que ya están: el cliente queda con todas y no se vuelve a partir. */
  is_store_first: boolean;
}

function partsOf(item: ReturnItemState): ReturnSplit | null {
  // Una parte del dinero de algo sin entregar no mueve el producto.
  if (item.isPart && !item.limits.is_delivered) return null;
  // Las de una remisión no se deciden aquí: esa opción ya dice por qué no se puede.
  if (
    (item.decision === 'replace' || item.decision === 'customer_assumes') &&
    item.quantity > item.limits.decidable
  ) {
    return null;
  }
  const in_store = inStoreOf(item);
  if (item.quantity <= returnableOf(item) || item.quantity <= in_store) return null;
  const missing = item.quantity - in_store;
  const is_store_first = item.decision === 'replace';
  const now = is_store_first ? in_store : missing;
  const later = item.isPart || item.decision === 'customer_assumes' ? 0 : item.quantity - now;
  return { in_store, missing, now, later, is_store_first };
}

/** Lo que falta no va a volver: «no vuelve» sirve para todas. Con otra cantidad hay que decirlo otra vez. */
export function lostSplitOf(item: ReturnItemState): ReturnSplit | null {
  if ((item.decision !== 'refund' && item.decision !== 'store_credit') || item.isPart) return null;
  const parts = partsOf(item);
  return parts?.missing === item.lostUnits ? parts : null;
}

export const splitOf = (item: ReturnItemState): ReturnSplit | null =>
  lostSplitOf(item) ? null : partsOf(item);

/** Al reponer varios, uno está repartido: «vuelve» puede ser cierto para los demás y no para él. */
export const isSharedReplaceSplit = (items: readonly ReturnItemState[]): boolean =>
  items.length > 1 &&
  items.some((item) => item.decision === 'replace' && inStoreOf(item) > 0 && returnableOf(item) > 0);

/** Unos productos ya están en la tienda y otros pueden volver: una sola respuesta no sirve para todos. */
export const isMixedBack = (items: readonly ReturnItemState[]): boolean =>
  isSharedReplaceSplit(items) ||
  (items.some((item) => !!item.decision && !splitOf(item) && item.quantity > returnableOf(item)) &&
    items.some((item) => !blockedAction(item, 'restock')));

export function productActionLabel(item: ReturnItemState, action: InventoryAction): string {
  if (action === 'restock') return 'Vuelve a la venta';
  if (action === 'write_off') return 'Está dañado';
  if (item.isPart && !item.limits.is_delivered) return 'Sigue en el pedido';
  if (lostSplitOf(item)) return 'No vuelve nada más';
  if (item.quantity > returnableOf(item)) return 'Ya está en la tienda';
  // Puede ser una que ya está en la tienda o una que tiene el cliente.
  if (item.quantity <= inStoreOf(item)) return 'No vuelve ahora';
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
  if (splitOf(item)) return true;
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

/** Los del cliente: reponer lo que ya está en la tienda no le quita ninguno. */
export const returnedSerialsNeeded = (item: ReturnItemState): number =>
  item.decision === 'replace' && item.inventoryAction === 'no_return'
    ? Math.max(0, item.quantity - inStoreOf(item)) * item.limits.serials_per_unit
    : serialsNeeded(item);

/** Hay que decir cuáles son: el cliente tiene más de los que devuelve o le reponen. */
export const asksReturnedSerials = (item: ReturnItemState): boolean =>
  (item.isPart || item.decision === 'replace' || item.decision === 'customer_assumes') &&
  item.inventoryAction !== null &&
  (item.decision === 'replace' || item.inventoryAction !== 'no_return') &&
  returnedSerialsNeeded(item) > 0 &&
  item.limits.sold_serials.length > returnedSerialsNeeded(item);

export const asksReplacementSerials = (item: ReturnItemState): boolean =>
  item.decision === 'replace' && item.limits.is_serialized && !isShort(item);

export function isDecided(item: ReturnItemState, money: MoneyBlocks): boolean {
  if (!item.decision || blockedChoice(item, item.decision, money)) return false;
  if (!item.inventoryAction || blockedAction(item, item.inventoryAction)) return false;
  if (item.inventoryAction !== 'no_return' && item.locationId === null) return false;
  if (isShort(item) && !item.replaceLater) return false;
  if (asksReturnedSerials(item) && item.returnedSerialIds.length !== returnedSerialsNeeded(item)) {
    return false;
  }
  return !asksReplacementSerials(item) || item.replacementSerialIds.length === serialsNeeded(item);
}

/** «2 × Camiseta, 1 × Gorra». */
export const namesOf = (items: readonly ReturnItemState[]): string =>
  items.map((item) => `${item.quantity} × ${item.orderItem.product_name}`).join(', ');
