import { decodeTextStream } from './byte-source';
import { JsonExtractor, countJsonRecords, jsonRecords } from './json.extractor';
import { ImportExtractError, ImportRowLimitError } from './tabular-limits';
import { collect, rowsOf } from './tabular.fixtures-spec';

const ctx = { store_id: 1, locale: 'es-CO' };

function input(text: string, file_name = 'clientes.json') {
  const buffer = Buffer.from(text, 'utf8');
  return {
    source_id: 1,
    file_name,
    mime: 'application/json',
    format: 'json' as const,
    size_bytes: buffer.length,
    buffer,
  };
}

async function* pieces(text: string, size: number): AsyncGenerator<string> {
  for (let at = 0; at < text.length; at += size) yield text.slice(at, at + size);
}

describe('JsonExtractor (u1-04, §3.1 etapa 2)', () => {
  jest.setTimeout(60_000);

  it('reads a root array as one table, columns in first-seen order', async () => {
    const chunks = await collect(
      new JsonExtractor().extract(
        input('[{"sku":"A1","nombre":"Camisa","precio":1000},{"sku":"A2","stock":5}]'),
        ctx,
      ),
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      table_key: 'j1',
      headers: ['sku', 'nombre', 'precio', 'stock'],
      first_row_number: 1,
      done: true,
    });
    expect(chunks[0].rows).toEqual([
      ['A1', 'Camisa', 1000],
      ['A2', '', '', 5],
    ]);
  });

  it('reads `{"data": [...]}` exports and flattens nested objects one level', async () => {
    const chunks = await collect(
      new JsonExtractor().extract(
        input('{"total":2,"data":[{"id":1,"cliente":{"nit":"900","nombre":"ACME"},"tags":["a"]},{"id":2}]}'),
        ctx,
      ),
    );
    expect(chunks[0].headers).toEqual(['id', 'cliente.nit', 'cliente.nombre', 'tags']);
    expect(rowsOf(chunks)).toEqual([[1, '900', 'ACME', '["a"]'], [2]]);
  });

  it('skips empty arrays of the root object and reads the data array after them', async () => {
    const chunks = await collect(
      new JsonExtractor().extract(
        input('{"warnings": [], "errors":[ ], "data": [{"id":1},{"id":2}], "meta": {"n": 2}}'),
        ctx,
      ),
    );
    expect(rowsOf(chunks)).toEqual([[1], [2]]);
    // An object whose only array is empty has no records (not a broken record).
    const empty = await collect(
      new JsonExtractor().extract(input('{"warnings": [], "total": 0}'), ctx),
    );
    expect(rowsOf(empty)).toEqual([]);
  });

  it('a root object whose array holds scalars is ONE record (the array is a field)', async () => {
    const chunks = await collect(
      new JsonExtractor().extract(input('{"sku":"A","tags":["x","y"],"precio":10}'), ctx),
    );
    expect(chunks[0].headers).toEqual(['sku', 'tags', 'precio']);
    expect(rowsOf(chunks)).toEqual([['A', '["x","y"]', 10]]);
    // A later array of objects is still the data.
    const wrapped = await collect(
      new JsonExtractor().extract(input('{"tags":["x"],"data":[{"id":1},{"id":2}]}'), ctx),
    );
    expect(rowsOf(wrapped)).toEqual([[1], [2]]);
  });

  it('an array of arrays uses its first row of names as headers', async () => {
    const chunks = await collect(
      new JsonExtractor().extract(input('[["sku","precio"],["A",1],["B",2,"extra"]]'), ctx),
    );
    expect(chunks[0].headers).toEqual(['sku', 'precio', 'columna 3']);
    expect(rowsOf(chunks)).toEqual([['A', 1], ['B', 2, 'extra']]);
    expect(chunks[0].first_row_number).toBe(1);
  });

  it('reads NDJSON line by line', async () => {
    const chunks = await collect(
      new JsonExtractor().extract(input('{"a":1}\n{"a":2}\n{"a":3}\n', 'x.ndjson'), ctx),
    );
    expect(rowsOf(chunks)).toEqual([[1], [2], [3]]);
  });

  it('streams records across pieces with strings holding brackets and commas', async () => {
    const text = '[{"n":"a, [b]"},{"n":"c\\"}"} , {"n":"d"}]';
    const records = await collect(jsonRecords(pieces(text, 3)));
    expect(records).toEqual([{ n: 'a, [b]' }, { n: 'c"}' }, { n: 'd' }]);
  });

  it('5.000 records come out in chunks of ≤ 1.000 with consecutive row numbers', async () => {
    const text = JSON.stringify(Array.from({ length: 5_000 }, (_, i) => ({ i })));
    const chunks = await collect(new JsonExtractor().extract(input(text), ctx));
    expect(chunks.map((c) => c.rows.length)).toEqual([1000, 1000, 1000, 1000, 1000, 0]);
    expect(chunks.map((c) => c.first_row_number)).toEqual([1, 1001, 2001, 3001, 4001, 5001]);
    expect(chunks.at(-1)?.done).toBe(true);
    expect(await countJsonRecords(decodeTextStream((async function* () {
      yield Buffer.from(text);
    })()))).toBe(5_000);
  });

  it('above the run cap raises ImportRowLimitError with the full count', async () => {
    const text = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ i })));
    await expect(
      collect(new JsonExtractor().extract(input(text), { ...ctx, maxRows: 20 })),
    ).rejects.toMatchObject({ rows: 30, code: 'IMPORT_RUN_ROW_LIMIT' });
    await expect(
      collect(new JsonExtractor().extract(input(text), { ...ctx, maxRows: 20 })),
    ).rejects.toBeInstanceOf(ImportRowLimitError);
  });

  it('a broken or truncated JSON is a readable error', async () => {
    await expect(
      collect(new JsonExtractor().extract(input('[{"a":1},{"a":'), ctx)),
    ).rejects.toMatchObject({ reason: 'unreadable', code: 'file_unreadable' });
    await expect(
      collect(new JsonExtractor().extract(input('hola'), ctx)),
    ).rejects.toBeInstanceOf(ImportExtractError);
  });

  it('handles only the json class', () => {
    const extractor = new JsonExtractor();
    expect(extractor.canHandle(input('[]'))).toBe(true);
    expect(extractor.canHandle({ ...input('[]'), format: 'text' })).toBe(false);
  });
});
