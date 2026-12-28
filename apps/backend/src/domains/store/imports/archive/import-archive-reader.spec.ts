import * as XLSX from 'xlsx';
import { detectImportFile } from '@common/ai-ingest/ingest-file.detector';
import { buildHandZip, buildWideXlsx, buildXlsx, collect } from '../extract/tabular/tabular.fixtures-spec';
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

  it('«Documento» solo es el de la persona; al lado de un NIT es el de la factura', () => {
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
  });

  it('sin IMPORT_ARCHIVE_SECRET solo hay secreto en desarrollo y pruebas', () => {
    expect(importArchiveSecret({ NODE_ENV: 'production' })).toBeNull();
    expect(importArchiveSecret({})).toBeNull();
    expect(importArchiveSecret({ NODE_ENV: 'test' })).toEqual(expect.any(String));
    expect(importArchiveSecret({ NODE_ENV: 'production', IMPORT_ARCHIVE_SECRET: ' x ' })).toBe('x');
  });
});
