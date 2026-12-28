import * as XLSX from 'xlsx';
import { detectImportFile } from '@common/ai-ingest/ingest-file.detector';
import { buildDocx, buildHandZip, buildWideXlsx, buildXlsx, collect } from '../extract/tabular/tabular.fixtures-spec';
import { TabularExtractorRegistry } from '../extract/tabular/tabular-extractors';
import {
  ImportArchiveIndexer,
  canonicalImportDocument,
  importArchiveSecret,
  importDocumentHmac,
  maskArchiveLabel,
} from './import-archive-index';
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
      document_hmac: importDocumentHmac(owner.secret, 4, '900123456'),
      total: '1190.5000',
    });
    expect(JSON.stringify(read)).not.toContain('900123456');
  });

  const hmac = (value: string) => importDocumentHmac(owner.secret, 4, value);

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
  ])('%j · %j: ningún documento de persona queda en claro', (headers, row, searchable) => {
    const read = indexer(headers, [row]).read(row);
    expect(read.document_number).toBeNull();
    expect(read.document_hmac).toBe(searchable === null ? null : hmac(searchable));
  });

  it.each<[string[], string[], string]>([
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
  ])('%j · %j: el número del comprobante sí se puede buscar', (headers, row, number) => {
    expect(indexer(headers, [row]).read(row).document_number).toBe(number);
  });

  it('«Id Cliente» deja el HMAC de su documento, y si también hay NIT se busca por el NIT', () => {
    for (const header of ['Id Cliente', 'ID del cliente', 'Cliente ID', 'Id proveedor']) {
      expect(indexer([header, 'Total'], [['52.123.456', '100']]).read(['52.123.456', '100']).document_hmac).toBe(hmac('52123456'));
    }
    const row = ['100234', '900123456-7'];
    expect(indexer(['Id Cliente', 'NIT'], [row]).read(row).document_hmac).toBe(hmac('900123456'));
  });

  it('un documento ya indexado se sigue encontrando: su HMAC no cambia', () => {
    expect(['PPT 5212345', 'PEP 912345678901234', 'CC 52123456', 'AB123456'].map(canonicalImportDocument)).toEqual(['PPT5212345', 'PEP912345678901234', '52123456', 'AB123456']);
  });

  it('las columnas de SAP Business One dan fecha, número, total y tercero', () => {
    const row = ['31/01/2024', '1045', '900123456-7', '1190'];
    expect(indexer(['DocDate', 'DocNum', 'LicTradNum', 'DocTotal'], [row]).read(row)).toEqual({
      entry_date: '2024-01-31', document_number: '1045', document_hmac: hmac('900123456'), total: '1190.0000',
    });
  });

  it('«Documento» solo es el de la persona; con forma de comprobante es el de la factura', () => {
    const alone = indexer(['Documento', 'Nombre'], [['10203040', 'Ana']]).read(['10203040', 'Ana']);
    expect(alone).toMatchObject({ document_number: null, document_hmac: importDocumentHmac(owner.secret, 4, '10203040') });
    const both = indexer(['Documento', 'NIT'], [['FV-1', '900123456']]).read(['FV-1', '900123456']);
    expect(both).toMatchObject({ document_number: 'FV-1', document_hmac: importDocumentHmac(owner.secret, 4, '900123456') });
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
    // Postgres refuses both in a `jsonb`.
    expect(maskArchiveLabel('Pre\u0000cio \ud83d')).toBe('Precio ');
    // A cédula may read like a day.
    for (const document of ['12051998', '20240131', '12.051.998', 'AB12345', 'AB 123456']) {
      expect(maskArchiveLabel(`Ventas ${document}`)).toBe('Ventas ••••');
    }
  });

  it('sin IMPORT_ARCHIVE_SECRET solo hay secreto en desarrollo y pruebas', () => {
    expect(importArchiveSecret({ NODE_ENV: 'production' })).toBeNull();
    expect(importArchiveSecret({})).toBeNull();
    expect(importArchiveSecret({ NODE_ENV: 'test' })).toEqual(expect.any(String));
    expect(importArchiveSecret({ NODE_ENV: 'production', IMPORT_ARCHIVE_SECRET: ' x ' })).toBe('x');
  });
});
