import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import * as XLSX from 'xlsx';
import { detectImportFile } from '@common/ai-ingest/ingest-file.detector';
import { buildDocx, buildHandZip, buildWideXlsx, buildXlsx, collect } from '../extract/tabular/tabular.fixtures-spec';
import { TabularExtractorRegistry } from '../extract/tabular/tabular-extractors';
import {
  ImportArchiveIndexer,
  canonicalImportDocument,
  importArchiveSecret,
  ImportArchiveParty,
  importDocumentHmac,
  importNameHmacs,
  importNameWords,
  importNumberHmac,
  importNumberToken,
  MAY_BE_A_DOCUMENT,
  maskArchiveColumns,
  maskArchiveLabel,
  readImportName,
  voucherSeries,
} from './import-archive-index';
import { importArchivePayrollPermissions } from './import-archive-payroll';
import { ImportArchiveReader, type ArchiveFilePart } from './import-archive-reader';

/**
 * u6-02 · lo que se lee del original para archivarlo y lo que de cada fila
 * queda en Postgres (odd/tasks/importador-universal.md §18.2; D21, S25).
 *
 * Como dueño que sube un libro de SAP Business One con 210 columnas y 25
 * hojas, quiero que mi archivo histórico tenga todas, aunque el análisis solo
 * lea una parte, para no volver a abrir el sistema anterior.
 */

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const reader = new ImportArchiveReader({ downloadFile: jest.fn() } as never);

async function readAll(file_name: string, buffer: Buffer, mime = XLSX_MIME): Promise<ArchiveFilePart[]> {
  const parts = reader.parts(buffer, { file_name, mime }, 4);
  if (!parts) throw new Error(`${file_name} is not tabular`);
  return collect(parts);
}
const rowsOf = (parts: ArchiveFilePart[], key: string) => parts.filter((p) => p.raw_key === key).flatMap((p) => p.rows);
const keysOf = (parts: ArchiveFilePart[]) => [...new Set(parts.map((p) => p.raw_key))];

describe('ImportArchiveReader (u6-02)', () => {
  jest.setTimeout(60_000);

  it('lee las 210 columnas de una hoja; el análisis se queda en 200', async () => {
    const { buffer } = buildWideXlsx(700, 210);
    const rows = rowsOf(await readAll('b1.xlsx', buffer), 's1');
    expect(rows).toHaveLength(701);
    expect(rows.map((r) => r.n)).toEqual(Array.from({ length: 701 }, (_, i) => i + 1));
    expect(rows.every((r) => r.c.length === 210)).toBe(true);
    expect(rows[700].c[209]).toBe(String(700 * 7 + 209));

    const { mime, format } = detectImportFile({ buffer, originalName: 'b1.xlsx', mimeType: XLSX_MIME })!;
    const meta = { source_id: 0, file_name: 'b1.xlsx', mime, format, size_bytes: buffer.length };
    const analysis = await collect(new TabularExtractorRegistry().pick(meta)!.extract({ ...meta, buffer }, { store_id: 4, locale: 'es-CO' }));
    expect(Math.max(...analysis.flatMap((c) => c.rows.map((r) => r.length)))).toBe(200);
  });

  it('lee las 25 hojas de un libro; el análisis no lo recibe', async () => {
    const parts = await readAll('b1.xlsx', buildWideXlsx(10, 3, 25).buffer);
    expect(keysOf(parts)).toHaveLength(25);
    for (const key of keysOf(parts)) expect(rowsOf(parts, key)).toHaveLength(11);
  });

  it('un CSV de 210 columnas también', async () => {
    const line = (r: number) => Array.from({ length: 210 }, (_, c) => `${r}-${c}`).join(';');
    const rows = rowsOf(await readAll('b1.csv', Buffer.from([0, 1, 2].map(line).join('\n')), 'text/csv'), 's1');
    expect(rows.map((r) => [r.n, r.c.length, r.c[209]])).toEqual([[1, 210, '0-209'], [2, 210, '1-209'], [3, 210, '2-209']]);
  });

  it('un JSON y un CSV dentro de un ZIP, con 210 columnas, también', async () => {
    const record = Object.fromEntries(Array.from({ length: 210 }, (_, c) => [`campo${c}`, `v${c}`]));
    const [json] = await readAll('b1.json', Buffer.from(JSON.stringify([record, record])), 'application/json');
    expect([json.headers?.length, json.rows.length, json.rows[1].c[209]]).toEqual([210, 2, 'v209']);

    const line = Array.from({ length: 210 }, (_, c) => `v${c}`).join(';');
    const parts = await readAll('b1.zip', buildHandZip([{ name: 'b1.csv', data: Buffer.from(`${line}\n${line}\n`) }]), 'application/zip');
    expect(parts.flatMap((p) => p.rows).map((r) => r.c.length)).toEqual([210, 210]);
  });

  describe('un archivo de más de 25 MB que no es texto ni Excel (u6-12)', () => {
    const MB = 1024 * 1024;
    const original = async (file_name: string, buffer: Buffer, mime: string) => {
      const s3 = {
        downloadFile: async () => buffer,
        downloadHead: async (_key: string, length: number) => ({ body: buffer.subarray(0, length), size: buffer.length }),
        downloadStream: async () => ({ body: Readable.from([buffer]), size: buffer.length }),
      };
      return new ImportArchiveReader(s3 as never).original('k', { file_name, mime, size_bytes: buffer.length }, 4);
    };
    const zip = buildHandZip([
      { name: 'ventas.csv', data: Buffer.from('sku;precio\nA-1;5\nA-2;6\n') },
      { name: 'fotos.bin', data: randomBytes(31 * MB) },
    ]);
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(31 * MB, 0x20), Buffer.from('\n%%EOF')]);

    it.each(['todo.zip', 'todo.xlsx', 'todo.csv'])('el ZIP «%s» se guarda con sus tablas', async (file_name) => {
      const parts = await original(file_name, zip, 'application/zip');
      expect((await collect(parts!)).flatMap((p) => p.rows).map((r) => r.c)).toEqual([['sku', 'precio'], ['A-1', '5'], ['A-2', '6']]);
    });

    it.each(['facturas.pdf', 'facturas.csv'])('el PDF «%s» no tiene columnas propias: se guarda por la copia de sus filas', async (file_name) => {
      expect(await original(file_name, pdf, 'application/pdf')).toBeNull();
    });
  });

  it('una hoja oculta se lee con sus filas', async () => {
    const book = XLSX.read(buildXlsx({ Productos: [['sku'], ['A-1']], Costos: [['sku', 'costo'], ['A-1', 5], ['A-2', 6]] }), { type: 'buffer' });
    book.Workbook = { ...book.Workbook, Sheets: [{ name: 'Productos', Hidden: 0 }, { name: 'Costos', Hidden: 1 }] };
    const parts = await readAll('libro.xlsx', XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
    expect(rowsOf(parts, 's2')).toEqual([{ n: 1, c: ['sku', 'costo'] }, { n: 2, c: ['A-1', '5'] }, { n: 3, c: ['A-2', '6'] }]);
  });

  it('una celda que el normalizador rechaza queda con el texto que traía', async () => {
    const sheet = XLSX.utils.aoa_to_sheet([['sku', 'precio', 'fecha'], ['A-1', 'mil quinientos', '31/02/2024'], ['A-2', null, 'ayer']]);
    sheet.B3 = { t: 'e', v: 42, w: '#N/A' };
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, 'Hoja1');
    const rows = rowsOf(await readAll('libro.xlsx', XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer), 's1');
    expect(rows[1].c).toEqual(['A-1', 'mil quinientos', '31/02/2024']);
    expect(rows[2].c).toEqual(['A-2', '#N/A', 'ayer']);
  });

  it('un número que la celda muestra recortado queda también como venía; un CSV no lo trae (u6-36)', async () => {
    const sheet = XLSX.utils.aoa_to_sheet([['sku', 'precio'], ['A-1', 1234.5678], ['A-2', 20]]);
    (sheet.B2 as XLSX.CellObject).z = '#,##0';
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, 'Hoja1');
    const bytes = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    expect(rowsOf(await readAll('libro.xlsx', bytes), 's1').slice(1)).toEqual([{ n: 2, c: ['A-1', '1,235'], r: { 1: '1234.5678' } }, { n: 3, c: ['A-2', '20'] }]);
    const inZip = await readAll('todo.zip', buildHandZip([{ name: 'libro.xlsx', data: bytes }]), 'application/zip');
    expect(inZip.flatMap((p) => p.rows)[1].r).toEqual({ 1: '1234.5678' });
    expect(rowsOf(await readAll('b.csv', Buffer.from('sku;precio\nA-1;1.234,5678\n'), 'text/csv'), 's1')[1]).toEqual({ n: 2, c: ['A-1', '1.234,5678'] });
  });

  it('avisa de lo que quedó por fuera: el texto libre, y la prosa o el PDF que nadie lee', async () => {
    const flags = async (file_name: string, buffer: Buffer, mime: string) => {
      const parts = reader.parts(buffer, { file_name, mime }, 4)!;
      const rows = (await collect(parts)).flatMap((p) => p.rows).length;
      return { rows, left_out: parts.left_out, free_text: parts.free_text };
    };
    const note = Buffer.from('Buenas tardes, por favor enviar dos cajas de cafe para el lunes');
    const csv = Buffer.from('sku;nombre\nA-1;Café\n');
    expect(await flags('pedido.txt', note, 'text/plain')).toEqual({ rows: 0, left_out: false, free_text: true });
    expect(await flags('lista.csv', csv, 'text/csv')).toEqual({ rows: 2, left_out: false, free_text: false });
    expect(await flags('todo.zip', buildHandZip([{ name: 'lista.csv', data: csv }, { name: 'pedido.txt', data: note }]), 'application/zip')).toEqual({ rows: 2, left_out: false, free_text: true });
    expect(await flags('todo.zip', buildHandZip([{ name: 'lista.csv', data: csv }, { name: 'factura.pdf', data: Buffer.from('%PDF-1.4') }]), 'application/zip')).toEqual({ rows: 2, left_out: true, free_text: false });

    const table = [['sku', 'nombre'], ['A-1', 'Café']];
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    expect(await flags('lista.docx', buildDocx({ tables: [table] }), docx)).toEqual({ rows: 2, left_out: false, free_text: false });
    expect(await flags('lista.docx', buildDocx({ tables: [table], paragraphs: ['Precios del mes'] }), docx)).toEqual({ rows: 2, left_out: true, free_text: false });
  });

  it('una foto no tiene columnas propias: se archiva su copia de filas', () => {
    expect(reader.parts(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]), { file_name: 'factura.jpg', mime: 'image/jpeg' }, 4)).toBeNull();
  });
});

describe('Índice de una fila archivada (u6-02)', () => {
  const owner = { secret: 'spec-secret', store_id: 4 };
  const indexer = (headers: string[], rows: string[][], rendered = false) => new ImportArchiveIndexer(headers, rows, rendered, owner);

  it('fecha, número de factura, total y el HMAC del NIT, nunca el NIT', () => {
    const headers = ['Fecha', 'Factura', 'NIT', 'Cliente', 'Subtotal', 'Total'];
    const row = ['31/01/2024', 'FV-120', '900.123.456-7', 'Acme', '1.000,00', '1.190,50'];
    const read = indexer(headers, [row]).read(row);
    expect(read).toEqual({
      entry_date: '2024-01-31',
      document_number: 'FV-120',
      document_prefix: null,
      document_hmac: importDocumentHmac(owner.secret, 4, '900123456'),
      name_hmacs: importNameHmacs(owner.secret, 4, ['acme']),
      total: '1190.5000',
    });
    expect(JSON.stringify(read)).not.toMatch(/900123456|acme/i);
  });

  const hmac = (value: string) => importDocumentHmac(owner.secret, 4, value);

  describe('QUI-1471 · cada fecha se lee por cómo está escrita', () => {
    const dates = (rendered: boolean, title: string, values: string[]) => {
      const rows = values.map((value) => [value, 'FV-1']);
      const index = new ImportArchiveIndexer([title, 'Factura'], rows, rendered, owner, 'historical_sales');
      return rows.map((row) => index.read(row).entry_date);
    };

    it.each([
      // Date cells («3/5/26») and dates typed by hand, in either order.
      ['celdas y textos', ['3/5/26', '05/03/2026', '3/20/26', '20/03/2026'], ['2026-03-05', '2026-03-05', '2026-03-20', '2026-03-20']],
      ['textos y celdas', ['20/03/2026', '05/03/2026', '3/20/26', '3/5/26'], ['2026-03-20', '2026-03-05', '2026-03-20', '2026-03-05']],
      ['más textos que celdas', ['20/03/2026', '21/03/2026', '22/03/2026', '3/5/26'], ['2026-03-20', '2026-03-21', '2026-03-22', '2026-03-05']],
      ['ninguna dice su orden', ['3/5/26', '05/03/2026'], ['2026-03-05', '2026-03-05']],
      ['con hora', ['3/5/26 10:35', '05/03/2026 10:35 a. m.'], ['2026-03-05', '2026-03-05']],
      ['celdas con formato d/m/yy', ['15/3/26', '5/3/26'], ['2026-03-15', '2026-03-05']],
      ['ISO y texto', ['2026-03-05', '20/03/2026'], ['2026-03-05', '2026-03-20']],
    ])('en un Excel: %s', (_, values, expected) => {
      expect(dates(true, 'Fecha', values)).toEqual(expected);
    });

    it('en un CSV, el 20 de marzo no se pierde aunque la columna empiece por el mes', () => {
      expect(dates(false, 'Fecha', ['03/25/2026', '03/05/2026', '03/26/2026', '20/03/2026'])).toEqual(['2026-03-25', '2026-03-05', '2026-03-26', '2026-03-20']);
      expect(dates(false, 'Fecha', ['5/3/26', '05/03/2026'])).toEqual(['2026-03-05', '2026-03-05']);
    });

    it('«Emisión» es la fecha solo si trae fechas', () => {
      expect(dates(false, 'Emisión', ['05/03/2026'])).toEqual(['2026-03-05']);
      expect(dates(false, 'Registro', ['12345', '12346'])).toEqual([null, null]);
    });

    it('un libro con celdas de fecha y textos de verdad', async () => {
      const sheet = XLSX.utils.aoa_to_sheet([['Fecha', 'Factura'], [new Date(Date.UTC(2026, 2, 5, 12)), 'FV-1'], ['05/03/2026', 'FV-2'], [new Date(Date.UTC(2026, 2, 20, 12)), 'FV-3'], ['20/03/2026', 'FV-4']], { cellDates: false });
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, sheet, 'Ventas');
      const [header, ...rows] = rowsOf(await readAll('ventas.xlsx', XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer), 's1').map((r) => r.c);
      const index = new ImportArchiveIndexer(header, rows, true, owner, 'historical_sales');
      expect(rows.map((row) => index.read(row).entry_date)).toEqual(['2026-03-05', '2026-03-05', '2026-03-20', '2026-03-20']);
    });
  });

  describe('QUI-1471 · número y total de las hojas de otros sistemas', () => {
    const read = (kind: string, headers: string[], row: string[]) => new ImportArchiveIndexer(headers, [row], false, owner, kind).read(row);

    it.each<[string, string[], string[], string | null]>([
      ['purchases_history', ['Fecha', 'Factura proveedor', 'Proveedor', 'Total'], ['2025-01-02', 'FE-9981', 'Granos Andinos', '100'], 'FE-9981'],
      ['purchases_history', ['No. factura del proveedor', 'NIT', 'Total'], ['9981', '900123456', '100'], '9981'],
      ['credit_notes', ['Número', 'Fecha', 'Cliente', 'Total'], ['NC-12', '2025-01-02', 'Ana', '100'], 'NC-12'],
      ['credit_notes', ['Factura', 'Número', 'Total'], ['FV-120', 'NC-12', '100'], 'NC-12'],
      ['credit_notes', ['Factura', 'Nota crédito', 'Total'], ['FV-120', 'NC-12', '100'], 'NC-12'],
      ['credit_notes', ['Factura', 'Total'], ['FV-120', '100'], 'FV-120'],
      ['historical_sales', ['No. documento', 'NIT', 'Total'], ['10452', '900123456', '100'], '10452'],
      ['historical_sales', ['Pedido', 'Factura', 'Total'], ['881', 'FV-120', '100'], 'FV-120'],
      ['historical_sales', ['Pedido', 'Total'], ['881', '100'], '881'],
      // The supplier under that header, and the document of a person, are never in clear.
      ['purchases_history', ['Factura proveedor', 'Total'], ['Granos Andinos', '100'], null],
      ['purchases_history', ['Factura proveedor', 'NIT'], ['900123456', '900123456'], null],
      ['historical_sales', ['No. documento', 'Cliente', 'Total'], ['52123456', 'Ana', '100'], null],
      ['historical_sales', ['No. documento', 'NIT', 'Total'], ['52123456', '', '100'], null],
      ['historical_sales', ['Tipo documento', 'No. documento', 'NIT empresa', 'NIT'], ['CC', '52123456', '900123456', '900123457'], null],
    ])('%s · %j · %j: el número es %j', (kind, headers, row, number) => {
      expect(read(kind, headers, row).document_number).toBe(number);
    });

    /** Como dueño que trae sus ventas, quiero encontrarlas por número de factura aunque la hoja diga «Tipo documento». */
    it.each<[string[], string[], { number: string | null; prefix: string | null; person: string | null; total: string }]>([
      [['Tipo Documento', 'Prefijo', 'Número Documento', 'Fecha', 'Tercero Externo', 'Nombre', 'Vlr. Total'], ['FV', 'FE', '120', '2025-03-01', 'Ana Ruiz', 'Ana Ruiz', '100'], { number: '120', prefix: 'FE', person: null, total: '100.0000' }],
      [['Encab: Tipo Documento', 'Encab: Prefijo', 'Encab: Documento Número', 'Encab: Fecha', 'Encab: Tercero Externo', 'Encab: Total'], ['FV', 'FE', '120', '2025-03-01', 'Ana Ruiz', '100'], { number: '120', prefix: 'FE', person: null, total: '100.0000' }],
      [['Tipo documento', 'No. documento', 'NIT', 'Total'], ['Factura de venta', '10452345', '900123456', '100'], { number: '10452345', prefix: null, person: '900123456', total: '100.0000' }],
      [['Prefijo', 'No. documento', 'Cliente', 'Total'], ['FE', '120', 'Ana Ruiz', '100'], { number: '120', prefix: 'FE', person: null, total: '100.0000' }],
      // The type is of the person: the number too, also next to a «Prefijo».
      [['Tipo documento', 'Prefijo', 'No. documento', 'Total'], ['CC', 'FE', '52123456', '100'], { number: null, prefix: null, person: '52123456', total: '100.0000' }],
      // «CE» is a comprobante de egreso and a cédula de extranjería.
      [['Tipo documento', 'No. documento', 'Total'], ['CE', '52123456', '100'], { number: null, prefix: null, person: '52123456', total: '100.0000' }],
    ])('%j · %j: número, prefijo, documento de la persona y total', (headers, row, { number, prefix, person, total }) => {
      const found = read('historical_sales', headers, row);
      expect(found).toMatchObject({ document_number: number, document_prefix: prefix, document_hmac: person === null ? null : hmac(person), total });
      if (row.includes('Ana Ruiz')) expect(found.name_hmacs).not.toBeNull();
    });

    it('un «No. documento» sin el NIT en la fila sigue siendo el documento de la persona', () => {
      expect(read('historical_sales', ['No. documento', 'NIT', 'Total'], ['52123456', '', '100']).document_hmac).toBe(hmac('52123456'));
    });

    it.each<[string, string[], string[], string | null]>([
      ['historical_sales', ['Costo total', 'Total venta'], ['600', '1000'], '1000.0000'],
      ['historical_sales', ['Total bruto', 'IVA', 'Total'], ['840', '160', '1000'], '1000.0000'],
      ['historical_sales', ['Neto', 'Total con IVA'], ['840', '1000'], '1000.0000'],
      ['historical_sales', ['Total descuento', 'Valor total factura'], ['5', '1000'], '1000.0000'],
      ['historical_sales', ['Utilidad total', 'Valor'], ['400', '1000'], '1000.0000'],
      ['historical_sales', ['Neto a pagar'], ['1000'], '1000.0000'],
      // Nobody shows the cost of a sale as what it was worth; the one of a purchase is.
      ['historical_sales', ['Costo total'], ['600'], null],
      ['purchases_history', ['Costo total'], ['600'], '600.0000'],
    ])('%s · %j · %j: el total es %j', (kind, headers, row, total) => {
      expect(read(kind, headers, row).total).toBe(total);
    });
  });

  it.each<[string[], string[], string | null]>([
    // Headers, row, whose document can be searched.
    [['NIT', 'Razón social', 'Documento representante legal'], ['900123456', 'Acme', '52123456'], '900123456'],
    [['Cédula', 'Nombre', 'Documento acudiente'], ['10203040', 'Ana', '52123456'], '10203040'],
    [['Documento', 'Nombre', 'NIT empresa'], ['52123456', 'Ana', '900123456'], '52123456'],
    [['Número de documento', 'Nombre', 'NIT empleador'], ['52123456', 'Ana', '900123456'], '52123456'],
    [['Tipo documento', 'Documento', 'NIT'], ['CC', '52123456', '900123456'], '900123456'],
    [['Nombre', 'Número de documento', 'NIT', 'Teléfono'], ['Ana', '52123456', '', '300'], '52123456'],
    [['RUT', 'Número de documento', 'Nombre'], ['Si', '52123456', 'Ana'], '52123456'],
    [['CC', 'Num Documento', 'Nombre'], ['001', '52123456', 'Ana'], '52123456'],
    [['CC', 'Num Documento', 'Nombre'], ['1010', '52123456', 'Ana'], '52123456'],
    [['Fecha', 'Documento', 'NIT empresa', 'Cliente'], ['31/01/2024', '52123456', '900123456', 'Ana'], '52123456'],
    [['Cédula vendedor', 'Documento', 'Cliente', 'Total'], ['10203040', '52123456', 'Ana', '100'], '52123456'],
    [['NIT empresa', 'Documento', 'Empleado'], ['900111222', '52123456', 'Ana'], '52123456'],
    // Passports, a registro civil and a type written in the cell.
    [['Documento', 'NIT empresa'], ['AB123456', '900123456'], 'AB123456'],
    [['Documento', 'NIT empresa'], ['FV123456', '900123456'], 'FV123456'],
    [['Documento', 'NIT empresa'], ['RC 1012345678', '900123456'], 'RC1012345678'],
    [['Documento', 'NIT empresa'], ['CC 52123456', '900123456'], '52123456'],
    [['DNI', 'Nombre'], ['52123456', 'Ana'], '52123456'],
    // Commercial headers with a person, or a number with a document inside.
    [['Factura', 'Cheque beneficiario'], ['', '52123456'], null],
    [['Factura', 'Cliente'], ['FV-1 NIT 52123456', 'Ana'], null],
    [['Factura', 'Cliente'], ['FV-1 C.C. 52.123.456', 'Ana'], null],
    [['Factura', 'Cliente'], ['900.123.456-7', 'Ana'], null],
    [['Factura', 'Documento', 'NIT'], ['52123456', '52.123.456', '900123456'], '900123456'],
    // u6-36: the permits and the passport as prefixes, a second figure and a «Documento» of whoever.
    [['Factura', 'Total'], ['PPT 5212345', '100'], null],
    [['Factura', 'Total'], ['PEP: 912345678901234', '100'], null],
    [['Comprobante', 'Total'], ['P.P.T. 5212345', '100'], null],
    [['Factura', 'Total'], ['PA AB123456', '100'], null],
    [['Factura', 'Total'], ['FV-1 PA 123456', '100'], null],
    [['Factura', 'Total'], ['FV-1 - 52123456', '100'], null],
    [['Factura', 'Total'], ['FV-1 / 52 123 456', '100'], null],
    [['Factura', 'Total'], ['FV_1_52_123_456', '100'], null],
    [['Factura', 'Total'], ['CC_52123456', '100'], null],
    [['Documento externo', 'Total'], ['52123456', '100'], null],
    [['Documento interno', 'Total'], ['1012345678', '100'], null],
    [['Documento de referencia', 'Total'], ['52 123 456', '100'], null],
    [['Documento externo', 'Total'], ['AB123456', '100'], null],
    [['Factura', 'Código cliente'], ['52123456', '52123456'], null],
    [['Factura', 'Código cliente'], ['FV-52123456', '52.123.456 Ana'], null],
    [['Factura', 'Cliente'], ['52123456', '52123456 - Ana Pérez'], null],
    [['Factura', 'Razón social'], ['52123456', '52123456'], null],
    [['Factura', 'Id Cliente'], ['52123456', '52123456'], '52123456'],
    [['Factura', 'Id Cliente'], ['52\u0000123456', '52123456'], '52123456'],
    // Its number also in a column of the person, split with dashes.
    [['Factura', 'Cliente'], ['52123456', '52-123-456'], null],
    [['Factura', 'Cédula'], ['52123456', 'No. 52123456'], 'No. 52123456'],
    ...['Comprador', 'Deudor', 'Clientes', 'CodCliente', 'CardCode'].map(
      (header): [string[], string[], null] => [['Factura', header], ['52123456', '52123456'], null],
    ),
    [['Documento externo', 'Total'], ['52123456 Ana Pérez', '100'], null],
    [['Documento externo', 'Total'], ['Ana - 52123456', '100'], null],
    [['Factura', 'Total'], ['52123456 Ana Pérez', '100'], null],
    [['Factura', 'Total'], ['Ana Pérez 52123456', '100'], null],
    [['Factura', 'Total'], ['Cliente 52123456', '100'], null],
    [['Factura', 'Total'], ['52123456 C.C.', '100'], null],
    [['Factura', 'Total'], ['T. I. 1012345678', '100'], null],
    [['Factura', 'Total'], ['Cédula de ciudadanía No. 52123456', '100'], null],
    [['Factura', 'Total'], ['FV-1 - 52-123-456', '100'], null],
    [['Factura', 'Total'], ['FV-1 – 52–123–456', '100'], null],
    [['Factura', 'Total'], ['52·123·456', '100'], null],
    [['Factura', 'Total'], ['FV-1 - 100234', '100'], null],
    [['Factura', 'Total'], ['FV-2-1234567', '100'], null],
    [['Factura', 'Total'], ['001-001-000123456', '100'], null],
    [['Factura', 'Cliente'], ['FV-1-100234', '100234'], null],
    // u6-37: the name of the customer in the place of the number.
    ...['FV-1 Laura Gómez', 'FV-120 - LAURA GOMEZ', 'Recibo Laura Gómez 12', 'Laura Gómez', 'Laura Gómez 12', 'FV-1 Gómez', 'LAURA12', 'Factura_Laura_1'].flatMap(
      (value): [string[], string[], null][] => [
        [['Factura', 'Cliente'], [value, 'Laura Gómez'], null],
        [['Comprobante', 'Tercero'], [value, 'GÓMEZ, Laura'], null],
        [['Documento externo', 'Nombre cliente'], [value, 'Laura Gómez'], null],
        [['Factura', 'Vendedor'], [value, 'Laura Gómez'], null],
      ],
    ),
    [['Comprobante', 'Fecha'], ['FV-120 - Laura Gómez', '31/01/2024'], null],
    [['Factura', 'Total'], ['Laura-Gómez-12', '100'], null],
    [['Factura', 'Total'], ['Total', '100'], null],
    // Without a column of the customer: after the number, written like a name, with an initial or next to a document.
    ...['FV-120-Ana-Ruiz', 'FV-120_Ana_Ruiz', 'FV-120-ANA-RUIZ', 'Ana.Ruiz.12', 'Laura G. 12', '52123456 Ana'].map(
      (value): [string[], string[], null] => [['Factura', 'Total'], [value, '100'], null],
    ),
  ])('%j · %j: ningún documento de persona queda en claro', (headers, row, searchable) => {
    const read = indexer(headers, [row]).read(row);
    expect(read.document_number).toBeNull();
    // With nobody's document in the row, its number is still found by who writes it whole, and never as a document (r15).
    expect(read.document_hmac).toBe(searchable === null ? importNumberHmac(owner.secret, 4, row[0]) : hmac(searchable));
  });

  /** Every document with every way to write its number, alone and inside another text (u6-36). */
  it('el nombre de un documento y su número, escrito de cualquier forma, no queda en claro', () => {
    const documents: [string[], string][] = [
      [['PPT', 'P.P.T.', 'PEP', 'P.E.P.', 'CC', 'C.C.', 'CE', 'C.E.', 'TI', 'T.I.', 'Cédula', 'CEDULA', 'NIT', 'N.I.T.', 'RUT', 'NUIP', 'DNI', 'Identificación'], '5212345'],
      [['PA', 'P.A.', 'Pasaporte', 'PASAPORTE'], 'AB123456'],
      [['PA', 'Pasaporte', 'PASAPORTE'], '1234567'],
    ];
    const numbers = [' ', ': ', '-', ' No. ', ' No ', ' no: ', ' N° ', ' Nº ', ' N.º ', ' n° ', ' Nro. ', ' nro ', ' Num. ', ' num ', ' número ', ' Número: ', ' # ', ' #', ' No.: ', ' No.'];
    const clear: string[] = [];
    for (const [labels, figures] of documents) {
      for (const label of labels) {
        for (const number of numbers) {
          const document = `${label}${number}${figures}`;
          for (const header of ['Factura', 'Documento externo', 'Documento interno', 'Documento de referencia']) {
            for (const value of [document, `FV-1 ${document}`]) {
              if (indexer([header, 'Total'], [[value, '100']]).read([value, '100']).document_number !== null) clear.push(`${header}: ${value}`);
            }
          }
          if (/\d{3}/.test(maskArchiveLabel(`Ventas ${document}`))) clear.push(`nombre: ${document}`);
        }
      }
    }
    expect(clear).toEqual([]);
  });

  it.each<[string[], string[], string]>([
    [['Factura', 'Total'], ['Factura No. 1234', '100'], 'Factura No. 1234'],
    [['Factura', 'Total'], ['Factura de venta No. 1234567', '100'], 'Factura de venta No. 1234567'],
    [['Comprobante', 'Total'], ['CE No. 001', '100'], 'CE No. 001'],
    [['Factura', 'Total'], ['CC No. 45', '100'], 'CC No. 45'],
    [['Factura', 'Total'], ['Cliente 45', '100'], 'Cliente 45'],
    [['Factura', 'Total'], ['Ruta 12-1002', '100'], 'Ruta 12-1002'],
    [['Factura', 'Total'], ['FV-1-100234', '100'], 'FV-1-100234'],
    [['Factura', 'NIT'], ['FV-2024-100', '900123456'], 'FV-2024-100'],
    [['Factura', 'Total'], ['001-002-003', '100'], '001-002-003'],
    [['Documento soporte', 'Total'], ['100234', '100'], '100234'],
    [['Documento equivalente', 'Total'], ['100234', '100'], '100234'],
    [['Documento contable', 'Total'], ['100234', '100'], '100234'],
    [['Documento externo', 'Total'], ['FV-1-100234', '100'], 'FV-1-100234'],
    [['Documento externo', 'Total'], ['Factura 100234', '100'], 'Factura 100234'],
    [['Documento externo', 'Total'], ['1-0045', '100'], '1-0045'],
    [['Documento', 'NIT'], ['FV-120', '900123456'], 'FV-120'],
    [['Documento', 'Tercero'], ['OC 45', 'Acme'], 'OC 45'],
    [['Factura', 'NIT'], ['1045', '900123456'], '1045'],
    [['Comprobante', 'NIT'], ['CE-001', '900123456'], 'CE-001'],
    [['Documento soporte', 'NIT'], ['DSE-7', '900123456'], 'DSE-7'],
    [['Factura', 'Código cliente'], ['FV-120', '52123456'], 'FV-120'],
    [['Documento', 'Código cliente'], ['OC 45', '52123456'], 'OC 45'],
    [['Factura', 'Id Cliente'], ['SETP 990000001', '52123456'], 'SETP 990000001'],
    [['Documento', 'NIT'], ['SETP 990000001', '900123456'], 'SETP 990000001'],
    [['Documento externo', 'NIT'], ['SETP 990000001', '900123456'], 'SETP 990000001'],
    [['Documento externo', 'NIT'], ['FV-120', '900123456'], 'FV-120'],
    [['Documento interno', 'NIT'], ['1045', '900123456'], '1045'],
    [['Factura', 'NIT'], ['FE-01-00012345', '900123456'], 'FE-01-00012345'],
    [['Factura', 'NIT'], ['990000001', '900123456'], '990000001'],
    [['Factura', 'Saldo cliente'], ['FV-120000', '120000'], 'FV-120000'],
    [['Customer Invoice Number', 'Customer'], ['INV-120', 'Laura Gomez'], 'INV-120'],
    [['Client Invoice No', 'Total'], ['INV-120', '100'], 'INV-120'],
    // Words of the voucher in the name of whoever buys.
    [['Factura', 'Cliente'], ['Factura de venta 120', 'Ventas de la Caja POS'], 'Factura de venta 120'],
    [['Factura', 'Cliente'], ['FE-120', 'Distribuidora FE'], 'FE-120'],
    [['Factura', 'Cliente'], ['BOG-MED-100', 'Laura Gómez'], 'BOG-MED-100'],
    [['Comprobante', 'Total'], ['Pago nómina 12', '100'], 'Pago nómina 12'],
    ...['Cuenta de cobro No. 12', 'Asiento contable 12', 'Consignación bancaria 12', 'Letra de cambio 5'].map(
      (value): [string[], string[], string] => [['Comprobante', 'Cliente'], [value, 'Laura Gómez'], value],
    ),
  ])('%j · %j: el número del comprobante sí se puede buscar', (headers, row, number) => {
    expect(indexer(headers, [row]).read(row).document_number).toBe(number);
  });

  describe('números de factura que salen y documentos que se tapan (u6-37)', () => {
    const numberOf = (header: string, value: string, other: [string, string] = ['Total', '100']) =>
      indexer([header, other[0]], [[value, other[1]]]).read([value, other[1]]).document_number;

    it.each([
      // (a) A prefix that only starts like the name of a document.
      'CEN-000123', 'CEN 100234', 'TIQ-123456', 'TIE-100234', 'TIE100234', 'TIEN-000123', 'PAS-000123', 'PAL-100234', 'PAR 000123',
      'PAG-123456', 'PAGO 100234', 'PAGO 1234567', 'PAGO100234', 'PAGOS100234', 'CCO-000123', 'CEX-000123', 'CCF-000123', 'CCF-1234567', 'CCB 100234', 'CEL-123456', 'PEPA-123456', 'PPTX 123456',
      // (b) A prefix with a figure is one prefix.
      'FEV1-123456', 'FE01-1234567', 'F001-12345678', 'B2-123456', 'F2-1234567', 'A1-123456', 'POS1 234567', 'Factura FE01-1234567',
      // (c) With 7 figures or fewer it is a receipt; a year and a consecutive are not a document.
      'RC 1234567', 'RC-000123', 'RC 0001234567', 'RC-2024-000123', 'DOC-2024-000123', 'TE-000123', 'Doc 1045',
      // As before.
      'FV-120', 'OC 45', 'SETP 990000001', 'FV-1-100234', '52123456',
    ])('«%s» en «Factura» se puede buscar', (value) => {
      expect(numberOf('Factura', value)).toBe(value);
    });

    it.each([
      // (a) What a simple «no letter after the label» would leave in clear, and the rest as before.
      'CC 52123456', 'CC52123456', 'C.C. 52.123.456', 'CCNo. 52123456', 'CCNo 52123456', 'CCN° 52123456', 'CCNº 52123456', 'CCN.º 52123456', 'CCNro. 52123456',
      'CCN 52123456', 'CC No 52123456', 'PA AB123456', 'PAAB123456', 'PANo. AB123456', 'PPT No. 5212345', 'PEP 912345678901234', 'CE 123456', 'TI: 1012345678',
      // (b) Not a prefix: the name of a document, or a figure apart from it.
      'CC1-52123456', 'FV-1 - 52123456', 'FV-1 52123456', 'FE01 - 52123456 Ana Pérez',
      // (c)
      'RC 1012345678', 'RC No. 1012345678', 'RC: 1.012.345.678', 'R.C. 1012345678', 'RC 1-012-345-678', 'RC 52123456', 'TE 123456', 'T.E. 1234567', 'ID 52123456',
      'Id: 52123456', 'I.D. No. 52123456', 'ID N° 52123456', 'Doc 52123456', 'Doc. 52123456', 'Doc. No. 52123456', 'Documento 52123456', 'DOCUMENTO: 52 123 456', 'FV-1 Doc 52123456',
      // The name of a document with a figure or another word stuck to it.
      'RC1 1012345678', 'RC1-1012345678', 'ID1 52123456', 'ID1-52123456', 'DOC1 52123456', 'Doc1-52123456', 'TE1-52123456', 'NO1 52123456', 'CCNit 900123456', 'TIN 1012345678',
      'PASAB123456', 'PAS AB123456', 'PAABC123456', 'CCo 52123456', 'CCo. 52.123.456', 'CEDU 52123456', 'CEX 123456', 'CEX No. 123456', 'PPTS 5212345',
      'NITNo. 900123456', 'RUTNo. 52123456', 'DocId 52123456', 'IDs 52123456', 'PAS 52123456', 'PAS 1234567', 'PASAP 123456', 'PAB123456',
    ])('«%s» en «Factura» no queda en claro', (value) => {
      expect(numberOf('Factura', value)).toBeNull();
    });

    it.each([
      'Inquilino', 'Arrendatario', 'Arrendataria', 'Afiliado', 'Suscriptor', 'Trabajador', 'Destinatario', 'Señor', 'Señora', 'Señores', 'Customer', 'Customer ID', 'Customer Name', 'CustomerID',
      'Client', 'Clte', 'Cli', 'Cod Cli', 'CodCli', 'Cod. Clte.', 'Apellidos y nombres', 'NitCliente', 'NitCli', 'CedulaCliente', 'Sr.', 'Sres.', 'Facturar a', 'Pagado a',
    ])('(d) el número de la columna «%s» es de una persona', (header) => {
      expect(numberOf('Factura', '52123456', [header, '52123456'])).toBeNull();
      expect(numberOf('Factura', 'FV-120', [header, '52123456'])).toBe('FV-120');
    });

    it.each(['Documento externo', 'Documento interno', 'Documento de referencia'])('(e) en «%s» un documento con signos alrededor se tapa', (header) => {
      for (const value of ['52123456', 'N° 52123456', 'Nº 52123456', 'n 52123456', '(52123456)', '52123456;', '52123456*', '"52123456"', 'N° (52.123.456);', '52123456 A', 'N° AB123456']) {
        expect([value, numberOf(header, value)]).toEqual([value, null]);
      }
      for (const value of ['FV-1-100234', 'FEV1-123456', 'SETP 990000001', '(1045)', 'N° 1045', 'Factura 100234']) expect(numberOf(header, value)).toBe(value);
    });

    it('(b) «Documento» = «FEV1-123456» es el de la factura, no el de una persona', () => {
      const row = ['FEV1-123456', '900123456'];
      expect(indexer(['Documento', 'NIT'], [row]).read(row)).toMatchObject({ document_number: 'FEV1-123456', document_hmac: hmac('900123456') });
    });
  });

  describe('el prefijo de una factura y el nombre de la fila (u6-37)', () => {
    const SALE = ['Sucursal', 'Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total', 'Estado'];
    const numberOf = (headers: string[], row: string[]) => indexer(headers, [row]).read(row).document_number;

    it.each<[string[], string[], number]>([
      // The branch, the company that writes it and a channel are nobody.
      ...['BOG', 'MED', 'CALI'].map((branch): [string[], string[], number] => [SALE, [branch, `${branch}-1000`, '31/01/2024', '52123456', 'Laura Gómez', '100', 'Pagada'], 1]),
      [['Empresa', 'Factura', 'Cliente'], ['ACME SAS', 'ACME-1234', 'Laura Gómez'], 1],
      [['Emisor', 'Factura', 'Cliente'], ['Acme', 'ACME-1234', 'Laura Gómez'], 1],
      [['Compañía', 'Factura', 'Cliente'], ['Sol', 'SOL-1', 'Laura Gómez'], 1],
      [['Ciudad cliente', 'Factura', 'Cliente'], ['Cali', 'CALI-1', 'Laura Gómez'], 1],
      [['Factura', 'Vendedor'], ['WEB-1234', 'Web'], 0],
      [['Factura', 'Vendedor'], ['WEB-1234', 'Tienda web'], 0],
      [['Factura', 'Usuario'], ['ADMIN-12', 'admin'], 0],
      [['Factura', 'Cajero'], ['ONLINE-12', 'Online'], 0],
      [['Factura', 'Usuario'], ['TIENDA-12', 'tienda'], 0],
      // A company, by its letters or by its NIT.
      [['Factura', 'Cliente'], ['SA-1234', 'Acme S.A.'], 0],
      [['Factura', 'Cliente'], ['SOL-120', 'Ferretería Sol SAS'], 0],
      [['Factura', 'Cliente'], ['BOG-1', 'Bog Ltda'], 0],
      [['Factura', 'Cliente', 'NIT'], ['SOL-120', 'Ferretería Sol', '900.123.456-7'], 0],
      [['Factura', 'Cliente', 'NIT cliente'], ['LG-120', 'LG Electronics', '830123456'], 0],
      [['Factura', 'Cliente', 'NitCliente'], ['ABC-123', 'Distribuidora ABC', '900123456'], 0],
      [['Comprobante', 'Proveedor', 'NIT'], ['EPM-123456', 'EPM', '890904996-1'], 0],
      // Of a movement, not of a person.
      ...['Gastos Bancarios 12', 'Seguridad Social 05', 'Cierre Anual 2024', 'Sales Order 45', 'Credit Memo 45', 'SHOP-ORDER-1001', 'BOG-MED-100', 'Factura 120 anulada'].map(
        (value): [string[], string[], number] => [['Comprobante', 'Total'], [value, '100'], 0],
      ),
    ])('%j · %j: el número se puede buscar', (headers, row, at) => {
      expect(numberOf(headers, row)).toBe(row[at]);
    });

    it.each<[string[], string[]]>([
      [['Factura', 'Vendedor'], ['LAURA-12', 'Laura']],
      [['Factura', 'Vendedor'], ['LAURA-12', 'Laura Web']],
      [['Factura', 'Usuario'], ['LAURA-12', 'laura']],
      [['Factura', 'Cliente'], ['LAURA-12', 'Laura Gómez']],
      [['Factura', 'Cliente', 'NIT'], ['LAURA-12', 'Laura Gómez', '52123456']],
      // In doubt whether it is a company, or whose NIT it is.
      [['Factura', 'Cliente'], ['SOL-120', 'Ferretería Sol']],
      [['Factura', 'Cliente'], ['SA-12', 'Carlos Sa']],
      [['Factura', 'Cliente', 'NIT empresa'], ['LAURA-12', 'Laura Gómez', '900123456']],
      [['Empresa', 'NIT', 'Factura', 'Cliente'], ['Acme SAS', '900123456', 'LAURA-12', 'Laura Gómez']],
      [['Factura', 'Cliente', 'NIT proveedor', 'Proveedor'], ['LAURA-12', 'Laura Gómez', '900123456', 'Acme']],
      // The company is the customer; who sells is a person.
      [['Factura', 'Cliente', 'Vendedor'], ['LAURA-12', 'Acme SAS', 'Laura Gómez']],
      [['Factura', 'Cliente', 'Contacto'], ['LAURA-12', 'Laura Distribuciones SAS', 'Laura Gómez']],
      // More than a prefix and a number.
      [['Factura', 'Cliente'], ['FV-1 Gómez', 'Gómez SAS']],
      [['Factura', 'Facturar a'], ['FV-1 Laura', 'Laura Gómez']],
      [['Factura', 'Recibido de'], ['FV-1 Laura', 'Laura Gómez']],
    ])('%j · %j: en la duda, el número no queda en claro', (headers, row) => {
      expect(numberOf(headers, row)).toBeNull();
    });

    it('«NitCliente» es el documento del cliente', () => {
      for (const header of ['NitCliente', 'NitCli', 'CedulaCliente']) {
        expect(indexer(['Factura', header], [['FV-1', '52123456']]).read(['FV-1', '52123456']).document_hmac).toBe(hmac('52123456'));
      }
    });
  });

  describe('nombre del tercero (u6-37)', () => {
    it.each<[string, string[]]>([
      ['Laura Gómez', ['laura', 'gomez']],
      ['GÓMEZ, Laura', ['gomez', 'laura']],
      ['Muñoz  Peña-Ríos', ['munoz', 'pena', 'rios']],
      ['Acme S.A.S.', ['acme', 'sas']],
      ['Acme SAS', ['acme', 'sas']],
      ['Juan D. Pérez', ['juan', 'perez']],
      ['52123456 Ana Pérez', ['ana', 'perez']],
      ['Tienda 21', ['tienda', '21']],
      ['ana ANA Ána', ['ana']],
      ['  - ', []],
      // Written with dots or without them, and in any order.
      ['A & B S.A.S.', ['a', 'b', 'sas']],
      ['A & B SAS', ['a', 'b', 'sas']],
      ['A y B S. A. S', ['a', 'b', 'sas']],
      ['Inversiones A y B S.A.S.', ['inversiones', 'sas']],
      ['Inversiones A&B SAS', ['inversiones', 'sas']],
      ['Aguas S.A. E.S.P.', ['aguas', 'sa', 'esp']],
      ['Pérez J. A.', ['perez']],
      ['A. J. Pérez', ['perez']],
      ['Laura 52.123.456', ['laura']],
      ['Laura 900.123.456-7', ['laura']],
      ['Laura 52 123 456', ['laura']],
      ['a', []],
    ])('las palabras de «%s»', (name, wanted) => {
      expect(importNameWords(name)).toEqual(wanted);
    });

    it('dice si algo de lo escrito no se busca', () => {
      for (const name of ['Laura G', 'Laura 52123456', 'Laura 52.123.456', 'Juan D. Pérez']) expect([name, readImportName(name).ignored]).toEqual([name, true]);
      for (const name of ['Laura Gómez', 'laura LAURA', 'Acme S.A.S.', 'A & B SAS', 'Juan y Ana', 'Tienda 21']) expect([name, readImportName(name).ignored]).toEqual([name, false]);
    });

    it('cada palabra da su HMAC, distinto en cada tienda y nunca igual al de un documento', () => {
      const [laura, gomez] = importNameHmacs('s', 4, ['laura', 'gomez']);
      expect(laura).toMatch(/^[a-f0-9]{32}$/);
      expect(gomez).not.toBe(laura);
      expect(importNameHmacs('s', 4, ['gomez', 'laura'])).toEqual([gomez, laura]);
      expect(importNameHmacs('s', 5, ['laura'])).not.toEqual([laura]);
      expect(importNameHmacs('otro', 4, ['laura'])).not.toEqual([laura]);
      expect(importDocumentHmac('s', 4, 'AB12')!.slice(0, 32)).not.toBe(importNameHmacs('s', 4, ['AB12'])[0]);
    });

    it.each<[string[], string[], string | null]>([
      [['Factura', 'Cliente'], ['FV-1', 'Laura Gómez'], 'Laura Gómez'],
      [['Factura', 'Vendedor', 'Nombre del cliente'], ['FV-1', 'Ana', 'Laura Gómez'], 'Laura Gómez'],
      [['Factura', 'Cliente', 'Nombre cliente'], ['FV-1', 'C-1045', 'Laura Gómez'], 'Laura Gómez'],
      [['Factura', 'Código cliente', 'Razón social'], ['FV-1', '1045', 'Acme SAS'], 'Acme SAS'],
      [['Cédula', 'Nombres', 'Apellidos'], ['52123456', 'Laura', 'Gómez'], 'Laura Gómez'],
      [['Cédula', 'Primer apellido', 'Primer nombre'], ['52123456', 'Gómez', 'Laura'], 'Gómez Laura'],
      [['Apellidos y nombres'], ['Gómez Laura'], 'Gómez Laura'],
      [['DocNum', 'CardCode', 'CardName'], ['1', 'C900123456', 'Acme'], 'Acme'],
      [['Invoice', 'Customer Name'], ['1', 'Laura Gomez'], 'Laura Gomez'],
      [['NIT', 'Nombre'], ['900123456', 'Acme'], 'Acme'],
      [['Señor(es)'], ['Laura Gómez'], 'Laura Gómez'],
      // Whoever served, worked or sold is not the customer.
      ...['Empleado', 'Nombre empleado', 'Trabajador', 'Proveedor', 'Nombre proveedor', 'Comprador'].flatMap((header): [string[], string[], string | null][] => [
        [['Factura', header, 'Cliente', 'Estado'], ['FV-1', 'Ana Ruiz', 'Laura Gómez', 'Pagada'], 'Laura Gómez'],
        [['Factura', header, 'Nombre cliente'], ['FV-1', 'Ana Ruiz', 'Laura Gómez'], 'Laura Gómez'],
        [['Factura', 'Cliente', header], ['FV-1', '', 'Ana Ruiz'], null],
      ]),
      [['Factura', 'Empleado', 'NIT', 'Nombre'], ['FV-1', 'Ana Ruiz', '52123456', 'Laura Gómez'], 'Laura Gómez'],
      [['Factura', 'Empleado', 'NIT', 'Nombre'], ['FV-1', 'Ana Ruiz', '52123456', ''], null],
      [['Factura', 'Empleado', 'Proveedor'], ['FV-1', 'Ana Ruiz', 'Acme'], 'Acme'],
      [['Cédula', 'Empleado'], ['52123456', 'Laura Gómez'], 'Laura Gómez'],
      // A code or a document in «Cliente» does not hide the name.
      ...['CLI-1045', 'CLI 1045', 'CC 52.123.456', 'NIT 900123456-7'].flatMap((code): [string[], string[], string | null][] => [
        [['Factura', 'Cliente', 'Nombre cliente'], ['FV-1', code, 'Laura Gómez'], 'Laura Gómez'],
        [['Factura', 'Cliente', 'Razón social'], ['FV-1', code, 'Acme SAS'], 'Acme SAS'],
        [['Factura', 'Cliente'], ['FV-1', code], null],
      ]),
      [['Factura', 'Cliente', 'Nombre cliente'], ['FV-1', 'Mostrador', 'Laura Gómez'], 'Laura Gómez'],
      [['Factura', 'Cliente'], ['FV-1', 'Bar 21'], 'Bar 21'],
      [['Factura', 'Cliente'], ['FV-1', 'A & B'], 'A & B'],
      // «Cliente» with its surname apart, that may already be in it.
      [['Factura', 'Cliente', 'Apellido cliente'], ['FV-1', 'Laura', 'Gómez'], 'Laura Gómez'],
      [['Factura', 'Cliente', 'Apellidos'], ['FV-1', 'Laura', 'Gómez'], 'Laura Gómez'],
      [['Factura', 'Cliente', 'Apellido cliente'], ['FV-1', 'Laura Gómez', 'Gómez'], 'Laura Gómez'],
      [['Factura', 'Cliente', 'Nombre cliente', 'Apellido cliente'], ['FV-1', 'C-1045', 'Laura', 'Gómez'], 'Laura Gómez'],
      [['Cédula', 'Nombre', 'Primer apellido', 'Segundo apellido'], ['52123456', 'Laura', 'Gómez', 'Gómez'], 'Laura Gómez Gómez'],
      [['NIT', 'Nombre comercial', 'Razón social'], ['900123456', 'Tienda Sol', 'Acme SAS'], 'Acme SAS'],
      [['NIT', 'Nombre comercial'], ['900123456', 'Acme'], 'Acme'],
      [['Factura', 'Pagado a', 'Cliente'], ['FV-1', 'Ana Ruiz', 'Laura Gómez'], 'Laura Gómez'],
      ...['Nombre tercero externo', 'Nombre Fiscal', 'Facturar a', 'Cliente final', 'Bill to', 'Recibido de', 'Pagado a', 'Sr.', 'Sres.',
        'Adquiriente', 'Adquirente', 'Receptor', 'Nombre comercial cliente', 'Nombre cliente 1'].map(
        (header): [string[], string[], string | null] => [['Factura', header], ['FV-1', 'Laura Gómez'], 'Laura Gómez'],
      ),
      // In doubt, nobody.
      [['Nombre comercial', 'SKU'], ['Laura', 'A'], null],
      [['Nombre', 'Precio'], ['Laura Gómez', '100'], null],
      [['NIT proveedor', 'Nombre', 'SKU'], ['900123456', 'Camisa', 'A'], null],
      [['Factura', 'Vendedor'], ['FV-1', 'Laura Gómez'], null],
      [['Factura', 'Ciudad cliente', 'Dirección cliente', 'Correo cliente', 'Cliente desde'], ['FV-1', 'Santa Marta', 'Calle Laura', 'laura@x.co', 'enero'], null],
      [['Factura', 'Cliente'], ['FV-1', '52123456'], null],
      [['Factura', 'Cliente'], ['FV-1', ''], null],
    ])('%j · %j: su tercero es %j, el mismo que se busca y que se muestra', (headers, row, name) => {
      expect(new ImportArchiveParty(headers).nameOf(row)).toBe(name);
      const read = indexer(headers, [row]).read(row);
      expect(read.name_hmacs).toEqual(name === null ? null : importNameHmacs(owner.secret, 4, importNameWords(name)));
      expect(JSON.stringify(read)).not.toMatch(/laura|g[oó]mez|acme/i);
    });

    it.each<[string[], string[], string | null]>([
      [['Factura', 'Estado'], ['FV-1', 'Pagada'], 'Pagada'],
      [['Factura', 'Estado de la factura'], ['FV-1', 'Devuelta'], 'Devuelta'],
      [['DocNum', 'DocStatus'], ['1', 'C'], 'C'],
      [['Invoice', 'Status'], ['1', 'Paid'], 'Paid'],
      [['Factura', 'Estado civil', 'Estado cliente'], ['FV-1', 'Soltera', 'Activo'], null],
      [['Factura', 'Estado'], ['FV-1', ' '], null],
    ])('%j · %j: el estado del sistema anterior es %j', (headers, row, state) => {
      expect(new ImportArchiveParty(headers).stateOf(row)).toBe(state);
    });
  });

  it('«Id Cliente» deja el HMAC de su documento, y si también hay NIT se busca por el NIT', () => {
    for (const header of ['Id Cliente', 'ID del cliente', 'Cliente ID', 'Id proveedor']) {
      expect(indexer([header, 'Total'], [['52.123.456', '100']]).read(['52.123.456', '100']).document_hmac).toBe(hmac('52123456'));
    }
    const row = ['100234', '900123456-7'];
    expect(indexer(['Id Cliente', 'NIT'], [row]).read(row).document_hmac).toBe(hmac('900123456'));
  });

  it('un documento ya indexado se sigue encontrando: su HMAC no cambia', () => {
    // QUI-1471: one list of words, for the search and for «Borrar datos de una persona».
    expect(new Set(['Cédula 52123456', 'CEDULA: 52.123.456', 'Cédula de ciudadanía No. 52123456', 'C.C. No 52123456', 'Documento de identidad 52123456', 'Nº 52123456', 'N.I.T. 52123456'].map(canonicalImportDocument))).toEqual(new Set(['52123456']));
    expect(['Cédula de extranjería E123456', 'NOVA123'].map(canonicalImportDocument)).toEqual(['E123456', 'NOVA123']);
    expect(['PPT 5212345', 'PEP 912345678901234', 'CC 52123456', 'AB123456'].map(canonicalImportDocument)).toEqual(['PPT5212345', 'PEP912345678901234', '52123456', 'AB123456']);
  });

  it('las columnas de SAP Business One dan fecha, número, total y tercero', () => {
    const row = ['31/01/2024', '1045', '900123456-7', '1190'];
    expect(indexer(['DocDate', 'DocNum', 'LicTradNum', 'DocTotal'], [row]).read(row)).toEqual({
      entry_date: '2024-01-31', document_number: '1045', document_prefix: null, document_hmac: hmac('900123456'), name_hmacs: null, total: '1190.0000',
    });
  });

  it('«Documento» solo es el de la persona; con forma de comprobante es el de la factura', () => {
    const alone = indexer(['Documento', 'Nombre'], [['10203040', 'Ana']]).read(['10203040', 'Ana']);
    expect(alone).toMatchObject({ document_number: null, document_hmac: importDocumentHmac(owner.secret, 4, '10203040') });
    const both = indexer(['Documento', 'NIT'], [['FV-1', '900123456']]).read(['FV-1', '900123456']);
    expect(both).toMatchObject({ document_number: 'FV-1', document_hmac: importDocumentHmac(owner.secret, 4, '900123456') });
  });

  describe('encabezados comunes en las hojas de ventas, compras, pagos y cotizaciones (QUI-1471)', () => {
    const numberIn = (headers: string[], row: string[], kind?: string) => new ImportArchiveIndexer(headers, [row], false, owner, kind).read(row).document_number;

    it.each(['Número', 'No.', 'Nro', 'N°', '#', 'Número de venta', 'No. venta', 'Venta No.', 'Id venta', 'Venta'])('«%s» es el número de la venta', (header) => {
      const [headers, row] = [['Fecha', header, 'NIT', 'Cliente', 'Total'], ['2025-11-01', 'FV-120', '900123456', 'Acme', '100']];
      for (const kind of ['historical_sales', 'purchases_history', 'payments_history', 'quotes']) expect(numberIn(headers, row, kind)).toBe('FV-120');
      // In a list of customers it may be anything.
      for (const kind of ['customers', 'other', undefined]) expect(numberIn(headers, row, kind)).toBeNull();
      expect(numberIn(headers, ['2025-11-01', '100234', '900123456', 'Acme', '100'], 'historical_sales')).toBe('100234');
    });

    it('«Factura» va antes que «No.», y «Venta» sin otra columna con el valor es lo que valió', () => {
      expect(numberIn(['No.', 'Factura', 'Total'], ['1', 'FV-120', '100'], 'historical_sales')).toBe('FV-120');
      expect(numberIn(['Fecha', 'Cliente', 'Venta'], ['2025-11-01', 'Acme', '50000'], 'historical_sales')).toBeNull();
    });

    it.each<[string[], string[]]>([
      [['Tipo de documento', 'Número', 'Cliente', 'Total'], ['CC', '52123456', 'Ana', '100']],
      [['Cliente', 'Número', 'Total'], ['Ana', '52.123.456', '100']],
      [['Cliente', 'No.', 'Total'], ['Ana', 'AB123456', '100']],
      [['Número', 'NIT empresa', 'Total'], ['52123456', '900123456', '100']],
      [['Número', 'Cédula', 'Total'], ['52123456', '52.123.456', '100']],
      [['Número de venta', 'Total'], ['CC 52123456', '100']],
      [['Número de venta', 'Cliente', 'Total'], ['Laura Gómez 12', 'Laura Gómez', '100']],
      [['Prefijo', 'Número', 'Total'], ['CC', '52123456', '100']],
      [['Prefijo', 'Número', 'Cédula', 'Total'], ['FV', '52123456', '52123456', '100']],
    ])('%j · %j: el documento de una persona no queda en claro', (headers, row) => {
      expect(numberIn(headers, row, 'historical_sales')).toBeNull();
    });

    /** M1 (r14): sin NIT, desde cinco cifras puede ser la cédula de alguien y no queda en claro; se encuentra por su huella. */
    it.each([
      ['historical_sales', '52123456'],
      ['purchases_history', '900123456'],
    ])('con «NIT proveedor» y «NIT cliente», %s guarda el suyo sin importar el orden', (kind, document) => {
      const columns = [['NIT proveedor', '900123456'], ['NIT cliente', '52123456'], ['Factura', 'FV-1'], ['Total', '100']];
      for (const turn of [columns, [...columns].reverse()]) {
        const row = turn.map(([, value]) => value);
        expect(new ImportArchiveIndexer(turn.map(([title]) => title), [row], false, owner, kind).read(row).document_hmac).toBe(hmac(document));
      }
    });

    it.each(['10234', '100234', '1002345', '52123456', '1012345678', 'AB123456'])('«Número» %s sin NIT: se busca por el número y no queda en claro', (number) => {
      for (const kind of ['historical_sales', 'purchases_history', 'payments_history', 'quotes']) {
        for (const headers of [['Fecha', 'Número', 'Cliente', 'Total'], ['Número', 'Fecha', 'Total', 'Cliente']]) {
          const row = headers.map((h) => ({ Fecha: '2025-11-01', Número: number, Cliente: 'Laura Gómez', Total: '100' })[h]!);
          const read = new ImportArchiveIndexer(headers, [row], false, owner, kind).read(row);
          expect(read).toMatchObject({ document_number: null, document_prefix: null, document_hmac: importNumberHmac(owner.secret, 4, number) });
          expect(JSON.stringify(read)).not.toContain(number);
        }
      }
    });

    it('hasta cuatro cifras, con NIT o con prefijo el número sigue en claro y sin huella', () => {
      const read = (headers: string[], row: string[]) => new ImportArchiveIndexer(headers, [row], false, owner, 'historical_sales').read(row);
      expect(read(['Fecha', 'Número', 'Cliente', 'Total'], ['2025-11-01', '1234', 'Ana', '100'])).toMatchObject({ document_number: '1234', document_hmac: null });
      expect(read(['Número', 'Cliente', 'Total'], ['FV-10234', 'Ana', '100'])).toMatchObject({ document_number: 'FV-10234', document_hmac: null });
      expect(read(['Número', 'NIT', 'Total'], ['10234', '900123456', '100'])).toMatchObject({ document_number: '10234', document_hmac: hmac('900123456') });
    });

    it('la huella de un número no es la de un documento con las mismas cifras, ni la de otra tienda', () => {
      const of = (value: string, store = 4) => importNumberHmac(owner.secret, store, value);
      expect(of('52123456')).toMatch(/^n[0-9a-f]{63}$/);
      expect(of('52123456')).not.toBe(hmac('52123456'));
      expect(of('10234', 5)).not.toBe(of('10234'));
      for (const same of ['10.234', '10,234', '010234', '#10234', 'No. 10234', '10234.0', ' 10234 ']) expect([same, of(same)]).toEqual([same, of('10234')]);
      for (const same of ['fv10234', 'FV 10234', 'FV-010234']) expect([same, of(same)]).toEqual([same, of('FV-10234')]);
      for (const other of ['102345', '1023', 'FV-10234', '10-234']) expect([other, of(other)]).not.toEqual([other, of('10234')]);
      expect(of('sin número')).toBeNull();
    });

    it('el prefijo en su propia columna se guarda aparte del número', () => {
      const read = (headers: string[], row: string[]) => new ImportArchiveIndexer(headers, [row], false, owner, 'historical_sales').read(row);
      for (const header of ['Número', 'Consecutivo', 'Número de venta']) {
        expect(read(['Prefijo', header, 'Total'], ['FV', '120', '100'])).toMatchObject({ document_number: '120', document_prefix: 'FV' });
      }
      expect(read(['Prefijo', 'Número', 'Total'], ['', '120', '100'])).toMatchObject({ document_number: '120', document_prefix: null });
      expect(read(['Prefijo', 'Número', 'Total'], ['FV', 'FV-120', '100'])).toMatchObject({ document_number: 'FV-120', document_prefix: null });
      // Without a number that may be shown, its prefix says nothing either.
      expect(read(['Prefijo', 'Número', 'Total'], ['CC', '52123456', '100'])).toMatchObject({ document_number: null, document_prefix: null });
    });
  });

  /**
   * Como dueño que trae sus ventas anteriores, quiero encontrarlas por su número
   * aunque mi archivo lo llame «Documento», «Id» o «Name», sin que la cédula de
   * nadie quede escrita en la base de datos (r20).
   */
  describe('el número de la operación bajo «Documento» y otros títulos (QUI-1471, r20)', () => {
    const KINDS = ['historical_sales', 'purchases_history', 'payments_history', 'quotes', 'credit_notes'];
    const WRITTEN = ['Documento', 'Doc', 'Nro Doc', 'Num doc', 'Nro. documento', 'No. documento', 'N° documento', 'Número documento', 'Número de documento'];
    const index = (headers: string[], rows: string[][], kind = 'historical_sales', rendered = false) => {
      const indexer = new ImportArchiveIndexer(headers, rows, rendered, owner, kind);
      return rows.map((row) => indexer.read(row));
    };
    type Read = ReturnType<ImportArchiveIndexer['read']>;
    /** What a search by number looks at. */
    const isFoundBy = (read: Read, number: string): boolean => {
      const hidden = importNumberHmac(owner.secret, 4, number)!;
      return read.document_number === number || read.document_hmac === hidden || (read.name_hmacs ?? []).includes(importNumberToken(hidden)) || (MAY_BE_A_DOCUMENT.test(number) && read.document_hmac === hmac(number));
    };
    /** The same table as a CSV and as an Excel, read from its file. */
    const fromFiles = async (lines: string[][]): Promise<[string, string[][], boolean][]> => {
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(lines.map((row) => row.map((value) => (/^\d+$/.test(value) ? Number(value) : value)))), 'Ventas');
      const excel = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      const cells = async (...args: Parameters<typeof readAll>) => rowsOf(await readAll(...args), 's1').map((r) => r.c);
      return [
        ['CSV', await cells('ventas.csv', Buffer.from(lines.map((row) => row.join(';')).join('\n')), 'text/csv'), false],
        ['Excel', await cells('ventas.xlsx', excel), true],
      ];
    };

    it('(a) «Fecha, Documento, Cliente, Total» con 120, en CSV y en Excel', async () => {
      const lines = [['Fecha', 'Documento', 'Cliente', 'Total'], ...['120', '7', '1045', '10452', '52123456'].map((number) => ['2025-11-01', number, 'Laura Gómez', '50000'])];
      for (const [file, [headers, ...rows], rendered] of await fromFiles(lines)) {
        for (const kind of KINDS) {
          const found = index(headers, rows, kind, rendered);
          rows.forEach((row, i) => expect([file, kind, row[1], isFoundBy(found[i], row[1])]).toEqual([file, kind, row[1], true]));
          expect(found.map((read) => read.document_number)).toEqual(['120', '7', '1045', null, null]);
          // Long enough to be a cédula: still found as the document of that person.
          expect(found[4].document_hmac).toBe(hmac('52123456'));
          expect(JSON.stringify(found)).not.toContain('52123456');
        }
      }
    });

    it('(b) «Documento» con «NIT», en CSV y en Excel, con cualquier largo', async () => {
      const numbers = ['7', '120', '1045', '10452', '104523', '52123456', '1012345678', 'FV-120', 'AB123456'];
      for (const title of ['Documento', 'Doc']) {
        for (const [file, [headers, ...rows], rendered] of await fromFiles([['Fecha', title, 'NIT', 'Cliente', 'Total'], ...numbers.map((number) => ['2025-11-01', number, '900123456', 'Ferretería Sol', '50000'])])) {
          for (const kind of KINDS) {
            const found = index(headers, rows, kind, rendered);
            rows.forEach((row, i) => expect([file, kind, row[1], isFoundBy(found[i], row[1])]).toEqual([file, kind, row[1], true]));
            expect(found.every((read) => read.document_hmac === hmac('900123456'))).toBe(true);
            // Nobody knows if it is the one of a person: never in clear.
            for (const number of ['52123456', '1012345678', 'AB123456']) expect(JSON.stringify(found)).not.toContain(number);
            // The words of the name are the same ones, whatever comes with them.
            for (const read of found) expect(read.name_hmacs).toEqual(expect.arrayContaining(importNameHmacs(owner.secret, 4, ['ferreteria', 'sol'])));
          }
        }
      }
    });

    it.each(WRITTEN)('«%s» corto se encuentra, con NIT y sin él', (title) => {
      for (const number of ['7', '120', '1045']) {
        expect(isFoundBy(index(['Fecha', title, 'Cliente', 'Total'], [['2025-11-01', number, 'Ana', '100']])[0], number)).toBe(true);
        expect(isFoundBy(index(['Fecha', title, 'NIT', 'Total'], [['2025-11-01', number, '900123456', '100']])[0], number)).toBe(true);
      }
    });

    it('«Documento» junto a la factura también se encuentra; con «Tipo documento» CC sigue siendo de la persona', () => {
      const [both] = index(['Factura', 'Documento', 'NIT', 'Total'], [['FV-1', '10452', '900123456', '100']]);
      expect(both).toMatchObject({ document_number: 'FV-1', document_hmac: hmac('900123456') });
      expect(isFoundBy(both, '10452')).toBe(true);
      const [person] = index(['Tipo documento', 'Documento', 'Cliente', 'Total'], [['CC', '52123456', 'Ana', '100']]);
      expect(person).toMatchObject({ document_number: null, document_hmac: hmac('52123456') });
    });

    it.each(['Id', 'ID', 'Código', 'Referencia', 'Transacción', 'Order', 'Order Number', 'Order ID', 'Receipt number', 'Receipt No.', 'Name'])('«%s» es el número cuando nada más lo es', (title) => {
      for (const number of ['120', '#1001', 'R-45', '1002345']) {
        expect([number, isFoundBy(index(['Fecha', title, 'Cliente', 'Total'], [['2025-11-01', number, 'Ana', '100']])[0], number)]).toEqual([number, true]);
      }
      expect(index(['Factura', title, 'Total'], [['FV-1', '9', '100']])[0].document_number).toBe('FV-1');
      // In a list of customers it is not a sale.
      expect(index([title, 'Cliente'], [['120', 'Ana']], 'customers')[0].document_number).toBeNull();
    });

    it('el código de un producto, un nombre y la cédula de quien compra no son el número', () => {
      expect(index(['Fecha', 'Código', 'Producto', 'Cantidad', 'Total'], [['2025-11-01', '120', 'Silla', '1', '100']])[0].document_number).toBeNull();
      expect(index(['Date', 'Name', 'Total'], [['2025-11-01', 'Laura Gómez', '100']])[0].document_number).toBeNull();
      const [row] = index(['Id', 'Fecha', 'Documento', 'Cliente', 'Total'], [['12', '2025-11-01', '52123456', 'Ana', '100']]);
      expect(row).toMatchObject({ document_number: '12', document_hmac: hmac('52123456') });
    });

    it('un pedido de Shopify: número, fecha, nombre y total', () => {
      const headers = ['Name', 'Email', 'Financial Status', 'Paid at', 'Subtotal', 'Total', 'Created at', 'Lineitem quantity', 'Lineitem name', 'Billing Name', 'Shipping Name', 'Payment Reference', 'Id', 'Receipt Number'];
      const row = ['#1001', 'a@b.co', 'paid', '2025-03-02 10:00:00 -0500', '90', '100', '2025-03-01 09:30:00 -0500', '1', 'Silla', 'Laura Gómez', 'Pedro Ruiz', 'c12.1', '5523456789012', ''];
      expect(index(headers, [row])[0]).toMatchObject({
        document_number: '#1001', entry_date: '2025-03-01', total: '100.0000', name_hmacs: importNameHmacs(owner.secret, 4, ['laura', 'gomez']),
      });
    });
  });

  it('QUI-1471 · «Comprobante» FV-1 y «Consecutivo» 1, 2, 3…: cada factura queda con su número', () => {
    const headers = ['Comprobante', 'Consecutivo', 'Cliente', 'Total'];
    const rows = Array.from({ length: 200 }, (_, i) => ['FV-1', String(i + 1), 'Ana Ruiz', '100']);
    const index = new ImportArchiveIndexer(headers, rows, false, owner, 'historical_sales');
    for (const at of [0, 1, 199]) expect(index.read(rows[at])).toMatchObject({ document_number: String(at + 1), document_prefix: 'FV-1' });
    const pair = (pairs: [string, string][]) => voucherSeries(headers, pairs.map(([a, b]) => [a, b, '', '']));
    // Whole vouchers next to their own number, or to the count of the rows.
    expect(pair([['FV-1', '1'], ['FV-2', '2'], ['FV-3', '3']])).toBeNull();
    expect(pair([['FV-1', '1'], ['FV-1', '2'], ['FV-2', '3'], ['FV-3', '4']])).toBeNull();
    expect(pair([['FV-1', '1'], ['FV-1', '2'], ['FV-2', '1'], ['FV-2', '2']])).toEqual({ series: 0, number: 1 });
  });

  it('QUI-1471 · el documento escrito junto al nombre dentro de «Cliente» también se encuentra', () => {
    const headers = ['Factura', 'Cliente', 'Total'];
    const found = (cliente: string) => indexer(headers, [['FV-120', cliente, '100']]).read(['FV-120', cliente, '100']).document_hmac;
    for (const cliente of ['52123456 - Laura Gómez', '52.123.456 Laura Gómez', 'CC 52123456 - Laura Gómez', 'Laura Gómez - 52123456', 'Laura Gómez (52123456)']) {
      expect([cliente, found(cliente)]).toEqual([cliente, hmac('52123456')]);
    }
    expect(found('900.123.456-7 Ferretería El Clavo')).toBe(hmac('900123456'));
    for (const cliente of ['Laura Gómez', '12 - Laura Gómez', 'Tienda 24']) expect([cliente, found(cliente)]).toEqual([cliente, null]);
  });

  it('QUI-1471 · una hoja guardada como pagos que se llama «Nómina» pide el permiso de Nómina', () => {
    const table = { target_key: 'payments_history', deferred_kind: null, unsupported_kind: 'payments_history', column_map: [{ header: 'Cédula' }, { header: 'Valor pagado' }] };
    expect(importArchivePayrollPermissions([{ ...table, name: 'Nómina marzo' }])).toEqual(['store:payroll:runs:read']);
    expect(importArchivePayrollPermissions([{ ...table, name: 'Pagos marzo' }])).toEqual([]);
  });

  it('si el número de la factura es el mismo documento de la persona, no queda en claro', () => {
    const row = ['900123456', '900.123.456-7'];
    expect(indexer(['Factura', 'NIT'], [row]).read(row).document_number).toBeNull();
  });

  it('el mismo documento escrito de varias formas da el mismo HMAC; en otra tienda, otro', () => {
    const forms = ['900.123.456-7', '900123456-7', 'NIT 900 123 456', '0900123456', '900123456.0'];
    expect(new Set(forms.map((f) => canonicalImportDocument(f)))).toEqual(new Set(['900123456']));
    expect(new Set(forms.map((f) => importDocumentHmac('s', 4, f))).size).toBe(1);
    expect(importDocumentHmac('s', 5, forms[0])).not.toBe(importDocumentHmac('s', 4, forms[0]));
    expect(importDocumentHmac('s', 4, 'sin documento')).toBeNull();
  });

  it('un documento en el nombre de la hoja o de la columna se tapa; una fecha no', () => {
    expect(maskArchiveLabel('Ventas 900.123.456-7')).toBe('Ventas ••••');
    expect(maskArchiveLabel('Ventas 2024-01-31')).toBe('Ventas 2024-01-31');
    expect(maskArchiveLabel('Ventas 2023-2024')).toBe('Ventas 2023-2024');
    expect(maskArchiveLabel('Ventas 31/01/2024')).toBe('Ventas 31/01/2024');
    expect(maskArchiveLabel('Ventas 202401')).toBe('Ventas 202401');
    expect(maskArchiveLabel('Ventas_2024_01_31')).toBe('Ventas_2024_01_31');
    expect(maskArchiveLabel('Mes_202401')).toBe('Mes_202401');
    expect(maskArchiveLabel('Ventas 52_123_456')).toBe('Ventas ••••');
    expect(maskArchiveLabel('Ventas_52123456')).toBe('Ventas_••••');
    for (const document of ['PPT 5212345', 'PEP_912345678901234', 'PA AB_123456', '52\u0000123456']) {
      expect(maskArchiveLabel(document)).not.toMatch(/\d{3}/);
    }
    // The marks a spreadsheet writes by itself (u6-36).
    for (const document of ['CC–52–123–456', 'CC—52—123—456', '52·123·456', "52'123'456", '52’123’456', 'CC–52123456']) {
      expect(maskArchiveLabel(`Ventas ${document}`)).not.toMatch(/\d{2}/);
    }
    for (const date of ['2023–2024', '2024–01–31', '31–01–2024', '2024–01']) expect(maskArchiveLabel(`Ventas ${date}`)).toBe(`Ventas ${date}`);
    // Postgres refuses both in a `jsonb`.
    expect(maskArchiveLabel('Pre\u0000cio \ud83d')).toBe('Precio ');
    // A cédula may read like a day.
    for (const document of ['12051998', '20240131', '12.051.998', 'AB12345', 'AB 123456']) {
      expect(maskArchiveLabel(`Ventas ${document}`)).toBe('Ventas ••••');
    }
  });

  it('un archivo sin encabezado, cuya primera fila tomó su lugar, no deja su nombre en claro en las columnas (u6-37)', () => {
    expect(maskArchiveColumns(['FV-1', '52123456', 'Laura Gómez', 'Santa Marta'])).toEqual(['Columna 1', 'Columna 2', 'Columna 3', 'Columna 4']);
    expect(maskArchiveColumns(['900.123.456-7', 'Laura Gómez']).join()).not.toMatch(/laura|\d{3}/i);
    for (const headers of [['Factura', 'Cliente', 'U_Zona'], ['Producto', '31/01/2024', '2024-02'], ['Campo 1', 'Lote 2024']]) expect(maskArchiveColumns(headers)).toEqual(headers);
    // A real header with a NIT in one of its names.
    expect(maskArchiveColumns(['Zona', 'Saldo 900123456'])).toEqual(['Zona', 'Saldo ••••']);
  });

  it.each<[string[], string[][]]>([
    [['FV-1', 'Laura Gómez', '100'], []],
    [['FV-1', 'Señora Laura Gómez', '100'], []],
    [['31/01/2024', 'Laura Gómez', 'Contado'], []],
    [['Laura Gómez', '$ 1.250.000'], []],
    // Nothing but words, and one of them is again in the rows.
    [['Laura Gómez', 'Norte'], [['Ana Ruiz', 'Sur'], ['Luis Paz', 'Norte']]],
    // A known word is also what a row has in its column of kinds.
    ...['Factura', 'CC', 'NIT', 'Nota crédito', 'Cuenta por cobrar', 'Factura de venta', 'Abono saldo', 'Pago total', 'Recibo de caja', 'Cliente ocasional'].flatMap(
      (kind): [string[], string[][]][] => [
        [['FV-1', 'Laura Gómez', kind, '100'], []],
        [['FV-1', 'Laura Gómez', kind, '100'], [['FV-2', 'Ana Ruiz', kind, '200']]],
        [['Laura Gómez', kind], [['Ana Ruiz', kind]]],
        [['31/01/2024', 'Laura Gómez', kind], [['31/01/2024', 'Ana Ruiz', 'Otro']]],
      ],
    ),
    [['2024-01-02', 'FV-1', 'Laura Gómez', 'Producto', '100'], []],
    [['Laura Gómez', 'CC', 'Cali', 'Contado'], [['Ana Ruiz', 'CC', 'Cali', 'Crédito']]],
    [['31/01/2024', 'Laura Gómez', 'Recibo de caja', '100'], []],
    [['31/01/2024', 'Laura Gómez', 'Recibo de caja'], []],
    [['Factura', 'FV-1', 'Laura Gómez', '100'], [['Factura', 'FV-2', 'Ana Ruiz', '200']]],
    [['2024-01-31', 'Laura Gómez', 'Saldo inicial', '100'], []],
    [['Laura Gómez', 'Cliente frecuente', '100'], []],
    [['2024-01', 'Laura Gómez', 'Recibo'], [['2024-02', 'Ana Ruiz', 'Factura']]],
    // A code numbered like the ones below it, with or without a known word in the row.
    [['C001', 'Laura Gómez', 'Cali'], [['C002', 'Ana Ruiz', 'Bogotá']]],
    [['CL-1', 'Laura Gómez', 'Cali'], [['CL-2', 'Ana Ruiz', 'Bogotá']]],
    [['P-0001', 'Laura Gómez', 'Barrio Norte'], [['P-0002', 'Ana Ruiz', 'Barrio Sur']]],
    [['12A', 'laura gómez', 'cali'], [['13B', 'ana ruiz', 'bogotá']]],
    [['CL-1', 'laura gómez', 'cali'], [['PR-2', 'ana ruiz', 'bogotá']]],
    [['Socio 12', 'laura gómez'], [['Socio 13', 'ana ruiz']]],
    [['C001', 'Cliente Laura Gómez'], [['C002', 'Cliente Ana Ruiz']]],
    [['C001', 'Laura Gómez', 'CC'], [['C002', 'Ana Ruiz', 'NIT']]],
    [['C001', 'Laura Gómez', 'Cali'], []],
    // How to reach somebody, also with nothing below or a known word next to it.
    [['Laura Gómez', 'Calle 10 # 5-20', 'Bogotá'], [['Ana Ruiz', 'Carrera 7 # 12-30', 'Cali']]],
    [['Laura Gómez', 'laura@x.co', 'Cra 5 # 12-30', 'Cali'], [['Ana Ruiz', 'ana@x.co', 'Cl 8 # 1-2', 'Pasto']]],
    [['laura gómez', 'laura@x.co'], []],
    [['Cliente Laura Gómez', 'laura@x.co'], []],
    ...['Calle 10 # 5-20', 'CL 10 5 20', 'Cra. 5 No. 12-30', 'KR 7A # 12-30', 'Av. 3N 25-10', 'Carrera 15 Bis Sur # 4-10', 'Dg 40 N° 8-15', 'Mz 4 casa 5', 'Transversal 9 # 3 – 21', 'Calle 5'].map(
      (address): [string[], string[][]] => [['laura gómez', 'medellín', address], [['ana ruiz', 'cali', 'sin dato']]],
    ),
    // Only words, written as names over names, with none of a header.
    [['Laura Gómez', 'Cali'], [['Ana Ruiz', 'Bogotá'], ['Luis de la Paz', 'Pasto']]],
    [['LAURA GÓMEZ', 'CALI'], [['ANA RUIZ', 'BOGOTÁ']]],
    [['Laura Gómez', 'Zona Norte'], [['Ana Ruiz', 'Zona Sur']]],
    // Not every row below is written as a name, nor every word of the row is unknown.
    [['Laura Gómez', 'Cali'], [['Pedro Pérez', 'Bogotá'], ['Juan', 'Pasto']]],
    [['Laura Gómez', 'Cali'], [['Pedro Pérez', 'Bogotá'], ['CONSUMIDOR final', 'Pasto']]],
    [['Laura Gómez', '(601) 2345678'], [['Juan', '(601) 2345679'], ['Ana Ruiz', '(604) 2345670']]],
    [['Laura Gómez', '(601) 2345678'], []],
    [['Factura', 'Laura Gómez', 'Efectivo'], [['Recibo', 'Ana Ruiz', 'Tarjeta']]],
    [['Laura Gómez', 'Contado'], [['Tienda La 14', 'Crédito']]],
    [['laura gómez', 'bogotá'], [['ana ruiz', 'cali']]],
  ])('la primera fila %j son datos: ningún pedazo queda en las columnas (u6-12)', (first, below) => {
    expect(maskArchiveColumns(first, below)).toEqual(first.map((_, at) => `Columna ${at + 1}`));
  });

  it('un encabezado real conserva sus nombres, también con meses, años o números en ellos (u6-12)', () => {
    for (const headers of [
      ['Factura', 'Cliente', 'Total'],
      ['Producto', '2024-01', '2024-02'],
      ['Zona', '2023', '2024'],
      ['Rubro', 'Detalle interno', 'Columna 3'],
      ['Factura', 'Nota rara', '31/01/2024'],
      // Every one is known, also when the report writes its header again.
      ['Factura', 'Cliente', 'Forma de pago', '30', '60', '90'],
      ['Rubro', 'Q1', 'Q2'],
      ['Zona', 'Precio 1', 'Dirección 1'],
    ]) {
      expect(maskArchiveColumns(headers, [['a', 'b', 'c']])).toEqual(headers);
    }
    expect(maskArchiveColumns(['Factura', 'Cliente', 'Total'], [['FV-1', 'Ana', '100'], ['Factura', 'Cliente', 'Total']])).toEqual(['Factura', 'Cliente', 'Total']);
  });

  it.each<[string[], string[][]]>([
    [['Código', 'Nombre', 'Ciudad'], [['C001', 'Laura Gómez', 'Cali'], ['C002', 'Ana Ruiz', 'Pasto']]],
    [['Producto', 'Precio 1', 'Precio 2'], [['Camisa', '1000', '2000']]],
    [['Nombre', 'Dirección 1', 'Dirección 2'], [['Laura Gómez', 'Calle 10 # 5-20', 'Cra 7 # 1-2']]],
    [['Rubro', 'Campo 1', 'Campo 2'], [['Aseo', 'C001', 'C002']]],
    [['Producto', 'REF1', 'REF2'], [['Camisa', 'B22', 'C33']]],
    [['Zona', 'Q1', 'Q2'], [['Norte', '100', '200']]],
    [['Cliente', 'Correo', 'Calle 1'], [['Laura Gómez', 'laura@x.co', 'Norte']]],
    [['Asesor Comercial', 'Punto Venta'], [['Laura Gómez', 'Sala Norte']]],
    [['Nombre Comercial', 'Grupo Principal'], [['Laura Gómez', 'Aseo Hogar']]],
    [['Barrio', 'Dueño Actual'], [['Granada', 'Laura Gómez']]],
    [['Rubro', 'Encargado'], [['Aseo Hogar', 'Laura Gómez']]],
    [['DUEÑO ACTUAL', 'RUBRO'], [['Laura Gómez', 'Aseo'], ['Ana Ruiz', 'Hogar']]],
    [['Factura', 'Dueño Actual'], [['FV-1', 'Laura Gómez'], ['FV-2', 'Ana Ruiz']]],
    [['Turno', 'Efectivo', 'Tarjeta'], [['Mañana', '100', '200']]],
    [['Factura', 'Cliente', 'Contado', 'Crédito'], [['FV-1', 'Laura Gómez', 'X', '']]],
    [['Cliente', 'Teléfono (601)'], [['Laura Gómez', '(601) 2345678']]],
  ])('el encabezado real %j se conserva encima de datos (u6-12)', (headers, below) => {
    expect(maskArchiveColumns(headers, below)).toEqual(headers);
  });

  it('tapar un encabezado no hace perder los permisos de nómina (u6-12)', () => {
    const asks = (headers: string[]) =>
      importArchivePayrollPermissions([{ target_key: null, deferred_kind: null, unsupported_kind: null, column_map: headers.map((header) => ({ header })) }]).sort();
    for (const headers of [
      ['Salario', 'NIT 900123456'],
      ['Salario', '900123456'],
      ['52123456', 'Devengado', 'Deducciones', 'Neto a pagar'],
      ['Empleado', '52123456', 'Anticipo de nómina'],
      // Data, with what they were paid for: only the words that ask for it stay.
      ['FV-1', 'Laura Gómez', 'Anticipo de nómina', '100'],
      ['FV-1', 'Salario Laura Gómez', '100'],
      ['31/01/2024', 'Laura Gómez', 'Préstamo empleado', '100'],
    ]) {
      expect(asks(headers).length).toBeGreaterThan(0);
      const masked = maskArchiveColumns(headers);
      expect([headers, asks(masked.map(String))]).toEqual([headers, asks(headers)]);
      expect(masked.join()).not.toMatch(/\d{5}|laura|g[oó]mez/i);
    }
    expect(maskArchiveColumns(['FV-1', 'Laura Gómez', 'Pago nómina', '100']).join()).not.toMatch(/laura|g[oó]mez/i);
  });

  it.each<[string[], string[], string | null]>([
    ...[
      'Cuenta por pagar 12',
      'Cuentas por cobrar 12',
      'Traslado entre bodegas 12',
      'Tiquete de máquina registradora 12',
      'Factura por computador 12',
      'Compra mercancía nacional 12',
      'Amortización diferidos 12',
      'Mesa Terraza 5',
    ].map((value): [string[], string[], string] => [['Comprobante', 'Total'], [value, '100'], value]),
    [['Sucursal', 'Factura'], ['Cali Norte', 'CALI-NORTE-1000'], 'CALI-NORTE-1000'],
    [['Empresa', 'Factura'], ['Comercial Andina SAS', 'COMERCIAL-ANDINA-12'], 'COMERCIAL-ANDINA-12'],
    // The same words with nobody saying that they are a place.
    [['Factura', 'Total'], ['CALI-NORTE-1000', '100'], null],
    // In doubt, masked: who writes the document may be a person.
    [['Empresa', 'Factura'], ['Laura Gómez', 'FV-120 Laura Gómez'], null],
    [['Sucursal', 'Cliente', 'Factura'], ['Laura Gómez', 'Laura Gómez', 'FV-120 Laura Gómez'], null],
    [['Responsable sucursal', 'Factura'], ['Laura Gómez', 'FV-120 Laura Gómez'], null],
    ...['Laura 52123456', 'ANA-52123456', '52123456-ANA', 'Laura 52.123.456', 'Laura 1012345678', 'FV-120 Laura Gómez', 'Laura-Gómez-12', 'Laura Mesa 12',
      'Cuenta por pagar Laura 12', 'Cuentas por cobrar Carolina 12', 'Cuenta por cobrar a Laura 12', 'Mercancia Laura 12', 'Remesa Carolina 12', 'Traslado entre bodegas Ana 12', 'Laura Terraza 5', 'Mesa Laura Terraza 5',
      'Ana 5212345', 'Luz 5212345', 'Laura 521234', 'ANA-1234567', '5212345 Ana', 'Ana 521234', 'Luz-521234',
      // Names of two letters.
      'Cuenta por pagar Li 12', 'Cuenta por cobrar a Jo 12', 'Pagar a Li 12', 'Remesa Li 12', 'Li entre bodegas 12', 'Li-4 por cobrar', 'Li Wu-4 por cobrar',
      'Li 52123456', 'LI-52123456', '52123456 Jo', 'Li 5212345', 'Li 521234', 'Li 1012345678', 'Li 52.123.456'].map(
      (value): [string[], string[], null] => [['Factura', 'Total'], [value, '100'], null],
    ),
    [['Factura', 'Total'], ['SETP990000001', '100'], 'SETP990000001'],
    ...['PAGO 100234', 'Cuenta por pagar 12', 'Cuenta por pagar al 12', 'Cuenta por pagar de la sede 12', 'Remesa a la bodega 12', 'Cuenta por pagar FV-12', 'TIQ-123456', 'CCF-1234567', 'PEPA-123456', 'TIQ-0001234', 'FV-12345678', 'OC-52123456', 'BG-52123456', 'EA-00123456', 'FA01-10000234'].map((value): [string[], string[], string] => [['Factura', 'Total'], [value, '100'], value]),
  ])('%j = %j deja el número %j (u6-12)', (columns, cells, number) => {
    const indexer = new ImportArchiveIndexer(columns, [cells], false, { secret: 's', store_id: 4 });
    expect(indexer.read(cells).document_number).toBe(number);
  });

  it('sin IMPORT_ARCHIVE_SECRET solo hay secreto en desarrollo y pruebas', () => {
    expect(importArchiveSecret({ NODE_ENV: 'production' })).toBeNull();
    expect(importArchiveSecret({})).toBeNull();
    expect(importArchiveSecret({ NODE_ENV: 'test' })).toEqual(expect.any(String));
    expect(importArchiveSecret({ NODE_ENV: 'production', IMPORT_ARCHIVE_SECRET: ' x ' })).toBe('x');
  });
});
