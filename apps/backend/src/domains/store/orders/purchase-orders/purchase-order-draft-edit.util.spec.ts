import { matchDraftLines, repriceLine, savedLinePricing } from './purchase-order-draft-edit.util';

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

  it('un descuento en plata se conserva por unidad, y no puede superar el costo', () => {
    const pricing = savedLinePricing({
      quantity_ordered: 10,
      unit_price_net: 850,
      discount_amount: 1500,
      discount_percentage: 0,
    });
    expect(repriceLine(pricing, { unit_price: 2000 }, 20)).toMatchObject({
      unit_price: 2000,
      discount_amount: 3000,
    });
    expect(repriceLine(pricing, { unit_price: 100 }, 10)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/supera el nuevo costo/),
    });
  });
});
