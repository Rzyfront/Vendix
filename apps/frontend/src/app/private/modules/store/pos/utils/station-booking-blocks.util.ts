import type { WritableSignal } from '@angular/core';
import type { CartItem, CartState } from '../models/cart.model';

/**
 * QUI-649 — booking blocks the cart scheduler keeps per cart line
 * (`cartBookingsByItemId` / `cartBookingsFromChild`), and the selection of
 * the blocks to persist once the order is saved or charged.
 */
export type BookingBlock = Record<string, any>;

const hasSchedule = (block: any): boolean =>
  !!block && !!(block.date || block.start_time);

const day = (value: unknown): string => String(value ?? '').slice(0, 10);
const time = (value: unknown): string => String(value ?? '').slice(0, 5);

/** Same service at the same day and hour (`product_id|date|start_time`). */
export const bookingContentKey = (
  productId: unknown,
  date: unknown,
  startTime: unknown,
): string => `${Number(productId) || 0}|${day(date)}|${time(startTime)}`;

const itemKeyOf = (block: BookingBlock, line: CartItem): string =>
  String(block['cart_item_id'] ?? '').startsWith('cart-') ? `cart-${line.id}` : line.id;

/**
 * QUI-649 (P1-2) — adopting an order rebuilds the cart lines with new ids.
 * Moves each block whose line no longer exists to the new line holding the
 * same schedule (same product, day and hour, each line used once) and drops
 * the blocks no line holds anymore.
 */
export function rekeyBookingBlocks(
  blocks: ReadonlyMap<string, BookingBlock> | null | undefined,
  items: ReadonlyArray<CartItem>,
): Map<string, BookingBlock> {
  const next = new Map<string, BookingBlock>();
  const ids = new Set(items.map((item) => String(item.id)));
  const orphans: BookingBlock[] = [];
  for (const [key, block] of blocks?.entries() ?? []) {
    if (ids.has(String(key))) next.set(String(key), block);
    else if (hasSchedule(block)) orphans.push(block);
  }
  for (const block of orphans) {
    const line = items.find(
      (item) =>
        !next.has(String(item.id)) &&
        hasSchedule(item.booking) &&
        day(item.booking!.date) === day(block['date']) &&
        time(item.booking!.start_time) === time(block['start_time']) &&
        (!block['product_id'] ||
          Number(item.product?.id) === Number(block['product_id'])),
    );
    if (line) next.set(String(line.id), { ...block, cart_item_id: itemKeyOf(block, line) });
  }
  return next;
}

/**
 * QUI-649 (P1-1, P1-2) — booking blocks to persist after the order
 * `orderId` is saved or charged, from:
 *  1. the scheduler blocks (`blocks`, keyed by cart line);
 *  2. the schedule attached to each cart line;
 *  3. the cart `pendingBookings`.
 * The same schedule is sent once: steps 2 and 3 skip what an earlier step
 * already holds, by line and by content (`product_id|date|start_time`).
 * Bookings that already belong to `orderId` (the adopted order, with that
 * id, day and hour) and saved station bookings are not sent again.
 */
export function collectBookingBlocksToFire(
  blocks: ReadonlyMap<string, BookingBlock> | null | undefined,
  state: Pick<CartState, 'items' | 'pendingBookings' | 'linkedOrderId'> | null | undefined,
  orderId: number,
  // Legacy untyped scheduler payloads: callers read them field by field.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any[] {
  const items = state?.items ?? [];
  const toFire: BookingBlock[] = [];
  const seenKeys = new Set<string>();
  // How many times step 1 holds each schedule, consumed by step 2.
  const fromBlocks = new Map<string, number>();
  const consume = (content: string): boolean => {
    const left = fromBlocks.get(content) ?? 0;
    if (left <= 0) return false;
    fromBlocks.set(content, left - 1);
    return true;
  };

  // 1. Scheduler blocks.
  for (const [key, block] of blocks?.entries() ?? []) {
    if (!hasSchedule(block)) continue;
    const line = items.find(
      (item) =>
        String(item.id) === String(key) ||
        item.id === block['cart_item_id'] ||
        `cart-${item.id}` === block['cart_item_id'],
    );
    const productId = block['product_id'] ?? line?.product?.id ?? null;
    toFire.push({
      ...block,
      product_id: productId != null ? Number(productId) : null,
      product_variant_id: block['product_variant_id'] ?? line?.variant_id ?? null,
      _cartKey: key,
    });
    seenKeys.add(String(key));
    if (block['cart_item_id']) seenKeys.add(String(block['cart_item_id']));
    const content = bookingContentKey(productId, block['date'], block['start_time']);
    fromBlocks.set(content, (fromBlocks.get(content) ?? 0) + 1);
  }

  // 2. Schedules on the cart lines. Lines already sent by key go first so
  // a line sent under a stale key only absorbs what is left.
  const scheduled = items.filter((item) => hasSchedule(item.booking));
  const byKey = (item: CartItem) =>
    seenKeys.has(String(item.id)) || seenKeys.has(`cart-${item.id}`);
  const contentOf = (item: CartItem) =>
    bookingContentKey(item.product?.id, item.booking!.date, item.booking!.start_time);
  for (const item of scheduled.filter(byKey)) consume(contentOf(item));
  for (const item of scheduled.filter((candidate) => !byKey(candidate))) {
    if (consume(contentOf(item))) continue;
    toFire.push({
      ...item.booking,
      product_id: Number(item.product?.id),
      product_variant_id: item.variant_id ?? null,
      cart_item_id: item.id,
      _cartKey: String(item.id),
    });
    seenKeys.add(String(item.id));
    seenKeys.add(`cart-${item.id}`);
  }

  // 3. Pending bookings not held by an earlier step.
  for (const pb of state?.pendingBookings ?? []) {
    if (!hasSchedule(pb)) continue;
    const content = bookingContentKey(pb.product_id, pb.date, pb.start_time);
    const alreadyIncluded = toFire.some(
      (block) =>
        bookingContentKey(block['product_id'], block['date'], block['start_time']) === content,
    );
    if (alreadyIncluded) continue;
    toFire.push({
      ...pb,
      product_id: Number(pb.product_id),
      product_variant_id: pb.product_variant_id ?? null,
      cart_item_id: `cart-${pb.product_id}`,
    });
  }

  const orderBookings = new Set<string>();
  if (state?.linkedOrderId != null && Number(state.linkedOrderId) === Number(orderId)) {
    for (const pb of state.pendingBookings ?? []) {
      if (Number(pb.id) > 0) orderBookings.add(`${Number(pb.id)}|${day(pb.date)}|${time(pb.start_time)}`);
    }
  }
  return toFire.filter((block) => {
    const bookingId = Number(block['booking_id'] || block['id']);
    if (!(Number.isFinite(bookingId) && bookingId > 0)) return true;
    // QUI-970: saved station bookings are linked by the payment.
    if (block['station_id'] != null) return false;
    // QUI-649 (P1-1): the booking already belongs to this order unchanged.
    return !orderBookings.has(
      `${bookingId}|${day(block['date'])}|${time(block['start_time'])}`,
    );
  });
}

/** Minimal toast surface used by the adoption helpers. */
interface WarningToast {
  warning(message: string, title?: string, duration?: number): void;
}

/**
 * QUI-649 (P1-3) — data of the free cart the adopted order could not keep
 * (discounts, coupon, note, a manual price, edits made meanwhile). Shown as
 * a warning so the cashier fixes it before charging.
 */
export function warnAdoptionLosses(
  toast: WarningToast,
  warnings: ReadonlyArray<string>,
): void {
  if (warnings.length === 0) return;
  toast.warning(warnings.join(' '), 'Revisa antes de cobrar', 12000);
}

/**
 * QUI-649 (P3-3) — what the cart and the cart modal do after a station
 * booking adopted its order: the scheduled line was replaced by the
 * order's line, the other blocks move to the new line ids (P1-2), the
 * parent gets the new map and the cashier sees what did not carry over.
 */
export function applyAdoptedStationBooking(params: {
  adopted: Pick<CartState, 'items'>;
  warnings: ReadonlyArray<string>;
  replacedItemId: string;
  blocks: WritableSignal<Map<string, BookingBlock>>;
  emit: (blocks: Map<string, BookingBlock>) => void;
  toast: WarningToast;
}): void {
  const current = new Map(params.blocks());
  current.delete(params.replacedItemId);
  const next = rekeyBookingBlocks(current, params.adopted.items);
  params.blocks.set(next);
  params.emit(next);
  warnAdoptionLosses(params.toast, params.warnings);
}
