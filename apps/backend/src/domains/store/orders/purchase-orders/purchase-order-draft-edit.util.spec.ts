import {
  matchDraftLines,
  repriceLine,
  savedLinePricing,
  splitGeneralDiscount,
} from './purchase-order-draft-edit.util';

describe('matchDraftLines', () => {
  const EXISTING = [
    { id: 1, product_id: 9, product_variant_id: null },
    { id: 2, product_id: 10, product_variant_id: 100 },
    { id: 3, product_id: 10, product_variant_id: 101 },
  ];
  const reasonOf = (input: any) =>
    matchDraftLines([input], EXISTING).skipped[0]?.reason;

  it('casa por producto, por variante o por línea', () => {
    const { matched, skipped } = matchDraftLines(
      [
        { product_id: 9, quantity: 5 },
        { product_id: 10, product_variant_id: 101, quantity: 2 },
        { line_id: 2, unit_price: 100 },
      ],
      EXISTING,
    );
    expect(skipped).toEqual([]);
    expect(matched.map((m) => (m.kind === 'existing' ? m.line.id : null))).toEqual([1, 3, 2]);
  });

  it.each([
    ['producto en varias líneas', { product_id: 10, quantity: 1 }, /line_id/],
    ['línea de otra orden', { line_id: 99, quantity: 1 }, /no está en esta orden/],
    ['nuevo sin costo', { product_id: 50, quantity: 1 }, /costo unitario/],
    ['nuevo sin cantidad', { product_id: 50, unit_price: 1 }, /cantidad/],
    ['quitar lo que no está', { product_id: 50, quantity: 0 }, /nada que quitar/],
    ['cantidad con decimales', { product_id: 9, quantity: 1.5 }, /entero/],
    ['costo negativo', { product_id: 9, unit_price: -1 }, /cero o mayor/],
    ['sin producto', { quantity: 1 }, /qué producto/],
  ])('aparta con su razón: %s', (_name, input, reason) => {
    expect(reasonOf(input)).toMatch(reason);
  });

  it('un repetido se aparta y vale el primero', () => {
    const { matched, skipped } = matchDraftLines(
      [
        { product_id: 9, quantity: 5 },
        { product_id: 9, quantity: 8 },
      ],
      EXISTING,
    );
    expect(matched).toHaveLength(1);
    expect(skipped[0].reason).toMatch(/repetido/);
  });
});

describe('savedLinePricing y repriceLine', () => {
  it('con IVA incluido, el descuento también lo traía', () => {
    // 10 × $1.190 con IVA, menos $1.190 de descuento: neto $900, antes $1.000.
    const pricing = savedLinePricing({
      quantity_ordered: 10,
      unit_price_net: 900,
      discount_amount: 1190,
      discount_percentage: 10,
      purchase_order_item_taxes: [
        { tax_type: 'iva', calc_mode: 'percent', tax_rate: 19, tax_amount: 1710, is_inclusive: true },
      ],
    });
    expect(pricing).toMatchObject({ net: 900, list: 1000, exact_percentage: 10 });
  });

  it('un descuento en pesos es de toda la línea, y no puede superar su valor', () => {
    const pricing = savedLinePricing({
      quantity_ordered: 10,
      unit_price_net: 850,
      discount_amount: 1500,
      discount_percentage: 0,
    });
    expect(repriceLine(pricing, { unit_price: 2000 }, 20)).toMatchObject({
      unit_price: 2000,
      discount_amount: 1500,
    });
    expect(repriceLine(pricing, { unit_price: 100 }, 10)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/supera el nuevo valor/),
    });
  });
});

describe('descuento con más de 2 decimales (la columna guarda solo 2)', () => {
  /** 100 × $1.000 con 12,345 %: el monto se calculó exacto y la tarifa quedó en 12,35. */
  const line = (over: Record<string, unknown> = {}) => ({
    id: 1,
    quantity_ordered: 100,
    unit_price_net: 876.55,
    discount_amount: 12345,
    discount_percentage: 12.35,
    ...over,
  });
  const noShare = (items: unknown[]) => items.map(() => 0);

  it('sigue siendo un porcentaje: crece con la cantidad', () => {
    const entries = splitGeneralDiscount([line()], 0, noShare)!;
    expect(entries.get(1)).toEqual({
      unit_price: 1000,
      discount: { discount_percentage: 12.345 },
      share: 0,
    });
  });

  it('también con una parte del descuento general adentro', () => {
    const entries = splitGeneralDiscount(
      [line({ unit_price_net: 866.55, discount_amount: 13345 })],
      1000,
      () => [1000],
    )!;
    expect(entries.get(1)).toMatchObject({
      discount: { discount_percentage: 12.345 },
      share: 1000,
    });
  });

  it('al cambiar el costo conserva el porcentaje', () => {
    const pricing = savedLinePricing(line());
    expect(pricing.exact_percentage).toBe(12.345);
    expect(repriceLine(pricing, { unit_price: 2000 }, 100)).toMatchObject({
      unit_price: 2000,
      discount_percentage: 12.345,
    });
  });

  it.each([
    ['sin porcentaje guardado', { discount_percentage: 0 }],
    ['con un porcentaje que no explica el monto', { discount_percentage: 12 }],
  ])('un descuento en pesos sigue fijo: %s', (_name, over) => {
    const entries = splitGeneralDiscount([line(over)], 0, noShare)!;
    expect(entries.get(1)!.discount).toEqual({ discount_amount: 12345 });
    expect(savedLinePricing(line(over)).exact_percentage).toBeNull();
  });
});
