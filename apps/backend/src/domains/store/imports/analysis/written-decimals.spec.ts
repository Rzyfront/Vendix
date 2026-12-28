import type { TabularExtractor } from '../extract/tabular/tabular-extract.types';
import { CsvStreamExtractor } from '../extract/tabular/csv-stream.extractor';
import { TextExtractor } from '../extract/tabular/text.extractor';
import { collect } from '../extract/tabular/tabular.fixtures-spec';
import type { NormalizedColumn, NormalizedRow } from '../normalize/normalize.types';
import { TableNormalizer } from '../normalize/table-normalizer';
import { compileLayout, fieldReadings, layoutRow, rowData, writtenTexts } from '../staging/staging-layout';
import { stagedRow } from './staged-cells';

/**
 * Como dueño que sube un CSV o pega su lista, quiero que me pregunten qué es
 * «12,000» antes de cargarlo, y que «0,500» sea siempre medio.
 */
const HEADERS = ['SKU', 'Cantidad', 'Costo', 'Peso (kg)'];
const NUMBERS = HEADERS.slice(1);
const FIELDS = fieldReadings([
  { key: 'sku', type: 'text' },
  { key: 'quantity', type: 'number' },
  { key: 'cost', type: 'money' },
  { key: 'weight', type: 'number', unit: 'kg' },
]);
const TOTAL = 320;

interface Read {
  columns: NormalizedColumn[];
  rows: NormalizedRow[];
}

/** The file as it is uploaded or pasted: every figure is integer except the given rows. */
async function read(kind: string, special: Record<number, string[]>): Promise<Read> {
  const lines = Array.from({ length: TOTAL }, (_, i) =>
    [`SKU-${i + 1}`, ...(special[i + 1] ?? [String(i + 1), String(1000 + i), '2'])],
  );
  const buffer = Buffer.from([HEADERS, ...lines].map((l) => l.join(';')).join('\n'));
  const [extractor, file_name, mime, format]: [TabularExtractor, string, string, string] =
    kind === 'CSV'
      ? [new CsvStreamExtractor(), 'lista.csv', 'text/csv', 'csv']
      : [new TextExtractor(), 'texto.txt', 'text/plain', 'text'];
  const chunks = await collect(
    extractor.extract(
      { source_id: 1, file_name, mime, format, size_bytes: buffer.length, buffer } as never,
      { store_id: 1, locale: 'es-CO' },
    ),
  );
  const session = new TableNormalizer({ today: '2026-12-28' }).session({ table_key: 's1', locator: file_name });
  const batches = chunks.flatMap((c) =>
    session.push([...(c.headers && c === chunks[0] ? [c.headers] : []), ...c.rows], c.first_row_number),
  );
  const end = session.finish();
  return { columns: end.tables[0].columns, rows: [...batches, ...end.batches].flatMap((b) => b.rows) };
}

const columnOf = (table: Read, header: string) => table.columns.find((c) => c.header === header)!;
const asked = (table: Read) => NUMBERS.filter((h) => columnOf(table, h).decimal_ambiguous);

/** What the load writes for a row, with the answer to the format question. */
function figures(table: Read, row: number, decimal?: '.' | ',') {
  const found = table.rows.find((r) => r.cells[0].raw === `SKU-${row}`)!;
  const raw = stagedRow(found, table.columns);
  const ops = decimal ? NUMBERS.map((h) => ({ op: 'parse', col: columnOf(table, h).index, decimal })) : [];
  const layout = compileLayout(ops as never);
  const map = Object.entries({ SKU: 'sku', Cantidad: 'quantity', Costo: 'cost', 'Peso (kg)': 'weight' }).map(
    ([header, field]) => ({ ref: String(columnOf(table, header).index), field }),
  );
  const data = rowData(layoutRow('r', raw, layout)!, map, FIELDS, writtenTexts(raw, layout));
  return [data.quantity, data.cost, data.weight].map(Number);
}

describe.each(['CSV', 'texto pegado'])('cifras escritas con separador · %s', (kind) => {
  jest.setTimeout(60_000);

  it.each([
    [1, ',', ['12,000', '5,250', '1,125']],
    [1, '.', ['12.000', '5.250', '1.125']],
    [300, ',', ['12,000', '5,250', '1,125']],
    [300, '.', ['12.000', '5.250', '1.125']],
  ] as const)('fila %i con «%s» y tres dígitos: se pregunta y la carga usa lo respondido', async (row, mark, cells) => {
    const table = await read(kind, { [row]: [...cells] });
    expect(asked(table)).toEqual(NUMBERS);
    expect(figures(table, row, mark)).toEqual([12, 5.25, 1.125]);
    expect(figures(table, row, mark === '.' ? ',' : '.')).toEqual([12000, 5250, 1125]);
    expect(figures(table, row === 1 ? 2 : 1, mark)).toEqual(row === 1 ? [2, 1001, 2] : [1, 1000, 2]);
  });

  it.each([
    [1, 300],
    [300, 1],
  ])('la que empieza en cero (fila %i) es decimal y lee así a las demás (fila %i)', async (zero, other) => {
    for (const mark of [',', '.']) {
      const table = await read(kind, { [zero]: ['0,500', '0,125', '0,250'].map((t) => t.replace(',', mark)) });
      expect(asked(table)).toEqual([]);
      expect(figures(table, zero)).toEqual([0.5, 0.125, 0.25]);
    }
    const both = await read(kind, { [zero]: ['0.500', '0.125', '0.250'], [other]: ['5.000', '5.000', '5.000'] });
    // Leída primero resuelve la columna; después de una dudosa, la pregunta queda.
    expect(asked(both)).toEqual(zero === 1 ? [] : NUMBERS);
    expect(figures(both, zero)).toEqual([0.5, 0.125, 0.25]);
    expect(figures(both, zero, '.')).toEqual([0.5, 0.125, 0.25]);
    expect(figures(both, zero, ',')).toEqual([0.5, 0.125, 0.25]);
    expect(figures(both, other, '.')).toEqual([5, 5, 5]);
  });

  it('en la misma muestra, «0,500» resuelve a «12,000» sin preguntar', async () => {
    const table = await read(kind, { 1: ['12,000', '12,000', '12,000'], 2: ['0,500', '0,500', '0,500'] });
    expect(asked(table)).toEqual([]);
    expect(figures(table, 1)).toEqual([12, 12, 12]);
    expect(figures(table, 2)).toEqual([0.5, 0.5, 0.5]);
  });

  it('con uno, dos o cuatro decimales después del cero también es decimal', async () => {
    const table = await read(kind, { 1: ['0,5', '0,25', '0,1255'], 300: ['0.5', '0.25', '0.1255'] });
    expect(figures(table, 1)).toEqual([0.5, 0.25, 0.1255]);
    expect(figures(table, 300)).toEqual([0.5, 0.25, 0.1255]);
  });

  it('las cifras que ya demuestran su formato no preguntan', async () => {
    const table = await read(kind, { 1: ['1,5', '1.234.567', '1.234,56'], 300: ['2,5', '2.000.000', '7,25'] });
    expect(asked(table)).toEqual([]);
    expect(figures(table, 1)).toEqual([1.5, 1234567, 1234.56]);
    expect(figures(table, 300)).toEqual([2.5, 2000000, 7.25]);
  });
});
