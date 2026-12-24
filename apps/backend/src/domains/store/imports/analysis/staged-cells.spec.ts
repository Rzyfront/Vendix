import { canonicalPartyDocument } from '../adapters/party/import-party-document';
import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import type { NormalizeInput } from '../normalize/normalize.types';
import { TableNormalizer } from '../normalize/table-normalizer';
import { canonicalNumberText, compileLayout, fieldReadings, layoutRow, rowData, writtenTexts } from '../staging/staging-layout';
import type { StagingRaw } from '../staging/staging.types';
import { stagedCells, stagedRow } from './staged-cells';

/**
 * u6-24 · Como dueño que sube un Excel, quiero ver en Revisar los precios y
 * las fechas que dice mi archivo: 1,25 es 1,25 (no 1.250) y 3/4/26 es el día
 * que es.
 */
const HEADERS = ['Nombre', 'Precio', 'Fecha compra', 'NIT', 'SKU'];

function stage(rows: unknown[][], extra: Partial<NormalizeInput> = {}, headers = HEADERS) {
  const [table] = new TableNormalizer({ today: '2027-03-20' }).normalize({
    table_key: 's1',
    locator: 'Hoja1',
    rows: [headers, ...rows],
    ...extra,
  });
  return { columns: table.columns, cells: table.rows.map((r) => stagedCells(r, table.columns)) };
}

const parsed = (cells: string[], op: Record<string, unknown>) =>
  layoutRow('1:s1:2', { cells }, compileLayout([{ op: 'parse', ...op } as never]))!;

describe('stagedCells', () => {
  it('pesos con 3 decimales de Excel: el texto guardado se vuelve a leer como el mismo número', () => {
    const { cells } = stage(
      [
        ['Azafrán', '0.125', '', '', 'A1'],
        ['Canela', '1.250', '', '', 'A2'],
        ['Clavos', '1,234.56', '', '', 'A3'],
      ],
      { text_rendering: 'sheetjs' },
    );
    expect(cells.map((c) => parseMoneyCell(c[1]))).toEqual([0.125, 1.25, 1234.56]);
  });

  it('una columna que nadie sabe si es un código conserva el texto del archivo', () => {
    const { cells } = stage([
      ['Arroz', '$ 3.000', '', '', 'A1', '01.02.003', '10.500'],
      ['Frijol', '$ 5.000', '', '', 'A2', '01.02.004', '11.500'],
    ], {}, [...HEADERS, 'Llave', 'Modelo']);
    expect(cells.map((c) => c.slice(5))).toEqual([['01.02.003', '10.500'], ['01.02.004', '11.500']]);
    // The header says it is money: the figure.
    expect(cells.map((c) => parseMoneyCell(c[1]))).toEqual([3000, 5000]);
  });

  it('al asignarla a un campo de cifras se lee como la carga; en un código sigue igual', () => {
    const columns = [{ ref: '0', field: 'sku' }, { ref: '1', field: 'price' }];
    const numeric = fieldReadings([{ key: 'sku', type: 'text' }, { key: 'price', type: 'money' }]);
    const read = (value: string) => rowData({ '0': value, '1': value }, columns, numeric);
    expect(read('10.500')).toEqual({ sku: '10.500', price: '10500' });
    expect(read('$ 1.234,50')).toEqual({ sku: '$ 1.234,50', price: '1234.5' });
    expect(read('1.2500').price).toBe('1.2500');
    expect(read('99.90').price).toBe('99.90');
    expect(read('por definir').price).toBe('por definir');
  });

  it('una fecha corta ambigua queda con su año completo y el orden de la columna la vuelve ISO', () => {
    const { columns, cells } = stage([
      ['Arroz', '3000', '3/4/26', '', 'A1'],
      ['Frijol', '5000', '5/6/26', '', 'A2'],
    ]);
    expect(columns[2]).toMatchObject({ semantic: 'date', date_ambiguous: true });
    const order = columns[2].date_order!;
    expect(parsed(cells[0], { col: 2, date_order: order })['2']).toBe(order === 'mdy' ? '2026-03-04' : '2026-04-03');
    // Whoever knows better changes the order and gets the other day.
    expect(parsed(cells[0], { col: 2, date_order: order === 'mdy' ? 'dmy' : 'mdy' })['2']).toBe(
      order === 'mdy' ? '2026-04-03' : '2026-03-04',
    );
  });

  it('una fecha sin duda se guarda en ISO', () => {
    const { cells } = stage([
      ['Arroz', '3000', '25/12/2026', '', 'A1'],
      ['Frijol', '5000', '30/11/2026', '', 'A2'],
    ]);
    expect(cells.map((c) => c[2])).toEqual(['2026-12-25', '2026-11-30']);
  });

  it('el NIT conserva su dígito de verificación, el SKU sus ceros y lo ilegible queda como vino', () => {
    const { cells } = stage([
      ['Arroz', '3000', '', '900.123.456-8', '00123'],
      ['Frijol', 'por definir', '', '800.197.268-4', '00124'],
      ['Lenteja', '4500', '', '860.002.964-4', '00125'],
    ]);
    expect(cells[0][3]).toBe('900123456-8');
    expect(cells.map((c) => c[4])).toEqual(['00123', '00124', '00125']);
    expect(cells[1][1]).toBe('por definir');
  });

  it('lo que dice el archivo viaja aparte y no cambia cuando una fila más aclara la columna', () => {
    const said = (rows: unknown[][], extra: Partial<NormalizeInput> = {}) => {
      const [table] = new TableNormalizer({ today: '2027-03-20' }).normalize({
        table_key: 's1',
        locator: 'Hoja1',
        rows: [HEADERS, ...rows],
        ...extra,
      });
      const { cells, file } = stagedRow(table.rows[0], table.columns);
      return { cells, says: cells.map((c, i) => file?.[i] ?? c) };
    };
    const row = ['Arroz', '1.500', '3/4/90', '', 'A1'];
    const more = ['Frijol', '1.234,50', '25/12/90', '', 'A2'];
    const [before, after] = [
      said([row], { text_rendering: 'sheetjs' }),
      said([row, more], { text_rendering: 'sheetjs' }),
    ];
    expect(after.cells).not.toEqual(before.cells);
    expect(after.says).toEqual(row);
    expect(before.says).toEqual(row);
  });

  it('el separador que eligió la persona se aplica al texto del archivo, no a lo que ya se leyó de él', () => {
    const decimal = (cell: string, file: string, separator: string) =>
      layoutRow('1:s1:2', { cells: [cell], file: { '0': file } }, compileLayout([{ op: 'parse', col: 0, decimal: separator } as never]))!['0'];
    expect(decimal('1234.5', '1.234,50', ',')).toBe('1234.50');
    expect(decimal('1.25', '1.250', '.')).toBe('1.2500');
    // With the currency sign, the same: the figure of the file.
    expect(decimal('1234.5', '$ 1.234,50', ',')).toBe('1234.50');
    expect(decimal('1234.5', '$ 1,234.50', '.')).toBe('1234.50');
    expect(decimal('5000', '$ 5.000', '.')).toBe('5.0000');
    expect(decimal('-1234.5', '($ 1.234,50)', ',')).toBe('-1234.50');
    // The answer does not fit this figure: what was read stays.
    expect(decimal('1234.5', '$ 1,234.50', ',')).toBe('1234.5');
    expect(decimal('1.5', '1.5', ',')).toBe('1.5');
    // The unit is not part of the figure, and it stays.
    expect(decimal('1.250 kg', '1.250 kg', '.')).toBe('1.2500 kg');
    expect(decimal('1.250 g', '1.250 g', '.')).toBe('1.2500 g');
  });

  it.each([
    ['es-CO', '$ 1.234,50', ',', 1234.5],
    ['es-CO', '1.234,50', ',', 1234.5],
    ['en-US', '$ 1,234.50', ',', 1234.5],
    ['es-CO', '$ 5.000', '.', 5],
    ['es-CO', '$ 5.000', ',', 5000],
  ])('precio %s «%s» con el separador «%s» respondido a mano → %d', (_locale, price, separator, expected) => {
    const [table] = new TableNormalizer({ today: '2027-03-20' }).normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [HEADERS, ['Arroz', price, '', '', 'A1'], ['Frijol', price, '', '', 'A2']],
      text_rendering: 'sheetjs',
    });
    const values = layoutRow('1:s1:2', stagedRow(table.rows[0], table.columns), compileLayout([{ op: 'parse', col: 1, decimal: separator } as never]))!;
    expect(Number(rowData(values, [{ ref: '1', field: 'base_price' }], fieldReadings([{ key: 'base_price', type: 'money' }])).base_price)).toBe(expected);
  });

  it('una cifra con decimales asignada a un campo de texto lleva el texto del archivo; en uno de cifras, el número', () => {
    const raw = { cells: ['0.3750', '1.25', '1234.5'], file: { '0': '0.375', '1': '1.250' } };
    const load = (from: StagingRaw, type: 'string' | 'number' | 'document', ops: Record<string, unknown>[] = []) => {
      const layout = compileLayout(ops as never);
      const columns = [{ ref: '0', field: 'variant_diameter' }, { ref: '1', field: 'sku' }];
      const fields = fieldReadings([{ key: 'variant_diameter', type }, { key: 'sku', type }]);
      return rowData(layoutRow('1:s1:2', from, layout)!, columns, fields, writtenTexts(from, layout));
    };
    expect(load(raw, 'string')).toEqual({ variant_diameter: '0.375', sku: '1.250' });
    expect(load(raw, 'number')).toEqual({ variant_diameter: '0.3750', sku: '1.25' });
    // What the person typed or answered wins.
    expect(load({ ...raw, edits: { '0': '3/8' } }, 'string').variant_diameter).toBe('3/8');
    expect(load(raw, 'string', [{ op: 'parse', col: 1, decimal: '.' }]).sku).toBe('1.2500');
    // A document field takes its digits; a code, what the file says.
    const document = { cells: ['', '1020304050'], file: { '1': '1.020.304.050' } };
    expect(load(document, 'document').sku).toBe('1020304050');
    expect(load(document, 'string').sku).toBe('1.020.304.050');
  });

  /** From the file to the data of the field, as the analysis and Revisar do it. */
  function loaded(header: string, values: string[], field: Parameters<typeof fieldReadings>[0][number], ops: Record<string, unknown>[] = []) {
    const [table] = new TableNormalizer({ today: '2027-03-20' }).normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Nombre', header, 'Precio'], ...values.map((v, i) => [`Producto ${i}`, v, '3000'])],
    });
    const column = table.columns[1];
    // The order a date column was read with travels as a suggested op.
    const suggested = column.date_ambiguous && !ops.length ? [{ op: 'parse', col: 1, date_order: column.date_order, suggested_by: 'rule' }] : ops;
    const layout = compileLayout(suggested as never);
    return table.rows.map((row) => {
      const raw = stagedRow(row, table.columns);
      return rowData(layoutRow('1:s1:2', raw, layout)!, [{ ref: '1', field: field.key }], fieldReadings([field]), writtenTexts(raw, layout))[field.key];
    });
  }
  const SKU = { key: 'sku', type: 'string' as const };
  const WEIGHT = { key: 'weight', type: 'number' as const, unit: 'kg' };

  it.each([
    ['Clave', ['10-02-01', '11-02-01']],
    ['Code', ['10-02-01', '11-02-01']],
    ['Clave', ['10/02/2001', '11/02/2001']],
    ['Zeta', ['10.02.01', '11.02.01']],
    ['Zeta', ['3001234567', '3017654321']],
    ['Contenido', ['500 ml', '750 ml']],
    ['Modelo', ['12-10-24', '25-10-24']],
    ['IVA', ['19%', '5%']],
    ['Talla', ['1.250', '0.375']],
  ])('un campo de texto carga lo que dice el archivo: «%s» %j', (header, values) => {
    expect(loaded(header, values, SKU)).toEqual(values);
  });

  it('el mismo texto en un campo de fecha, teléfono o cifra carga la lectura', () => {
    expect(loaded('Zeta', ['10-02-01', '11-02-01'], { key: 'd', type: 'date' })).toEqual(['2001-02-10', '2001-02-11']);
    expect(loaded('Zeta', ['3001234567', '3017654321'], { key: 'p', type: 'phone' })).toEqual(['+573001234567', '+573017654321']);
    // Read as a phone, it is still the figure of the file.
    expect(loaded('Zeta', ['3001234567', '3017654321'], { key: 'n', type: 'money' })).toEqual(['3001234567', '3017654321']);
    expect(loaded('IVA', ['19%', '5%'], { key: 'n', type: 'percent' })).toEqual(['19', '5']);
  });

  it('una unidad que nadie quitó a mano no se pierde: solo la del propio campo se vuelve cifra', () => {
    expect(loaded('Peso', ['500 g', '250 g', '1 kg'], WEIGHT)).toEqual(['500 g', '250 g', '1']);
    expect(loaded('Peso', ['2,5 kg', '1,25 kg'], WEIGHT)).toEqual(['2.5', '1.25']);
    expect(loaded('Cantidad', ['12 und', '3 cajas'], { key: 'q', type: 'integer' })).toEqual(['12', '3 cajas']);
    expect(loaded('Peso', ['500 g', '250 g'], WEIGHT, [{ op: 'parse', col: 1, unit: 'g' }])).toEqual(['500', '250']);
    expect(loaded('Contenido', ['500 ml', '750 ml'], SKU, [{ op: 'parse', col: 1, unit: 'ml' }])).toEqual(['500', '750']);
  });

  it('partir una columna corta el texto del archivo, no su lectura como fecha', () => {
    const raw = { cells: ['2024-10-12'], file: { '0': '12-10-24' } };
    const layout = compileLayout([{ op: 'split', col: 0, separator: { text: '-' }, parts: 3 }] as never);
    expect(layoutRow('1:s1:2', raw, layout)).toEqual({ '0': '12', '~0': '10', '~0.2': '24' });
  });

  it.each([
    ['CC con DV aparte', ['Tipo de documento', 'Número de documento', 'DV'], ['CC', '1020304050', '8'], '1020304050', '1020304050'],
    ['otra CC con DV aparte', ['Tipo de documento', 'Número de documento', 'DV'], ['CC', '79.456.123', '2'], '79456123', '79456123'],
    ['NIT y DV sin tipo', ['Nombre', 'NIT', 'DV'], ['Granos SAS', '900123456', '8'], '900123456', '900123456'],
    ['NIT con tipo y DV aparte', ['Tipo de documento', 'Número de documento', 'DV'], ['NIT', '900123456', '8'], '900123456', '900123456'],
    ['NIT con el DV en la celda', ['Tipo de documento', 'Número de documento', 'DV'], ['NIT', '900.123.456-8', '8'], '900123456-8', '900123456'],
  ])('%s: el dígito de otra columna no se pega al documento', (_name, headers, row, staged, number) => {
    const { cells } = stage([row], {}, headers);
    const at = headers.findIndex((h) => /NIT|Número/.test(h));
    expect(cells[0][at]).toBe(staged);
    const type = headers.indexOf('Tipo de documento');
    const data = { document_type: type < 0 ? '' : cells[0][type], document_number: cells[0][at], verification_digit: cells[0][2] };
    const fields = { type: 'document_type', number: 'document_number', dv: 'verification_digit' };
    expect(canonicalPartyDocument(data, fields, 'by_person_type').number).toBe(number);
  });

  it('un número muy pequeño o muy grande se escribe sin exponente', () => {
    expect([0.00000012, -1.5e-7, 1e21, 1.25, 0.125].map(canonicalNumberText)).toEqual([
      '0.00000012',
      '-0.00000015',
      '1000000000000000000000',
      '1.25',
      '0.1250',
    ]);
  });

  it('un módulo que no es Productos: las cifras de un ajuste se leen igual y el código queda como vino', () => {
    const numeric = fieldReadings([
      { key: 'sku', type: 'string' },
      { key: 'quantity', type: 'number' },
      { key: 'unit_cost', type: 'money' },
    ]);
    const columns = ['sku', 'quantity', 'unit_cost'].map((field, i) => ({ ref: String(i), field }));
    expect(rowData({ '0': '10.500', '1': '1.500', '2': '$ 3.200,50' }, columns, numeric)).toEqual({
      sku: '10.500',
      quantity: '1500',
      unit_cost: '3200.5',
    });
  });

  it('responder «punto» o «coma» en la tarjeta de formato lee 3 decimales como decimales', () => {
    expect(parseMoneyCell(parsed(['1.250'], { col: 0, decimal: '.' })['0'])).toBe(1.25);
    expect(parseMoneyCell(parsed(['1,250'], { col: 0, decimal: ',' })['0'])).toBe(1.25);
    expect(parseMoneyCell(parsed(['1.250'], { col: 0, decimal: ',' })['0'])).toBe(1250);
  });
});
