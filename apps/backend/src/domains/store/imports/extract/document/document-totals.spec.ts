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
    expect(groups(corrected, [['NIT', '900123450']], [['NIT', B]])).toEqual([[1, 2], [3]]);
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

describe('groupDocuments · el NIT escrito y el del comprador (u5-50)', () => {
  it('escribir o confirmar el NIT de la primera página no junta a dos proveedores', () => {
    const pages = (first: unknown) => [first, [['NIT', A]], [['NIT', B]], []] as const;
    for (const value of [A, withDv(A), '900555444']) {
      expect(groups(...pages({ detected: read([['NIT', A]]), assigned: { nit: { value } } }))).toEqual([[1, 2], [3, 4]]);
    }
    // Las que no imprimen NIT siguen con la suya.
    const written = { detected: [], assigned: { nit: { value: A } } };
    expect(groups(written, [], [['NIT', B]], [])).toEqual([[1, 2], [3, 4]]);
  });

  const FE: Pairs = [['Factura No.', 'FE-1']];
  it('el mismo número y el NIT que otra página rotula como del comprador es la misma factura', () => {
    expect(groups([...FE, ['NIT', A], ['NIT cliente', B]], [...FE, ['NIT', B]])).toEqual([[1, 2]]);
    expect(groups([...FE, ['NIT', B]], [...FE, ['NIT', A], ['NIT del adquiriente', B]])).toEqual([[1, 2]]);
    expect(groups([...FE, ['NIT', A], ['NIT/CC cliente', B]], [...FE], [...FE, ['NIT', B]])).toEqual([[1, 2, 3]]);
    // Otras formas de rotular a quien compra (u5-55).
    for (const buyer of ['Identificación cliente', 'Identificación del cliente', 'Cliente NIT/CC', 'Cliente NIT', 'Cliente identificación', 'Identificación del adquiriente']) {
      expect([buyer, groups([...FE, ['NIT', A], [buyer, B]], [...FE, ['NIT', B]])]).toEqual([buyer, [[1, 2]]]);
      // Ese rótulo tampoco abre otra factura cuando va solo.
      expect([buyer, groups([...FE, ['NIT', A]], [...FE, [buyer, B]])]).toEqual([buyer, [[1, 2]]]);
    }
    expect(groups([...FE, ['NIT', A], ['Identificación proveedor', B]], [...FE, ['NIT', B]])).toEqual([[1], [2]]);
    // Quien emite la factura electrónica por el proveedor, solo si la página lo dice.
    expect(groups([...FE, ['NIT', A], ['NIT proveedor tecnológico', B]], [...FE, ['NIT', B]])).toEqual([[1, 2]]);
    // La primera imprime los dos y la otra repite uno.
    expect(groups([...FE, ['NIT', A], ['NIT', B]], [...FE, ['NIT', B]])).toEqual([[1, 2]]);
  });

  it('dos proveedores con el mismo número siguen siendo dos; ante la duda, también', () => {
    const C = '830111222';
    expect(groups([...FE, ['NIT', A]], [...FE, ['NIT', B]])).toEqual([[1], [2]]);
    expect(groups([...FE, ['NIT', A], ['NIT cliente', B]], [...FE, ['NIT proveedor', B]])).toEqual([[1], [2]]);
    expect(groups([...FE, ['NIT', A], ['NIT cliente', B]], [...FE, ['NIT', B], ['NIT cliente', C]])).toEqual([[1], [2]]);
    expect(groups([...FE, ['Proveedor', 'Textiles Norte'], ['NIT', A], ['NIT cliente', B]], [...FE, ['Proveedor', 'Ferretería Sur'], ['NIT', B]])).toEqual([[1], [2]]);
    expect(groups([...FE, ['NIT', A], ['NIT', C]], [...FE, ['NIT', C], ['NIT', B]])).toEqual([[1], [2]]);
    // Sin el mismo número, el rótulo no alcanza.
    expect(groups([['NIT', A], ['NIT cliente', B]], [['NIT', B]])).toEqual([[1], [2]]);
  });

  it('el NIT que se repite puede ser el del comprador: con otro nombre de proveedor son dos facturas', () => {
    const SUR: Pairs = [['Proveedor', 'Ferretería Sur'], ['NIT', A], ['NIT', B]];
    const NORTE: Pairs = [['Proveedor', 'Textiles Norte'], ['NIT', B]];
    for (const [first, second] of [[SUR, NORTE], [NORTE, SUR]]) {
      expect(groups([...FE, ...first], [...FE, ...second])).toEqual([[1], [2]]);
      expect(groups(first, second)).toEqual([[1], [2]]);
      expect(groups([...first, ['Total', '100']], [...second, ['Total', '60']])).toEqual([[1], [2]]);
    }
    // El mismo nombre escrito de otra forma, o el que se leyó mal y la persona corrigió, sigue en su factura.
    expect(groups([...FE, ...SUR], [...FE, ['Proveedor', 'FERRETERIA SUR S.A.S.'], ['NIT', B]])).toEqual([[1, 2]]);
    const corrected = { detected: read([...FE, ...SUR]), assigned: { supplier: { value: 'Distribuidora Andina' } } };
    expect(groups(corrected, [...FE, ['Proveedor', 'Ferretería Sur'], ['NIT', B]])).toEqual([[1, 2]]);
    expect(groups(corrected, [...FE, ...NORTE])).toEqual([[1], [2]]);
  });
});

describe('groupDocuments · las dos páginas imprimen el NIT de la tienda y la persona escribe el del proveedor (u5-50)', () => {
  const C = '830111222';
  const FE: Pairs = [['Factura No.', 'FE-1']];
  const SUR: Pairs = [['Proveedor', 'Ferretería Sur']];
  const NORTE: Pairs = [['Proveedor', 'Textiles Norte']];
  const page = (nit: string | null, pairs: Pairs = []) => ({ detected: read([...pairs, ['NIT', B]]), assigned: nit ? { nit: { value: nit } } : {} });

  it.each<[string, Pairs, Pairs]>([
    ['sin número', [], []],
    ['con otro nombre', SUR, NORTE],
    ['con el mismo número', FE, FE],
    ['con otro nombre y el mismo número', [...FE, ...SUR], [...FE, ...NORTE]],
    ['con otro total', [['Total', '100']], [['Total', '60']]],
    ['con el mismo nombre', SUR, SUR],
  ])('dos NIT escritos y distintos son dos facturas: %s', (_label, first, second) => {
    expect(groups(page(A, first), page(C, second))).toEqual([[1], [2]]);
    // Uno de los dos es el que se imprimió: también lo escribió la persona.
    expect(groups(page(A, first), page(B, second))).toEqual([[1], [2]]);
    // Tres páginas: la del medio repite el NIT impreso y sigue en la primera.
    expect(groups(page(A, first), page(null, first), page(C, second))).toEqual([[1, 2], [3]]);
  });

  it('con uno solo escrito, otro nombre de proveedor separa; sin nombre o con el mismo, sigue en su factura', () => {
    for (const more of [[], FE] as Pairs[]) {
      expect(groups(page(A, [...more, ...SUR]), page(null, [...more, ...NORTE]))).toEqual([[1], [2]]);
      expect(groups(page(null, [...more, ...SUR]), page(A, [...more, ...NORTE]))).toEqual([[1], [2]]);
      for (const second of [[], SUR, [['Proveedor', 'FERRETERIA SUR S.A.S.']]] as Pairs[]) {
        expect(groups(page(A, [...more, ...SUR]), page(null, [...more, ...second]))).toEqual([[1, 2]]);
        expect(groups(page(null, [...more, ...SUR]), page(A, [...more, ...second]))).toEqual([[1, 2]]);
      }
    }
  });

  it('el mismo NIT escrito en las dos, con su dígito o sin él, es una', () => {
    expect(groups(page(A), page(withDv(A)))).toEqual([[1, 2]]);
  });
});

describe('groupDocuments · el dígito de verificación mal leído (u5-50)', () => {
  const misread = (nit: string) => `${nit}-${(Number(computeNitDv(nit)) + 1) % 10}`;
  it.each<[string, Pairs, Pairs]>([
    ['el mismo número de factura', [['Factura No.', 'FE-1']], [['Factura No.', 'FE-1']]],
    ['el mismo número y cada una con su total', [['Factura No.', 'FE-1'], ['Total', '100']], [['Factura No.', 'FE-1'], ['Total', '60']]],
    ['sin número', [], []],
  ])('no junta a dos proveedores: %s', (_label, first, second) => {
    expect(groups([...first, ['NIT', misread(A)]], [...second, ['NIT', B]])).toEqual([[1], [2]]);
    expect(groups([...first, ['NIT', A]], [...second, ['NIT', misread(B)]])).toEqual([[1], [2]]);
    expect(groups([...first, ['NIT', misread(A)]], [...second, ['NIT', misread(B)]])).toEqual([[1], [2]]);
  });

  it('el mismo número base es el mismo NIT, con el dígito bueno, malo o sin él', () => {
    expect(groups([['NIT', misread(A)]], [['NIT', misread(A)], ['Factura No.', 'FE-1']])).toEqual([[1, 2]]);
    for (const other of [A, withDv(A)]) {
      expect(groups([['NIT', misread(A)]], [['NIT', other]])).toEqual([[1, 2]]);
      expect(groups([['NIT', other]], [['NIT', misread(A)]])).toEqual([[1, 2]]);
    }
    // El mal leído que la persona corrigió sigue en su factura.
    const corrected = { detected: read([['NIT', misread(B)]]), assigned: { nit: { value: A } } };
    expect(groups(corrected, [['NIT', misread(B)]], [['NIT', '830111222']])).toEqual([[1, 2], [3]]);
  });
});

/**
 * u5-50 · Como dueño que sube una factura con descuento e IVA por línea, quiero
 * que solo se dé por bueno el total que corresponde a sus líneas.
 */
describe('una sola base para las líneas y su IVA (u5-50)', () => {
  type Line = Record<string, string>;
  const check = (pairs: Pairs, lines: Line[], titles = Object.keys(lines[0])) => {
    const table: DocumentCheckTable = {
      id: 't1',
      page: 1,
      included: true,
      photo: false,
      header: read(pairs),
      columns: titles.map((header, i) => ({ ref: String(i), header, field: null })),
      rows: lines.map((line, i) => {
        const values = Object.fromEntries(titles.map((title, k) => [String(k), line[title] ?? '']));
        return { id: `r${i}`, row_number: i + 1, page: 1, values, read: values, excluded: false, edited: new Set<string>(), uncertain: [], unrecovered: [] };
      }),
    };
    return validateDocumentExtraction([table]).totals.map((t) => t.total);
  };
  const balanced = (pairs: Pairs, lines: Line[]) => check(pairs, lines).map((t) => t.balanced);
  const line = (extra: Line = {}): Line => ({ Producto: 'Arroz', Cantidad: '10', 'Valor unitario': '1.000', 'Descuento %': '10', 'IVA %': '19', ...extra });

  it.each<[string, Pairs, Line, boolean]>([
    ['el correcto', [['Total', '10.710']], line(), true],
    ['las líneas sin descuento con el IVA de después', [['Total', '11.710']], line(), false],
    ['lo mismo, con ese IVA impreso', [['IVA', '1.710'], ['Total', '11.710']], line(), false],
    ['el correcto, con el IVA impreso', [['IVA', '1.710'], ['Total', '10.710']], line(), true],
    ['el correcto, con todo impreso', [['Subtotal', '10.000'], ['Descuento', '1.000'], ['IVA', '1.710'], ['Total', '10.710']], line(), true],
    ['la línea ya traía el descuento', [['Total', '10.710']], line({ 'Valor total': '9.000' }), true],
    ['la línea ya lo traía, con el IVA impreso', [['IVA', '1.710'], ['Total', '10.710']], line({ 'Valor total': '9.000' }), true],
    ['el IVA de antes del descuento', [['Total', '10.900']], line(), true],
    ['el descuento es solo informativo', [['Total', '11.900']], line(), true],
  ])('descuento e IVA por línea, %s', (_label, pairs, one, right) => {
    expect(balanced(pairs, [one])).toEqual([right]);
  });

  it.each<[string, Line, Pairs, boolean]>([
    ['5 % de 12.350, redondeado a la decena', { Cantidad: '1', 'Valor unitario': '12.350', 'Descuento %': '5' }, [['Subtotal', '12.350'], ['Descuento', '620'], ['IVA', '2.229'], ['Total', '13.959']], true],
    ['«33 %» de lo que fue 33,3 %', { Cantidad: '1', 'Valor unitario': '1.000', 'Descuento %': '33' }, [['Descuento', '333'], ['IVA', '126,73'], ['Total', '793,73']], true],
    ['el de la línea y uno general, juntos', {}, [['Descuento', '1.500'], ['IVA', '1.710'], ['Total', '10.210']], true],
    ['5 % redondeado, sin restarlo del total', { Cantidad: '1', 'Valor unitario': '12.350', 'Descuento %': '5' }, [['Subtotal', '12.350'], ['Descuento', '620'], ['IVA', '2.229'], ['Total', '14.579']], false],
    ['uno general sin el de la línea', {}, [['Descuento', '500'], ['IVA', '1.710'], ['Total', '11.210']], false],
    ['un anticipo no es el descuento de la línea', {}, [['Anticipo', '2.000'], ['IVA', '1.710'], ['Total', '9.710']], false],
    ['el anticipo, con el descuento restado', {}, [['Anticipo', '2.000'], ['IVA', '1.710'], ['Total', '8.710']], true],
    ['otro 10 % general, con el IVA de lo que queda', {}, [['Descuento', '10 %'], ['Total', '9.639']], true],
    ['ese 10 % sin el de la línea', {}, [['Descuento', '10 %'], ['Total', '10.810']], false],
    ['el 10 % con su valor es el de la línea', {}, [['Descuento', '10 %'], ['Descuento', '1.000'], ['Total', '9.639']], false],
  ])('el descuento impreso: %s', (_label, extra, pairs, right) => {
    const totals = check(pairs, [line(extra)]);
    expect(totals.map((t) => t.balanced)).toEqual([right]);
    if (!right) expect(Math.abs(totals[0].difference)).toBeGreaterThan(1);
  });

  it.each<[string, Line, Pairs, boolean]>([
    ['general además del de la línea, sin restar el de la línea', {}, [['Descuento general', '500'], ['IVA', '1.615'], ['Total', '11.115']], false],
    ['general además del de la línea', {}, [['Descuento general', '500'], ['IVA', '1.615'], ['Total', '10.115']], true],
    ['general y la línea ya neta', { 'Valor total': '9.000' }, [['Descuento general', '500'], ['IVA', '1.615'], ['Total', '10.115']], true],
    ['IVA en pesos por línea, sin restarlo', { 'IVA %': '1.710' }, [['Total', '11.710']], false],
    ['IVA en pesos por línea', { 'IVA %': '1.710' }, [['Total', '10.710']], true],
    ['IVA solo al pie, sin restarlo', { 'IVA %': '' }, [['IVA', '1.710'], ['Total', '11.710']], false],
    ['IVA solo al pie', { 'IVA %': '' }, [['IVA', '1.710'], ['Total', '10.710']], true],
    ['IVA solo al pie y la línea ya neta', { 'IVA %': '', 'Valor total': '9.000' }, [['IVA', '1.710'], ['Total', '10.710']], true],
    ['IVA al pie de antes del descuento', { 'IVA %': '' }, [['IVA', '1.900'], ['Total', '11.900']], true],
    ['IVA solo al pie y un general, sin restar el de la línea', { 'IVA %': '' }, [['Descuento general', '500'], ['IVA', '1.615'], ['Total', '11.115']], false],
    ['IVA solo al pie y un general', { 'IVA %': '' }, [['Descuento general', '500'], ['IVA', '1.615'], ['Total', '10.115']], true],
  ])('el IVA de después del descuento: %s', (_label, extra, pairs, right) => {
    const one = line(extra);
    // Un «IVA %» con dinero es una columna «IVA».
    const said = Object.fromEntries(Object.entries(one).flatMap(([k, v]) => (k !== 'IVA %' ? [[k, v]] : v === '1.710' ? [['IVA', v]] : v ? [[k, v]] : [])));
    const totals = check(pairs, [said]);
    expect(totals.map((t) => t.balanced)).toEqual([right]);
    if (!right) expect(Math.abs(totals[0].difference)).toBeGreaterThan(1);
  });

  it.each<[string, Line[], Pairs, boolean]>([
    [
      'el IVA con el general coincide con el de otro descuento de la línea',
      [line({ 'Valor total': '9.000' }), line({ Producto: 'Sal', 'Descuento %': '30', 'IVA %': '0', 'Valor total': '7.000' })],
      [['Descuento general', '1.600'], ['IVA', '1.539'], ['Total', '15.939']],
      true,
    ],
    [
      'ese total sin restar el general',
      [line({ 'Valor total': '9.000' }), line({ Producto: 'Sal', 'Descuento %': '30', 'IVA %': '0', 'Valor total': '7.000' })],
      [['Descuento general', '1.600'], ['IVA', '1.539'], ['Total', '17.539']],
      false,
    ],
    [
      'tres tarifas y descuentos',
      [
        line({ Cantidad: '2', 'Valor unitario': '49.650', 'Descuento %': '0', 'IVA %': '5', 'Valor total': '99.300' }),
        line({ Cantidad: '12', 'Valor unitario': '20.300', 'Descuento %': '19', 'IVA %': '5', 'Valor total': '197.316' }),
        line({ Cantidad: '6', 'Valor unitario': '39.950', 'Descuento %': '0', 'IVA %': '19', 'Valor total': '239.700' }),
      ],
      [['Subtotal', '582.600'], ['Total descuentos', '46.284'], ['Descuento general', '16.089'], ['IVA', '58.563'], ['Total a pagar', '578.790']],
      true,
    ],
  ])('las líneas ya netas y un descuento general: %s', (_label, lines, pairs, right) => {
    expect(balanced(pairs, lines)).toEqual([right]);
  });

  it.each<[string, Line[], Pairs, boolean]>([
    ['con el IVA impreso', [line({ 'Valor total': '9.000' })], [['Descuento', '1.500'], ['IVA', '1.615'], ['Total', '10.115']], true],
    ['sin el IVA impreso', [line({ 'Valor total': '9.000' })], [['Descuento', '1.500'], ['Total', '10.115']], true],
    ['sin restar el de la línea', [line({ 'Valor total': '9.000' })], [['Descuento', '1.500'], ['IVA', '1.615'], ['Total', '11.115']], false],
    ['«Descuento total»', [line({ 'Valor total': '9.000' })], [['Descuento total', '1.500'], ['IVA', '1.615'], ['Total', '10.115']], true],
    ['«Descuento total», sin restar el general', [line({ 'Valor total': '9.000' })], [['Descuento total', '1.500'], ['IVA', '1.615'], ['Total', '10.615']], false],
    ['«Descuentos totales», sin restar el general', [line({ 'Valor total': '9.000' })], [['Descuentos totales', '1.500'], ['IVA', '1.615'], ['Total', '10.615']], false],
    ['con otro total', [line({ 'Valor total': '9.000' })], [['Descuento', '1.500'], ['IVA', '1.615'], ['Total', '10.215']], false],
    ['el general impreso también aparte se resta una vez', [line({ 'Valor total': '9.000' })], [['Total descuentos', '1.500'], ['Descuento general', '500'], ['IVA', '1.615'], ['Total', '10.115']], true],
    ['ese, restado dos veces', [line({ 'Valor total': '9.000' })], [['Total descuentos', '1.500'], ['Descuento general', '500'], ['IVA', '1.615'], ['Total', '9.615']], false],
    ['con el de la línea impreso aparte, el otro es entero', [line({ 'Valor total': '9.000' })], [['Total descuentos', '1.000'], ['Descuento general', '1.500'], ['IVA', '1.425'], ['Total', '9.925']], false],
    ['ese, con el general entero', [line({ 'Valor total': '9.000' })], [['Total descuentos', '1.000'], ['Descuento general', '1.500'], ['IVA', '1.425'], ['Total', '8.925']], true],
    ['uno todo general: el IVA impreso lo dice', [line({ 'Valor total': '9.000' })], [['Descuento general', '1.500'], ['IVA', '1.425'], ['Total', '9.925']], false],
    ['sin IVA, el rótulo «general» lo dice', [line({ 'Valor total': '9.000', 'IVA %': '0' })], [['Descuento general', '1.500'], ['Total', '8.500']], false],
    ['uno todo general, bien restado', [line({ 'Valor total': '9.000' })], [['Descuento general', '1.500'], ['IVA', '1.425'], ['Total', '8.925']], true],
    ['un anticipo no junta el de la línea', [line({ 'Valor total': '9.000' })], [['Anticipo', '1.500'], ['IVA', '1.615'], ['Total', '10.115']], false],
  ])('la línea ya neta y un «Descuento» que junta el suyo y uno general: %s', (_label, lines, pairs, right) => {
    const totals = check(pairs, lines);
    expect(totals.map((t) => t.balanced)).toEqual([right]);
    if (!right) expect(Math.abs(totals[0].difference)).toBeGreaterThan(1);
  });

  it.each<[string, Pairs, boolean]>([
    ['no resta el general', [['Descuento', '1.500'], ['IVA', '1.615'], ['Total', '10.615']], false],
    ['no resta el general, con el subtotal', [['Subtotal', '10.000'], ['Descuento', '1.500'], ['IVA', '1.615'], ['Total', '10.615']], false],
    ['resta el general', [['Descuento', '1.500'], ['IVA', '1.615'], ['Total', '10.115']], true],
    ['resta el general, con el subtotal', [['Subtotal', '10.000'], ['Descuento', '1.500'], ['IVA', '1.615'], ['Total', '10.115']], true],
    ['el descuento es solo el de la línea', [['Descuento', '1.000'], ['IVA', '1.710'], ['Total', '10.710']], true],
    ['con el IVA de las líneas no se sabe si es informativo', [['Descuento', '1.500'], ['IVA', '1.710'], ['Total', '10.710']], true],
  ])('la línea ya neta y un «Descuento» que junta los dos: el total %s (u5-55)', (_label, pairs, right) => {
    const totals = check(pairs, [line({ 'Valor total': '9.000' })]);
    expect(totals.map((t) => t.balanced)).toEqual([right]);
    // Lo que falta restar es justo el descuento general.
    if (!right) expect(totals[0]).toMatchObject({ printed: 10615, expected: 10115 });
    if (!right) expect(Math.abs(totals[0].difference)).toBe(500);
  });

  it.each<[string, boolean]>([['9.550', false], ['8.550', true], ['8.500', true], ['9.500', true]])('10 %% por línea y «Descuento: 5 %%» sin IVA, total %s', (total, right) => {
    const totals = check([['Descuento', '5 %'], ['Total', total]], [line({ 'IVA %': '' })]);
    expect(totals.map((t) => t.balanced)).toEqual([right]);
    if (!right) expect(totals[0].difference).not.toBe(0);
  });

  it('facturas correctas con el descuento redondeado al peso o a la decena: todas cuadran', () => {
    // Pseudoaleatorio con semilla fija: siempre las mismas facturas.
    let seed = 7;
    const next = (max: number): number => (seed = (seed * 48271) % 2147483647) % max;
    const figure = (n: number): string => n.toLocaleString('es-CO', { useGrouping: true }).replace(/^(\d)(\d{3})$/, '$1.$2');
    for (const unit of [1, 10]) {
      const wrong: unknown[] = [];
      for (let i = 0; i < 1000; i++) {
        const items = Array.from({ length: 1 + next(4) }, () => ({ quantity: 1 + next(12), price: 500 + 50 * next(2000), rate: 1 + next(40) }));
        const gross = items.reduce((sum, l) => sum + l.quantity * l.price, 0);
        const off = Math.round(items.reduce((sum, l) => sum + (l.quantity * l.price * l.rate) / 100, 0) / unit) * unit;
        const vat = Math.round((gross - off) * 0.19);
        const said: Pairs = [['Subtotal', figure(gross)], ['Descuento', figure(off)], ['IVA', figure(vat)], ['Total', figure(gross - off + vat)]];
        const right = balanced(said, items.map((l) => line({ Cantidad: String(l.quantity), 'Valor unitario': figure(l.price), 'Descuento %': String(l.rate) })));
        if (right.length !== 1 || !right[0]) wrong.push([said, items]);
      }
      expect(wrong).toEqual([]);
    }
  });

  it('con «INC» e «IVA» se coteja la columna que carga la línea', () => {
    const table = (titles: string[], cells: string[]): DocumentCheckTable => {
      const values = Object.fromEntries(cells.map((c, i) => [String(i), c]));
      return {
        id: 't1', page: 1, included: true, photo: false, header: read([['Total', '1.190']]),
        columns: titles.map((header, i) => ({ ref: String(i), header, field: header === 'IVA' ? 'tax_rate' : null })),
        rows: [{ id: 'r1', row_number: 1, page: 1, values, read: values, excluded: false, edited: new Set<string>(), uncertain: [], unrecovered: [] }],
      };
    };
    const right = (titles: string[], cells: string[]) => validateDocumentExtraction([table(titles, cells)]).totals.map((t) => t.total.balanced);
    expect(right(['Producto', 'Cantidad', 'Valor unitario', 'INC', 'IVA'], ['Arroz', '1', '1.000', '0', '19'])).toEqual([true]);
    expect(right(['Producto', 'Cantidad', 'Valor unitario', 'IVA', 'INC'], ['Arroz', '1', '1.000', '19', '0'])).toEqual([true]);
  });

  const taxed: Line = { Producto: 'Arroz', Cantidad: '1', 'Valor unitario': '150.000', 'IVA %': '19', 'Valor total': '150.000' };
  const less: [string, string] = ['Descuento', '15.000'];
  it('un descuento general antes del IVA que la factura no imprime: 135.000 + 25.650', () => {
    const [total] = check([less, ['Total', '160.650']], [taxed]);
    expect(total).toMatchObject({ balanced: true, lines: 150000, expected: 160650, difference: 0 });
    expect(total.adjustments).toEqual([{ kind: 'discount', amount: -15000 }, { kind: 'tax', amount: 25650 }]);
    // Con dos tarifas baja igual cada una; un flete aparte se suma después.
    const exempt: Line = { ...taxed, Producto: 'Sal', 'Valor unitario': '50.000', 'Valor total': '50.000', 'IVA %': '0' };
    expect(balanced([['Descuento', '20.000'], ['Total', '205.650']], [taxed, exempt])).toEqual([true]);
    expect(balanced([less, ['Flete', '5.000'], ['Total', '165.650']], [taxed])).toEqual([true]);
    // Con el descuento de cada línea, el general se quita de lo que queda: (10.000 − 1.000 − 500) × 1,19.
    expect(balanced([['Descuento general', '500'], ['Total', '10.115']], [line()])).toEqual([true]);
  });

  it.each<[string, Pairs]>([
    ['otro total', [less, ['Total', '161.650']]],
    ['el total sin ningún descuento impreso', [['Total', '160.650']]],
    ['un anticipo no baja el IVA', [['Anticipo', '15.000'], ['Total', '160.650']]],
    ['el descuento sin bajar las líneas', [less, ['Total', '175.650']]],
    ['el IVA impreso dice otra cosa', [less, ['IVA', '28.500'], ['Total', '160.650']]],
  ])('sigue sin cuadrar: %s', (_label, pairs) => {
    expect(balanced(pairs, [taxed])).toEqual([false]);
  });

  const plain: Line = { Producto: 'Arroz', Cantidad: '1', 'Valor unitario': '100.000', 'Valor total': '100.000' };
  it('«Descuento: 10 %» es el 10 % de las líneas, no 10 pesos', () => {
    expect(balanced([['Descuento', '10 %'], ['Total', '90.000']], [plain])).toEqual([true]);
    expect(balanced([['Descuento', '10 %'], ['Total', '99.990']], [plain])).toEqual([false]);
    expect(balanced([['Descuento', '10 %'], ['Descuento', '10.000'], ['Total', '80.000']], [plain])).toEqual([false]);
    expect(balanced([['IVA', '19 %'], ['Total', '100.019']], [plain])).toEqual([false]);
    // Antes del IVA de cada línea, y el mismo que ya trae cada una.
    expect(balanced([['Descuento', '10 %'], ['Total', '160.650']], [taxed])).toEqual([true]);
    expect(balanced([['Descuento', '10 %'], ['Total', '10.710']], [line()])).toEqual([true]);
    // Sin un total no hay nada que cotejar.
    expect(check([['Descuento', '10 %']], [plain])).toEqual([]);
  });

  it('la fila «Descuento | 10 %» del cuadro se lee igual', () => {
    const box = (total: string) => [plain, { Producto: 'Descuento', 'Valor total': '10 %' }, { Producto: 'Total', 'Valor total': total }];
    expect(balanced([], box('90.000'))).toEqual([true]);
    expect(balanced([], box('99.990'))).toEqual([false]);
  });
});
