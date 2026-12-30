/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ImportAiBatch } from '../contracts/imports-contract';
import { MemoryDb, memoryPrisma } from '../staging/testing/staging-memory.double';
import { dropHalfBatch, dropUnfinishedPages, isEmptiedTable, withUnsolvedPages } from './import-half-read';

/**
 * u6-23 (de u5-29) · lo que queda de una página que la IA no terminó de leer.
 *
 * Como dueño de una tienda, quiero que una foto que quedó a medio leer no
 * cargue la mitad de sus filas, para no registrar una compra incompleta.
 *
 * Pasos en pantalla: subir la foto de una factura larga → la lectura se
 * detiene a la mitad → «Seguir sin IA» → Revisar no muestra filas de esa foto.
 */

const RUN = 1;
const STORE = 7;
const SOURCE = 11;
const mine = { run_id: RUN, store_id: STORE };

function build() {
  const db = new MemoryDb();
  const table = (table_key: string, over: Record<string, unknown> = {}) =>
    db.insert('import_tables', { ...mine, source_id: SOURCE, table_key, ...over });
  const rows = (t: any, page: number, from: number, to: number, by: 'ai' | 'person' = 'ai') => {
    for (let n = from; n <= to; n += 1) {
      db.insert('import_staging_rows', {
        ...mine,
        table_id: t.id,
        row_number: n,
        row_ref: by === 'ai' ? `${SOURCE}:p${page}:f${n}` : `${SOURCE}:${t.table_key}:${n}`,
      });
    }
  };
  const numbers = (t: any) => db.rows('import_staging_rows', { table_id: t.id }).map((r) => r.row_number);
  const keys = () => db.rows('import_tables').map((t) => t.table_key);
  return { db, prisma: memoryPrisma(db), table, rows, numbers, keys };
}

const batch = (over: Partial<ImportAiBatch>): ImportAiBatch => ({
  pages: [1],
  mode: 'strip',
  estimate: 100,
  tokens_in: 60,
  tokens_out: 40,
  calls: 1,
  dedup_id: 'x',
  status: 'saved',
  ...over,
});
const ledger = (last: number) => ({ received: last, first_row: 1, last_row: last, discarded: [] });
const pair = (page: number, key: string, value: string) => ({ key, value, row_ref: `${SOURCE}:p${page}:f1` });

describe('un lote que murió escribiendo', () => {
  it('se van sus filas y las tablas que solo él abrió, con sus tarjetas; lo que leyó la otra parte de la foto sigue igual', async () => {
    const w = build();
    const first = w.table('ai-p1', { column_map: [{ header: 'Producto' }], row_ledger: ledger(5) });
    w.rows(first, 1, 1, 5);
    const second = w.table('ai-p1-t2', { column_map: [{ header: 'Impuesto' }], row_ledger: ledger(2) });
    w.rows(second, 1, 1, 2);
    w.db.insert('import_decisions', { ...mine, table_id: second.id, kind: 'target' });
    const half = batch({
      status: 'in_flight',
      staged_from: [{ table_key: 'ai-p1', after: 3, opened: false }, { table_key: 'ai-p1-t2', after: 0, opened: true }],
    });

    await dropHalfBatch(w.prisma, mine, { id: SOURCE, ai_batches: [batch({}), half] }, half);

    expect(w.keys()).toEqual(['ai-p1']);
    expect(w.numbers(first)).toEqual([1, 2, 3]);
    expect(first).toMatchObject({ column_map: [{ header: 'Producto' }], row_ledger: { received: 3, last_row: 3 } });
    expect(w.db.rows('import_decisions')).toEqual([]);
  });

  it('los totales de la página 3 que quedaron en la tabla de la página 2 se van con ella', async () => {
    const w = build();
    const list = w.table('ai-p1', { document_header: [pair(1, 'Factura', 'FE-1')] });
    const boxed = w.table('ai-p2', {
      document_header: { detected: [pair(2, 'NIT', '900'), pair(3, 'Total', '2.000')], assigned: { date: { value: '2026-12-01' } }, check: { ok: true } },
    });
    const only = w.table('ai-p2-t2', { document_header: [pair(3, 'IVA', '19')] });
    const half = batch({ pages: [3], status: 'in_flight', staged_from: [] });

    await dropHalfBatch(w.prisma, mine, { id: SOURCE, ai_batches: [batch({ pages: [1, 2] }), half] }, half);

    expect(list.document_header).toEqual([pair(1, 'Factura', 'FE-1')]);
    // What the person assigned stays; the check was of data that is gone.
    expect(boxed.document_header).toEqual({ detected: [pair(2, 'NIT', '900')], assigned: { date: { value: '2026-12-01' } } });
    expect(only.document_header).toBeNull();
  });

  it('uno que no llegó a escribir no toca nada; uno anterior a este cambio limpia como antes', async () => {
    const w = build();
    const table = w.table('ai-p1', { column_map: [{ header: 'Producto' }] });
    w.rows(table, 1, 1, 2);
    const early = batch({ status: 'in_flight' });
    await dropHalfBatch(w.prisma, mine, { id: SOURCE, ai_batches: [early] }, early);
    expect(w.numbers(table)).toEqual([1, 2]);

    const old = batch({ status: 'in_flight', staged_from: [{ table_key: 'ai-p1', after: 0 }] });
    await dropHalfBatch(w.prisma, mine, { id: SOURCE, ai_batches: [batch({}), old] }, old);
    expect(w.numbers(table)).toEqual([]);
    expect(table.column_map).toEqual([]);
    await dropHalfBatch(w.prisma, mine, { id: SOURCE, ai_batches: [old] }, old);
    expect(w.keys()).toEqual([]);
  });

  it('solo en su importación y su tienda', async () => {
    const w = build();
    const other = w.table('ai-p1', { store_id: 8 });
    const half = batch({ status: 'in_flight', staged_from: [{ table_key: 'ai-p1', after: 0, opened: true }] });
    await dropHalfBatch(w.prisma, mine, { id: SOURCE, ai_batches: [half] }, half);
    expect(w.db.rows('import_tables')).toEqual([other]);
  });
});

describe('una página que se respondió sin terminar de leerla', () => {
  const halfPhoto = () => {
    const w = build();
    const read = w.table('ai-p1', { row_count: 20, row_ledger: ledger(20) });
    w.rows(read, 1, 1, 20);
    const mixed = w.table('ai-p1-t2', { row_count: 3, row_ledger: ledger(2) });
    w.rows(mixed, 1, 1, 2);
    w.rows(mixed, 1, 3, 3, 'person');
    const manual = w.table('m1', { is_manual: true });
    w.rows(manual, 1, 1, 4, 'person');
    const another = w.table('ai-p10');
    w.rows(another, 10, 1, 1);
    const ai_batches = [batch({ dedup_id: 'one' }), batch({ dedup_id: 'ten', pages: [10] })];
    return { w, read, mixed, manual, another, source: { id: SOURCE, ai_batches } };
  };

  it('se va de Revisar lo que la IA leyó y queda lo que escribió la persona; lo leído y pagado se sigue contando (u5-34)', async () => {
    const { w, read, mixed, manual, another, source } = halfPhoto();
    w.db.insert('import_decisions', { ...mine, table_id: read.id, kind: 'target' });
    expect(await dropUnfinishedPages(w.prisma, mine, source, [1])).toEqual([1]);

    expect(w.numbers(read)).toEqual([]);
    expect(read).toMatchObject({ status: 'skipped', row_count: 0, row_ledger: ledger(20) });
    // Nobody is asked about a table without rows.
    expect(w.db.rows('import_decisions')).toEqual([]);
    expect(isEmptiedTable(read as any)).toBe(true);
    expect(w.numbers(mixed)).toEqual([3]);
    expect(mixed).toMatchObject({ row_count: 1, row_ledger: ledger(2) });
    expect(isEmptiedTable(mixed as any)).toBe(false);
    expect(w.numbers(manual)).toEqual([1, 2, 3, 4]);
    expect(w.numbers(another)).toEqual([1]);
    // What was paid is still what was read: the kept copy takes it from here.
    expect(source.ai_batches.map((b) => b.status)).toEqual(['saved', 'saved']);
  });

  it('una hoja que la persona ya había dejado por fuera, y se queda sin filas, tampoco se puede volver a importar (u5-34)', async () => {
    const { w, read, source } = halfPhoto();
    read.status = 'skipped';
    await dropUnfinishedPages(w.prisma, mine, source, [1]);
    expect(isEmptiedTable(read as any)).toBe(true);
  });

  it('queda anotado si ya se había preguntado a dónde va, también cuando la pregunta estaba en otra página de su factura; si nadie preguntó, no (u5-59)', async () => {
    const askedOf = (t: any) => (t.decided_by as any).target_asked;
    const own = halfPhoto();
    own.w.db.insert('import_decisions', { ...mine, table_id: own.read.id, kind: 'target', status: 'open' });
    await dropUnfinishedPages(own.w.prisma, mine, own.source, [1]);
    expect(askedOf(own.read)).toBe(true);

    const columns = [{ column_index: 0, header: 'Código', field: null }];
    const pages = (kind: string) => {
      const w = build();
      const [first, second] = [1, 2].map((page) => {
        const t = w.table(`ai-p${page}`, { row_count: 1, column_map: columns, is_manual: false });
        w.rows(t, page, 1, 1);
        return t;
      });
      w.db.insert('import_decisions', { ...mine, table_id: first.id, kind, status: 'obsolete' });
      return { w, first, second, source: { id: SOURCE, ai_batches: [batch({ pages: [2] })] } };
    };
    for (const [kind, asked] of [['target', true], ['column', undefined]] as const) {
      const { w, first, second, source } = pages(kind);
      await dropUnfinishedPages(w.prisma, mine, source, [2]);
      expect(isEmptiedTable(second as any)).toBe(true);
      expect(askedOf(second)).toBe(asked);
      expect(first.decided_by).toBeNull();
    }
  });

  it('una página de la que no se leyó nada no toca ninguna tabla', async () => {
    const { w, source } = halfPhoto();
    const before = structuredClone(w.db.rows('import_tables'));
    expect(await dropUnfinishedPages(w.prisma, mine, source, [2])).toEqual([]);
    expect(w.db.rows('import_tables')).toEqual(before);
  });

  it('una página por resolver se agrega una sola vez y no cambia el motivo que ya tenía', () => {
    expect(withUnsolvedPages([{ page: 3, code: 'timeout' }], [3, 4])).toEqual([{ page: 3, code: 'timeout' }, { page: 4, code: 'skipped' }]);
    expect(withUnsolvedPages(null, [1])).toEqual([{ page: 1, code: 'skipped' }]);
  });
});
