/**
 * A scheduled group package (plan) line is priced by the server: its plan price
 * plays the role of the product's shelf price. An inclusive tax lives inside it
 * and an additional one goes on top — the same rule as the POS charge
 * (`calculateProductTaxes(product, planQuote.price)`) and the plan quotes
 * (`planAmountWithTaxes`), so the order total equals the quoted `final_price`
 * in every channel.
 *
 * The mark is a Symbol so it can only come from server code (never from a JSON
 * body): `orders.create` / `updateOrderItems` read it in `planServerOrderLine`
 * and use it as the shelf signal of `resolveServerLineTax` instead of the
 * catalog price (which, for a per-person plan or a departure override, is not
 * the line price and made the inclusive tax be added on top).
 */
export const PLAN_LINE_PRICE = Symbol('planLinePrice');

export type PlanLineMarked = { [PLAN_LINE_PRICE]?: number };

/** Marks a line as a plan line priced at `price` (its unit and total price). */
export function markPlanLine<T extends object>(item: T, price: number): T {
  (item as T & PlanLineMarked)[PLAN_LINE_PRICE] = price;
  return item;
}

/** Plan price of a marked line, or null for any other line. */
export function planLineShelfPrice(item: object): number | null {
  const price = (item as PlanLineMarked)[PLAN_LINE_PRICE];
  return typeof price === 'number' && Number.isFinite(price) ? price : null;
}
