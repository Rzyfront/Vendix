/**
 * Keyboard helpers of the POS checkout panel (S11).
 *
 * Pure and framework-free so they can be unit tested in isolation:
 * the shell only feeds them key presses and acts on their answer.
 */

/**
 * R7 — the only key that arms and fires the quick sale. Arrows keep moving
 * between sections but never arm nor charge.
 */
export const QUICK_SALE_KEY = 'Enter';

/** El buscador de productos: el del catálogo gráfico y el del POS en tabla (QUI-1224). */
const PRODUCT_SEARCH_SELECTOR =
  'app-pos-product-selection app-inputsearch, app-pos-document-search app-inputsearch';

/** True when the focused element is a text-entry control (keys must stay with it). */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  const tag = el?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el?.isContentEditable;
}

/**
 * R7 — targets on the POS screen where Enter means «open the charge panel»:
 * nothing focused (`body`), a non-interactive element, or the product search
 * while empty or still holding the text that already added a product
 * (`consumedQuery`: Enter on the search, card click or scan). New text being
 * typed, other fields and focused controls (buttons, links, product cards)
 * keep their own Enter.
 */
export function isCheckoutShortcutTarget(
  target: EventTarget | null,
  consumedQuery: string | null = null,
): boolean {
  if (!(target instanceof HTMLElement) || target === document.body) return true;
  if (target instanceof HTMLInputElement) {
    if (!target.closest(PRODUCT_SEARCH_SELECTOR)) return false;
    const text = target.value.trim();
    return !text || text === consumedQuery;
  }
  if (isTextEntryTarget(target)) return false;
  return !target.closest('button, a[href], [role="button"], [tabindex]:not([tabindex="-1"])');
}

/** What the sale carries that forbids the zero-decision quick sale. */
export interface QuickSaleFacts {
  hasReservation: boolean;
  hasTable: boolean;
  creditMode: boolean;
  scheduled: boolean;
  /** Delivery, alias, customer, edit or draft mode: anything but the defaults. */
  isDefaultSale: boolean;
  /** The payment CTA is the plain "Cobrar" one and is enabled. */
  canChargeDefault: boolean;
}

/** The Enter quick sale only charges the plain default sale; every other case just advances. */
export function canFireQuickSale(f: QuickSaleFacts): boolean {
  return (
    !f.hasReservation &&
    !f.hasTable &&
    !f.creditMode &&
    !f.scheduled &&
    f.isDefaultSale &&
    f.canChargeDefault
  );
}
