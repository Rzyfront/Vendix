import {
  BilledLine,
  lineIdentityResolver,
  ReturnDocument,
  returnedUnionCents,
  separateReturns,
  splitOwnCents,
} from './sale-return-union.util';

const doc = (
  id: number,
  cents: number,
  lines: [product_id: number | null, cents: number, variant?: number][] = [],
  refund_id: number | null = null,
): ReturnDocument => ({
  id,
  cents: BigInt(cents),
  refund_id,
  lines: lines.map(([product_id, value, variant]) => ({
    product_id,
    product_variant_id: variant ?? null,
    cents: BigInt(value),
  })),
});

describe('returnedUnionCents · valor devuelto de una venta', () => {
  it('nota ligada a su reembolso: cuenta una vez, aunque otro reembolso tenga el mismo producto', () => {
    const notes = [doc(20, 400, [[1, 400]], 32)];
    const refunds = [doc(31, 400, [[1, 400]]), doc(32, 400, [[1, 400]])];
    expect(returnedUnionCents(notes, refunds)).toBe(800n);
  });

  it('sin ligar: comparten solo lo del mismo producto', () => {
    expect(returnedUnionCents([doc(20, 400, [[1, 400]])], [doc(31, 300, [[2, 300]])])).toBe(700n);
    expect(returnedUnionCents([doc(20, 400, [[1, 400]])], [doc(31, 300, [[1, 300]])])).toBe(400n);
  });

  it('variantes distintas son devoluciones distintas, salvo que un documento no diga la variante', () => {
    const refund = doc(31, 300, [[1, 300, 8]]);
    expect(returnedUnionCents([doc(20, 300, [[1, 300, 9]])], [refund])).toBe(600n);
    expect(returnedUnionCents([doc(20, 300, [[1, 300]])], [refund])).toBe(300n);
  });

  it('un documento sin líneas se toma como la misma devolución, hasta su valor', () => {
    const note = doc(20, 1000, [[1, 600], [2, 400]]);
    expect(returnedUnionCents([note], [doc(31, 600), doc(32, 400)])).toBe(1000n);
  });

  it('QUI-1397: dinero devuelto sin producto no es lo que volvió con la ruta, salvo que se diga', () => {
    const route = { ...doc(20, 200, [[1, 200]]), is_route_return: true };
    const money = { ...doc(31, 200), is_money_only: true };
    expect(returnedUnionCents([route], [doc(31, 200)])).toBe(200n);
    expect(returnedUnionCents([route], [money])).toBe(400n);
    expect(returnedUnionCents([{ ...route, refund_answers: new Map([[31, true]]) }], [money])).toBe(200n);
    // La nota que documenta ese descuento, hecha a mano, sigue contando una vez.
    expect(returnedUnionCents([doc(20, 200, [[1, 200]])], [money])).toBe(200n);
  });

  it('QUI-1370: lo que dijo la persona manda sobre el parecido de los productos', () => {
    const refunds = [doc(31, 200, [[1, 200]]), doc(32, 200, [[1, 200]])];
    const note = (answers: [number, boolean][]) => ({
      ...doc(20, 200, [[1, 200]]),
      refund_answers: new Map(answers),
    });
    expect(returnedUnionCents([note([[31, true], [32, false]])], refunds)).toBe(400n);
    expect(returnedUnionCents([note([[31, false], [32, false]])], refunds)).toBe(600n);
    // Nobody asked about #32: products are compared, as before.
    expect(returnedUnionCents([note([[31, false]])], refunds)).toBe(400n);
    expect(returnedUnionCents([note([])], refunds)).toBe(400n);
  });

  it('QUI-1370: solo se comparan los reembolsos por los que nadie preguntó', () => {
    const units = (id: number, count: number, answers: [number, boolean][] = []) => {
      const base = doc(id, count * 100, [[1, count * 100]]);
      return {
        ...base,
        lines: base.lines.map((line) => ({ ...line, units: count })),
        refund_answers: new Map(answers),
      };
    };
    const sold = units(0, 10).lines;
    const union = (notes: ReturnDocument[], refunds: ReturnDocument[]) =>
      returnedUnionCents(separateReturns(notes, refunds, sold), refunds);
    const refunds = [units(31, 1), units(32, 2)];
    expect(union([units(20, 5)], refunds)).toBe(800n);
    expect(union([units(20, 5, [[31, false]])], refunds)).toBe(800n);
    expect(union([units(20, 5, [[31, true]])], refunds)).toBe(700n);
    // Without #31 the note has 2 units left: they may be the later refund.
    expect(union([units(20, 3, [[31, true]])], refunds)).toBe(300n);
    // They would go over the 10 units sold: they cannot be different returns.
    expect(union([units(20, 8, [[31, false]])], refunds)).toBe(900n);
    // Two notes share the included refund: it is taken out only once.
    expect(
      union([units(20, 1, [[31, true]]), units(21, 3, [[31, true]])], refunds),
    ).toBe(600n);
  });

  it('líneas guardadas sin impuesto: se reparten al valor del documento', () => {
    const note = doc(20, 1190, [[1, 1190]]);
    expect(returnedUnionCents([note], [doc(31, 1190, [[1, 1000]])])).toBe(1190n);
  });
});

describe('splitOwnCents · lo que a un documento le falta por reversar', () => {
  const map = (values: Record<string, number>) =>
    new Map(Object.entries(values).map(([key, cents]) => [key, BigInt(cents)]));
  const lines = (values: [string, number][]) =>
    values.map(([component, cents]) => ({ component, cents: BigInt(cents) }));

  it('descuenta de cada componente lo que ya reversó el otro documento', () => {
    expect(
      splitOwnCents({
        own_cents: 59500n,
        lines: lines([['base', 90000], ['tax:iva', 9500]]),
        shared: map({ base: 40000 }),
        left: map({ base: 80000, 'tax:iva': 9500 }),
      }),
    ).toEqual([50000n, 9500n]);
  });

  it('ningún impuesto pasa de lo que le queda en el libro; el resto es ingreso', () => {
    expect(
      splitOwnCents({
        own_cents: 59500n,
        lines: lines([['base', 90000], ['tax:iva', 9500]]),
        shared: map({ base: 40000 }),
        left: map({ base: 80000, 'tax:iva': 9499 }),
      }),
    ).toEqual([50001n, 9499n]);
  });

  it('el documento que completa la venta cierra cada impuesto en cero', () => {
    expect(
      splitOwnCents({
        own_cents: 30000n,
        lines: lines([['base', 90000], ['tax:iva', 9500], ['tax:inc', 2000]]),
        shared: map({ base: 81500 }),
        left: map({ base: 26001, 'tax:iva': 3000, 'tax:inc': 999 }),
      }),
    ).toEqual([26001n, 3000n, 999n]);
  });

  it('dos líneas del mismo impuesto se reparten su parte', () => {
    expect(
      splitOwnCents({
        own_cents: 1500n,
        lines: lines([['base', 2000], ['tax:iva', 100], ['tax:iva', 300]]),
        shared: map({ base: 700, 'tax:iva': 200 }),
        left: map({ base: 9000, 'tax:iva': 900 }),
      }),
    ).toEqual([1300n, 50n, 150n]);
  });

  it('sin datos para separar: proporcional, y siempre suma lo propio', () => {
    expect(
      splitOwnCents({
        own_cents: 59500n,
        lines: lines([['base', 100000], ['tax:iva', 19000]]),
        shared: new Map(),
        left: map({ base: 90000, 'tax:iva': 19000 }),
      }),
    ).toEqual([50000n, 9500n]);
  });
});

describe('lineIdentityResolver · qué línea de la orden es cada línea', () => {
  const item = (id: number, product_name: string, product_id: number | null = null) => ({
    id, product_id, product_variant_id: null, product_name,
  });
  const text = (description: string): BilledLine => ({
    product_id: null, product_variant_id: null, description,
  });
  const from = (source_order_item_id: number | null, kind = 'item'): BilledLine => ({
    ...text('Participación Cuenta 1'),
    financial_source_line: { source_order_item_id, kind },
  });

  it('el origen de la línea manda sobre su nombre, y resuelve al producto de la orden', () => {
    const sold = [item(1, 'Cable', 501), item(7, 'Servicio'), item(8, 'Servicio')];
    const of = lineIdentityResolver(sold, [from(1), from(7), from(8)]);
    expect(of.ofBilled(from(1)).product_id).toBe(501);
    expect(of.ofBilled(from(8)).key).toBe(of.ofRefundedItem(sold[2]).key);
    expect(of.ofBilled(from(7)).key).not.toBe(of.ofRefundedItem(sold[2]).key);
    expect(of.ofBilled(from(null, 'shipping')).key).toBe('shipping');
  });

  it('sin origen: el nombre; si se repite, los dos ítems se toman como uno', () => {
    const sold = [item(7, 'Servicio'), item(8, 'Servicio'), item(9, 'Transporte')];
    const of = lineIdentityResolver(sold, sold.map((row) => text(` ${row.product_name} `)));
    expect(of.ofBilled(text('Servicio')).key).toBe(of.ofRefundedItem(sold[0]).key);
    expect(of.ofRefundedItem(sold[0]).key).toBe(of.ofRefundedItem(sold[1]).key);
    expect(of.ofRefundedItem(sold[2]).key).not.toBe(of.ofRefundedItem(sold[0]).key);
  });

  it('un ítem llamado como el flete no se distingue de él; «Transporte» sí', () => {
    const sold = [item(7, 'Envio'), item(8, 'Transporte')];
    const of = lineIdentityResolver(sold, [text('Envio'), text('Envio'), text('Transporte')]);
    expect(of.ofRefundedItem(sold[0]).key).toBe(of.refunded_shipping.key);
    expect(of.ofBilled(text('Transporte')).key).toBe('item:8');
  });

  it('texto que no está en la orden: solo puede ser lo que ningún documento factura', () => {
    const sold = [item(7, 'Instalación'), item(8, 'Transporte'), item(1, 'Cable', 501)];
    const billed = [text('Montaje'), text('Transporte'), text('Cable')];
    const of = lineIdentityResolver(sold, billed);
    expect(of.ofBilled(billed[0]).key).toBeNull();
    expect(of.ofRefundedItem(sold[0]).key).toBeNull();
    expect(of.ofRefundedItem(sold[1]).key).toBe('item:8');
    expect(of.ofRefundedItem(sold[2]).product_id).toBe(501);
  });
});
