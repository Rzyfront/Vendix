import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import type { NormalizeInput } from '../normalize/normalize.types';
import { TableNormalizer } from '../normalize/table-normalizer';
import { compileLayout, layoutRow, numericFields, rowData } from '../staging/staging-layout';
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
    const numeric = numericFields([{ key: 'sku', type: 'text' }, { key: 'price', type: 'money' }] as never);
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
    // Not a plain figure: what was read stays.
    expect(decimal('1234.5', '$ 1,234.50', '.')).toBe('1234.5');
  });

  it('responder «punto» o «coma» en la tarjeta de formato lee 3 decimales como decimales', () => {
    expect(parseMoneyCell(parsed(['1.250'], { col: 0, decimal: '.' })['0'])).toBe(1.25);
    expect(parseMoneyCell(parsed(['1,250'], { col: 0, decimal: ',' })['0'])).toBe(1.25);
    expect(parseMoneyCell(parsed(['1.250'], { col: 0, decimal: ',' })['0'])).toBe(1250);
  });
});
