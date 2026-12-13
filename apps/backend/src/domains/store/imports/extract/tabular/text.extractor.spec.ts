import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { FREE_TEXT_TABLE_KEY, TextExtractor } from './text.extractor';
import { IMPORT_FREE_TEXT_HEADER, splitImportFreeText } from './tabular-limits';
import { collect, rowsOf } from './tabular.fixtures-spec';

const ctx = { store_id: 1, locale: 'es-CO' };

function input(text: string, file_name = 'pegado.txt') {
  const buffer = Buffer.from(text, 'utf8');
  return {
    source_id: 1,
    file_name,
    mime: 'text/plain',
    format: 'text' as const,
    size_bytes: buffer.length,
    buffer,
  };
}

describe('TextExtractor (u1-04, §3.1 etapa 2, §12.1 «Texto libre hacia L»)', () => {
  jest.setTimeout(60_000);

  it('D19: a delimited txt goes through the CSV parser as a table', async () => {
    const chunks = await collect(
      new TextExtractor().extract(
        input('Código\tNombre\tPrecio\nA1\tCamisa\t1000\nA2\tGorra\t500\n', 'worldoffice.txt'),
        ctx,
      ),
    );
    expect(chunks.every((c) => c.table_key === 's1')).toBe(true);
    expect(rowsOf(chunks).slice(0, 3)).toEqual([
      ['Código', 'Nombre', 'Precio'],
      ['A1', 'Camisa', '1000'],
      ['A2', 'Gorra', '500'],
    ]);
  });

  it('free text becomes batches for L in one column, cut on line breaks', async () => {
    const line = 'Camisa roja talla M a 30 mil pesos y quedan 4 unidades en bodega.\n';
    const text = line.repeat(Math.ceil((IMPORT_LIMITS.freeTextBatchChars * 2.5) / line.length));
    const chunks = await collect(new TextExtractor().extract(input(text), ctx));
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      table_key: FREE_TEXT_TABLE_KEY,
      headers: [IMPORT_FREE_TEXT_HEADER],
      done: true,
    });
    const batches = chunks[0].rows.map((r) => String(r[0]));
    expect(batches.length).toBe(3);
    for (const b of batches) {
      expect(b.length).toBeLessThanOrEqual(IMPORT_LIMITS.freeTextBatchChars);
      expect(b.endsWith('bodega.')).toBe(true);
    }
  });

  it('refuses free text above IMPORT_FREE_TEXT_MAX_CHARS with «Conviértelo a tabla»', async () => {
    const text = 'palabra '.repeat(Math.ceil(IMPORT_LIMITS.freeTextMaxChars / 8) + 10);
    await expect(collect(new TextExtractor().extract(input(text), ctx))).rejects.toMatchObject({
      reason: 'free_text_too_long',
      message: expect.stringContaining('Conviértelo a tabla'),
    });
    expect(() => splitImportFreeText(text)).toThrow('Conviértelo a tabla');
  });

  it('handles only the text class (a .docx goes to its own extractor first)', () => {
    const extractor = new TextExtractor();
    expect(extractor.canHandle(input('x'))).toBe(true);
    expect(extractor.canHandle({ ...input('x'), format: 'sheet' })).toBe(false);
  });
});
