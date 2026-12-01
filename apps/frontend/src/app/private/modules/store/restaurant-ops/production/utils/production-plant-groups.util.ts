/**
 * Planta with «Todas las plantas»: the day list and the active board show the
 * day grouped by plant. Pure so the components only feed it the day cards.
 */

interface PlantOrderRef {
  plant_id?: number | null;
  plant_name?: string | null;
}

interface PlantCardRef {
  production_orders: readonly PlantOrderRef[];
}

export interface PlantCardGroup<T> {
  key: string;
  label: string;
  cards: T[];
  /** Production orders in the group (a sale card can hold several). */
  order_count: number;
}

/** Badge of a plant section: «1 orden» / «4 órdenes». */
export function plantOrderCountLabel(count: number): string {
  return count === 1 ? '1 orden' : `${count} órdenes`;
}

export const NO_PLANT_LABEL = 'Sin planta';
export const MIXED_PLANTS_LABEL = 'Varias plantas';

/**
 * Plant a card belongs to: the plant of its orders; «Varias plantas» when one
 * sale has orders in different plants; «Sin planta» when none has a plant.
 */
export function cardPlant(card: PlantCardRef): { key: string; label: string } {
  const plants = new Map<number, string>();
  for (const po of card.production_orders) {
    if (po.plant_id != null) plants.set(po.plant_id, po.plant_name || `Planta #${po.plant_id}`);
  }
  if (plants.size === 0) return { key: 'none', label: NO_PLANT_LABEL };
  if (plants.size > 1) return { key: 'mixed', label: MIXED_PLANTS_LABEL };
  const [[id, name]] = [...plants];
  return { key: `plant-${id}`, label: name };
}

/**
 * Cards grouped by plant: plants by name, then «Varias plantas», then «Sin
 * planta». Inside each group the cards keep the order the server sent.
 */
export function groupCardsByPlant<T extends PlantCardRef>(cards: readonly T[]): PlantCardGroup<T>[] {
  const groups = new Map<string, PlantCardGroup<T>>();
  for (const card of cards) {
    const { key, label } = cardPlant(card);
    let group = groups.get(key);
    if (!group) {
      group = { key, label, cards: [], order_count: 0 };
      groups.set(key, group);
    }
    group.cards.push(card);
    group.order_count += card.production_orders.length;
  }
  const rank = (key: string) => (key === 'none' ? 2 : key === 'mixed' ? 1 : 0);
  return [...groups.values()].sort(
    (a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label, 'es'),
  );
}
