import { Signal, effect, signal, untracked } from '@angular/core';

/**
 * R7 — remembers the product-search text that already added something to the
 * cart (Enter on the search, card click, scan, variant or option pickers: every
 * path ends with the cart quantity going up). While the search keeps that text
 * its Enter must not add again; the POS opens the charge panel instead. Typing
 * other text frees it (the text no longer matches) and emptying the cart
 * forgets it.
 *
 * Must run in an injection context (it registers an effect).
 */
export function trackConsumedSearch(
  cartQuantity: () => number,
  searchText: () => string,
): Signal<string | null> {
  const consumed = signal<string | null>(null);
  let lastQuantity: number | null = null;
  effect(() => {
    const quantity = cartQuantity();
    untracked(() => {
      if (quantity === 0) consumed.set(null);
      else if (lastQuantity !== null && quantity > lastQuantity) {
        consumed.set(searchText().trim());
      }
      lastQuantity = quantity;
    });
  });
  return consumed.asReadonly();
}
