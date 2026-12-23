import { CartItem, posLineOptionIds, tableLineOptionIds } from './cart.model';

/** QUI-1277 — qué `option_ids` manda la caja por línea. */
describe('posLineOptionIds', () => {
  const line = (product: Partial<CartItem['product']>, option_ids?: number[]) =>
    ({ product, option_ids }) as Pick<CartItem, 'option_ids' | 'product'>;

  it('con adiciones elegidas manda sus ids', () => {
    expect(posLineOptionIds(line({ pricing_type: 'unit' }, [11, 12]))).toEqual([11, 12]);
  });

  it('sin adiciones manda la lista vacía: la caja tiene selector y el servidor exige los obligatorios', () => {
    expect(posLineOptionIds(line({ pricing_type: 'unit' }))).toEqual([]);
  });

  it('las líneas por peso o con seriales nunca abren el selector: van sin el campo', () => {
    expect(posLineOptionIds(line({ pricing_type: 'weight' }))).toBeUndefined();
    expect(posLineOptionIds(line({ requires_serial_numbers: true }))).toBeUndefined();
  });
});

/** QUI-1362 — hacia la cuenta de una mesa, la misma regla del cobro directo. */
describe('tableLineOptionIds', () => {
  const line = (product: Partial<CartItem['product']>, option_ids?: number[]) =>
    ({ product, option_ids }) as Pick<CartItem, 'option_ids' | 'product'>;

  it('con adiciones manda sus ids', () => {
    expect(tableLineOptionIds(line({ pricing_type: 'unit' }, [11, 12]))).toEqual({ option_ids: [11, 12] });
  });

  it('sin adiciones manda la lista vacía: el servidor exige las obligatorias', () => {
    expect(tableLineOptionIds(line({ pricing_type: 'unit' }))).toEqual({ option_ids: [] });
  });

  it('por peso o con seriales va sin el campo', () => {
    expect('option_ids' in tableLineOptionIds(line({ pricing_type: 'weight' }))).toBeFalse();
    expect('option_ids' in tableLineOptionIds(line({ requires_serial_numbers: true }))).toBeFalse();
  });
});
