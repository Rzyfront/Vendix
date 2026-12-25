import * as AdmZip from 'adm-zip';
import * as XLSX from 'xlsx';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { ImportParseSemaphore } from './parse-semaphore';
import { IMPORT_ZIP_MAX_ENTRIES, ImportExtractError } from './tabular-limits';
import { TabularExtractorRegistry } from './tabular-extractors';
import type { TabularExtractWarning } from './tabular-extract.types';
import { buildHandZip, buildXlsx, collect, csvText, rowsOf } from './tabular.fixtures-spec';

const ctx = { store_id: 1, locale: 'es-CO' };

function input(buffer: Buffer, file_name = 'export.zip') {
  return {
    source_id: 7,
    file_name,
    mime: 'application/zip',
    format: 'zip' as const,
    size_bytes: buffer.length,
    buffer,
  };
}

function zipOf(entries: Record<string, Buffer | string>): Buffer {
  const zip = new AdmZip();
  for (const [name, data] of Object.entries(entries)) {
    zip.addFile(name, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
  }
  return zip.toBuffer();
}

const extractor = () =>
  new TabularExtractorRegistry({}, { semaphore: new ImportParseSemaphore(1) }).pick(
    input(Buffer.alloc(1)),
  )!;

describe('ZipExtractor (u1-04, §3.1 etapa 2, D19)', () => {
  jest.setTimeout(60_000);

  it('a ZIP exported by another system: each tabular entry through its own extractor', async () => {
    const warnings: TabularExtractWarning[] = [];
    const buffer = zipOf({
      'clientes.csv': csvText(3, ';'),
      'productos.xlsx': buildXlsx({ Hoja1: [['sku', 'nombre'], ['A1', 'Camisa']] }),
      'terceros.json': '[{"nit":"900"},{"nit":"800"}]',
      'logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]),
      '__MACOSX/._clientes.csv': 'ruido',
    });
    const chunks = await collect(
      extractor().extract(input(buffer), { ...ctx, onWarning: (w) => warnings.push(w) }),
    );
    const keys = [...new Set(chunks.map((c) => c.table_key))];
    expect(keys).toEqual(['z1-s1', 'z2-s1', 'z3-j1']);
    expect(rowsOf(chunks, 'z1-s1')[1]).toEqual(['SKU-1', 'Producto 1', '100']);
    expect(rowsOf(chunks, 'z2-s1')).toEqual([['sku', 'nombre'], ['A1', 'Camisa']]);
    expect(chunks.find((c) => c.table_key === 'z3-j1')?.locator).toBe('terceros.json · terceros.json');
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'zip_entry_skipped', locator: 'logo.png' }),
    ]);
  });

  it('every format counts apart its rows with a value, and a hidden sheet stays out of the shared cap (u6-21a)', async () => {
    const book = XLSX.read(buildXlsx({ Hoja1: [['sku'], ['A1'], [], ['A2']], Oculta: [['x'], ['y'], ['z']] }));
    book.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 1 }] };
    const word = new AdmZip();
    word.addFile('[Content_Types].xml', Buffer.from('<Types/>'));
    const cell = (text: string) => `<w:tr><w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc></w:tr>`;
    word.addFile(
      'word/document.xml',
      Buffer.from(
        `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl>${['sku', 'B1', '', 'B2'].map(cell).join('')}</w:tbl></w:body></w:document>`,
      ),
    );
    const buffer = zipOf({
      'a.csv': 'sku,nombre\nC1,Uno\n,\nC2,Dos\n\n',
      'b.xlsx': XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer,
      'c.json': '[{"nit":"900"},{},{"nit":"800"}]',
      'd.docx': word.toBuffer(),
      'e.xml': '<items><item><sku>D1</sku></item><item><sku></sku></item><item><sku>D2</sku></item></items>',
    });
    // 2 + 2 + 3 records + 2 + 2 or less: exactly what the visible tables bring.
    const chunks = await collect(extractor().extract(input(buffer), { ...ctx, maxRows: 11 }));
    expect(chunks.map((c) => [c.table_key, c.hidden ?? false, c.value_rows])).toEqual([
      ['z1-s1', false, 3],
      ['z2-s1', false, 3],
      ['z2-s2', true, 3],
      ['z3-j1', false, 2],
      ['z4-t1', false, 3],
      ['z5-x1', false, 2],
    ]);
  });

  it('a password-protected entry says so; `./` paths are not noise', async () => {
    const locked = buildHandZip([
      { name: 'clientes.csv', data: Buffer.from(csvText(2)), encrypted: true },
    ]);
    const error = await collect(extractor().extract(input(locked), ctx)).catch((e: unknown) => e);
    expect((error as Error).message).toContain('está protegido con contraseña');

    const dotted = zipOf({ './datos.csv': csvText(2) });
    const chunks = await collect(extractor().extract(input(dotted), ctx));
    expect(rowsOf(chunks)).toHaveLength(3);
  });

  it('rejects a bomb whose entry inflates past its declared size', async () => {
    const bomb = buildHandZip([
      { name: 'datos.csv', data: Buffer.alloc(5 * 1024 * 1024, 0x61), declaredSize: 1_024 },
    ]);
    await expect(collect(extractor().extract(input(bomb), ctx))).rejects.toMatchObject({
      reason: 'zip_bomb',
      code: 'file_unreadable',
    });
  });

  it('rejects before inflating when the declared total is over the uncompressed cap', async () => {
    const huge = buildHandZip([
      {
        name: 'datos.csv',
        data: Buffer.from('a,b\n1,2\n'),
        declaredSize: IMPORT_LIMITS.xlsxMaxUncompressedBytes + 1,
      },
    ]);
    await expect(collect(extractor().extract(input(huge), ctx))).rejects.toMatchObject({
      reason: 'uncompressed_too_large',
    });
  });

  it('an entry declaring more than every tabular cap is refused (or skipped) without inflating it', async () => {
    const big = IMPORT_LIMITS.maxBytesByFormat.sheet + 1;
    const csvTooBig = buildHandZip([
      { name: 'ventas.csv', data: Buffer.from('a,b\n1,2\n'), declaredSize: big },
    ]);
    await expect(collect(extractor().extract(input(csvTooBig), ctx))).rejects.toMatchObject({
      reason: 'file_too_large',
    });
    const warnings: TabularExtractWarning[] = [];
    const videoTooBig = buildHandZip([
      { name: 'clientes.csv', data: Buffer.from('nit,nombre\n1,Ana\n') },
      { name: 'video.mp4', data: Buffer.from('x'), declaredSize: big },
    ]);
    const chunks = await collect(
      extractor().extract(input(videoTooBig), { ...ctx, onWarning: (w) => warnings.push(w) }),
    );
    expect(rowsOf(chunks)).toEqual([['nit', 'nombre'], ['1', 'Ana']]);
    expect(warnings).toEqual([expect.objectContaining({ code: 'zip_entry_skipped', locator: 'video.mp4' })]);
  });

  it('refuses nested archives and more tables than files per run', async () => {
    const nested = zipOf({ 'a.csv': 'x,y\n1,2\n', 'otro.zip': zipOf({ 'b.csv': 'x\n1\n' }) });
    await expect(collect(extractor().extract(input(nested), ctx))).rejects.toMatchObject({
      reason: 'nested_archive',
    });
    const many: Record<string, string> = {};
    for (let i = 0; i <= IMPORT_LIMITS.maxFilesPerRun; i++) many[`t${i}.csv`] = 'a,b\n1,2\n';
    await expect(collect(extractor().extract(input(zipOf(many)), ctx))).rejects.toMatchObject({
      reason: 'too_many_files',
    });
  });

  it('a ZIP declaring more than 500 entries is refused from its end record, before its directory is read', async () => {
    const entries = Array.from({ length: IMPORT_ZIP_MAX_ENTRIES + 1 }, (_, i) => ({
      name: `vacio-${i}.png`,
      data: Buffer.alloc(0),
    }));
    const tooMany = buildHandZip(entries);
    const error = await collect(extractor().extract(input(tooMany), ctx)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportExtractError);
    expect((error as ImportExtractError).reason).toBe('too_many_entries');
    expect((error as Error).message).toBe(
      'Este archivo comprimido trae demasiados archivos (501; el máximo son 500), contando las carpetas. Divídelo en varios ZIP más pequeños o sube solo los archivos que necesitas.',
    );
    // 60.000 entries declared over a directory that is not there: refused by
    // the count (a parsed directory would fail as damaged instead).
    const lying = Buffer.from(buildHandZip([{ name: 'a.csv', data: Buffer.from('x\n1\n') }]));
    lying.writeUInt16LE(60_000, lying.length - 22 + 8);
    lying.writeUInt16LE(60_000, lying.length - 22 + 10);
    await expect(collect(extractor().extract(input(lying), ctx))).rejects.toMatchObject({
      reason: 'too_many_entries',
    });
  });

  it('exactly 500 entries pass; media attachments are skipped by name and outside the uncompressed budget', async () => {
    const warnings: TabularExtractWarning[] = [];
    const entries = [
      { name: 'clientes.csv', data: Buffer.from('nit,nombre\n1,Ana\n') },
      // Lies about its size: never inflated nor counted, only skipped.
      { name: 'catalogo.pdf', data: Buffer.from('x'), declaredSize: 400 * 1024 * 1024 },
      ...Array.from({ length: IMPORT_ZIP_MAX_ENTRIES - 2 }, (_, i) => ({
        name: `fotos/p${i}.jpg`,
        data: Buffer.alloc(0),
      })),
    ];
    const chunks = await collect(
      extractor().extract(input(buildHandZip(entries)), { ...ctx, onWarning: (w) => warnings.push(w) }),
    );
    expect(rowsOf(chunks)).toEqual([['nit', 'nombre'], ['1', 'Ana']]);
    expect(warnings).toHaveLength(IMPORT_ZIP_MAX_ENTRIES - 1);
    expect(warnings[0]).toMatchObject({ code: 'zip_entry_skipped', locator: 'catalogo.pdf' });
  });

  it('tables declaring more than the uncompressed cap in total get a ZIP message, before inflating', async () => {
    const each = IMPORT_LIMITS.maxBytesByFormat.sheet - 1;
    const count = Math.floor(IMPORT_LIMITS.xlsxMaxUncompressedBytes / each) + 1;
    const buffer = buildHandZip(
      Array.from({ length: count }, (_, i) => ({
        name: `t${i}.csv`,
        data: Buffer.from('a,b\n1,2\n'),
        declaredSize: each,
      })),
    );
    const error = await collect(extractor().extract(input(buffer), ctx)).catch((e: unknown) => e);
    expect((error as ImportExtractError).reason).toBe('uncompressed_too_large');
    expect((error as Error).message).toMatch(/^Las tablas del ZIP ocupan \d+ MB al abrirlas y el máximo son 128 MB/);
  });

  it('shares the run row cap across entries and reports the full count', async () => {
    const buffer = zipOf({ 'a.csv': csvText(15), 'b.csv': csvText(15) });
    await expect(
      collect(extractor().extract(input(buffer), { ...ctx, maxRows: 20 })),
    ).rejects.toMatchObject({ code: 'IMPORT_RUN_ROW_LIMIT', rows: 30 });
  });
});
