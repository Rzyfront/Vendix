import { cardPlant, groupCardsByPlant, plantOrderCountLabel } from './production-plant-groups.util';

const card = (key: string, plants: Array<[number | null, string | null]>) => ({
  key,
  production_orders: plants.map(([plant_id, plant_name]) => ({ plant_id, plant_name })),
});

describe('production-plant-groups.util', () => {
  it('a card belongs to the plant of its orders, «Varias plantas» or «Sin planta»', () => {
    expect(cardPlant(card('a', [[3, 'Norte']]))).toEqual({ key: 'plant-3', label: 'Norte' });
    expect(cardPlant(card('b', [[3, 'Norte'], [3, 'Norte']]))).toEqual({
      key: 'plant-3',
      label: 'Norte',
    });
    expect(cardPlant(card('c', [[3, 'Norte'], [4, 'Sur']]))).toEqual({
      key: 'mixed',
      label: 'Varias plantas',
    });
    expect(cardPlant(card('d', [[null, null]]))).toEqual({ key: 'none', label: 'Sin planta' });
    expect(cardPlant(card('e', [[9, null]]))).toEqual({ key: 'plant-9', label: 'Planta #9' });
  });

  it('groups the day by plant name, then mixed, then without plant, keeping the server order inside', () => {
    const cards = [
      card('1', [[4, 'Sur']]),
      card('2', [[null, null]]),
      card('3', [[3, 'Norte']]),
      card('4', [[3, 'Norte'], [4, 'Sur']]),
      card('5', [[4, 'Sur']]),
    ];

    const groups = groupCardsByPlant(cards);

    expect(groups.map((g) => [g.label, g.cards.map((c) => c.key)])).toEqual([
      ['Norte', ['3']],
      ['Sur', ['1', '5']],
      ['Varias plantas', ['4']],
      ['Sin planta', ['2']],
    ]);
  });

  it('the plant badge counts production orders, not cards: a sale card with 3 orders counts 3', () => {
    const groups = groupCardsByPlant([
      card('venta', [[3, 'Norte'], [3, 'Norte'], [3, 'Norte']]),
      card('suelta', [[3, 'Norte']]),
      card('mixta', [[3, 'Norte'], [4, 'Sur']]),
    ]);

    expect(groups.map((g) => [g.label, g.cards.length, g.order_count])).toEqual([
      ['Norte', 2, 4],
      ['Varias plantas', 1, 2],
    ]);
    expect(plantOrderCountLabel(4)).toBe('4 órdenes');
    expect(plantOrderCountLabel(1)).toBe('1 orden');
  });

  it('an empty day has no groups', () => {
    expect(groupCardsByPlant([])).toEqual([]);
  });
});
