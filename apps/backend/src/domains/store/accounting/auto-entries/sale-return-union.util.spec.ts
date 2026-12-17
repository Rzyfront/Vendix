import { ReturnDocument, returnedUnionCents } from './sale-return-union.util';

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

  it('líneas guardadas sin impuesto: se reparten al valor del documento', () => {
    const note = doc(20, 1190, [[1, 1190]]);
    expect(returnedUnionCents([note], [doc(31, 1190, [[1, 1000]])])).toBe(1190n);
  });
});
