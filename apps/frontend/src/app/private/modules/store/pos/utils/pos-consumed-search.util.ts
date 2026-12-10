import { effect, signal, untracked } from '@angular/core';

/**
 * R7 — the product-search text that already added something to the cart.
 * Calling it returns that text (or null).
 */
export interface ConsumedSearch {
  (): string | null;
  /** An Enter add from `text` started; its cart quantity is not up yet. */
  beginAdd(text: string): void;
  /** That add finished (added, opened a picker or failed). */
  endAdd(): void;
  /** Enter on the search with `text` must not add: it added, or is adding. */
  blocks(text: string): boolean;
}

/**
 * R7 — remembers the product-search text that already added something to the
 * cart (Enter on the search, card click, scan, variant or option pickers: every
 * path ends with the cart quantity going up). While the search keeps that text
 * its Enter must not add again; the POS opens the charge panel instead. Typing
 * other text frees it (the text no longer matches).
 *
 * When the cart empties (a sale closed, the cart was cleared) the text still in
 * the search box is stale: it stays consumed, so an extra Enter after a sale
 * neither re-adds the last product nor starts a second sale. Typing anything
 * else frees the search again.
 *
 * An Enter add awaits asynchronous lookups before the quantity goes up.
 * While it is in flight the same text is blocked too, so a fast second Enter
 * neither adds another unit nor opens the charge early. The block hands over
 * to the consumed text in the same reaction that records the add, so there is
 * no gap between both.
 *
 * Must run in an injection context (it registers an effect).
 */
export function trackConsumedSearch(
  cartQuantity: () => number,
  searchText: () => string,
): ConsumedSearch {
  const consumed = signal<string | null>(null);
  const adding = signal<string | null>(null);
  let lastQuantity: number | null = null;
  let quantityAtAddStart = 0;
  effect(() => {
    const quantity = cartQuantity();
    untracked(() => {
      if (quantity === 0) {
        // Emptied after holding items: whatever the search still shows is
        // stale. On the first read (empty POS) nothing was consumed yet.
        consumed.set(lastQuantity ? searchText().trim() : null);
        adding.set(null);
      } else if (lastQuantity !== null && quantity > lastQuantity) {
        consumed.set(searchText().trim());
        adding.set(null);
      }
      lastQuantity = quantity;
    });
  });
  return Object.assign(() => consumed(), {
    beginAdd(text: string): void {
      quantityAtAddStart = untracked(cartQuantity);
      adding.set(text);
    },
    endAdd(): void {
      // Nothing was added (a picker opened or it failed): the text is free
      // again. When it was added, the effect above hands the block over.
      if (untracked(cartQuantity) <= quantityAtAddStart) adding.set(null);
    },
    blocks(text: string): boolean {
      return text === consumed() || text === adding();
    },
  });
}
