import * as XLSX from 'xlsx';
import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import type { TabularChunk } from '../extract/tabular/tabular-extract.types';
import { XlsxWorkerExtractor } from '../extract/tabular/xlsx.extractor';
import { collect } from '../extract/tabular/tabular.fixtures-spec';
import type { NormalizedColumn, NormalizedRow } from '../normalize/normalize.types';
import { TableNormalizer } from '../normalize/table-normalizer';
import { compileLayout, fieldReadings, isFileNumber, layoutRow, rowData, shownNumberNotices, writtenTexts } from '../staging/staging-layout';
import { stagedRow } from './staged-cells';

/**
 * Como dueño que sube su lista de Excel, quiero que 12,375 kg sea 12,375 en la
 * fila que sea, y que me pregunten cuando una cifra escrita se puede leer de
 * dos maneras.
 */
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const HEADERS = ['Nombre', 'SKU', 'Cantidad', 'Costo', 'Peso (kg)', 'Código de barras', 'NIT', 'Cuenta contable', 'Fecha', 'Descuento %'];
const FIELDS = fieldReadings([
  { key: 'sku', type: 'text' },
  { key: 'quantity', type: 'number' },
  { key: 'cost', type: 'money' },
  { key: 'weight', type: 'number', unit: 'kg' },
]);
/** Row 300 of the sheet, far past the sample the columns are typed with. */
const LATE = 298;
const TOTAL = 320;

type Cell = string | number | null;
const plainRow = (i: number): Cell[] =>
  [`Producto ${i}`, `SKU-${i}`, i + 1, 1000 + i, 2, 7701234500000 + i, 900123456, 110505, 46085, 0.19];

function book(rows: Cell[][], tune?: (sheet: XLSX.WorkSheet) => void, hidden = false): Buffer {
  const wb = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([HEADERS, ...rows]);
  tune?.(sheet);
  if (hidden) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Nota'], ['hola']]), 'Portada');
  XLSX.utils.book_append_sheet(wb, sheet, 'Hoja1');
  if (hidden) wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

interface Read {
  columns: NormalizedColumn[];
  rows: NormalizedRow[];
}

function normalize(chunks: Pick<TabularChunk, 'rows' | 'first_row_number' | 'numbers'>[], workbook = true): Read {
  const session = new TableNormalizer({ today: '2026-12-28' }).session({
    table_key: 's1',
    locator: 'Hoja1',
    ...(workbook ? { text_rendering: 'sheetjs' as const } : {}),
  });
  const batches = chunks.flatMap((c) => session.push(c.rows, c.first_row_number, undefined, c.numbers));
  const end = session.finish();
  return { columns: end.tables[0].columns, rows: [...batches, ...end.batches].flatMap((b) => b.rows) };
}

async function read(buffer: Buffer): Promise<Read> {
  const input = { source_id: 1, file_name: 'lista.xlsx', mime: XLSX_MIME, format: 'sheet' as const, size_bytes: buffer.length, buffer };
  const chunks = (await collect(new XlsxWorkerExtractor().extract(input, { store_id: 1, locale: 'es-CO' }))) as TabularChunk[];
  return normalize(chunks.filter((c) => c.locator === 'Hoja1'));
}

const columnOf = (table: Read, header: string) => table.columns.find((c) => c.header === header)!;

/** What the review shows and the load writes for a row, with the answer to the format question. */
function dataOf(table: Read, at: number, decimal?: '.' | ',') {
  const raw = stagedRow(table.rows[at], table.columns);
  const ops = decimal ? ['Cantidad', 'Costo', 'Peso (kg)'].map((h) => ({ op: 'parse', col: columnOf(table, h).index, decimal })) : [];
  const layout = compileLayout(ops as never);
  const map = Object.entries({ SKU: 'sku', Cantidad: 'quantity', Costo: 'cost', 'Peso (kg)': 'weight' }).map(
    ([header, field]) => ({ ref: String(columnOf(table, header).index), field }),
  );
  return rowData(layoutRow('r', raw, layout)!, map, FIELDS, writtenTexts(raw, layout));
}

const figures = (data: Record<string, unknown>) => [data.quantity, data.cost, data.weight].map(Number);

describe('cifras con decimales de Excel', () => {
  jest.setTimeout(120_000);

  const rows = Array.from({ length: TOTAL }, (_, i) => plainRow(i));
  rows[LATE] = [...plainRow(LATE).slice(0, 2), 12.375, 1234.567, 0.125, ...plainRow(LATE).slice(5)];
  rows[LATE + 1] = [...plainRow(LATE + 1).slice(0, 2), 1.5, 950.125, 12.375, ...plainRow(LATE + 1).slice(5)];

  it.each([['a la vista', false], ['oculta', true]])('hoja %s: la fila 300 se lee con el número de Excel, sin preguntar', async (_name, hidden) => {
    const table = await read(book(rows, undefined, hidden));
    expect(table.rows).toHaveLength(TOTAL);
    expect(figures(dataOf(table, LATE))).toEqual([12.375, 1234.567, 0.125]);
    expect(figures(dataOf(table, LATE + 1))).toEqual([1.5, 950.125, 12.375]);
    expect(figures(dataOf(table, 0))).toEqual([1, 1000, 2]);
    for (const header of ['Cantidad', 'Costo', 'Peso (kg)'])
      expect(columnOf(table, header).decimal_ambiguous).toBeUndefined();
  });

  it('códigos, documentos, cuentas, fechas, porcentajes y enteros quedan como estaban', async () => {
    const late = await read(book(rows, (sheet) => {
      for (let r = 2; r <= TOTAL + 1; r++) {
        sheet[`I${r}`].z = 'm/d/yy';
        sheet[`J${r}`].z = '0%';
      }
    }));
    const texts = (at: number) => late.rows[at].cells.map((c) => c.raw);
    expect(texts(LATE).slice(5)).toEqual([String(7701234500000 + LATE), '900123456', '110505', '2026-03-04', '19%']);
    const value = (header: string) => late.rows[LATE].cells[columnOf(late, header).index];
    expect(value('Fecha').value).toBe('2026-03-04');
    for (const header of ['Código de barras', 'NIT', 'Cuenta contable', 'Fecha', 'Descuento %'])
      expect(value(header).native).toBeUndefined();
    expect(dataOf(late, 10)).toMatchObject({ sku: 'SKU-10', quantity: '11', cost: '1010' });
  });

  it('plata con formato de Excel: la cifra es la guardada', async () => {
    const table = await read(book(rows, (sheet) => {
      for (let r = 2; r <= TOTAL + 1; r++) sheet[`D${r}`].z = '"$"#,##0.00';
    }));
    expect(Number(dataOf(table, 10).cost)).toBe(1010);
    expect(Number(dataOf(table, LATE).cost)).toBe(1234.567);
  });

  /** Como dueño, quiero que entre el número que guarda mi Excel y que me avisen si la celda muestra otro. */
  it.each<[stored: number, format: string, loaded: string, warned: boolean]>([
    [12.5, '"$"#,##0', '12.5', true],
    [0.85, '0', '0.85', true],
    [16806.72, '"$"#,##0', '16806.72', true],
    [16806.72, '"$"#,##0.00', '16806.72', false],
    [0.4, '#,##0', '0.4', true],
    [-5, '0;0', '-5', true],
    [-5, '#,##0_);(#,##0)', '-5', false],
    [1500, '"$"#,##0', '1500', false],
    [0, '_("$"* #,##0_);_("$"* (#,##0);_("$"* "-"_);_(@_)', '0', false],
  ])('%s con formato «%s» entra como %s (avisa: %s)', async (stored, format, loaded, warned) => {
    const list = rows.slice(0, 20).map((r) => [...r]);
    list[3][3] = stored;
    const table = await read(book(list, (sheet) => (sheet['D5'].z = format)));
    expect(Number(dataOf(table, 3).cost)).toBe(Number(loaded));
    const ref = String(columnOf(table, 'Costo').index);
    const notices = shownNumberNotices(stagedRow(table.rows[3], table.columns), compileLayout([]), [{ ref, field: 'cost', header: 'Costo' }], FIELDS);
    expect(notices.map((n) => [n.field, n.code, n.severity])).toEqual(warned ? [['cost', 'number_shown_differs', 'warning']] : []);
  });

  it('un guion escrito en una columna de plata entra como 0 y se avisa', async () => {
    const list = rows.slice(0, 20).map((r) => [...r]);
    list[3][3] = '-';
    const table = await read(book(list));
    expect(Number(dataOf(table, 3).cost)).toBe(0);
    const ref = String(columnOf(table, 'Costo').index);
    const [notice] = shownNumberNotices(stagedRow(table.rows[3], table.columns), compileLayout([]), [{ ref, field: 'cost', header: 'Costo' }], FIELDS);
    expect(notice).toMatchObject({ severity: 'warning', message: '«Costo» dice «-»: se carga como 0. Si no es cero, corrígelo.' });
  });

  it('1500 con formato de miles se ve «1,500» y queda guardado como número, también junto a «7,5» escrito', async () => {
    const list = rows.slice(0, 20).map((r) => [...r]);
    list[3][2] = 1500;
    list[4][2] = '7,5';
    const table = await read(book(list, (sheet) => (sheet['C5'].z = '#,##0')));
    const ref = columnOf(table, 'Cantidad').index;
    const raw = stagedRow(table.rows[3], table.columns);
    expect([raw.cells[ref], raw.file?.[ref]]).toEqual(['1500', '1,500']);
    const isNumber = (edits?: Record<string, string>) => isFileNumber({ ...raw, edits }, String(ref), compileLayout([]));
    expect([isNumber(), isNumber({ [ref]: '1,500' })]).toEqual([true, false]);
  });

  it('columna mezclada: lo escrito «5.000» se pregunta, y ninguna respuesta cambia los números de Excel', async () => {
    const mixed = rows.map((r) => [...r]);
    mixed[LATE + 5][3] = '5.000';
    const table = await read(book(mixed));
    expect(columnOf(table, 'Costo').decimal_ambiguous).toBe(true);
    expect(Number(dataOf(table, LATE + 5).cost)).toBe(5000);
    for (const [decimal, typed] of [[',', 5000], ['.', 5]] as const) {
      expect(Number(dataOf(table, LATE + 5, decimal).cost)).toBe(typed);
      expect(figures(dataOf(table, LATE, decimal))).toEqual([12.375, 1234.567, 0.125]);
    }
  });

  it('textos «1.5» y «5.000» en la misma columna de Excel: se pregunta', async () => {
    const typed = rows.map((r) => [...r]);
    typed[0][3] = '1.5';
    typed[1][3] = '5.000';
    const table = await read(book(typed));
    expect(columnOf(table, 'Costo').decimal_ambiguous).toBe(true);
    expect([0, 1].map((at) => Number(dataOf(table, at, '.').cost))).toEqual([1.5, 5]);
  });

  it('en un CSV la primera cifra dudosa después de la muestra también se pregunta', () => {
    const text = rows.map((r) => r.map((c) => String(c ?? '')));
    text[LATE][2] = '12.375';
    text[LATE][3] = '1000';
    text[LATE + 1][2] = '7';
    text[LATE + 1][3] = '1000';
    const table = normalize([{ rows: [HEADERS, ...text], first_row_number: 1 }], false);
    expect(columnOf(table, 'Cantidad').decimal_ambiguous).toBe(true);
    expect(columnOf(table, 'Costo').decimal_ambiguous).toBeUndefined();
    expect(Number(dataOf(table, LATE, '.').quantity)).toBe(12.375);
    expect(Number(dataOf(table, LATE, ',').quantity)).toBe(12375);
  });
});

describe('cifras que cambian según el título o la celda (QUI-1471)', () => {
  const weight = (header: string, text: string) => rowData({ '0': text }, [{ ref: '0', field: 'weight', header }], FIELDS).weight;

  it.each([
    ['Peso (g)', '1500', 1.5],
    ['Peso en gramos', '1.500', 1.5],
    ['Peso (g)', '500 g', 0.5],
    ['Peso (lb)', '2,5', 1.133981],
    ['Peso (kg)', '1500', 1500],
    ['Peso', '2,5', 2.5],
  ])('«%s» con %s son %s kg', (header, text, kilos) => expect(parseMoneyCell(weight(header, text))).toBe(kilos));

  it('un peso con una unidad distinta a la del título queda como está, para que la fila lo diga', () => {
    expect(weight('Peso (g)', '2 lb')).toBe('2 lb');
  });

  const COUNT = [{ ref: '0', field: 'quantity', header: 'Cantidad' }];
  const notices = (raw: object, movement?: string) => shownNumberNotices({ cells: [''], ...raw }, compileLayout([]), COUNT, FIELDS, movement).map((n) => n.message);

  it('un guion es 0 al crear; en un conteo o al actualizar precios se pide la cifra', () => {
    expect(rowData({ '0': '-' }, COUNT, FIELDS, {}, 'initial_stock').quantity).toBe('0');
    expect(rowData({ '0': '-' }, COUNT, FIELDS, {}, 'stock_count').quantity).toBe('-');
    expect(rowData({ '0': '-' }, [{ ref: '0', field: 'cost' }], FIELDS, {}, 'price_update').cost).toBe('-');
    expect(notices({ cells: ['-'] }, 'initial_stock')[0]).toContain('se carga como 0');
    expect(notices({ cells: ['-'] }, 'stock_count')[0]).toContain('no sabemos si es cero');
  });

  it('una cantidad en celda combinada se dice en cada fila, hasta que la persona la escribe', () => {
    expect(notices({ cells: ['10'], merged: ['0'] })[0]).toContain('«10» se carga solo en esta');
    expect(notices({ merged: ['0'] })[0]).toContain('quedó en la primera fila');
    expect(notices({ merged: ['0'], edits: { '0': '4' } })).toEqual([]);
  });
});
