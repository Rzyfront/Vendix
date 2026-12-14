import { Workbook, ValueType } from 'exceljs';
import {
  importRowErrorCode,
  importRowLocation,
  neutralizeReportText,
  rowNumberOfRef,
  toImportReportCell,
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

    it('el texto "-5" y "-1.250,50" que parseMoneyCell lee como número salen como número, sin prefijo', () => {
      expect(toImportReportCell('-5')).toEqual({ kind: 'number', value: -5 });
      expect(toImportReportCell('-1.250,50')).toEqual({ kind: 'number', value: -1250.5 });
      expect(neutralizeReportText('-5')).toBe('-5');
    });

    it('vacíos, booleanos y objetos', () => {
      expect(toImportReportCell(null)).toEqual({ kind: 'empty' });
      expect(toImportReportCell('')).toEqual({ kind: 'empty' });
      expect(toImportReportCell(true)).toEqual({ kind: 'boolean', value: true });
      expect(toImportReportCell({ f: '=1+1' })).toEqual({ kind: 'text', value: '{"f":"=1+1"}' });
      expect(toImportReportCell(['=1'])).toEqual({ kind: 'text', value: '["=1"]' });
    });
  });

  it('el XLSX escribe -5 como celda numérica y =1+1 / @SUM( como texto prefijado', async () => {
    const buffer = await buildImportReportWorkbook([
      {
        name: 'Inventario',
        headers: ['cantidad', 'nota', 'formula', '=HEADER'],
        rows: [[toImportReportCell(-5), toImportReportCell('=1+1'), toImportReportCell('@SUM('), toImportReportCell('=HYPERLINK("http://x")')]],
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
  });

  it('códigos IMPORT_*: los del catálogo se conservan; el resto es IMPORT_ROW_INVALID', () => {
    expect(importRowErrorCode('IMPORT_ROW_RELATION_MISSING')).toBe('IMPORT_ROW_RELATION_MISSING');
    expect(importRowErrorCode('relation_not_found')).toBe('IMPORT_ROW_RELATION_MISSING');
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

  it('nombres de hoja seguros y únicos', () => {
    const taken = new Set<string>();
    expect(importReportSheetName('Clientes', taken)).toBe('Clientes');
    expect(importReportSheetName('Clientes', taken)).toBe('Clientes (2)');
    expect(importReportSheetName('a/b:c', taken)).toBe('a b c');
  });
});
