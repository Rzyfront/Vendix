import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import {
  ALEGRA_PRODUCTOS,
  SIIGO_TERCEROS,
  WORLD_OFFICE_BALANCE,
} from './normalize.fixtures-spec';
import type {
  NormalizeInput,
  NormalizedRow,
  NormalizedRowBatch,
  NormalizedTable,
} from './normalize.types';
import { isWholeLedger, rowLedgerOf, rowsWithValueOf } from './row-ledger';
import { TableNormalizer } from './table-normalizer';
import {
  parseDateCell,
  parseDocumentCell,
  parseNumberCell,
  parsePhoneCell,
  inferDateOrder,
  isNitWithDv,
  isPersonNameText,
  isEmailText,
  parseQuantityCell,
} from './value-parsers';
import { isTotalLine } from './layout-detection';
import { headerSemantic, inferColumnSemantics } from './semantic-types';

const normalizer = new TableNormalizer({ today: '2026-12-13' });

function column(table: NormalizedTable, header: string) {
  const found = table.columns.find((c) => c.header === header);
  if (!found)
    throw new Error(
      `no column «${header}» in ${table.columns.map((c) => c.header).join(', ')}`,
    );
  return found;
}

function values(table: NormalizedTable, header: string): unknown[] {
  const index = column(table, header).index;
  return table.rows.map((r) => r.cells[index].value);
}

describe('TableNormalizer · numbers (acceptance: `1.234,56` → `1234.56`)', () => {
  it('reads local numbers only through parseMoneyCell (preview = writer)', () => {
    expect(parseNumberCell('1.234,56')).toBe(1234.56);
    for (const raw of [
      '1.234,56',
      '1.234',
      '1234.5',
      '5.000',
      '$ 45.900',
      '(12.500,00)',
    ]) {
      expect(parseNumberCell(raw)).toBe(parseMoneyCell(raw));
    }
    expect(parseNumberCell('N/A')).toBeNull();
    expect(parseNumberCell('CAM-001')).toBeNull();
  });

  it('a money column of a Siigo export reads `1.234,56` as 1234.56', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Terceros',
      rows: SIIGO_TERCEROS,
    });
    expect(column(table, 'Saldo')).toMatchObject({
      semantic: 'money',
      personal: false,
    });
    expect(column(table, 'Saldo').currency).toBeUndefined();
    expect(values(table, 'Saldo')).toEqual([
      1234.56, 250000, 5000, -12500, 1234,
    ]);
  });

  it('a cell that is not a figure is an issue, never a silent 0', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Producto', 'Precio'],
        ['A', '1.000'],
        ['B', '2.500'],
        ['C', 'sin precio'],
        ['D', '4.000'],
        ['E', '5.000'],
      ],
    });
    const cell = table.rows[2].cells[column(table, 'Precio').index];
    expect(cell).toEqual({
      raw: 'sin precio',
      value: null,
      issue: 'invalid_number',
    });
  });
});

describe('TableNormalizer · NIT with DV (acceptance: DV validated)', () => {
  it('derives the DV with modulo 11 and flags a wrong written one', () => {
    expect(parseDocumentCell('800.234.567-0', 'mixed')).toEqual({
      document: { kind: 'nit', number: '800234567', dv: '0', provided_dv: '0' },
      dv_mismatch: false,
    });
    expect(parseDocumentCell('900123456-7', 'mixed')).toEqual({
      document: { kind: 'nit', number: '900123456', dv: '8', provided_dv: '7' },
      dv_mismatch: true,
    });
    expect(parseDocumentCell('NIT 860567890 - 2', 'mixed')?.dv_mismatch).toBe(
      false,
    );
    // A NIT column without DV: derived, nothing to compare.
    expect(parseDocumentCell('900.789.012', 'nit')?.document).toEqual({
      kind: 'nit',
      number: '900789012',
      dv: '1',
      provided_dv: null,
    });
    // A cédula is never cut nor given a DV.
    expect(parseDocumentCell('1.020.304.050', 'cc')?.document).toEqual({
      kind: 'cc',
      number: '1020304050',
    });
    expect(parseDocumentCell('FV-123', 'mixed')).toBeNull();
  });

  it('marks the Siigo row whose NIT has a wrong DV and keeps the others valid', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Terceros',
      rows: SIIGO_TERCEROS,
    });
    const doc = column(table, 'Identificación');
    expect(doc).toMatchObject({
      semantic: 'document',
      personal: true,
      document_kind: 'mixed',
    });
    const cells = table.rows.map((r) => r.cells[doc.index]);
    expect(cells.map((c) => c.value)).toEqual([
      '800234567',
      '1020304050',
      '901345678',
      '79456123',
      '900123456',
    ]);
    expect(cells.map((c) => c.issue)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      'nit_dv_mismatch',
    ]);
    expect(cells[0].document).toEqual({
      kind: 'nit',
      number: '800234567',
      dv: '0',
      provided_dv: '0',
    });
    expect(cells[1].document).toEqual({
      kind: 'unknown',
      number: '1020304050',
    });
    expect(cells[4].document).toMatchObject({ dv: '8', provided_dv: '7' });
  });

  it('a column named NIT of a World Office export validates every DV', () => {
    const tables = normalizer.normalize({
      table_key: 's1',
      locator: 'Balance',
      rows: WORLD_OFFICE_BALANCE,
    });
    const nit = column(tables[1], 'NIT');
    expect(nit).toMatchObject({
      semantic: 'document',
      document_kind: 'nit',
      personal: true,
    });
    expect(tables[1].rows.map((r) => r.cells[nit.index].issue)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(tables[1].rows.map((r) => r.cells[nit.index].document?.dv)).toEqual([
      '2',
      '3',
      '1',
    ]);
  });
});

describe('TableNormalizer · semantic types (acceptance: person columns marked, D8)', () => {
  it('marks the personal columns of a Siigo third-party export', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Terceros',
      rows: SIIGO_TERCEROS,
    });
    const byHeader = Object.fromEntries(
      table.columns.map((c) => [c.header, [c.semantic, c.personal]]),
    );
    expect(byHeader).toEqual({
      'Tipo identificación': ['text', false],
      Identificación: ['document', true],
      'Nombre tercero': ['person_name', true],
      'Correo electrónico': ['email', true],
      Teléfono: ['phone', true],
      Dirección: ['address', true],
      Ciudad: ['city', false],
      Saldo: ['money', false],
    });
    expect(values(table, 'Correo electrónico')[1]).toBe(
      'maria.lopez@correo.example',
    );
    expect(values(table, 'Teléfono')).toEqual([
      '+576012345678',
      '+573001234567',
      '+573159876543',
      '+573109876543',
      '+576045551234',
    ]);
  });

  it('a «Nombre» column is personal by its values, not by its header', () => {
    const tables = normalizer.normalize({
      table_key: 's1',
      locator: 'Balance',
      rows: WORLD_OFFICE_BALANCE,
    });
    // 1 person among 3 third parties (≥ 30 %, §3.4 rule 3): the whole column.
    expect(column(tables[1], 'Nombre')).toMatchObject({
      semantic: 'person_name',
      personal: true,
    });
    const [products] = normalizer.normalize({
      table_key: 's1',
      locator: 'Productos',
      rows: ALEGRA_PRODUCTOS,
    });
    expect(column(products, 'Nombre')).toMatchObject({
      semantic: 'text',
      personal: false,
    });
  });

  it('keeps «Rosa» as a color and «Carlos» as a person (§3.4 one-word rule)', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Contacto', 'Color'],
        ['Carlos', 'Rosa'],
        ['MARÍA LÓPEZ', 'Azul'],
        ['andrés', 'Rosa'],
      ],
    });
    expect(column(table, 'Contacto')).toMatchObject({
      semantic: 'person_name',
      personal: true,
    });
    expect(column(table, 'Color')).toMatchObject({
      semantic: 'color',
      personal: false,
    });
  });

  it('corrects the header with the values and decides alone without a header', () => {
    expect(
      inferColumnSemantics('Contacto', ['a@x.co', 'b@y.co', 'c@z.co'], 'es-CO')
        .semantic,
    ).toBe('email');
    expect(
      inferColumnSemantics('Documento', ['FV-1', 'FV-2', 'NC-3'], 'es-CO')
        .semantic,
    ).toBe('text');
    expect(
      inferColumnSemantics(
        'Columna C',
        ['900123456-8', '800234567-0'],
        'es-CO',
      ),
    ).toMatchObject({
      semantic: 'document',
      personal: true,
    });
    expect(
      inferColumnSemantics(
        'Columna D',
        ['3001234567', '315 987 6543', '+57 310 111 2233'],
        'es-CO',
      ),
    ).toMatchObject({
      semantic: 'phone',
      personal: true,
    });
    expect(
      inferColumnSemantics(
        'Proveedor',
        [
          'Distribuidora Andina S.A.S.',
          'Inversiones El Roble S.A.',
          'Grupo Sur SAS',
          'Ferretería Central',
          'Juan Pérez',
        ],
        'es-CO',
      ),
    ).toMatchObject({ semantic: 'company_name', personal: false });
    // An empty column with a personal header stays personal (§3.4 rule 8).
    expect(inferColumnSemantics('Teléfono', [], 'es-CO')).toMatchObject({
      semantic: 'phone',
      personal: true,
    });
  });

  it('reads units, currency, percent and dates of an Alegra products export', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Productos',
      rows: ALEGRA_PRODUCTOS,
    });
    expect(column(table, 'Precio')).toMatchObject({
      semantic: 'money',
      currency: 'COP',
    });
    expect(values(table, 'Precio')).toEqual([45900, 18500, 89900.5, 32000]);
    expect(column(table, 'Impuesto (%)')).toMatchObject({
      semantic: 'percent',
    });
    expect(values(table, 'Impuesto (%)')).toEqual([19, 5, 19, 19]);
    expect(column(table, 'Cantidad')).toMatchObject({
      semantic: 'quantity',
      unit: 'und',
    });
    expect(values(table, 'Cantidad')).toEqual([12, 2.5, 7, 24]);
    expect(table.rows[1].cells[column(table, 'Cantidad').index].unit).toBe(
      'kg',
    );
    expect(column(table, 'Unidad de medida').semantic).toBe('unit');
    expect(column(table, 'Referencia').semantic).toBe('sku');
    expect(column(table, 'Código de barras').semantic).toBe('barcode');
    expect(column(table, 'Categoría').semantic).toBe('category');
    expect(column(table, 'Vence')).toMatchObject({
      semantic: 'date',
      date_order: 'dmy',
    });
    expect(column(table, 'Vence').date_ambiguous).toBeUndefined();
    expect(values(table, 'Vence')).toEqual([
      '2026-12-31',
      '2027-01-15',
      '2027-02-01',
      null,
    ]);
  });
});

describe('TableNormalizer · dates and phones', () => {
  it('infers the date order and flags a column no value can settle (D19)', () => {
    expect(inferDateOrder(['31/12/2026', '01/02/2027'], 'es-CO')).toEqual({
      order: 'dmy',
      ambiguous: false,
    });
    expect(inferDateOrder(['12/31/2026', '01/02/2027'], 'es-CO')).toEqual({
      order: 'mdy',
      ambiguous: false,
    });
    expect(inferDateOrder(['01/02/2027', '05/06/2027'], 'es-CO')).toEqual({
      order: 'dmy',
      ambiguous: true,
    });
    expect(parseDateCell('15 de enero de 2027', 'dmy')).toBe('2027-01-15');
    expect(parseDateCell('2027-01-15T10:00:00Z', 'mdy')).toBe('2027-01-15');
    expect(parseDateCell('31/02/2027', 'dmy')).toBeNull();
    expect(parseDateCell('46037', 'dmy', true)).toBe('2026-01-15');
    expect(parseDateCell('46037', 'dmy')).toBeNull();
  });

  it('normalizes Colombian mobiles and fixed lines, and rejects codes', () => {
    expect(parsePhoneCell('300 123 4567')).toBe('+573001234567');
    expect(parsePhoneCell('+57 (601) 234-5678 ext 12')).toBe('+576012345678');
    expect(parsePhoneCell('0057 3159876543')).toBe('+573159876543');
    expect(parsePhoneCell('2345678')).toBe('2345678');
    expect(parsePhoneCell('+1 305 555 0100')).toBe('+13055550100');
    expect(parsePhoneCell('12345')).toBeNull();
    expect(parsePhoneCell('CAM-001')).toBeNull();
  });
});

describe('TableNormalizer · layout', () => {
  it('finds the header under the title block and drops totals and the footer', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Terceros',
      rows: SIIGO_TERCEROS,
    });
    expect(table).toMatchObject({
      header_source: 'detected',
      header_row_number: 6,
      locator: 'Terceros',
    });
    expect(table.rows.map((r) => r.row_number)).toEqual([7, 8, 9, 10, 11]);
    expect(table.skipped).toEqual([
      { row_number: 1, reason: 'title' },
      { row_number: 2, reason: 'title' },
      { row_number: 3, reason: 'title' },
      { row_number: 4, reason: 'title' },
      { row_number: 12, reason: 'blank' },
      { row_number: 13, reason: 'total' },
      { row_number: 14, reason: 'blank' },
      { row_number: 15, reason: 'footer' },
    ]);
  });

  it('joins the header band, drops «Sumas iguales» and splits the second table', () => {
    const tables = normalizer.normalize({
      table_key: 's1',
      locator: 'Balance',
      rows: WORLD_OFFICE_BALANCE,
    });
    expect(
      tables.map((t) => [t.table_key, t.locator, t.header_row_number]),
    ).toEqual([
      ['s1', 'tabla 1 de Balance', 5],
      ['s1.t2', 'tabla 2 de Balance', 13],
    ]);
    const [balance, parties] = tables;
    expect(balance.columns.map((c) => c.header)).toEqual([
      'Cuenta',
      'Nombre cuenta',
      'Saldo anterior · Débito',
      'Saldo anterior · Crédito',
      'Movimientos · Débito',
      'Movimientos · Crédito',
    ]);
    expect(column(balance, 'Cuenta').semantic).toBe('account_code');
    expect(values(balance, 'Movimientos · Débito')).toEqual([
      250000.5, 250000.5, 0, 0,
    ]);
    expect(balance.skipped).toEqual([
      { row_number: 1, reason: 'title' },
      { row_number: 2, reason: 'title' },
      { row_number: 10, reason: 'total' },
    ]);
    expect(parties.skipped).toEqual([{ row_number: 12, reason: 'title' }]);
    expect(values(parties, 'Saldo')).toEqual([3200000, 150000.75, 1000]);
  });

  it('repeats merged cells, reports inner blank rows and repeated headers', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Categoría', 'Producto', 'Precio'],
        ['Bebidas', 'Gaseosa', '2.500'],
        ['', 'Agua', '1.800'],
        [],
        ['Categoría', 'Producto', 'Precio'],
        ['Aseo', 'Jabón', '3.200'],
      ],
      merges: [{ first_row: 2, last_row: 3, first_col: 0, last_col: 0 }],
    });
    expect(values(table, 'Categoría')).toEqual(['Bebidas', 'Bebidas', 'Aseo']);
    expect(table.skipped).toEqual([
      { row_number: 4, reason: 'blank' },
      { row_number: 5, reason: 'repeated_header' },
    ]);
  });

  it('never takes a «Key: value» title pair for the header of a narrow table', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Empresa: Demo SAS', 'Fecha: 15/03/2026'],
        ['Código', 'Producto', 'Precio'],
        ['A1', 'Gaseosa', '2.500'],
      ],
    });
    expect(table.header_row_number).toBe(2);
    expect(table.skipped).toEqual([{ row_number: 1, reason: 'title' }]);
  });

  it('reads a sheet without header by position', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['1001', '2.500', '3001234567'],
        ['1002', '1.800', '3109876543'],
      ],
    });
    expect(table.header_source).toBe('positional');
    expect(table.columns.map((c) => [c.header, c.semantic])).toEqual([
      ['Columna A', 'integer'],
      ['Columna B', 'number'],
      ['Columna C', 'phone'],
    ]);
  });

  it('takes the given headers of JSON/XML sources and never searches a header', () => {
    const [table] = normalizer.normalize({
      table_key: 'j1',
      locator: 'clientes.json',
      headers: ['nombre', 'email', 'celular'],
      rows: [
        ['Laura Gómez', 'laura@x.example', '3001112233'],
        ['Juan Pérez', 'juan@y.example', '3204445566'],
      ],
    });
    expect(table.header_source).toBe('given');
    expect(table.rows).toHaveLength(2);
    expect(table.columns.map((c) => [c.semantic, c.personal])).toEqual([
      ['person_name', true],
      ['email', true],
      ['phone', true],
    ]);
  });
});

describe('TableNormalizer · chunked session', () => {
  function rowsByTable(
    batches: { table_key: string; rows: NormalizedRow[] }[],
  ) {
    const out: Record<string, NormalizedRow[]> = {};
    for (const b of batches) (out[b.table_key] ??= []).push(...b.rows);
    return out;
  }

  it('gives the same tables pushing chunks of 3 rows as in one go', () => {
    const whole = normalizer.normalize({
      table_key: 's1',
      locator: 'Balance',
      rows: WORLD_OFFICE_BALANCE,
    });
    const session = normalizer.session({ table_key: 's1', locator: 'Balance' });
    const batches: NormalizedRowBatch[] = [];
    for (let i = 0; i < WORLD_OFFICE_BALANCE.length; i += 3) {
      batches.push(
        ...session.push(WORLD_OFFICE_BALANCE.slice(i, i + 3), i + 1),
      );
    }
    const end = session.finish();
    const rows = rowsByTable([...batches, ...end.batches]);
    expect(end.tables.map((t) => ({ ...t, rows: rows[t.table_key] }))).toEqual(
      whole,
    );
  });

  it('hands rows back once the header window is read and adds a late column', () => {
    const session = new TableNormalizer({ sampleRows: 2 }).session({
      table_key: 's1',
      locator: 'Hoja1',
    });
    const data = Array.from({ length: 18 }, (_, i) => [
      `P${i + 1}`,
      `${i + 1}.000`,
    ]);
    expect(session.push([['Producto', 'Precio'], ...data], 1)).toEqual([]);
    const first = session.push([['P19', '19.000']], 20);
    expect(first[0].rows.map((r) => r.row_number)).toEqual(
      Array.from({ length: 19 }, (_, i) => i + 2),
    );
    const late = session.push([['P20', '20.000', 'nota']], 21);
    expect(late[0].rows[0].cells[2]).toEqual({ raw: 'nota', value: 'nota' });
    const { tables, batches } = session.finish();
    expect(batches).toEqual([]);
    expect(tables[0].columns.map((c) => [c.header, c.source_index])).toEqual([
      ['Producto', 0],
      ['Precio', 1],
      ['Columna C', 2],
    ]);
  });
});

describe('TableNormalizer · review 1 fixes', () => {
  it('reads native numbers (JSON) as they are, never ×1000 (preview = writer)', () => {
    const [table] = normalizer.normalize({
      table_key: 'j1',
      locator: 'productos.json',
      headers: ['producto', 'precio', 'peso'],
      rows: [
        ['Arroz', 0.125, 2.125],
        ['Azúcar', 4201.681, 1.5],
        ['Sal', '1.234,56', '2,5 kg'],
      ],
    });
    expect(values(table, 'precio')).toEqual([
      parseMoneyCell(0.125),
      parseMoneyCell(4201.681),
      1234.56,
    ]);
    expect(values(table, 'precio')).toEqual([0.125, 4201.681, 1234.56]);
    expect(values(table, 'peso')).toEqual([2.125, 1.5, 2.5]);
    expect(table.rows[0].cells[column(table, 'precio').index]).toEqual({
      raw: '0.125',
      value: 0.125,
      native: 0.125,
    });
    // Native numbers say nothing about the decimal separator.
    expect(column(table, 'peso').decimal_ambiguous).toBeUndefined();
  });

  it('keeps a document header personal when its values are not recognized (§3.4 rule 8)', () => {
    const semantics = inferColumnSemantics(
      'Documento',
      ['A1234567', 'B2345678', 'C3456789'],
      'es-CO',
    );
    expect(semantics).toMatchObject({
      semantic: 'document',
      personal: true,
      document_kind: 'mixed',
    });
    expect(semantics.confidence).toBeLessThan(0.6);
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Documento', 'Tipo documento', 'Cédula', 'Nombre'],
        ['A1234567', 'PP', '1,020,304,050', 'Laura Gómez'],
        ['B2345678', 'CE', '79.123.456', 'Juan Pérez'],
      ],
    });
    expect(table.rows[0].cells[0]).toEqual({
      raw: 'A1234567',
      value: 'A1234567',
      document: { kind: 'unknown', number: 'A1234567' },
    });
    // «Tipo documento» holds the type, not the number.
    expect(column(table, 'Tipo documento')).toMatchObject({ personal: false });
    // A cédula saved as a number with thousands commas.
    expect(column(table, 'Cédula')).toMatchObject({
      semantic: 'document',
      personal: true,
      document_kind: 'cc',
    });
    expect(values(table, 'Cédula')).toEqual(['1020304050', '79123456']);
  });

  it('takes the real header under a merged title and a merged header band', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Clientes',
      rows: [
        ['Reporte de clientes', '', '', ''],
        ['', 'Cliente', '', 'Cuenta'],
        ['Código', 'Nombre', 'NIT', 'Saldo'],
        ['C1', 'Laura Gómez', '900.123.456-8', '1.234,56'],
        ['', 'Juan Pérez', '800.234.567-0', '5.000'],
      ],
      merges: [
        { first_row: 1, last_row: 1, first_col: 0, last_col: 3 },
        { first_row: 2, last_row: 2, first_col: 1, last_col: 2 },
        { first_row: 4, last_row: 5, first_col: 0, last_col: 0 },
      ],
    });
    expect(table.header_row_number).toBe(3);
    expect(table.columns.map((c) => c.header)).toEqual([
      'Código',
      'Cliente · Nombre',
      'Cliente · NIT',
      'Cuenta · Saldo',
    ]);
    expect(table.skipped).toEqual([{ row_number: 1, reason: 'title' }]);
    expect(values(table, 'Código')).toEqual(['C1', 'C1']);
    expect(values(table, 'Cuenta · Saldo')).toEqual([1234.56, 5000]);
    expect(
      table.rows.map(
        (r) => r.cells[column(table, 'Cliente · NIT').index].issue,
      ),
    ).toEqual([undefined, undefined]);
  });

  it('does not spread a one-row merged section label over the data', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Producto', 'Precio', 'Stock'],
        ['Bebidas', '', ''],
        ['Gaseosa', '2.500', '10'],
        ['Agua', '1.800', '4'],
      ],
      merges: [{ first_row: 2, last_row: 2, first_col: 0, last_col: 2 }],
    });
    expect(table.rows[0].cells.map((c) => c.raw)).toEqual(['Bebidas', '', '']);
  });

  it('flags a column whose decimal separator cannot be told (D19 `format`)', () => {
    expect(
      inferColumnSemantics('Peso (kg)', ['2,500', '1,5', '3'], 'es-CO'),
    ).toMatchObject({ semantic: 'quantity', decimal_ambiguous: true });
    expect(
      inferColumnSemantics('Saldo', ['1.234,56', '5.000', '250.000'], 'es-CO')
        .decimal_ambiguous,
    ).toBeUndefined();
  });

  it('flags percent columns that mix `19%` with fractions like `0,19`', () => {
    expect(
      inferColumnSemantics('Descuento', ['19%', '0,19', '5%'], 'es-CO'),
    ).toMatchObject({ semantic: 'percent', percent_scale_mixed: true });
    expect(
      inferColumnSemantics('Descuento', ['19%', '5%'], 'es-CO')
        .percent_scale_mixed,
    ).toBeUndefined();
  });

  it('types «IVA» with amounts as money and with rates as percent', () => {
    expect(
      inferColumnSemantics('IVA', ['19.000', '3.800'], 'es-CO').semantic,
    ).toBe('money');
    expect(inferColumnSemantics('IVA', ['19', '5'], 'es-CO').semantic).toBe(
      'percent',
    );
  });

  it('keeps a cédula as a cédula and a NIT needs at least 5 digits', () => {
    expect(parseDocumentCell('12345678-9', 'cc')).toEqual({
      document: { kind: 'cc', number: '12345678' },
      dv_mismatch: false,
    });
    expect(parseDocumentCell('NIT 900123456-8', 'cc')?.document.kind).toBe(
      'nit',
    );
    // «1234-5» is a reference, not a NIT with DV (≥ 5 digits before it).
    expect(isNitWithDv('1234-5')).toBe(false);
    expect(parseDocumentCell('1234-5', 'mixed')?.document.kind).not.toBe('nit');
    expect(
      inferColumnSemantics('Columna C', ['1001-2', '1002-3'], 'es-CO').semantic,
    ).not.toBe('document');
    expect(parseDocumentCell('123.456-7', 'mixed')?.document).toMatchObject({
      kind: 'nit',
      number: '123456',
    });
  });
});

describe('TableNormalizer · review 2 fixes', () => {
  // Text exactly as the XLSX extractor gives it: `sheet_to_json` with
  // `raw: false` renders numeric cells and numFmt 14 dates in en-US.
  const XLSX_RENDERED = [
    ['Producto', 'Fecha', 'Peso', 'Costo'],
    ['Arroz', '3/4/26', '0.125', '1,234.567'],
    ['Frijol', '5/6/26', '2.375', '(1,500.00)'],
    ['Azúcar', '7/8/26', '1', '12'],
  ];

  it('reads SheetJS-rendered dates as m/d/yy and figures with a «.» decimal', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: XLSX_RENDERED,
      text_rendering: 'sheetjs',
    });
    expect(values(table, 'Fecha')).toEqual([
      '2026-03-04',
      '2026-05-06',
      '2026-07-08',
    ]);
    expect(column(table, 'Fecha')).toMatchObject({
      date_order: 'mdy',
      date_ambiguous: true,
    });
    expect(values(table, 'Peso')).toEqual([0.125, 2.375, 1]);
    expect(values(table, 'Costo')).toEqual([1234.567, -1500, 12]);
    expect(column(table, 'Costo').decimal_separator).toBe('.');
    expect(column(table, 'Costo').decimal_ambiguous).toBeUndefined();
  });

  it('keeps the local reading without the hint and for text typed in a SheetJS source', () => {
    const [plain] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: XLSX_RENDERED,
    });
    expect(values(plain, 'Fecha')[0]).toBe('2026-04-03');
    // «0.125» is never thousands: it says how the rest of the column reads.
    expect(values(plain, 'Peso')).toEqual([0.125, 2.375, 1]);
    expect(column(plain, 'Costo').decimal_separator).toBeUndefined();

    // Cells typed as text in the local convention: one «1.234,56» decides.
    const [typed] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Precio'], ['1.234,56'], ['5.000']],
      text_rendering: 'sheetjs',
    });
    expect(values(typed, 'Precio')).toEqual([1234.56, 5000]);
    expect(column(typed, 'Precio').decimal_separator).toBeUndefined();
    // A day > 12 still decides the order in a SheetJS source.
    expect(
      inferColumnSemantics(
        'Fecha',
        ['25/03/2026', '01/04/2026'],
        'es-CO',
        undefined,
        {
          textRendering: 'sheetjs',
        },
      ),
    ).toMatchObject({ date_order: 'dmy' });
  });

  it('never spreads a merged range anchored above the header into the data', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Reporte', '', ''],
        ['Producto', 'Precio', 'Stock'],
        ['', '2.500', '10'],
        ['', '1.800', '4'],
      ],
      merges: [{ first_row: 1, last_row: 4, first_col: 0, last_col: 0 }],
    });
    expect(table.header_row_number).toBe(2);
    expect(values(table, 'Producto')).toEqual([null, null]);
    expect(values(table, 'Precio')).toEqual([2500, 1800]);
  });

  it('takes a header of years («Producto | 2024 | 2025») as the header', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Ventas',
      rows: [
        ['Producto', '2024', '2025'],
        ['Arroz', '1.200', '1.500'],
        ['Frijol', '800', '950'],
      ],
    });
    expect(table.header_row_number).toBe(1);
    expect(table.columns.map((c) => c.header)).toEqual([
      'Producto',
      '2024',
      '2025',
    ]);
    expect(values(table, '2025')).toEqual([1500, 950]);
  });

  it('keeps a product named «Total de …» and drops «Total registros: n»', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Producto', 'Precio'],
        ['Total de limpieza', '12.000'],
        ['Jabón', '3.500'],
        ['Total', '15.500'],
        ['Total registros: 2'],
      ],
    });
    expect(values(table, 'Producto')).toEqual(['Total de limpieza', 'Jabón']);
    expect(table.skipped).toEqual([
      { row_number: 4, reason: 'total' },
      { row_number: 5, reason: 'total' },
    ]);
  });

  it('types Excel serials under a «Fecha» header as dates', () => {
    const semantics = inferColumnSemantics(
      'Fecha',
      ['45000', '45001'],
      'es-CO',
    );
    expect(semantics.semantic).toBe('date');
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Fecha', 'Valor'],
        ['45000', '10'],
        ['45001', '20'],
      ],
    });
    expect(values(table, 'Fecha')).toEqual(['2023-03-15', '2023-03-16']);
  });

  it('reads negative accounting forms («$ -5.000», «COP -5.000», «5.000-», «−5.000») without flipping sign', () => {
    expect(parseNumberCell('$ -5.000')).toBe(-5000);
    expect(parseNumberCell('COP -5.000')).toBe(-5000);
    expect(parseNumberCell('5.000-')).toBe(-5000);
    expect(parseNumberCell('−5.000')).toBe(-5000);
    expect(parseNumberCell('-$ 5.000')).toBe(-5000);
    expect(parseNumberCell('$ 5.000')).toBe(5000);
    expect(parseMoneyCell('$ -5.000')).toBe(-5000);
    expect(parseMoneyCell('COP -5.000')).toBe(-5000);
    expect(parseMoneyCell('5.000-')).toBe(-5000);
    expect(parseMoneyCell('−5.000')).toBe(-5000);
  });

  it('does not take catalog words that are also names for people', () => {
    expect(isPersonNameText('Camiseta Blanca')).toBe(false);
    expect(isPersonNameText('Jugo de Mora')).toBe(false);
    expect(isPersonNameText('Rosa')).toBe(true);
    expect(isPersonNameText('Rosa Mora')).toBe(true);
    expect(isPersonNameText('Laura Gómez')).toBe(true);
    expect(
      inferColumnSemantics(
        'Nombre',
        ['Camiseta Blanca', 'Jugo de Mora', 'Pantalón', 'Bombillo Luz LED'],
        'es-CO',
      ).personal,
    ).toBe(false);
  });

  it('reads third-party codes and «Cliente NIT» as personal documents', () => {
    expect(headerSemantic('Cliente NIT')).toBe('document');
    expect(headerSemantic('Nombre cliente')).toBe('person_name');
    expect(
      inferColumnSemantics(
        'Código cliente',
        ['1020304050', '80.123.456', '900123456-8'],
        'es-CO',
      ),
    ).toMatchObject({ semantic: 'document', personal: true });
    expect(
      inferColumnSemantics('Cód. tercero', ['C-001', 'C-002'], 'es-CO')
        .semantic,
    ).toBe('sku');
  });

  it('types a «Contacto» column of phones as phone and canonizes it', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Empresa', 'Contacto'],
        ['Demo SAS', '300 123 4567'],
        ['Otra Ltda', '310 765 4321'],
      ],
    });
    expect(column(table, 'Contacto')).toMatchObject({
      semantic: 'phone',
      personal: true,
    });
    expect(values(table, 'Contacto')).toEqual([
      parsePhoneCell('300 123 4567'),
      parsePhoneCell('310 765 4321'),
    ]);
  });

  it('never reads a word like «Pasto» as a passport prefix', () => {
    expect(parseDocumentCell('Pasto', 'mixed')?.document.kind).not.toBe(
      'passport',
    );
    expect(
      parseDocumentCell('Pasaporte AB123456', 'mixed')?.document.kind,
    ).toBe('passport');
  });
});

describe('TableNormalizer · review 3 fixes', () => {
  it('never reads «45.900» of a SheetJS source as 45.9: parseMoneyCell + `format` flag', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Precio', 'Costo'],
        ['45.900', '1.234'],
        ['18.500', '5.000'],
        ['$ 32.000', ''],
      ],
      text_rendering: 'sheetjs',
    });
    expect(values(table, 'Precio')).toEqual([
      parseMoneyCell('45.900'),
      parseMoneyCell('18.500'),
      parseMoneyCell('$ 32.000'),
    ]);
    expect(values(table, 'Precio')).toEqual([45900, 18500, 32000]);
    expect(values(table, 'Costo')).toEqual([1234, 5000, null]);
    for (const header of ['Precio', 'Costo']) {
      expect(column(table, header).decimal_separator).toBeUndefined();
      expect(column(table, header).decimal_ambiguous).toBe(true);
    }
  });

  it('types a column under a band by its own header («Producto · Precio» is money)', () => {
    const [products] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Producto', '', '', 'Inventario', ''],
        ['Código', 'Nombre', 'Precio', 'Stock', 'Bodega'],
        ['A1', 'Gaseosa', '2.500', '10', 'Principal'],
        ['A2', 'Agua', '3.800', '4', 'Principal'],
      ],
    });
    expect(column(products, 'Producto · Precio').semantic).toBe('money');
    expect(values(products, 'Producto · Precio')).toEqual([2500, 3800]);
    expect(column(products, 'Producto · Código').semantic).toBe('sku');
    // The band decides only when the header cell says nothing.
    expect(column(products, 'Producto · Nombre').semantic).toBe('product_name');

    const [invoices] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['', 'Cliente', '', '', 'Factura', ''],
        ['Código', 'Nombre', 'NIT', 'Saldo', 'Número', 'Fecha'],
        ['C1', 'Juan Pérez', '900123456-8', '1.234,56', 'FV-1', '15/03/2026'],
        ['C2', 'Ana Gómez', '800234567-0', '5.000', 'FV-2', '16/03/2026'],
      ],
    });
    expect(column(invoices, 'Cliente · Saldo')).toMatchObject({
      semantic: 'money',
      personal: false,
    });
    expect(values(invoices, 'Cliente · Saldo')).toEqual([1234.56, 5000]);
    expect(column(invoices, 'Cliente · NIT').semantic).toBe('document');
  });

  it('reads two-digit years with the Excel window and never puts a birth in the future', () => {
    expect(parseDateCell('15/03/29', 'dmy')).toBe('2029-03-15');
    expect(parseDateCell('15/03/30', 'dmy')).toBe('1930-03-15');
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Nombre', 'Fecha de nacimiento'],
        ['Juan Pérez', '3/4/65'],
        ['Ana Gómez', '11/20/58'],
        ['Rosa Díaz', '1/1/28'],
      ],
      text_rendering: 'sheetjs',
    });
    expect(values(table, 'Fecha de nacimiento')).toEqual([
      '1965-03-04',
      '1958-11-20',
      '1928-01-01',
    ]);
  });

  it('keeps a text-heavy data row after a blank row in the same table', () => {
    const [clients, ...rest] = normalizer.normalize({
      table_key: 's1',
      locator: 'Clientes',
      rows: [
        ['Nombre', 'Ciudad', 'Segmento', 'Celular'],
        ['Ana Gómez', 'Cali', 'Oro', '3109876543'],
        [],
        ['Juan Pérez', 'Bogotá', 'VIP', '3001234567'],
        ['Carlos Ruiz', 'Medellín', 'Plata', '3204567890'],
      ],
    });
    expect(rest).toEqual([]);
    expect(clients.rows.map((r) => r.row_number)).toEqual([2, 4, 5]);
    expect(clients.skipped).toEqual([{ row_number: 3, reason: 'blank' }]);

    const [products, ...more] = normalizer.normalize({
      table_key: 's1',
      locator: 'Productos',
      rows: [
        ['Categoría', 'Producto', 'Marca', 'Precio'],
        ['Bebidas', 'Gaseosa', 'Postobón', '2.500'],
        [],
        ['Aseo', 'Jabón', 'Rey', '3.200'],
        ['Aseo', 'Detergente', 'Fab', '8.900'],
      ],
    });
    expect(more).toEqual([]);
    expect(values(products, 'Precio')).toEqual([2500, 3200, 8900]);
  });

  it('reads a text-only table without header by position, losing no row', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Juan Pérez', 'Calle 1 # 2-3', 'Bogotá', '3001234567'],
        ['Ana Gómez', 'Carrera 5 # 10-20', 'Cali', '3109876543'],
      ],
    });
    expect(table.header_source).toBe('positional');
    expect(table.rows.map((r) => r.row_number)).toEqual([1, 2]);
  });

  it('treats `headers: []` as unknown and searches the header', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      headers: [],
      rows: [
        ['Código', 'Producto', 'Precio'],
        ['A1', 'Gaseosa', '2.500'],
      ],
    });
    expect(table.header_source).toBe('detected');
    expect(values(table, 'Precio')).toEqual([2500]);
  });

  it('drops «TOTAL | 2 registros | 3.500» as a total', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Código', 'Producto', 'Precio'],
        ['A1', 'Gaseosa', '2.500'],
        ['A2', 'Agua', '1.000'],
        ['TOTAL', '2 registros', '3.500'],
      ],
    });
    expect(table.rows).toHaveLength(2);
    expect(table.skipped).toEqual([{ row_number: 4, reason: 'total' }]);
  });

  it('repeats a merged data range down its first column only', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Código', 'Descripción', 'Detalle', 'Precio'],
        ['A1', 'Combo familiar', '', '25.000'],
        ['A2', '', '', '30.000'],
      ],
      merges: [{ first_row: 2, last_row: 3, first_col: 1, last_col: 2 }],
    });
    expect(values(table, 'Descripción')).toEqual([
      'Combo familiar',
      'Combo familiar',
    ]);
    expect(values(table, 'Precio')).toEqual([25000, 30000]);
    expect(values(table, 'Detalle')).toEqual([null, null]);
  });

  it('keeps a merged count in its first row: 10 over two sizes are 10, not 20', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Producto', 'Categoría', 'Precio', 'Cantidad'],
        ['Camisa S', 'Ropa', '25.000', '10'],
        ['Camisa M', '', '', ''],
        ['Gorra', 'Ropa', '12.000', '4'],
      ],
      merges: [1, 2, 3].map((col) => ({ first_row: 2, last_row: 3, first_col: col, last_col: col })),
    });
    expect(values(table, 'Cantidad')).toEqual([10, null, 4]);
    expect(values(table, 'Precio')).toEqual([25000, 25000, 12000]);
    expect(values(table, 'Categoría')).toEqual(['Ropa', 'Ropa', 'Ropa']);
    expect(table.rows.map((row) => row.cells[3].merged)).toEqual([true, true, undefined]);
  });

  it.each(['Costo Und.', 'Precio x und', 'Precio unidad', 'Valor unidad', 'Vr. und', 'Costo por unidad'])('repeats a merged «%s»: it is what each one costs', (title) => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Producto', title, 'Cantidad'], ['Camisa S', '25.000', '10'], ['Camisa M', '', '4'], ['Gorra', '12.000', '4']],
      merges: [{ first_row: 2, last_row: 3, first_col: 1, last_col: 1 }],
    });
    expect(values(table, title)).toEqual([25000, 25000, 12000]);
  });

  it.each(['Costo total', 'Costo inventario', 'Valor total unidades', 'Unidades', 'Saldo'])('keeps a merged «%s» in its first row: it is of all of them together', (title) => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Producto', title, 'Categoría'], ['Camisa S', '25.000', 'Ropa'], ['Camisa M', '', 'Ropa'], ['Gorra', '12.000', 'Ropa']],
      merges: [{ first_row: 2, last_row: 3, first_col: 1, last_col: 1 }],
    });
    expect(values(table, title)).toEqual([25000, null, 12000]);
  });

  it('validates the DV written in its own column and a DV glued to a NIT', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Terceros',
      rows: [
        ['Identificación', 'DV', 'Razón social'],
        ['900123456', '8', 'Comercial Andina SAS'],
        ['800234567', '5', 'Distribuidora del Sur SAS'],
      ],
    });
    const ids = column(table, 'Identificación').index;
    expect(table.rows.map((r) => r.cells[ids].document)).toEqual([
      { kind: 'nit', number: '900123456', dv: '8', provided_dv: '8' },
      { kind: 'nit', number: '800234567', dv: '0', provided_dv: '5' },
    ]);
    expect(table.rows.map((r) => r.cells[ids].issue)).toEqual([
      undefined,
      'nit_dv_mismatch',
    ]);

    expect(parseDocumentCell('8002345670', 'nit')).toEqual({
      document: { kind: 'nit', number: '800234567', dv: '0', provided_dv: '0' },
      dv_mismatch: false,
    });
    expect(parseDocumentCell('9001234567', 'nit')?.dv_mismatch).toBe(true);
  });

  it('lets the values decide a «Celular» of models, an «Item» of consecutives and «10023-1» references', () => {
    expect(
      inferColumnSemantics('Celular', ['Samsung A54', 'Xiaomi 13'], 'es-CO')
        .semantic,
    ).not.toBe('phone');
    expect(
      inferColumnSemantics('Item', ['1', '2', '3'], 'es-CO').semantic,
    ).toBe('integer');
    expect(
      inferColumnSemantics('Columna A', ['10023-1', '10024-2'], 'es-CO')
        .semantic,
    ).not.toBe('document');
    // A real NIT with DV still types the column without a header.
    expect(
      inferColumnSemantics('Columna A', ['900123456-8', '800234567-0'], 'es-CO')
        .semantic,
    ).toBe('document');
  });
});

describe('TableNormalizer · review 4 fixes', () => {
  it('reads 32 000-character cells in linear time (no ReDoS in total, e-mail or quantity)', () => {
    const n = 32_000;
    const started = Date.now();
    expect(isTotalLine(['Total: ' + '1'.repeat(n) + 'x'])).toBe(false);
    expect(isTotalLine(['Total:' + ' '.repeat(n) + 'x'])).toBe(false);
    expect(isEmailText('a@' + '.'.repeat(n) + '@')).toBe(false);
    expect(isEmailText('a@' + 'b.'.repeat(n / 2) + '@')).toBe(false);
    expect(parseQuantityCell('1' + '.'.repeat(n) + '!')).toBeNull();
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Producto', 'Correo', 'Cantidad'],
        ...Array.from({ length: 20 }, () => [
          'Total: ' + '1'.repeat(n) + 'x',
          'a@' + '.'.repeat(n) + '@',
          '1' + '.'.repeat(n) + '!',
        ]),
      ],
    });
    expect(table.rows).toHaveLength(20);
    expect(Date.now() - started).toBeLessThan(1500);
    // The rewritten expressions keep reading what they read before.
    expect(isTotalLine(['Total: $ 1.234.000'])).toBe(true);
    expect(isTotalLine(['Total registros: 5'])).toBe(true);
    expect(isEmailText('juan.perez@correo.com.co')).toBe(true);
    expect(isEmailText('ana@x.c')).toBe(false);
    expect(parseQuantityCell('2,5 kg')).toEqual({ value: 2.5, unit: 'kg' });
    expect(parseQuantityCell('3 und.')).toEqual({ value: 3, unit: 'und' });
    expect(parseQuantityCell('12')).toEqual({ value: 12, unit: null });
  });

  it('decides the century of a birth with the injected `today`, not the clock', () => {
    const rows = [['Fecha de nacimiento'], ['1/1/28'], ['3/4/65']];
    const read = (today: string) =>
      values(
        new TableNormalizer({ today }).normalize({
          table_key: 's1',
          locator: 'Hoja1',
          rows,
          text_rendering: 'sheetjs',
        })[0],
        'Fecha de nacimiento',
      );
    expect(read('2026-12-13')).toEqual(['1928-01-01', '1965-03-04']);
    expect(read('2030-06-01')).toEqual(['2028-01-01', '1965-03-04']);
  });

  it('reads «1,234.56» next to «0.125» with the point as decimal without the SheetJS hint', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Precio'], ['1,234.56'], ['0.125'], ['2,000.00']],
    });
    expect(column(table, 'Precio').decimal_ambiguous).toBeUndefined();
    expect(values(table, 'Precio')).toEqual([1234.56, 0.125, 2000]);
    const [local] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Precio'], ['1.234,56'], ['5.000'], ['2.000,00']],
    });
    expect(column(local, 'Precio').decimal_ambiguous).toBeUndefined();
  });

  it('keeps «CC 12345678-9» a cédula and reads «900123456 8» as a NIT with DV', () => {
    expect(parseDocumentCell('CC 12345678-9', 'mixed')).toEqual({
      document: { kind: 'cc', number: '12345678' },
      dv_mismatch: false,
    });
    expect(parseDocumentCell('900123456 8', 'mixed')).toEqual({
      document: { kind: 'nit', number: '900123456', dv: '8', provided_dv: '8' },
      dv_mismatch: false,
    });
    expect(parseDocumentCell('900123456 1', 'nit')?.dv_mismatch).toBe(true);
    expect(parseDocumentCell('NIT 900.123.456-8', 'mixed')?.document.kind).toBe(
      'nit',
    );
  });

  it('marks embedded units and compound cells of text columns for the K `format` question', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [
        ['Producto', 'Descripción', 'Referencia', 'Precio'],
        ['Arroz Diana 500 g', 'Camisa roja talla M', 'Jabón Rey', '3.200'],
        ['Azúcar Manuelita 1 kg', 'Camisa azul talla L', 'Arroz Roa', '4.100'],
        ['Aceite Gourmet 900 ml', 'Pantalón negro talla 32', 'Leche', '5.300'],
      ],
    });
    expect(column(table, 'Producto').embedded_unit).toBe(true);
    expect(column(table, 'Descripción').compound_separator).toBe(' talla ');
    expect(column(table, 'Referencia').embedded_unit).toBeUndefined();
    expect(column(table, 'Referencia').compound_separator).toBeUndefined();
    expect(column(table, 'Precio').embedded_unit).toBeUndefined();
  });

  it('drops «TOTAL | COP | 3.000» and takes names with particles as people', () => {
    expect(isTotalLine(['TOTAL', 'COP', '3.000'])).toBe(true);
    expect(isTotalLine(['Arroz', 'COP', '3.000'])).toBe(false);
    expect(isPersonNameText('María del Pilar Gómez Pérez')).toBe(true);
    expect(isPersonNameText('Juan Carlos Pérez de la Hoz')).toBe(true);
    expect(isPersonNameText('Jugo de Mora')).toBe(false);
  });

  it('reads SheetJS dates with a four-digit year in the store order', () => {
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Fecha'], ['03/04/2025'], ['05/06/2025']],
      text_rendering: 'sheetjs',
    });
    expect(column(table, 'Fecha').date_order).toBe('dmy');
    expect(column(table, 'Fecha').date_ambiguous).toBe(true);
    expect(values(table, 'Fecha')).toEqual(['2025-04-03', '2025-06-05']);
    const [short] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [['Fecha'], ['3/4/25'], ['5/6/25']],
      text_rendering: 'sheetjs',
    });
    expect(column(short, 'Fecha').date_order).toBe('mdy');
  });
});

/**
 * u6-21a · which rows a table brought and which ones are not records (§18.1).
 * Every figure is written by hand from the rows of the case.
 */
describe('TableNormalizer · row ledger (u6-21a)', () => {
  const ledgers = (rows: unknown[][], extra: Partial<NormalizeInput> = {}) =>
    normalizer
      .normalize({ table_key: 's1', locator: 'Hoja1', rows, ...extra })
      .map((table) =>
        rowLedgerOf(table, {
          count: table.rows.length,
          first: table.rows[0]?.row_number ?? 0,
          last: table.rows[table.rows.length - 1]?.row_number ?? 0,
        }),
      );
  const HEADER = ['Código', 'Producto', 'Precio'];

  it('counts inner blanks, repeated headers, totals and footers; not titles, the header nor the blanks at the end', () => {
    const [ledger, ...rest] = ledgers([
      ['Inventario de Ana Ruiz'], // 1 · title
      [], // 2 · before the header
      HEADER, // 3
      [], // 4 · blank
      ['A1', 'Gaseosa', '2.500'], // 5
      [], // 6 · blank
      [], // 7 · blank
      ['A2', 'Agua', '1.800'], // 8
      HEADER, // 9 · repeated header
      ['A3', 'Jabón', '3.200'], // 10
      [], // 11 · blank before the total
      ['Total', '', '7.500'], // 12 · total
      [], // 13 · blank before the footer
      ['Generado por Ana Ruiz'], // 14 · footer
      [], // 15 · blank between two footers
      ['Página 1 de 1'], // 16 · footer
      [], // 17 · end
      [], // 18 · end
    ]);
    expect(rest).toEqual([]);
    expect(ledger).toEqual({
      received: 13,
      first_row: 4,
      last_row: 16,
      discarded: [
        { from: 4, to: 4, reason: 'blank' },
        { from: 6, to: 7, reason: 'blank' },
        { from: 9, to: 9, reason: 'repeated_header' },
        { from: 11, to: 11, reason: 'blank' },
        { from: 12, to: 12, reason: 'total' },
        { from: 13, to: 13, reason: 'blank' },
        { from: 14, to: 14, reason: 'footer' },
        { from: 15, to: 15, reason: 'blank' },
        { from: 16, to: 16, reason: 'footer' },
      ],
    });
    expect(isWholeLedger(ledger)).toBe(true);
  });

  it('one-cell rows right after the total are footers if the table ends there, and records if it goes on', () => {
    const rows = [
      HEADER, // 1
      ['A1', 'Gaseosa', '2.500'], // 2
      ['Total', '', '2.500'], // 3
      ['Generado por Ana Ruiz'], // 4
      ['Página 1 de 1'], // 5
    ];
    const received = { received: 4, first_row: 2, last_row: 5 };
    expect(ledgers([...rows, [], []])).toEqual([
      { ...received, discarded: [{ from: 3, to: 3, reason: 'total' }, { from: 4, to: 5, reason: 'footer' }] },
    ]);
    // Another table after them closes the first one too.
    expect(ledgers([...rows, [], ['Cliente', 'Celular'], ['Ana Gómez', '3109876543'], ['Juan Pérez', '3001234567']])[0]).toEqual({
      ...received,
      discarded: [{ from: 3, to: 3, reason: 'total' }, { from: 4, to: 5, reason: 'footer' }],
    });
    const [table] = normalizer.normalize({
      table_key: 's1',
      locator: 'Hoja1',
      rows: [...rows.slice(0, 4), ['A2', 'Agua', '1.800'], []],
    });
    expect(table.rows.map((r) => r.row_number)).toEqual([2, 4, 5]);
    expect(table.skipped).toEqual([{ row_number: 3, reason: 'total' }]);
  });

  it('two tables in one sheet: each one with its own rows, the gap between them belongs to none', () => {
    const [first, second, ...rest] = ledgers([
      HEADER, // 1
      ['A1', 'Gaseosa', '2.500'], // 2
      [], // 3 · blank
      ['A2', 'Agua', '1.800'], // 4
      [], // 5 · end of the first table
      [], // 6
      ['Cliente', 'Celular'], // 7 · header of the second
      ['Ana Gómez', '3109876543'], // 8
      ['Juan Pérez', '3001234567'], // 9
      [], // 10 · end
    ]);
    expect(rest).toEqual([]);
    expect(first).toEqual({
      received: 3,
      first_row: 2,
      last_row: 4,
      discarded: [{ from: 3, to: 3, reason: 'blank' }],
    });
    expect(second).toEqual({
      received: 2,
      first_row: 8,
      last_row: 9,
      discarded: [],
    });
  });

  it('what closes a report between two tables is a footer of the first one; a title is of the second (u6-21a)', () => {
    const between = (text: string) =>
      ledgers([
        HEADER, // 1
        ['A1', 'Gaseosa', '2.500'], // 2
        ['A2', 'Agua', '1.800'], // 3
        [], // 4 · blank
        [text], // 5
        [], // 6
        ['Cliente', 'Celular'], // 7
        ['Ana Gómez', '3109876543'], // 8
        ['Juan Pérez', '3001234567'], // 9
      ]);
    const second = { received: 2, first_row: 8, last_row: 9, discarded: [] };
    for (const footer of ['Generado por Siigo', 'Impreso el 24/12/2026', 'Página 1 de 1', 'Fin del reporte']) {
      expect(between(footer)).toEqual([
        {
          received: 4,
          first_row: 2,
          last_row: 5,
          discarded: [
            { from: 4, to: 4, reason: 'blank' },
            { from: 5, to: 5, reason: 'footer' },
          ],
        },
        second,
      ]);
    }
    for (const title of ['Clientes de Bogotá', 'Informe de clientes']) {
      expect(between(title)).toEqual([{ received: 2, first_row: 2, last_row: 3, discarded: [] }, second]);
    }
  });

  it('a sheet without header receives every row; one with only its header, none', () => {
    expect(
      ledgers([
        ['Juan Pérez', 'Bogotá', '3001234567'],
        ['Ana Gómez', 'Cali', '3109876543'],
      ]),
    ).toEqual([{ received: 2, first_row: 1, last_row: 2, discarded: [] }]);
    const empty = ledgers([HEADER]);
    expect(empty).toEqual([
      { received: 0, first_row: null, last_row: null, discarded: [] },
    ]);
    expect(isWholeLedger(empty[0])).toBe(true);
  });

  it('every row with a value is accounted for: titles, band, header, records and discarded', () => {
    const rows = WORLD_OFFICE_BALANCE;
    const tables = normalizer.normalize({ table_key: 's1', locator: 'Balance', rows });
    const accounted = tables.reduce(
      (sum, t) => sum + rowsWithValueOf(t, { count: t.rows.length }),
      0,
    );
    // 2 titles, the band, the header, 4 accounts and «Sumas iguales»; then
    // «Saldos por tercero», its header and 3 rows.
    expect(accounted).toBe(14);
    expect(rows.filter((r) => r.some((c) => String(c ?? '').trim() !== ''))).toHaveLength(14);
  });

  it('a gap in the numbers is not a whole ledger', () => {
    expect(
      isWholeLedger({ received: 4, first_row: 2, last_row: 6, discarded: [] }),
    ).toBe(false);
  });
});

describe('TableNormalizer · el total que trae el archivo (u6-13, S26b)', () => {
  const read = (rows: string[][]): NormalizedTable => normalizer.normalize({ table_key: 's1', locator: 'Cartera', rows })[0];
  const HEADER = ['Factura', 'Documento', 'Cliente', 'Saldo'];
  const ROWS = [
    ['FV-1', '900123456', 'Andina', '12.000.000'],
    ['FV-2', '900123457', 'Norte', '400.000,50'],
  ];
  const balance = (table: NormalizedTable) => table.source_totals?.values[String(column(table, 'Saldo').index)];

  it('guarda la cifra de la fila «Total» con su número de fila, y solo cifras', () => {
    const table = read([HEADER, ...ROWS, ['Total', '900123456', '', '12.400.000,50']]);
    expect(balance(table)).toBe('12400000.5');
    expect(table.source_totals?.row_number).toBe(4);
    expect(Object.keys(table.source_totals?.values ?? {})).toEqual([String(column(table, 'Saldo').index)]);
    expect(table.rows).toHaveLength(2);
  });

  it('sin fila «Total», o con un subtotal, no trae total', () => {
    expect(read([HEADER, ...ROWS])).not.toHaveProperty('source_totals');
    expect(read([HEADER, ...ROWS, ['Subtotal', '', '', '12.400.000,50']])).not.toHaveProperty('source_totals');
  });

  it.each(['TOTAL CARTERA', 'Saldo total', 'Total por cobrar', 'Total de la cartera'])('«%s» es el total de la tabla, no una factura más', (label) => {
    const table = read([HEADER, ...ROWS, [label, '', '', '12.400.000,50']]);
    expect(table.rows).toHaveLength(2);
    expect(balance(table)).toBe('12400000.5');
  });

  it('un cliente o un producto que se llama parecido sigue siendo una fila', () => {
    for (const name of ['Total Cartera SAS', 'Total de limpieza', 'Saldo totalizado']) expect(isTotalLine([name, '12.000'])).toBe(false);
  });

  it('guarda el texto de la cifra para leerla con los decimales que se digan después', () => {
    const table = read([HEADER, ...ROWS, ['Total', '900123456', '', '$ 12.400.000,50']]);
    expect(table.source_totals?.texts).toEqual({ [column(table, 'Saldo').index]: '12.400.000,50' });
  });

  it.each([['seguidos', []], ['con una fila vacía', [['', '', '', '']]]])('un total por cliente no es el de la tabla (%s); «Gran total» sí', (_name, gap) => {
    const groups = [HEADER, ['FV-1', '900123456', 'Andina', '300.000'], ['FV-2', '900123456', 'Andina', '100.000'], ['Total', '', '', '400.000'], ...gap,
      ['FV-3', '900123457', 'Norte', '12.000.000'], ['Total', '', '', '12.000.000']];
    expect(read(groups).rows).toHaveLength(3);
    expect(read(groups)).not.toHaveProperty('source_totals');
    expect(balance(read([...groups, ['Gran total', '', '', '12.400.000']]))).toBe('12400000');
  });

  it('«Gran total» manda sobre «Total», y dos totales distintos no son el de toda la tabla', () => {
    expect(balance(read([HEADER, ...ROWS, ['Total', '', '', '400.000'], ['Gran total', '', '', '12.400.000,50']]))).toBe('12400000.5');
    expect(read([HEADER, ...ROWS, ['Total', '', '', '400.000'], ['Total', '', '', '12.000.000']])).not.toHaveProperty('source_totals');
  });
});

describe('TableNormalizer · errores de la hoja de cálculo (QUI-1471)', () => {
  const read = (rows: string[][], extra: Partial<NormalizeInput> = {}): NormalizedTable =>
    normalizer.normalize({ table_key: 's1', locator: 'Productos', rows, ...extra })[0];
  const HEADER = ['Código', 'Producto', 'Costo', 'Cantidad'];

  it('la celda dice su error y no cambia cómo se leen su columna ni su tabla', () => {
    const table = read([HEADER, ['A-1', 'Café', '#N/A', '10'], ['A-2', 'Té', '3.500,50', '#¡DIV/0!'], ['A-3', '#N/A', '#N/A', '4']]);
    expect(table.rows.map((row) => row.cells.map((cell) => cell.raw))).toEqual([
      ['A-1', 'Café', '#N/A', '10'],
      ['A-2', 'Té', '3.500,50', '#¡DIV/0!'],
      ['A-3', '#N/A', '#N/A', '4'],
    ]);
    expect(values(table, 'Costo')).toEqual([null, 3500.5, null]);
    expect(column(table, 'Costo').semantic).toBe('money');
  });

  it('«Total» con un error al lado sigue siendo el total, no un producto', () => {
    const table = read([HEADER, ['A-1', 'Café', '100', '10'], ['Total', '', '#N/A', '10']]);
    expect(table.rows).toHaveLength(1);
  });

  it('un error combinado en varias filas sale en cada una', () => {
    const table = read([HEADER, ['A-1', 'Café', '#N/A', '10'], ['A-2', 'Té', '', '5']], { merges: [{ first_row: 2, last_row: 3, first_col: 2, last_col: 2 }] });
    expect(table.rows.map((row) => row.cells[column(table, 'Costo').index].raw)).toEqual(['#N/A', '#N/A']);
  });
});
