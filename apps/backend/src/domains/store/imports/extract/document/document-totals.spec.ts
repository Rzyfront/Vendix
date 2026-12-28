import { computeNitDv } from '@common/utils/nit.util';
import type { DocumentCheckTable } from './document-check.types';
import { validateDocumentExtraction } from './document-extraction.validator';
import { groupDocuments } from './document-totals';

/**
 * u5-46 · Como dueño que sube en un PDF las facturas de dos proveedores,
 * quiero que cada una se decida aparte aunque no traigan número ni total.
 */
type Pairs = [string, string][];
const read = (pairs: Pairs) => pairs.map(([key, value]) => ({ key, value }));
/** Groups of pages, by their number; each page with the data it prints. */
const groups = (...headers: unknown[]): number[][] =>
  groupDocuments(headers.map((header, i) => ({ header: Array.isArray(header) ? read(header as Pairs) : header, page: i + 1 }))).map((g) => g.map((t) => t.page));

const A = '900123456';
const B = '901999888';
const withDv = (nit: string) => `${nit.replace(/(\d{3})(\d{3})(\d{3})/, '$1.$2.$3')}-${computeNitDv(nit)}`;

describe('groupDocuments · NIT del proveedor (u5-46)', () => {
  it('dos NIT distintos, sin número ni total, son dos documentos', () => {
    expect(groups([['NIT', A]], [], [['NIT', B]], [])).toEqual([[1, 2], [3, 4]]);
    expect(groups([['NIT', A]], [['N.I.T.', B]])).toEqual([[1], [2]]);
    // The first page did not say it: the second one tells whose document it is.
    expect(groups([], [['NIT', A]], [['NIT proveedor', B]])).toEqual([[1, 2], [3]]);
  });

  it('dos proveedores pueden usar el mismo número de factura', () => {
    expect(groups([['Factura No.', '100'], ['NIT', A]], [['Factura No.', '100'], ['NIT', B]])).toEqual([[1], [2]]);
  });

  it('las páginas de una factura no se parten: sin NIT, o con el mismo escrito de otra forma', () => {
    expect(groups([['NIT', A]], [], [], [])).toEqual([[1, 2, 3, 4]]);
    expect(groups([['NIT', A]], [['NIT', withDv(A)]], [['NIT', `${A}${computeNitDv(A)}`]], [['NIT del proveedor', `NIT ${A}`]])).toEqual([[1, 2, 3, 4]]);
  });

  it('el NIT del comprador, uno mal leído o un texto no separan nada', () => {
    const wrong = `${B}-${(Number(computeNitDv(B)) + 1) % 10}`;
    expect(groups([['NIT', A]], [['NIT cliente', B]], [['NIT', wrong]], [['NIT', 'Régimen común']])).toEqual([[1, 2, 3, 4]]);
    // Both printed as «NIT» in the first page; the next one only repeats one of them.
    expect(groups([['NIT', A], ['NIT', B]], [['NIT', B]], [['NIT', A]])).toEqual([[1, 2, 3]]);
  });

  it('lo que la persona escribió en la primera página no choca con lo mal leído de las demás', () => {
    const corrected = { detected: read([['NIT', '900123450']]), assigned: { nit: { value: A } } };
    expect(groups(corrected, [['NIT', '900123450']], [['NIT', B]])).toEqual([[1, 2, 3]]);
    expect(groups([['NIT', B]], corrected)).toEqual([[1], [2]]);
  });

  it('el número y el total separan como antes', () => {
    expect(groups([['Factura No.', '1'], ['NIT', A]], [['Factura No.', '2'], ['NIT', A]])).toEqual([[1], [2]]);
    expect(groups([['Total', '1.000']], [['Total', '2.000']])).toEqual([[1], [2]]);
    expect(groups([['Total', '1.000'], ['NIT', A]], [['Total', '1.000'], ['NIT', A]])).toEqual([[1, 2]]);
  });
});

describe('el control de una sola factura no cambia con el NIT en sus páginas (u5-46)', () => {
  const HEADERS = ['Producto', 'Cantidad', 'Valor unitario', 'Valor total'];
  const page = (n: number, pairs: Pairs, rows: string[][]): DocumentCheckTable => ({
    id: `t${n}`,
    page: n,
    included: true,
    photo: false,
    header: read(pairs),
    columns: HEADERS.map((header, i) => ({ ref: String(i), header, field: null })),
    rows: rows.map((cells, i) => {
      const values = Object.fromEntries(cells.map((c, k) => [String(k), c]));
      return { id: `t${n}-r${i}`, row_number: i + 1, page: n, values, read: values, excluded: false, edited: new Set<string>(), uncertain: [], unrecovered: [] };
    }),
  });
  /** 4 pages of one invoice; `nits`: what each one prints. */
  const result = (nits: (string | null)[], total: string) => {
    const said = (i: number): Pairs => (nits[i] ? [['NIT', nits[i] as string]] : []);
    const r = validateDocumentExtraction([
      page(1, said(0), [['Arroz', '10', '100.000', '1.000.000']]),
      page(2, said(1), [['Aceite', '5', '41.000', '205.000']]),
      page(3, said(2), [['Sal', '1', '95.000', '95.000']]),
      page(4, [...said(3), ['Subtotal', '1.300.000'], ['IVA 19%', '247.000'], ['Total', total]], [['Azúcar', '1', '0', '0']]),
    ]);
    return JSON.stringify([[...r.rows], [...r.tables], r.totals]);
  };

  it.each(['1.547.000', '1.600.000'])('total %s: mismo cuadre, impuestos y avisos', (total) => {
    const before = result([null, null, null, null], total);
    expect(JSON.parse(before)[2]).toHaveLength(1);
    expect(result([A, null, null, null], total)).toBe(before);
    expect(result([A, withDv(A), A, null], total)).toBe(before);
  });
});
