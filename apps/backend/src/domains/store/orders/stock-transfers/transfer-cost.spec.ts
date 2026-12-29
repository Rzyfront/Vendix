import { transferArrivalCosts } from './transfer-cost';

// QUI-1497 — Como dueño, quiero que recibir un traslado promedie el costo de lo
// que ya había, para saber cuánto vale mi mercancía.
describe('transferArrivalCosts', () => {
  const arrive = async (level: any, quantity: number, cost: number) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
      stock_levels: { findFirst: jest.fn().mockResolvedValue(level) },
    };
    const costs = await transferArrivalCosts(
      tx,
      { product_id: 1, product_variant_id: null },
      9,
      quantity,
      cost,
    );
    return { tx, costs };
  };

  it('100 a $1.000 más 1 a $2.000 valen $102.000', async () => {
    const { tx, costs } = await arrive(
      { quantity_on_hand: 100, cost_per_unit: 1000 },
      1,
      2000,
    );
    expect(costs.unit_cost! * 101).toBeCloseTo(102_000, 6);
    expect(costs.movement_unit_cost).toBe(2000);
    // El saldo se bloquea antes de leerlo.
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.stock_levels.findFirst.mock.invocationCallOrder[0],
    );
  });

  it('bodega sin registro: toma un turno y vuelve a buscar la fila antes de promediar', async () => {
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{}])
        .mockResolvedValueOnce([{ id: 1 }]),
      stock_levels: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ quantity_on_hand: 100, cost_per_unit: 1000 }),
      },
    };
    const line = { product_id: 1, product_variant_id: null };
    const costs = await transferArrivalCosts(tx, line, 9, 1, 2000);
    expect(tx.$queryRaw.mock.calls[1][0].join('')).toContain(
      'pg_advisory_xact_lock',
    );
    expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
    expect(costs.unit_cost! * 101).toBeCloseTo(102_000, 6);
  });

  it.each([
    ['sin registro en la bodega', null],
    ['bodega vacía', { quantity_on_hand: 0, cost_per_unit: 1000 }],
    ['saldo en negativo', { quantity_on_hand: -4, cost_per_unit: 1000 }],
  ])('%s: queda el costo de origen', async (_name, level) => {
    expect((await arrive(level, 3, 2000)).costs.unit_cost).toBe(2000);
  });

  it('existencias sin costo guardado: toma el de la variante o el del producto, como una compra', async () => {
    const level = {
      quantity_on_hand: 1,
      cost_per_unit: null,
      products: { cost_price: 600 },
    };
    const product = await arrive({ ...level, product_variants: null }, 1, 2000);
    expect(product.costs.unit_cost).toBe(1300);
    const variant = await arrive(
      { ...level, product_variants: { cost_price: 1000 } },
      1,
      2000,
    );
    expect(variant.costs.unit_cost).toBe(1500);
  });

  it('si lo que llega no tiene costo, no toca el de las existencias', async () => {
    const { costs } = await arrive(
      { quantity_on_hand: 100, cost_per_unit: 1000 },
      1,
      0,
    );
    expect(costs).toEqual({ movement_unit_cost: 0 });
  });
});
