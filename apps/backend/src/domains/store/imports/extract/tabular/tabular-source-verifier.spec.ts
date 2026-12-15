import * as AdmZip from 'adm-zip';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { computeBulkFileFingerprint } from '../../../bulk-uploads/bulk-file-fingerprint.util';
import { ImportParseSemaphore } from './parse-semaphore';
import {
  IMPORT_SPLIT_OFFER_LABEL,
  ImportRowLimitError,
  importRowLimitMessage,
  importRowLimit,
  importRowLimitOffers,
  importRunRowLimit,
} from './tabular-limits';
import { verifyImportSource } from './tabular-source-verifier';
import { buildHandZip, buildWideXlsx, buildXlsx, csvText } from './tabular.fixtures-spec';

const options = () => ({ semaphore: new ImportParseSemaphore(1) });
const csv = (rows: number, delimiter = ',') => Buffer.from(csvText(rows, delimiter), 'utf8');

describe('verifyImportSource (u1-04, §3.1 etapa 0, §12.1 punto 1)', () => {
  jest.setTimeout(180_000);

  describe('cheap count and row_limit in `uploaded`', () => {
    it('73.412 CSV rows → row_limit {rows: 73412, max: 50000, can_split: null}', async () => {
      const result = await verifyImportSource(
        { buffer: csv(73_412), file_name: 'productos.csv' },
        options(),
      );
      expect(result.error).toBeUndefined();
      expect(result.format).toBe('sheet');
      expect(result.row_count_estimate).toBe(73_412);
      expect(result.row_limit).toEqual({
        rows: 73_412,
        max: 50_000,
        split_max: 100_000,
        can_split: null,
      });
      // Above 10.000 rows the legacy path never had it: no C4 fingerprint.
      expect(result.content_fingerprint).toBeNull();
    });

    it('49.999 rows → no row_limit', async () => {
      const result = await verifyImportSource(
        { buffer: csv(49_999), file_name: 'productos.csv' },
        options(),
      );
      expect(result.row_count_estimate).toBe(49_999);
      expect(result.row_limit).toBeUndefined();
    });

    it('73.412 xlsx rows are counted in the parse thread with the same row_limit', async () => {
      const { buffer } = buildWideXlsx(73_412, 3, 1, { dimension: true });
      const result = await verifyImportSource(
        { buffer, file_name: 'productos.xlsx' },
        options(),
      );
      expect(result.tables).toEqual([{ table_key: 's1', locator: 'Datos1', rows: 73_412 }]);
      expect(result.row_limit).toMatchObject({ rows: 73_412, max: 50_000, can_split: null });
    });

    it('73.412 × 40 xlsx: the cheap count fits the thread heap and answers row_limit, not out of memory', async () => {
      const { buffer } = buildWideXlsx(73_412, 40);
      const result = await verifyImportSource(
        { buffer, file_name: 'productos.xlsx' },
        options(),
      );
      expect(result.error).toBeUndefined();
      expect(result.row_count_estimate).toBe(73_412);
      expect(result.row_limit).toMatchObject({ rows: 73_412, max: 50_000, can_split: null });
    });

    it('an xlsx whose <dimension> declares 200.000 rows but has 30 → 30 rows, no row_limit', async () => {
      const { buffer } = buildWideXlsx(30, 2, 1, { dimensionRows: 200_000 });
      const result = await verifyImportSource({ buffer, file_name: 'clientes.xlsx' }, options());
      expect(result.row_count_estimate).toBe(30);
      expect(result.row_count_lower_bound).toBe(false);
      expect(result.row_limit).toBeUndefined();
    });

    it('a ZIP with a workbook and a CSV is counted entry by entry (workbook in the parse thread)', async () => {
      const zip = new AdmZip();
      zip.addFile('productos.xlsx', buildXlsx({ Hoja1: [['sku'], ['A1'], ['A2']] }));
      zip.addFile('clientes.csv', csv(4));
      const result = await verifyImportSource(
        { buffer: zip.toBuffer(), file_name: 'export.zip' },
        options(),
      );
      expect(result.format).toBe('zip');
      // AdmZip writes entries in name order.
      expect(result.tables).toEqual([
        { table_key: 'z1-s1', locator: 'clientes.csv · clientes.csv', rows: 4 },
        { table_key: 'z2-s1', locator: 'productos.xlsx · Hoja1', rows: 2 },
      ]);
      expect(result.row_count_estimate).toBe(6);
    });

    it('more than 100.000 rows → can_split false with its reason', async () => {
      const result = await verifyImportSource(
        { buffer: csv(120_000), file_name: 'grande.csv' },
        options(),
      );
      expect(result.row_limit).toMatchObject({
        rows: 120_000,
        can_split: false,
        reason: expect.stringContaining('120.000'),
      });
    });

    it('the message carries the count, the cap and the offer «Dividir en 2 importaciones»', () => {
      expect(importRowLimitMessage(73_412)).toBe(
        'Tu archivo tiene 73.412 filas; el máximo por importación es 50.000',
      );
      expect(importRowLimitOffers(73_412)).toContain(IMPORT_SPLIT_OFFER_LABEL);
      expect(importRowLimitOffers(120_000)).not.toContain(IMPORT_SPLIT_OFFER_LABEL);
      const error = new ImportRowLimitError(73_412);
      expect(error.message).toContain('el máximo por importación es 50.000');
      expect(error.offers).toEqual(['Dividir en 2 importaciones', 'Quitar archivo']);
      expect(error.row_limit).toMatchObject({ rows: 73_412, can_split: null });
      // The cap is per run: two sources of 30.000 publish it too.
      expect(importRunRowLimit([30_000, 30_000])).toMatchObject({ rows: 60_000 });
      expect(importRunRowLimit([30_000, null])).toBeUndefined();
      // A source cut at its read cap keeps «más de N» in the run total.
      expect(
        importRunRowLimit([{ rows: 100_000, atLeast: true }, 5_000]),
      ).toMatchObject({
        rows: 105_000,
        can_split: false,
        reason: expect.stringContaining('más de 105.000'),
      });
    });

    it('a sheet cut at its read cap with few non-blank rows publishes row_limit without a blind split', () => {
      const limit = importRowLimit(30_000, { atLeast: true });
      expect(limit).toMatchObject({ rows: 30_000, max: 50_000, can_split: false });
      expect(limit?.reason).toBe(
        'Tu archivo tiene datos más allá de la fila 100.000, con muchas filas en blanco en medio. Quita las filas en blanco (o divide el archivo) y vuelve a subirlo',
      );
      expect(importRowLimitOffers(30_000, { atLeast: true })).toEqual(['Quitar archivo']);
      // Without the cut nothing changes: 30.000 rows fit.
      expect(importRowLimit(30_000)).toBeUndefined();
    });

    it('a lower bound between 50.000 and 100.000 never offers a blind split', () => {
      // Cut by the read cap with blank rows in between: the total is unknown
      // and may pass 100.000, so «Dividir» would fail later.
      const limit = importRowLimit(60_000, { atLeast: true });
      expect(limit).toMatchObject({ rows: 60_000, max: 50_000, can_split: false });
      expect(limit?.reason).toContain('con muchas filas en blanco en medio');
      expect(importRowLimitOffers(60_000, { atLeast: true })).toEqual(['Quitar archivo']);
      const error = new ImportRowLimitError(60_000, 100_000, true);
      expect(error.row_limit).toMatchObject({ can_split: false });
      expect(error.offers).toEqual(['Quitar archivo']);
      // An exact count in the same range keeps the split offer (u2-10 decides).
      expect(importRowLimit(60_000)).toMatchObject({ can_split: null });
      expect(importRowLimitOffers(60_000)).toContain(IMPORT_SPLIT_OFFER_LABEL);
    });

    it('JSON and pasted free text: JSON is counted, free text is known only after reading', async () => {
      const json = Buffer.from(JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ i }))));
      const counted = await verifyImportSource({ buffer: json, file_name: 'x.json' }, options());
      expect(counted).toMatchObject({ format: 'json', row_count_estimate: 12 });
      const prose = await verifyImportSource(
        { buffer: Buffer.from('Camisa roja talla M a 30 mil\nGorra azul a 15 mil\n'), file_name: 'nota.txt' },
        options(),
      );
      expect(prose).toMatchObject({ format: 'text', row_count_estimate: null });
    });
  });

  describe('C4 · content_fingerprint parity with computeBulkFileFingerprint', () => {
    async function expectParity(buffer: Buffer, file_name: string): Promise<string> {
      const result = await verifyImportSource({ buffer, file_name }, options());
      expect(result.error).toBeUndefined();
      expect(result.content_fingerprint).toBe(computeBulkFileFingerprint(buffer, file_name));
      return result.content_fingerprint!;
    }

    it('CSV with `,` and with `;` and formatted numbers', async () => {
      await expectParity(csv(200), 'clientes.csv');
      await expectParity(
        Buffer.from('Código;Nombre;Precio\nA1;"Camisa; roja";1.234,56\nA2;Pantalón;5.000\n'),
        'siigo.csv',
      );
    });

    it('xlsx with dates and number formats, and the same xlsx re-saved', async () => {
      const original = buildXlsx(
        {
          Productos: [
            ['sku', 'fecha', 'precio', 'margen'],
            ['A1', new Date(Date.UTC(2026, 11, 1)), 1234.5, 0.25],
            ['A2', new Date(Date.UTC(2026, 0, 15)), 5000, 0.1],
          ],
          Vacía: [],
        },
        'xlsx',
        { cellDates: true, formats: { C2: '#,##0.00', D2: '0%', C3: '#,##0.00' } },
      );
      const first = await expectParity(original, 'productos.xlsx');
      // Re-saved by another tool: same parts, repacked (other order and
      // compression), so the bytes and the byte sha256 change.
      const repack = new AdmZip();
      for (const entry of new AdmZip(original).getEntries().reverse()) {
        repack.addFile(entry.entryName, entry.getData());
      }
      const resaved = repack.toBuffer();
      const second = await expectParity(resaved, 'productos.xlsx');
      // Same content, different bytes: same fingerprint (the reason of C4).
      expect(resaved.equals(original)).toBe(false);
      expect(second).toBe(first);
    });

    it('sanitizes the original name like the legacy path (path and latin1)', async () => {
      const buffer = csv(5);
      const result = await verifyImportSource(
        { buffer, file_name: 'C:\\Users\\ana\\Compras_aÃ±o.csv' },
        options(),
      );
      expect(result.content_fingerprint).toBe(computeBulkFileFingerprint(buffer, 'Compras_año.csv'));
    });

    it('a hidden sheet counts for the fingerprint cap (no unbounded re-read)', async () => {
      const XLSX = jest.requireActual<typeof import('xlsx')>('xlsx');
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.aoa_to_sheet([['sku'], ...Array.from({ length: 100 }, (_, i) => [`A${i}`])]),
        'Visible',
      );
      XLSX.utils.book_append_sheet(
        wb,
        XLSX.utils.aoa_to_sheet(Array.from({ length: 12_000 }, (_, i) => [`H${i}`])),
        'Oculta',
      );
      wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
      const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      const result = await verifyImportSource({ buffer, file_name: 'libro.xlsx' }, options());
      expect(result.error).toBeUndefined();
      expect(result.row_count_estimate).toBe(100);
      expect(result.content_fingerprint).toBeNull();
      // With a small hidden sheet the fingerprint keeps parity.
      wb.Sheets.Oculta = XLSX.utils.aoa_to_sheet([['H1']]);
      const small = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      await expectParity(small, 'libro.xlsx');
    });

    it('non-sheet sources fall back to the byte sha256, like the util', async () => {
      await expectParity(Buffer.from('[{"a":1}]'), 'datos.json');
    });
  });

  describe('limits before parsing', () => {
    it('a ZIP bomb is rejected with a clear message', async () => {
      const bomb = buildHandZip([
        { name: 'datos.csv', data: Buffer.alloc(5 * 1024 * 1024, 0x61), declaredSize: 1_024 },
      ]);
      const result = await verifyImportSource({ buffer: bomb, file_name: 'export.zip' }, options());
      expect(result.error).toMatchObject({
        code: 'file_unreadable',
        reason: 'zip_bomb',
        message: expect.stringContaining('posible archivo malicioso'),
      });
    });

    it('an xlsx whose declared uncompressed size is over the cap is rejected', async () => {
      const big = buildHandZip([
        { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
        // The workbook part makes the detector take it as a sheet, not a ZIP.
        { name: 'xl/workbook.xml', data: Buffer.from('<workbook/>') },
        {
          name: 'xl/worksheets/sheet1.xml',
          data: Buffer.from('<worksheet/>'),
          declaredSize: IMPORT_LIMITS.xlsxMaxUncompressedBytes + 1,
        },
      ]);
      const result = await verifyImportSource({ buffer: big, file_name: 'libro.xlsx' }, options());
      expect(result.format).toBe('sheet');
      expect(result.error).toMatchObject({
        reason: 'uncompressed_too_large',
        message: expect.stringContaining('Divídelo'),
      });
    });

    it('an unknown format is format_unsupported', async () => {
      const result = await verifyImportSource(
        { buffer: Buffer.from([0, 1, 2, 3, 0, 0, 9]), file_name: 'x.bin' },
        options(),
      );
      expect(result.error).toMatchObject({ code: 'format_unsupported' });
    });
  });
});
