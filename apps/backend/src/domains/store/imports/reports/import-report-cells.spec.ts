import { Workbook, ValueType } from 'exceljs';
import {
  importRowErrorCode,
  importRowLocation,
  neutralizeReportText,
  rowNumberOfRef,
  toImportReportCell,
  type ImportReportCell,
} from './import-report-cells';
import { buildImportReportWorkbook, importReportSheetName } from './import-report-workbook';

describe('Generador de reportes del importador · celdas (u2-08, §11.2)', () => {
  describe('neutralización de fórmulas en celdas de texto', () => {
    it.each([
      ['=HYPERLINK("http://x","clic")', `'=HYPERLINK("http://x","clic")`],
      ['=1+1', "'=1+1"],
      ['@SUM(A1:A2)', "'@SUM(A1:A2)"],
      ['@SUM(', "'@SUM("],
      ['-2+3', "'-2+3"],
      ['+1-1', "'+1-1"],
      ['\t=1+1', "'\t=1+1"],
      ['\r=1+1', "'\r=1+1"],
      ['  =1+1', "'  =1+1"],
      ['-', "'-"],
    ])('%j sale como %j', (input, expected) => {
      expect(neutralizeReportText(input)).toBe(expected);
      expect(toImportReportCell(input)).toEqual({ kind: 'text', value: expected });
    });

    it('el texto que no empieza por un disparador no se toca', () => {
      expect(toImportReportCell('Camisa azul')).toEqual({ kind: 'text', value: 'Camisa azul' });
      expect(toImportReportCell('007')).toEqual({ kind: 'text', value: '007' });
      expect(toImportReportCell('a=1')).toEqual({ kind: 'text', value: 'a=1' });
    });
  });

  describe('los números conservan su tipo', () => {
    it('un ajuste de -5 (número) sale como número -5', () => {
      expect(toImportReportCell(-5)).toEqual({ kind: 'number', value: -5 });
    });

    it('el texto nunca se re-parsea: "-5", teléfonos, decimales con punto y ceros a la izquierda salen idénticos, como texto y sin prefijo', () => {
      for (const text of ['-5', '-1.250,50', '+573001234567', '-0.125', '-1.500', '-007', '-1.5.3', '+3']) {
        expect(toImportReportCell(text)).toEqual({ kind: 'text', value: text });
        expect(neutralizeReportText(text)).toBe(text);
      }
    });

    it('un número no finito sale como texto neutralizado', () => {
      expect(toImportReportCell(-Infinity)).toEqual({ kind: 'text', value: "'-Infinity" });
    });

    it('una fecha sale como celda de fecha', () => {
      const date = new Date('2026-12-14T00:00:00.000Z');
      expect(toImportReportCell(date)).toEqual({ kind: 'date', value: date });
      expect(toImportReportCell(new Date('x'))).toEqual({ kind: 'empty' });
    });

    it('vacíos, booleanos y objetos', () => {
      expect(toImportReportCell(null)).toEqual({ kind: 'empty' });
      expect(toImportReportCell('')).toEqual({ kind: 'empty' });
      expect(toImportReportCell(true)).toEqual({ kind: 'boolean', value: true });
      expect(toImportReportCell({ f: '=1+1' })).toEqual({ kind: 'text', value: '{"f":"=1+1"}' });
      expect(toImportReportCell(['=1'])).toEqual({ kind: 'text', value: '["=1"]' });
    });
  });

  it('el XLSX escribe -5 como celda numérica, =1+1 / @SUM( como texto prefijado, el teléfono como texto idéntico y la fecha como fecha', async () => {
    const buffer = await buildImportReportWorkbook([
      {
        name: 'Inventario',
        headers: ['cantidad', 'nota', 'formula', '=HEADER', 'telefono', 'fecha'],
        rows: [[
          toImportReportCell(-5),
          toImportReportCell('=1+1'),
          toImportReportCell('@SUM('),
          toImportReportCell('=HYPERLINK("http://x")'),
          toImportReportCell('+573001234567'),
          toImportReportCell(new Date('2026-12-14T00:00:00.000Z')),
        ]],
      },
    ]);
    const workbook = new Workbook();
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Inventario')!;
    expect(sheet.getCell('D1').value).toBe("'=HEADER");
    const qty = sheet.getCell('A2');
    expect(qty.type).toBe(ValueType.Number);
    expect(qty.value).toBe(-5);
    expect(sheet.getCell('B2').type).toBe(ValueType.String);
    expect(sheet.getCell('B2').value).toBe("'=1+1");
    expect(sheet.getCell('C2').value).toBe("'@SUM(");
    expect(sheet.getCell('D2').value).toBe(`'=HYPERLINK("http://x")`);
    for (const ref of ['B2', 'C2', 'D2']) expect(sheet.getCell(ref).type).not.toBe(ValueType.Formula);
    expect(sheet.getCell('E2').type).toBe(ValueType.String);
    expect(sheet.getCell('E2').value).toBe('+573001234567');
    expect(sheet.getCell('F2').type).toBe(ValueType.Date);
    expect((sheet.getCell('F2').value as Date).toISOString()).toBe('2026-12-14T00:00:00.000Z');
  });

  it('fecha: un ISO YYYY-MM-DD solo es celda de fecha cuando el campo es de tipo date', () => {
    expect(toImportReportCell('2026-12-31', 'date')).toEqual({ kind: 'date', value: new Date(Date.UTC(2026, 11, 31)) });
    expect(toImportReportCell('2026-12-31')).toEqual({ kind: 'text', value: '2026-12-31' });
    expect(toImportReportCell('2026-12-31', 'text')).toEqual({ kind: 'text', value: '2026-12-31' });
    expect(toImportReportCell('2026-02-30', 'date')).toEqual({ kind: 'text', value: '2026-02-30' });
    expect(toImportReportCell('31/12/2026', 'date')).toEqual({ kind: 'text', value: '31/12/2026' });
    expect(toImportReportCell('=1+1', 'date')).toEqual({ kind: 'text', value: "'=1+1" });
  });

  it('un tabulador delante de un número con signo sigue siendo disparador', () => {
    expect(neutralizeReportText('\t-5')).toBe("'\t-5");
    expect(neutralizeReportText('\r+3')).toBe("'\r+3");
    expect(neutralizeReportText(' -5 ')).toBe(' -5 ');
  });

  it('códigos IMPORT_*: los del catálogo se conservan; la lista explícita de relación faltante; el resto es IMPORT_ROW_INVALID', () => {
    expect(importRowErrorCode('IMPORT_ROW_RELATION_MISSING')).toBe('IMPORT_ROW_RELATION_MISSING');
    expect(importRowErrorCode('not_found')).toBe('IMPORT_ROW_RELATION_MISSING');
    expect(importRowErrorCode('not_found_for_update')).toBe('IMPORT_ROW_INVALID');
    expect(importRowErrorCode('relation_not_found')).toBe('IMPORT_ROW_INVALID');
    expect(importRowErrorCode('required')).toBe('IMPORT_ROW_INVALID');
    expect(importRowErrorCode('IMPORT_NOT_IN_CATALOG')).toBe('IMPORT_ROW_INVALID');
    expect(importRowErrorCode(undefined)).toBe('IMPORT_ROW_INVALID');
  });

  it('ubicación legible y número de fila del row_ref', () => {
    expect(importRowLocation('ventas.xlsx', 'Hoja1', 12)).toBe('ventas.xlsx · Hoja1 · fila 12');
    expect(importRowLocation('f.pdf', null, null)).toBe('f.pdf');
    expect(rowNumberOfRef('7:s1:12')).toBe(12);
    expect(rowNumberOfRef('7:p3:f9')).toBe(9);
    expect(rowNumberOfRef(null)).toBeNull();
  });

  it('el XLSX se escribe en streaming desde filas perezosas (D6): varias hojas, cabecera con estilo y fila congelada', async () => {
    let produced = 0;
    function* lazy(): Iterable<ImportReportCell[]> {
      for (let i = 1; i <= 3; i++) {
        produced++;
        yield [{ kind: 'number', value: -i }, { kind: 'text', value: neutralizeReportText(`=${i}+1`) }];
      }
    }
    const buffer = await buildImportReportWorkbook([
      { name: 'Uno', headers: ['Cantidad', 'Nota'], rows: lazy() },
      { name: 'Dos', headers: ['Solo'], rows: [[{ kind: 'text', value: 'x' }]] },
    ]);
    expect(produced).toBe(3);
    const workbook = new Workbook();
    await workbook.xlsx.load(buffer as any);
    const uno = workbook.getWorksheet('Uno')!;
    expect(uno.getCell('A1').value).toBe('Cantidad');
    expect(uno.getCell('A1').font?.bold).toBe(true);
    expect(uno.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(uno.getCell('A4').type).toBe(ValueType.Number);
    expect(uno.getCell('A4').value).toBe(-3);
    expect(uno.getCell('B2').type).toBe(ValueType.String);
    expect(uno.getCell('B2').value).toBe("'=1+1");
    expect(workbook.getWorksheet('Dos')!.getCell('A2').value).toBe('x');
  });

  it('nombres de hoja seguros y únicos', () => {
    const taken = new Set<string>();
    expect(importReportSheetName('Clientes', taken)).toBe('Clientes');
    expect(importReportSheetName('Clientes', taken)).toBe('Clientes (2)');
    expect(importReportSheetName('a/b:c', taken)).toBe('a b c');
  });
});
