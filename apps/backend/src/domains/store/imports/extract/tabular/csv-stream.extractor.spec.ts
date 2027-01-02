import { CsvStreamExtractor, countDelimitedRows, withInchSigns } from './csv-stream.extractor';
import { SNIFF_BYTES, decodeTextStream } from './byte-source';
import { ImportExtractError, ImportRowLimitError } from './tabular-limits';
import { TabularExtractorRegistry } from './tabular-extractors';
import type { TabularExtractWarning } from './tabular-extract.types';
import { collect, csvText, lazyCsv, rowsOf } from './tabular.fixtures-spec';

const ctx = { store_id: 1, locale: 'es-CO' };

function input(buffer: Buffer | undefined, file_name = 'clientes.csv', s3_key?: string) {
  return {
    source_id: 1,
    file_name,
    mime: 'text/csv',
    format: 'sheet' as const,
    size_bytes: buffer?.length ?? 0,
    ...(buffer ? { buffer } : {}),
    ...(s3_key ? { s3_key } : {}),
  };
}

async function* bytes(buffer: Buffer): AsyncGenerator<Buffer> {
  yield buffer;
}

describe('CsvStreamExtractor (u1-04, §12.2 «una página»)', () => {
  jest.setTimeout(60_000);

  it('a 50.000-row CSV comes out in chunks of ≤ 1.000 without reading ahead of one page', async () => {
    const source = lazyCsv(50_000);
    const extractor = new CsvStreamExtractor({ openSource: async () => source.stream });

    let rows = 0;
    let chunks = 0;
    let maxAhead = 0;
    let firstNumber = 0;
    let lastDone = false;
    for await (const chunk of extractor.extract(input(undefined, 'clientes.csv', 'imports/1/2/x/abc'), ctx)) {
      expect(chunk.rows.length).toBeLessThanOrEqual(1_000);
      expect(chunk.first_row_number).toBe(rows + 1);
      rows += chunk.rows.length;
      chunks++;
      if (chunks === 1) firstNumber = chunk.first_row_number;
      lastDone = chunk.done;
      // Bytes pulled from the source beyond what the consumer already got.
      const ahead = source.pulled() - rows * source.lineBytes;
      maxAhead = Math.max(maxAhead, ahead);
      await new Promise((r) => setImmediate(r)); // staging write
    }
    expect(rows).toBe(50_001);
    expect(chunks).toBe(51);
    expect(firstNumber).toBe(1);
    expect(lastDone).toBe(true);
    // Never more than one page (1.000 rows) read ahead of the consumer:
    // memory holds one chunk plus the stream buffers, not the table.
    expect(maxAhead).toBeLessThan(1_000 * source.lineBytes);
  });

  it('reads `;` exports with quotes, CRLF and blank rows keeping row numbers', async () => {
    const text = 'NIT;Razón social;Saldo\r\n900123456;"Ferretería ""El Clavo""; S.A.S.";1.234,56\r\n\r\n800765432;Otro;5.000\r\n';
    const chunks = await collect(new CsvStreamExtractor().extract(input(Buffer.from(text)), ctx));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ table_key: 's1', locator: 'clientes.csv', first_row_number: 1, done: true });
    expect(chunks[0].rows).toEqual([
      ['NIT', 'Razón social', 'Saldo'],
      ['900123456', 'Ferretería "El Clavo"; S.A.S.', '1.234,56'],
      [],
      ['800765432', 'Otro', '5.000'],
    ]);
  });

  it('QUI-1471 · los nombres que empiezan con la comilla de pulgada no se tragan los productos del medio', async () => {
    const text = 'Nombre;Precio;Existencias\n" Codo PVC;1000;5\nTubo;2000;7\n" Unión;3000;9\nTee;4000;2\nCodo;900;4\nUnión;800;6\nSifón;700;3\nLlave;600;8\n" Tapa;500;1\n';
    const rows = rowsOf(await collect(new CsvStreamExtractor().extract(input(Buffer.from(text)), ctx))).filter((row) => row.length);
    expect(rows).toEqual(text.trim().split('\n').map((line) => line.split(';')));
  });

  it('QUI-1471 · una celda entre comillas con varias líneas sigue siendo una, cortada en cualquier punto', async () => {
    const text = 'Nombre;Nota;Valor\r\nA;"Línea 1\r\nLínea ""2""; fin";10\r\n"B ""x""";"";20\r\n" C";n;30\r\n" D;n;40\r\n" E;n;50\r\n';
    // Only the two names with a loose sign change: they go out escaped.
    const expected = text.replace('\n" D;', '\n""" D";').replace('\n" E;', '\n""" E";');
    for (let size = 1; size <= 7; size++) {
      const parts = (async function* () {
        for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size);
      })();
      expect((await collect(withInchSigns(parts, ';'))).join('')).toBe(expected);
    }
  });

  it('D19: a `;` export with as many decimal-comma columns as separators keeps its columns', async () => {
    const text = 'SKU;Costo;Precio\nA1;1.234,50;2.000,75\nA2;980,10;1.500,00\nA3;12,00;20,50\n';
    const chunks = await collect(new CsvStreamExtractor().extract(input(Buffer.from(text)), ctx));
    expect(rowsOf(chunks)).toEqual([
      ['SKU', 'Costo', 'Precio'],
      ['A1', '1.234,50', '2.000,75'],
      ['A2', '980,10', '1.500,00'],
      ['A3', '12,00', '20,50'],
    ]);
  });

  it('detects Windows-1252, UTF-8 with BOM and UTF-16 exports', async () => {
    const latin1 = Buffer.from('código,descripción\nA1,Camión\n', 'latin1');
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('código,descripción\nA1,Camión\n')]);
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('código\tdescripción\nA1\tCamión\n', 'utf16le')]);
    for (const [buffer, name] of [
      [latin1, 'a.csv'],
      [bom, 'b.csv'],
      [utf16, 'c.tsv'],
    ] as const) {
      const rows = rowsOf(await collect(new CsvStreamExtractor().extract(input(buffer, name), ctx)));
      expect(rows).toEqual([
        ['código', 'descripción'],
        ['A1', 'Camión'],
      ]);
    }
  });

  it('Windows-1252 whose first 64 KB are ASCII: a later «Ñ» stays «Ñ», never «�»', async () => {
    const header = Buffer.from('CODIGO;NOMBRE;DESCRIPCION\n', 'latin1');
    const ascii: string[] = [];
    for (let i = 1; ascii.join('').length < 70 * 1024; i++) {
      ascii.push(`C${i};CLIENTE ${i};SIN TILDES\n`);
    }
    const tail = Buffer.from('C999999;Muñoz;PIÑA\n', 'latin1');
    const buffer = Buffer.concat([header, Buffer.from(ascii.join(''), 'latin1'), tail]);
    const rows = rowsOf(await collect(new CsvStreamExtractor().extract(input(buffer), ctx)));
    expect(rows[rows.length - 1]).toEqual(['C999999', 'Muñoz', 'PIÑA']);
    expect(rows.flat().join('')).not.toContain('\ufffd');
  });

  it('a mixed file: a UTF-8 character split across pieces survives the switch at a later invalid byte', async () => {
    async function* pieces(): AsyncGenerator<Buffer> {
      // First piece: valid UTF-8 with an accent, ends with the lead byte of «ñ».
      yield Buffer.concat([Buffer.from(`${'a'.repeat(SNIFF_BYTES)}é`, 'utf8'), Buffer.from([0xc3])]);
      // Second: the rest of «ñ», then an invalid byte, then ASCII.
      yield Buffer.from([0xb1, 0xff, 0x41]);
    }
    let text = '';
    for await (const piece of decodeTextStream(pieces())) text += piece;
    expect(text.endsWith('éñ\ufffdA')).toBe(true);
  });

  it('fails a line longer than 64 KB with a clear message', async () => {
    const text = `a,b\n1,${'x'.repeat(70 * 1024)}\n`;
    const error = await collect(new CsvStreamExtractor().extract(input(Buffer.from(text)), ctx)).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ImportExtractError);
    expect((error as ImportExtractError).reason).toBe('line_too_long');
    expect((error as Error).message).toContain('tiene una línea de más de 64 KB');
  });

  it('cuts columns past 200 with one warning', async () => {
    const header = Array.from({ length: 210 }, (_, i) => `c${i}`).join(',');
    const warnings: TabularExtractWarning[] = [];
    const rows = rowsOf(
      await collect(
        new CsvStreamExtractor().extract(input(Buffer.from(`${header}\n${header}\n`)), {
          ...ctx,
          onWarning: (w) => warnings.push(w),
        }),
      ),
    );
    expect(rows[0]).toHaveLength(200);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].code).toBe('columns_truncated');
  });

  it('above the run cap raises ImportRowLimitError with the full count', async () => {
    const error = await collect(
      new CsvStreamExtractor().extract(input(Buffer.from(csvText(1_500))), { ...ctx, maxRows: 1_000 }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportRowLimitError);
    expect((error as ImportRowLimitError).rows).toBe(1_500);
    expect((error as ImportRowLimitError).code).toBe('IMPORT_RUN_ROW_LIMIT');
  });

  it('counts data rows cheaply (blank rows and the header excluded)', async () => {
    const text = `${csvText(2_345)}\n\n`;
    await expect(countDelimitedRows(decodeTextStream(bytes(Buffer.from(text))), undefined)).resolves.toBe(2_345);
  });

  it('a source without content and without opener is a readable error', async () => {
    const error = await collect(new CsvStreamExtractor().extract(input(undefined, 'x.csv', 'imports/k'), ctx)).catch(
      (e: unknown) => e,
    );
    expect((error as ImportExtractError).reason).toBe('unreadable');
  });

  it('handles only CSV / TSV sheets', () => {
    const e = new CsvStreamExtractor();
    expect(e.canHandle(input(Buffer.alloc(0), 'a.tsv'))).toBe(true);
    expect(e.canHandle({ ...input(Buffer.alloc(0), 'a.xlsx'), mime: 'application/vnd.ms-excel' })).toBe(false);
    expect(e.canHandle({ ...input(Buffer.alloc(0)), format: 'text' })).toBe(false);
    // The detected type decides: a workbook saved as `.csv` is not CSV.
    const xlsxAsCsv = {
      ...input(Buffer.alloc(0), 'reporte.csv'),
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
    expect(e.canHandle(xlsxAsCsv)).toBe(false);
    expect(new TabularExtractorRegistry().pick(xlsxAsCsv)?.key).toBe('xlsx');
    expect(new TabularExtractorRegistry().pick(input(Buffer.alloc(0), 'datos.txt'))?.key).toBe(
      'csv-stream',
    );
  });
});
