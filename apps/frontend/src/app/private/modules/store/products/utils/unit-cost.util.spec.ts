import {
  carriesCost,
  costPerPurchaseUnit,
  formatUnitCost,
  resolveUnitCost,
} from './unit-cost.util';

/**
 * QUI-1007 — el costo del insumo se ve por la unidad en que se maneja y solo
 * cuando el backend lo manda (a cocina se lo quita, ADR-10).
 */
const fakeFormat = (amount: number, decimals?: number): string =>
  `$${decimals === undefined ? String(amount) : amount.toFixed(decimals)}`;

describe('carriesCost', () => {
  it('la respuesta con cost_price (aunque sea null) trae el costo', () => {
    expect(carriesCost({ cost_price: 20 })).toBeTrue();
    expect(carriesCost({ cost_price: null })).toBeTrue();
  });

  it('la respuesta sin cost_price (rol sin permiso de costos) no lo trae', () => {
    expect(carriesCost({ name: 'Harina' })).toBeFalse();
    expect(carriesCost(null)).toBeFalse();
    expect(carriesCost(undefined)).toBeFalse();
  });
});

describe('resolveUnitCost', () => {
  it('un insumo en gramos muestra el costo por gramo', () => {
    expect(
      resolveUnitCost({ cost_price: 20, stock_uom: { code: 'g' } }),
    ).toEqual({ amount: 20, unit: 'g' });
  });

  it('acepta el Decimal serializado como texto', () => {
    expect(
      resolveUnitCost({ cost_price: '3.50', stock_uom: { code: 'ml' } }),
    ).toEqual({ amount: 3.5, unit: 'ml' });
  });

  it('un insumo por pieza muestra el costo sin unidad', () => {
    expect(resolveUnitCost({ cost_price: 500, stock_uom: null })).toEqual({
      amount: 500,
      unit: null,
    });
    expect(
      resolveUnitCost({ cost_price: 500, stock_uom: { code: 'unit' } }),
    ).toEqual({ amount: 500, unit: null });
  });

  it('sin costo registrado devuelve null', () => {
    expect(resolveUnitCost({ cost_price: null })).toBeNull();
    expect(resolveUnitCost({ cost_price: 0 })).toBeNull();
    expect(resolveUnitCost({})).toBeNull();
    expect(resolveUnitCost(null)).toBeNull();
  });

  it('publicado por N unidades de stock, el costo va por la unidad principal', () => {
    // Cable en mm vendido por metro: $3 por mm → $3.000 por m.
    expect(
      resolveUnitCost({
        cost_price: 3,
        price_unit_quantity: 1000,
        stock_uom: { code: 'mm' },
        sale_uoms: [
          { code: 'm', is_principal: true },
          { code: 'mm', is_principal: false },
        ],
      }),
    ).toEqual({ amount: 3000, unit: 'm' });
  });

  it('con escala pero sin unidad principal conocida, se queda en la unidad de stock', () => {
    expect(
      resolveUnitCost({
        cost_price: 3,
        price_unit_quantity: 1000,
        stock_uom: { code: 'mm' },
        sale_uoms: [],
      }),
    ).toEqual({ amount: 3, unit: 'mm' });
  });
});

describe('formatUnitCost', () => {
  it('pinta el costo con su unidad', () => {
    expect(formatUnitCost({ amount: 20, unit: 'g' }, fakeFormat)).toBe('$20 / g');
  });

  it('conserva los centavos de un costo fraccionario', () => {
    expect(formatUnitCost({ amount: 3.5, unit: 'ml' }, fakeFormat)).toBe(
      '$3.50 / ml',
    );
  });

  it('sin unidad pinta solo el monto', () => {
    expect(formatUnitCost({ amount: 500, unit: null }, fakeFormat)).toBe('$500');
  });
});

describe('costPerPurchaseUnit', () => {
  it('un kilo de un insumo a $20 el gramo cuesta $20.000', () => {
    expect(costPerPurchaseUnit(20, 1000)).toBe(20000);
  });

  it('redondea a centavos', () => {
    expect(costPerPurchaseUnit(0.33, 3)).toBe(0.99);
  });

  it('sin presentación mayor que la unidad de stock no hay equivalencia', () => {
    expect(costPerPurchaseUnit(20, 1)).toBeNull();
    expect(costPerPurchaseUnit(20, 0)).toBeNull();
    expect(costPerPurchaseUnit(20, Number.NaN)).toBeNull();
  });
});
