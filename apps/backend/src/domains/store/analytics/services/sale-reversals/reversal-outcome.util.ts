import {
  FOOD_OUTCOME_LABELS,
  type FoodOutcome,
  type RefundedItem,
} from './sale-reversals.types';

const REFUND_ACTION_LABELS: Record<string, string> = {
  restock: 'Volvió a inventario',
  write_off: 'Se dio de baja',
  no_return: 'No volvió a inventario',
};

export const UNEXPLAINED_LABEL = 'Sin explicación';

/** What a refund did with the stock of one product. */
export const refundActionLabel = (action: string | null): string | null =>
  action === null ? null : (REFUND_ACTION_LABELS[action] ?? null);

/** What was done with the product, as saved, and whether it still needs explaining. */
export function outcomeLabel(row: {
  kind: 'cancellation' | 'refund';
  food: FoodOutcome | null;
  unexplained: boolean;
  items: readonly Pick<RefundedItem, 'inventory_action'>[];
}): string | null {
  if (row.kind === 'refund') {
    const labels = row.items.flatMap((i) => refundActionLabel(i.inventory_action) ?? []);
    return [...new Set(labels)].join(', ') || null;
  }
  const saved = row.food && FOOD_OUTCOME_LABELS[row.food];
  return [saved, row.unexplained ? UNEXPLAINED_LABEL : null].filter(Boolean).join(' · ') || null;
}
