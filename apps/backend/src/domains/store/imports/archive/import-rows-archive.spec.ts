/* eslint-disable @typescript-eslint/no-explicit-any */
import { SETTLED_PAYROLL } from '../classify/cascade/signatures';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { importAiBatchDedupId } from '../contracts/imports-contract';
import { ARCHIVE_FILE as FILE, T0, buildArchiveWorld as build, hours, refused, uuid } from './import-archive.world-spec';
import {
  addWrittenRows,
  appendReadRows,
  dropReadRows,
  importReadBatchKey,
  importRowsArchiveKey,
  ledgerOfRows,
  moveReadRows,
  readLedgerOf,
  writeReadBatch,
  type ImportReadRow,
} from './import-rows-archive';

/**
 * u6-23 · conservar las filas leídas de PDF, fotos y texto libre (D21;
 * odd/tasks/importador-universal.md §18.1, §18.2; S14, S19, S25).
 *
 * Como dueño de una tienda que carga la foto de una factura, quiero que lo que
 * se leyó de cada fila quede guardado junto al archivo original, para ver qué
 * decía meses después sin volver a gastar IA.
 *
 * Pasos en pantalla: subir la foto → corregir una fila en Revisar → «Importar»
 * → meses después, la fila dice lo mismo que decía la foto.
 *
 * In memory: the real services over a versioned bucket. The whole way, from
 * reading the photo to the purge, is in `import-rows-archive.postgres.spec.ts`.
 */

const row = (n: number, page: number | null = 1, text = `Línea ${n}`, table_key = `ai-p${page}`): ImportReadRow => ({
  table_key,
  row_number: n,
  page,
  headers: ['Producto', 'Valor'],
  cells: [text, String(n * 1000)],
});

function world() {
  const w = build();
  /** A file of `run` read by the AI: its batches and the rows each one left. */
  const read = async (run: any, batches: { pages: number[]; rows: ImportReadRow[] | null; status?: string; mode?: string }[], extra = {}) => {
    const source = w.source(run, FILE, { file_name: 'factura.jpg', format_class: 'image', archive_rows_key: null, ...extra });
    const ai_batches: any[] = [];
    for (const [i, { rows, status = 'saved', mode = 'image', pages }] of batches.entries()) {
      const dedup_id = importAiBatchDedupId(run.public_id, source.id, i + 1, 1);
      if (rows) await writeReadBatch(w.s3, run, dedup_id, rows);
      ai_batches.push({ pages, status, mode, dedup_id, calls: 1 });
    }
    w.rowOf('import_sources', source.id).ai_batches = ai_batches;
    w.mem.insert('import_tables', { run_id: run.id, store_id: run.store_id, source_id: source.id, table_key: 'ai-p1', target_key: 'products', is_manual: false, column_map: [], id: BigInt(9000 + source.id) });
    return source;
  };
  const rowsOf = (run: any, source: any, permissions = ['store:imports:use', 'store:imports:read'], who?: any) =>
    w.as(permissions, () => w.archive.rows(run.public_id, String(source.id)), who);
  const manual = (run: any, source: any, cells: string[][], over: Record<string, unknown> = {}) => {
    const table = w.mem.insert('import_tables', {
      id: BigInt(800 + w.mem.tables.import_tables.length),
      run_id: run.id,
      store_id: run.store_id,
      source_id: source.id,
      table_key: 'm1',
      is_manual: true,
      locator: 'pág. 2 · a mano',
      column_map: [{ column_index: 0, header: 'SKU', field: 'sku' }, { column_index: 1, header: 'Nombre', field: 'name' }],
      decided_by: null,
      row_ledger: null,
      ...over,
    });
    cells.forEach((edits, i) =>
      w.mem.insert('import_staging_rows', {
        id: BigInt(70_000 + w.mem.tables.import_staging_rows.length),
        run_id: run.id,
        store_id: run.store_id,
        table_id: table.id,
        row_number: i + 1,
        raw: { cells: ['', ''], edits: Object.fromEntries(edits.map((v, c) => [String(c), v])) },
      }),
    );
    return table;
  };
  const finish = (run: any, status: string) => {
    Object.assign(w.rowOf('import_runs', run.id), { status, updated_at: new Date() });
    return w.release.onRunFinished({ run_id: run.id, store_id: run.store_id } as any);
  };
  return { ...w, read, rowsOf, manual, finish };
}

describe('Copia de las filas leídas al confirmar (u6-23)', () => {
  it('une los lotes en un objeto cifrado junto al original, antes de poner la carga en cola, y se leen con su número', async () => {
    const w = world();
    const run = w.run();
    const source = await w.read(run, [
      { pages: [1], rows: [row(1), row(2)] },
      { pages: [2], rows: [row(1, 2)] },
    ]);
    w.hooks.before = () => expect(w.rowOf('import_runs', run.id).status).toBe('ready');
    await w.confirm(run);
    w.hooks.before = undefined;

    const key = `imports-archive/2/4/${run.public_id}/${source.id}.rows.ndjson.gz`;
    expect(w.archiveKeys()).toEqual([importSourceArchiveKey(run, source.id), key]);
    expect(w.bucket.versionsOf(key)[0].sse).toBe('AES256');
    expect(w.rowOf('import_sources', source.id)).toMatchObject({ archive_rows_key: key, updated_at: run.created_at });
    expect(await w.rowsOf(run, source)).toEqual([row(1), row(2), row(1, 2)]);
  });

  it('una página releída reemplaza su lote; un lote sin terminar o dejado por fuera no entra', async () => {
    const w = world();
    const run = w.run();
    const source = await w.read(run, [
      { pages: [1, 2], rows: [row(1, 1, 'mal leída'), row(1, 2)] },
      { pages: [3], rows: null, status: 'failed' },
      { pages: [4], rows: [row(1, 4)], status: 'excluded' },
      { pages: [1], rows: [row(1, 1, 'bien leída')], mode: 'reread' },
      { pages: [2], rows: [row(1, 2, 'a medias')], mode: 'reread', status: 'failed' },
    ]);
    await w.confirm(run);
    expect((await w.rowsOf(run, source)).map((r) => [r.page, r.cells[0]])).toEqual([[2, 'Línea 1'], [1, 'bien leída']]);
  });

  it('una tabla escrita a mano guarda lo que la persona escribió, con su recuento; un archivo con columnas no lleva copia', async () => {
    const w = world();
    const run = w.run();
    const photo = await w.read(run, []);
    const manual = w.manual(run, photo, [['A-1', 'Café'], ['A-2', 'Té']]);
    const sheet = w.source(run, Buffer.from('sku\nA\n'), { ai_batches: null, archive_rows_key: null });
    await w.confirm(run);

    expect(await w.rowsOf(run, photo)).toEqual([
      { table_key: 'm1', row_number: 1, page: 2, headers: ['SKU', 'Nombre'], cells: ['A-1', 'Café'] },
      { table_key: 'm1', row_number: 2, page: 2, headers: ['SKU', 'Nombre'], cells: ['A-2', 'Té'] },
    ]);
    expect(w.mem.tables.import_tables.find((t) => t.id === manual.id)!.row_ledger).toEqual({ received: 2, first_row: 1, last_row: 2, discarded: [] });
    expect(w.rowOf('import_sources', sheet.id).archive_rows_key).toBeNull();
  });

  it.each(['PutObjectCommand', 'HeadObjectCommand', 'GetObjectCommand'])(
    'la copia de las filas falla (%s): 503, sigue en ready, nada en cola y alerta; al volver S3, carga',
    async (broken) => {
      const w = world();
      const run = w.run();
      const source = await w.read(run, [{ pages: [1], rows: [row(1)] }]);
      w.hooks.before = (name, input) => {
        if (name === broken && String(input.Key).endsWith('.rows.ndjson.gz')) throw new Error('S3 unavailable');
      };
      await refused(w.confirm(run), 503, 'IMPORT_INFRA_UNAVAILABLE');
      expect(w.rowOf('import_runs', run.id)).toMatchObject({ status: 'ready', revision: 3 });
      expect(w.launcher.launch).not.toHaveBeenCalled();
      expect(w.alerts.capture).toHaveBeenCalledTimes(1);

      w.hooks.before = undefined;
      await expect(w.confirm(run)).resolves.toMatchObject({ status: 'queued' });
      expect(w.bucket.versionsOf(importRowsArchiveKey(run, source.id))).toHaveLength(1);
    },
  );

  it('un lote leído cuyas filas ya no están no se carga: pide subir el archivo de nuevo', async () => {
    const w = world();
    const run = w.run();
    await w.read(run, [{ pages: [1], rows: null }]);
    const error = await refused(w.confirm(run), 409);
    expect((error.getResponse() as any).message).toContain('Súbelo de nuevo');
    expect(w.launcher.launch).not.toHaveBeenCalled();
  });

  it('doble clic: una sola copia, una sola versión y una sola carga', async () => {
    const w = world();
    const run = w.run();
    const source = await w.read(run, [{ pages: [1], rows: [row(1)] }]);
    const results = await Promise.allSettled([w.confirm(run), w.confirm(run)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(w.bucket.versionsOf(importRowsArchiveKey(run, source.id))).toHaveLength(1);
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
  });

  it('«Dividir»: la otra parte encuentra las filas en la que se analizó, también cuando ya no hay copia de trabajo', async () => {
    const w = world();
    const group = uuid();
    const one = w.run({ split_group_id: group });
    const two = w.run({ split_group_id: group });
    const s1 = await w.read(one, [{ pages: [1], rows: [row(1)] }]);
    const s2 = w.source(two, FILE, { s3_key: s1.s3_key, ai_batches: null, archive_rows_key: null });
    w.manual(two, s2, [['A-1', 'Café']]);
    await w.confirm(one);
    const [batch] = w.rowOf('import_sources', s1.id).ai_batches;
    const { versionId } = w.bucket.versionsOf(importReadBatchKey(one, batch.dedup_id))[0];
    await w.s3.deleteFile(importReadBatchKey(one, batch.dedup_id), versionId as string);
    await w.confirm(two);
    expect((await w.rowsOf(two, s2)).map((r) => [r.table_key, r.cells[0]])).toEqual([['ai-p1', 'Línea 1'], ['m1', 'A-1']]);

    // Deleting the original takes the rows of both parts.
    for (const r of [one, two]) await w.finish(r, 'completed');
    await w.as(['store:imports:read'], () => w.archive.remove(one.public_id, String(s1.id), 'ELIMINAR'));
    expect(w.archiveKeys()).toEqual([]);
  });
});

it('una página que la parte 1 volvió a leer después de «Dividir» no cambia las filas de la parte 2 (u6-23)', async () => {
  const w = world();
  const group = uuid();
  const one = w.run({ split_group_id: group });
  const two = w.run({ split_group_id: group });
  const s1 = await w.read(one, [
    { pages: [1, 2], rows: [row(1), row(1, 2)] },
    { pages: [1], rows: [row(1, 1, 'antes de dividir')], mode: 'reread' },
    { pages: [2], rows: [row(1, 2, 'después de dividir')], mode: 'reread' },
  ]);
  const batches = w.rowOf('import_sources', s1.id).ai_batches;
  batches[1].accepted_at = '2026-12-20T09:00:00.000Z';
  batches[2].accepted_at = '2026-12-20T11:00:00.000Z';
  const s2 = w.source(two, FILE, { s3_key: s1.s3_key, ai_batches: null, archive_rows_key: null });
  w.manual(two, s2, [['A-1', 'Café']], { created_at: new Date('2026-12-20T10:00:00.000Z') });
  await w.confirm(one);
  await w.confirm(two);
  expect((await w.rowsOf(one, s1)).map((r) => r.cells[0])).toEqual(['antes de dividir', 'después de dividir']);
  expect((await w.rowsOf(two, s2)).map((r) => r.cells[0])).toEqual(['Línea 1', 'antes de dividir', 'A-1']);
});

/**
 * u5-34 · Como dueño de una tienda que dividió su importación, quiero que la
 * parte 2 guarde lo que se leyó de mi factura aunque volver a leer una página
 * falle, para no perder filas que ya pagué.
 */
describe('la parte 2 vuelve a leer una página (u5-34)', () => {
  const divided = async () => {
    const w = world();
    const group = uuid();
    const one = w.run({ split_group_id: group, split_part: 1 });
    const two = w.run({ split_group_id: group, split_part: 2 });
    const s1 = await w.read(one, [{ pages: [1, 2], rows: [row(1), row(1, 2)] }]);
    const s2 = w.source(two, FILE, { s3_key: s1.s3_key, ai_batches: null, archive_rows_key: null });
    const again = async (status: string, pages = [1], rows: ImportReadRow[] | null = null) => {
      const dedup_id = importAiBatchDedupId(two.public_id, s2.id, 1, 1);
      if (rows) await writeReadBatch(w.s3, two, dedup_id, rows);
      w.rowOf('import_sources', s2.id).ai_batches = [{ pages, status, mode: 'reread', dedup_id, calls: 1, accepted_at: new Date().toISOString() }];
    };
    const texts = async (run: any, source: any) => (await w.rowsOf(run, source)).map((r) => [r.page, r.cells[0]]);
    return { ...w, one, two, s1, s2, again, texts };
  };

  it.each(['failed', 'excluded'])('un lote propio sin filas (%s) no borra lo que se leyó antes de dividir', async (status) => {
    const w = await divided();
    await w.again(status);
    await w.confirm(w.two);
    expect(await w.texts(w.two, w.s2)).toEqual([[1, 'Línea 1'], [2, 'Línea 1']]);
  });

  it('si la relectura sale bien, reemplaza solo su página y solo en la parte 2', async () => {
    const w = await divided();
    await w.again('saved', [1], [row(1, 1, 'bien leída', 'ai-p1-t2')]);
    await w.confirm(w.one);
    await w.confirm(w.two);
    expect(await w.texts(w.one, w.s1)).toEqual([[1, 'Línea 1'], [2, 'Línea 1']]);
    expect(await w.texts(w.two, w.s2)).toEqual([[2, 'Línea 1'], [1, 'bien leída']]);
  });

  it('también cuando la parte 1 ya cargó y su copia de trabajo no está', async () => {
    const w = await divided();
    await w.again('saved', [1], [row(1, 1, 'bien leída')]);
    await w.confirm(w.one);
    const key = importReadBatchKey(w.one, w.rowOf('import_sources', w.s1.id).ai_batches[0].dedup_id);
    await w.s3.deleteFile(key, w.bucket.versionsOf(key)[0].versionId as string);
    await w.confirm(w.two);
    expect(await w.texts(w.two, w.s2)).toEqual([[2, 'Línea 1'], [1, 'bien leída']]);
  });

  it('una tabla leída con IA que trae filas y no tiene un lote guardado no se carga', async () => {
    const w = world();
    const run = w.run();
    const source = await w.read(run, [{ pages: [1], rows: null, status: 'failed' }]);
    const table = w.mem.tables.import_tables.find((t) => t.source_id === source.id)!;
    table.row_ledger = { received: 2, first_row: 1, last_row: 2, discarded: [] };
    await refused(w.confirm(run), 409, 'IMPORT_RUN_STATE_CONFLICT');
    expect(w.launcher.launch).not.toHaveBeenCalled();
    // Only with rows the person added, nothing of it was read.
    table.row_ledger = { received: 0, first_row: null, last_row: null, discarded: [] };
    await w.confirm(run);
    expect(w.launcher.launch).toHaveBeenCalledTimes(1);
  });
});

describe('Quién las ve y cuándo se borran (u6-23)', () => {
  const kept = async () => {
    const w = world();
    const run = w.run();
    const source = await w.read(run, [{ pages: [1], rows: [row(1)] }]);
    await w.confirm(run);
    return { w, run, source, key: importRowsArchiveKey(run, source.id) };
  };

  it('otra tienda no las ve; con nómina piden el mismo permiso que el original', async () => {
    const { w, run, source } = await kept();
    await refused(w.rowsOf(run, source, undefined, { organization_id: 2, store_id: 5, user_id: 11 }), 404, 'IMPORT_RUN_NOT_FOUND');
    w.mem.tables.import_tables[0].unsupported_kind = SETTLED_PAYROLL.kind;
    await refused(w.rowsOf(run, source), 403);
    await expect(w.rowsOf(run, source, ['store:imports:read', 'store:payroll:runs:read'])).resolves.toHaveLength(1);
  });

  it.each(['cancelled', 'expired'])('%s no deja la copia, con todas sus versiones', async (status) => {
    const { w, run, source, key } = await kept();
    w.bucket.seed(key, Buffer.from('versión vieja'));
    await w.finish(run, status);
    expect(w.bucket.versionsOf(key)).toHaveLength(0);
    expect(w.rowOf('import_sources', source.id)).toMatchObject({ archive_key: null, archive_rows_key: null });
  });

  it('S3 caído al cancelar: el barrido la borra después', async () => {
    const { w, run, key } = await kept();
    w.hooks.before = (_name, input) => {
      if (String(input.Key ?? input.Prefix).includes('.rows.')) throw new Error('S3 unavailable');
    };
    await w.finish(run, 'cancelled');
    expect(w.bucket.versionsOf(key)).toHaveLength(1);
    w.hooks.before = undefined;
    await w.release.sweep(new Date(Date.now() + 6 * 3_600_000));
    expect(w.archiveKeys()).toEqual([]);
  });

  it('eliminar el original borra las dos; si las filas no se pudieron borrar, nada queda marcado y se repite', async () => {
    const { w, run, source, key } = await kept();
    await w.finish(run, 'completed');
    w.bucket.seed(key, Buffer.from('versión vieja'));
    const remove = () => w.as(['store:imports:read'], () => w.archive.remove(run.public_id, String(source.id), 'ELIMINAR'));
    w.hooks.before = (_name, input) => {
      if (String(input.Key ?? input.Prefix).includes('.rows.')) throw new Error('S3 unavailable');
    };
    await refused(remove(), 503);
    expect(w.rowOf('import_sources', source.id).archive_deleted_at).toBeNull();
    w.hooks.before = undefined;
    await remove();
    expect(w.archiveKeys()).toEqual([]);
    expect(w.rowOf('import_sources', source.id).archive_deleted_at).toBeInstanceOf(Date);
    await refused(w.rowsOf(run, source), 404, 'IMPORT_SOURCE_NOT_FOUND');
  });

  it('las filas de los lotes se van con la copia de trabajo; las guardadas quedan', async () => {
    jest.useFakeTimers({ now: T0, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'queueMicrotask'] });
    try {
      const { w, run, source, key } = await kept();
      expect(w.bucket.liveKeys().filter((k) => k.includes('/pages/'))).toHaveLength(1);
      Object.assign(w.rowOf('import_runs', run.id), { status: 'completed', completed_at: hours(1) });
      jest.setSystemTime(hours(24 * 30));
      await w.cleanup.sweep(new Date());
      expect(w.bucket.liveKeys().filter((k) => k.startsWith('imports/'))).toEqual([]);
      expect(w.bucket.versionsOf(key)).toHaveLength(1);
      expect(await w.rowsOf(run, source)).toEqual([row(1)]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('Lo escrito a mano en un reintento (u6-23)', () => {
  /** A loaded import with a copy of its rows and a retry that holds it, with one of its tables written by hand. */
  const retry = async () => {
    const w = world();
    const parent = w.run();
    const source = await w.read(parent, [{ pages: [1], rows: [row(1), row(2)] }]);
    w.manual(parent, source, [['A-1', 'Café']]);
    await w.confirm(parent);
    await w.finish(parent, 'completed');
    const kept = w.rowOf('import_sources', source.id);
    const child = w.run({ parent_run_id: parent.id });
    const inherited = w.source(child, FILE, {
      s3_key: null,
      storage_status: 'deleted',
      ai_batches: null,
      ...Object.fromEntries(['archive_key', 'archive_version_id', 'archived_at', 'archive_rows_key'].map((k) => [k, kept[k]])),
    });
    w.manual(child, inherited, [['A-1', 'Café']], { row_ledger: { received: 1, first_row: 1, last_row: 1, discarded: [], retry: true } });
    return { w, parent, source, child, inherited, parentKey: importRowsArchiveKey(parent, source.id), ownKey: importRowsArchiveKey(child, inherited.id) };
  };
  const texts = (rows: ImportReadRow[]) => rows.map((r) => [r.table_key, r.cells[0]]);

  it('sin tablas nuevas usa la copia de la importación de origen, sin escribir otra', async () => {
    const { w, child, inherited, parentKey, ownKey } = await retry();
    await w.confirm(child);
    expect(w.rowOf('import_sources', inherited.id).archive_rows_key).toBe(parentKey);
    expect(w.bucket.versionsOf(ownKey)).toEqual([]);
  });

  it('con una tabla nueva guarda la suya con las de origen, también al repetir tras un fallo; eliminar el original se lleva las dos', async () => {
    const { w, parent, source, child, inherited, parentKey, ownKey } = await retry();
    w.manual(child, inherited, [['B-1', 'Té']], { table_key: 'm2' });
    w.hooks.before = (name, input) => {
      if (name === 'PutObjectCommand' && input.Key === ownKey) throw new Error('S3 unavailable');
    };
    await refused(w.confirm(child), 503);
    w.hooks.before = undefined;
    await w.confirm(child);
    expect(texts(await w.rowsOf(child, inherited))).toEqual([['ai-p1', 'Línea 1'], ['ai-p1', 'Línea 2'], ['m1', 'A-1'], ['m2', 'B-1']]);
    expect(texts(await w.rowsOf(parent, source))).toEqual([['ai-p1', 'Línea 1'], ['ai-p1', 'Línea 2'], ['m1', 'A-1']]);
    expect(w.bucket.versionsOf(parentKey)).toHaveLength(1);

    await w.finish(child, 'completed');
    await w.as(['store:imports:read'], () => w.archive.remove(parent.public_id, String(source.id), 'ELIMINAR'));
    expect(w.archiveKeys()).toEqual([]);
  });

  it('una fila agregada a la tabla que ya venía queda en la copia y en el recuento, también al repetir tras un fallo (u5-34)', async () => {
    const { w, parent, source, child, inherited, ownKey } = await retry();
    const table = w.mem.tables.import_tables.find((t) => t.run_id === child.id && t.table_key === 'm1')!;
    const add = (row_number: number, sku: string) =>
      w.mem.insert('import_staging_rows', {
        id: BigInt(90_000 + row_number), run_id: child.id, store_id: child.store_id, table_id: table.id, row_number, raw: { cells: ['', ''], edits: { '0': sku, '1': 'Pan' } },
      });
    add(2, 'A-2');
    w.hooks.before = (name, input) => {
      if (name === 'PutObjectCommand' && input.Key === ownKey) throw new Error('S3 unavailable');
    };
    await refused(w.confirm(child), 503);
    w.hooks.before = undefined;
    add(3, 'A-3');
    await w.confirm(child);
    expect(texts(await w.rowsOf(child, inherited))).toEqual([['ai-p1', 'Línea 1'], ['ai-p1', 'Línea 2'], ['m1', 'A-1'], ['m1', 'A-2'], ['m1', 'A-3']]);
    expect(texts(await w.rowsOf(parent, source))).toEqual([['ai-p1', 'Línea 1'], ['ai-p1', 'Línea 2'], ['m1', 'A-1']]);
    expect(table.row_ledger).toMatchObject({ received: 3, first_row: 1, last_row: 3, retry: true });
  });

  it('cancelado sin tablas nuevas: suelta las de origen sin borrarlas, y el barrido no lo vuelve a encontrar', async () => {
    const { w, source, child, inherited, parentKey } = await retry();
    await w.finish(child, 'cancelled');
    expect(w.rowOf('import_sources', inherited.id).archive_rows_key).toBeNull();
    expect(w.rowOf('import_sources', source.id).archive_rows_key).toBe(parentKey);
    expect(w.bucket.versionsOf(parentKey)).toHaveLength(1);
    const visited = jest.spyOn(w.release, 'releaseRun');
    await w.release.sweep(new Date(Date.now() + 6 * 3_600_000));
    expect(visited).not.toHaveBeenCalled();
  });

  it('cancelado con S3 caído: el barrido borra las suyas y deja las de origen', async () => {
    const { w, child, inherited, parentKey, ownKey } = await retry();
    w.manual(child, inherited, [['B-1', 'Té']], { table_key: 'm2' });
    await w.confirm(child);
    w.hooks.before = (_name, input) => {
      if (String(input.Key ?? input.Prefix).includes('.rows.')) throw new Error('S3 unavailable');
    };
    await w.finish(child, 'cancelled');
    w.hooks.before = undefined;
    expect(w.bucket.versionsOf(ownKey)).toHaveLength(1);
    await w.release.sweep(new Date(Date.now() + 6 * 3_600_000));
    expect(w.bucket.versionsOf(ownKey)).toEqual([]);
    expect(w.bucket.versionsOf(parentKey)).toHaveLength(1);
  });
});

it('una tabla de un PDF leído sin IA cuyas filas nadie guardó no se carga (u6-23)', async () => {
  const w = world();
  const run = w.run();
  const source = await w.read(run, [{ pages: [1], rows: [row(1)] }]);
  w.mem.insert('import_tables', { id: BigInt(9999), run_id: run.id, store_id: run.store_id, source_id: source.id, table_key: 'p2', target_key: 'products', is_manual: false, column_map: [] });
  await refused(w.confirm(run), 409, 'IMPORT_RUN_STATE_CONFLICT');
  expect(w.launcher.launch).not.toHaveBeenCalled();
  const dedup_id = importAiBatchDedupId(run.public_id, source.id, 2, 1);
  await writeReadBatch(w.s3, run, dedup_id, [row(1, 2, 'Texto', 'p2')]);
  w.rowOf('import_sources', source.id).ai_batches.push({ pages: [2], status: 'saved', mode: 'text', dedup_id, calls: 0 });
  await w.confirm(run);
  expect((await w.rowsOf(run, source)).map((r) => r.table_key)).toEqual(['ai-p1', 'p2']);

  // A retry brings the table without the batches: its parent already answered for them.
  await w.finish(run, 'completed');
  const { archive_key, archive_version_id, archived_at, archive_rows_key } = w.rowOf('import_sources', source.id);
  const child = w.run({ parent_run_id: run.id });
  const copy = w.source(child, FILE, { s3_key: null, storage_status: 'deleted', ai_batches: null, archive_key, archive_version_id, archived_at, archive_rows_key });
  w.mem.insert('import_tables', { id: BigInt(9998), run_id: child.id, store_id: child.store_id, source_id: copy.id, table_key: 'p2', target_key: 'products', is_manual: false, column_map: [] });
  await expect(w.confirm(child)).resolves.toMatchObject({ status: 'queued' });
});

it('eliminar el original mientras se guardan sus filas no deja ninguna copia (u6-23)', async () => {
  const w = world();
  const run = w.run();
  const source = await w.read(run, [{ pages: [1], rows: [row(1)] }]);
  const key = importRowsArchiveKey(run, source.id);
  w.hooks.before = (name, input) => {
    if (name === 'PutObjectCommand' && input.Key === key) w.rowOf('import_sources', source.id).archive_deleted_at = new Date();
  };
  await refused(w.confirm(run), 409);
  expect(w.bucket.versionsOf(key)).toEqual([]);
});

describe('Recuento de lo leído (§18.1)', () => {
  it('suma cada lote y no cuenta las filas que la persona agregó entre dos', () => {
    const first = appendReadRows(null, 1, 3);
    expect(first).toEqual({ received: 3, first_row: 1, last_row: 3, discarded: [] });
    expect(appendReadRows(first, 5, 2)).toEqual({ received: 5, first_row: 1, last_row: 6, discarded: [], other_part: [{ from: 4, to: 4 }] });
    expect(appendReadRows(first, 4, 0)).toBe(first);
    expect(appendReadRows(null, 1, 0)).toMatchObject({ received: 0, first_row: null });
  });

  it('un lote que no se terminó deja el recuento como estaba', () => {
    const first = appendReadRows(null, 1, 3);
    expect(dropReadRows(appendReadRows(first, 4, 2), 3)).toEqual(first);
    expect(dropReadRows(appendReadRows(first, 5, 2), 4)).toEqual(first);
    expect(dropReadRows(first, 0)).toMatchObject({ received: 0, first_row: null, last_row: null });
    expect(dropReadRows(null, 0)).toBeNull();
  });

  it('las filas que pasan a otra tabla se cuentan allá, una sola vez', () => {
    const ledger = appendReadRows(null, 1, 6);
    const moved = moveReadRows(ledger, [5, 2, 3])!;
    expect(moved).toEqual({ received: 3, first_row: 1, last_row: 6, discarded: [], other_part: [{ from: 2, to: 3 }, { from: 5, to: 5 }] });
    expect(moveReadRows(moved, [3, 4, 9])).toMatchObject({ received: 2, other_part: [{ from: 2, to: 5 }] });
    expect(moveReadRows(ledger, [])).toBe(ledger);
    expect(moveReadRows(null, [1])).toBeNull();
  });

  describe('filas que la persona agregó a una tabla leída (u5-43)', () => {
    const read = appendReadRows(null, 1, 3);

    it('se cuentan una vez, después de las leídas; confirmar otra vez vuelve a contar desde lo que se leyó', () => {
      const once = addWrittenRows(read, [4, 6]);
      expect(once).toMatchObject({ received: 5, first_row: 1, last_row: 6, other_part: [{ from: 5, to: 5 }] });
      expect(readLedgerOf(once)).toEqual(read);
      expect(addWrittenRows(once, [4, 6])).toEqual(once);
      expect(addWrittenRows(once, [4])).toMatchObject({ received: 4, last_row: 4 });
      expect(addWrittenRows(once, [])).toEqual(read);
    });

    it('un número que ya es de lo leído no suma; uno que cayó en lo que pasó a la otra parte, sí', () => {
      expect(addWrittenRows(read, [2])).toEqual(read);
      const cut = { ...read, received: 2, last_row: 4, other_part: [{ from: 3, to: 4 }] };
      expect(addWrittenRows(cut, [4])).toMatchObject({ received: 3, last_row: 4, other_part: [{ from: 3, to: 3 }] });
    });

    it('volver a leer o quitar filas de la tabla sigue desde el recuento de lo leído', () => {
      const once = addWrittenRows(read, [4]);
      expect(appendReadRows(once, 4, 2)).toEqual(appendReadRows(read, 4, 2));
      expect(moveReadRows(once, [3])).toEqual(moveReadRows(read, [3]));
    });
  });

  it('las filas escritas a mano llevan sus propios números', () => {
    expect(ledgerOfRows([])).toMatchObject({ received: 0, first_row: null });
    expect(ledgerOfRows([1, 2, 5])).toEqual({ received: 3, first_row: 1, last_row: 5, discarded: [], other_part: [{ from: 3, to: 4 }] });
  });
});
