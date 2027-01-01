/* eslint-disable @typescript-eslint/no-explicit-any */
import { Prisma } from '@prisma/client';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { rowsToLoad } from '../split/import-split-notice';
import { IMPORT_LOOKUPS, ImportStagingRepository, type StagingInsertRow } from './import-staging.repository';

/**
 * u2-04 · the raw SQL of the staging on real Postgres (§3.1 etapa 5, §4.3,
 * §4.5): idempotent writes (`ON CONFLICT DO NOTHING`), the batched relation
 * resolver with the tenant explicit, in-file duplicates with `GROUP BY` and
 * the live-staging budget. Two stores of different organizations; everything
 * rolls back.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

const tenantOf = (s: HarnessStore) => ({ store_id: s.store_id, organization_id: s.organization_id });

const rows = (from: number, to: number, key = (i: number) => `SKU-${i}`): StagingInsertRow[] =>
  Array.from({ length: to - from + 1 }, (_, k) => {
    const i = from + k;
    return { row_ref: `1:s1:${i}`, row_number: i, group_key: `1:s1:${i}`, raw: { cells: [key(i), `P ${i}`] }, data: { sku: key(i) } };
  });

async function sourceOf(h: TwoStoreHarness, run: HarnessRun): Promise<number> {
  const found = await h.tx.$queryRawUnsafe<{ source_id: number }[]>(
    'SELECT source_id FROM import_tables WHERE id = $1',
    run.table_id,
  );
  return Number(found[0].source_id);
}

describeTwoStores('ImportStagingRepository · Postgres', () => {
  afterAll(() => closeTwoStoreHarness());

  it('retomar tras cortar en 4.000 deja 10.000 filas y una sola import_tables por table_key', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a, { status: 'analyzing' });
      const source = await sourceOf(h, run);
      const table = { source_id: source, table_key: 's9', locator: 'Hoja 9', layout: 'grid' as const };
      const t1 = await repo.ensureTable(tenantOf(h.a), run.id, table, ['analyzing']);
      for (let i = 1; i <= 4_000; i += 1_000) {
        await repo.insertChunk(tenantOf(h.a), run.id, t1!, rows(i, i + 999), ['analyzing']);
      }
      // the worker dies here; the retry finds the same table and resumes
      const t2 = await repo.ensureTable(tenantOf(h.a), run.id, table, ['analyzing']);
      expect(t2).toBe(t1);
      const from = await repo.maxRowNumber(tenantOf(h.a), run.id, t2!);
      expect(from).toBe(4_000);
      let inserted = 0;
      for (let i = from - 499; i <= 10_000; i += 1_000) {
        inserted += await repo.insertChunk(tenantOf(h.a), run.id, t2!, rows(i, Math.min(i + 999, 10_000)), ['analyzing']);
      }
      expect(inserted).toBe(6_000);
      const [{ n }] = await h.tx.$queryRawUnsafe<{ n: number }[]>(
        'SELECT count(*)::int AS n FROM import_staging_rows WHERE table_id = $1',
        t2,
      );
      expect(n).toBe(10_000);
      const [{ tables }] = await h.tx.$queryRawUnsafe<{ tables: number }[]>(
        `SELECT count(*)::int AS tables FROM import_tables WHERE run_id = $1 AND table_key = 's9'`,
        run.id,
      );
      expect(tables).toBe(1);
      // no false duplicates once match keys are set
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET match_key = lower(data->>'sku') WHERE table_id = $1`, t2);
      expect(await repo.duplicateGroups(tenantOf(h.a), run.id, t2!)).toEqual([]);
    });
  });

  it('un run cancelado no recibe filas ni tablas (escritura condicionada al estado)', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a, { status: 'cancelled' });
      const source = await sourceOf(h, run);
      expect(await repo.ensureTable(tenantOf(h.a), run.id, { source_id: source, table_key: 's2', locator: null, layout: null }, ['analyzing'])).toBeNull();
      expect(await repo.insertChunk(tenantOf(h.a), run.id, BigInt(run.table_id), rows(1, 5), ['analyzing'])).toBe(0);
      // and a run of store A is not writable with the tenant of store B
      const live = await h.createRun(h.a, { status: 'analyzing' });
      expect(await repo.insertChunk(tenantOf(h.b), live.id, BigInt(live.table_id), rows(1, 5), ['analyzing'])).toBe(0);
    });
  });

  it('GROUP BY match_key encuentra los duplicados del archivo, sin filas excluidas', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a, { status: 'analyzing' });
      const t = BigInt(run.table_id);
      await repo.insertChunk(tenantOf(h.a), run.id, t, rows(1, 6, (i) => (i <= 3 ? 'SKU-A' : i === 4 ? 'SKU-B' : 'SKU-C')), ['analyzing']);
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET match_key = lower(data->>'sku') WHERE table_id = $1`, t);
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET excluded = true WHERE table_id = $1 AND row_number = 6`, t);
      const groups = await repo.duplicateGroups(tenantOf(h.a), run.id, t);
      expect(groups).toEqual([{ match_key: 'sku-a', count: 3, first_row: 1, last_row: 3 }]);
      expect(await repo.duplicateGroups(tenantOf(h.a), run.id, t, ['sku-c'])).toEqual([]);
      // the tenant of another store sees nothing
      expect(await repo.duplicateGroups(tenantOf(h.b), run.id, t)).toEqual([]);
    });
  });

  it('errorReasons cuenta cada motivo en toda la tabla y rowsWithReason encuentra justo esas filas (u5-31)', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a, { status: 'analyzing' });
      const t = BigInt(run.table_id);
      const base = await repo.maxRowNumber(tenantOf(h.a), run.id, t);
      await repo.insertChunk(tenantOf(h.a), run.id, t, rows(base + 1, base + 6), ['analyzing']);
      const say = (n: number, issues: object[], more = '') =>
        h.tx.$executeRawUnsafe(
          `UPDATE import_staging_rows SET action = 'error', status = 'error', errors = $3::jsonb ${more} WHERE table_id = $1 AND row_number = $2`,
          t, base + n, JSON.stringify(issues),
        );
      const issue = (code: string, message: string, field?: string, severity = 'error') => ({ code, message, severity, ...(field ? { field } : {}) });
      await say(1, [issue('invalid', 'Fila incompleta'), issue('invalid', 'Precio inválido', 'price')]);
      await say(2, [issue('invalid', 'Precio inválido', 'price'), issue('invalid', 'Precio inválido', 'price')]);
      await say(3, [issue('account_missing', '1 no está', 'code')]);
      await say(4, [issue('account_missing', '2 no está', 'code')]);
      await say(5, [issue('invalid', 'Fila incompleta')], ', excluded = true');
      await say(6, [issue('invalid', 'Solo un aviso', undefined, 'warning')]);
      const ids = await h.tx.$queryRawUnsafe<{ id: bigint; row_number: number }[]>('SELECT id, row_number FROM import_staging_rows WHERE table_id = $1', t);
      const id = (n: number) => BigInt(ids.find((r) => Number(r.row_number) === base + n)!.id);

      expect(await repo.errorReasons(tenantOf(h.a), run.id, t, ['account_missing'], 50)).toEqual({ total: 4, reasons: [
        { code: 'invalid', field: 'price', message: 'Precio inválido', count: 2, row_id: id(1) },
        { code: 'invalid', field: null, message: 'Fila incompleta', count: 1, row_id: id(1) },
        { code: 'account_missing', field: 'code', message: '1 no está', count: 1, row_id: id(3) },
        { code: 'account_missing', field: 'code', message: '2 no está', count: 1, row_id: id(4) },
      ] });
      // The list is cut, not the number of reasons.
      expect(await repo.errorReasons(tenantOf(h.a), run.id, t, ['account_missing'], 1)).toMatchObject({ total: 4, reasons: [{ field: 'price' }] });
      const found = (field: string | null, code = 'invalid', message?: string) => repo.rowsWithReason(tenantOf(h.a), run.id, t, { code, field, message });
      expect(await found(null)).toEqual([id(1)]);
      expect(await found('price')).toEqual([id(1), id(2)]);
      expect(await found('code', 'account_missing', '2 no está')).toEqual([id(4)]);
      // The tenant of another store sees nothing.
      expect(await repo.errorReasons(tenantOf(h.b), run.id, t, [], 50)).toEqual({ total: 0, reasons: [] });
      expect(await repo.rowsWithReason(tenantOf(h.b), run.id, t, { code: 'invalid', field: null })).toEqual([]);
    });
  });

  it('el resolvedor por lotes solo encuentra el SKU en la tienda del run', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      await h.insert('products', { store_id: h.b.store_id, sku: 'SOLO-B', name: 'De la tienda B', state: 'active' });
      const spec = IMPORT_LOOKUPS.products;
      expect((await repo.lookup(spec, tenantOf(h.a), ['solo-b'])).size).toBe(0);
      const inB = await repo.lookup(spec, tenantOf(h.b), ['solo-b', 'otro']);
      expect(inB.get('solo-b')).toMatchObject({ label: 'De la tienda B', inactive: false });
      expect(inB.has('otro')).toBe(false);
    });
  });

  it('una cuenta desactivada por el deshacer del importador se reconoce (revertedCreations)', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a);
      await h.insert('import_run_items', {
        run_id: run.id,
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        table_id: run.table_id,
        entity: 'chart_of_accounts',
        entity_id: 4242,
        action: 'created',
        revert_status: 'reverted',
      });
      expect([...(await repo.revertedCreations(tenantOf(h.a), 'chart_of_accounts', [4242, 1]))]).toEqual([4242]);
      expect((await repo.revertedCreations(tenantOf(h.b), 'chart_of_accounts', [4242])).size).toBe(0);
    });
  });

  it('el cupo vivo cuenta solo runs vivos de la tienda', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const ready = await h.createRun(h.a, { status: 'ready' });
      const partial = await h.createRun(h.a, { status: 'partial' });
      const other = await h.createRun(h.b, { status: 'ready' });
      const current = await h.createRun(h.a, { status: 'analyzing' });
      await repo.insertChunk(tenantOf(h.a), ready.id, BigInt(ready.table_id), rows(1, 30), ['ready']);
      await repo.insertChunk(tenantOf(h.a), partial.id, BigInt(partial.table_id), rows(1, 20), ['partial']);
      await repo.insertChunk(tenantOf(h.b), other.id, BigInt(other.table_id), rows(1, 10), ['ready']);
      await repo.insertChunk(tenantOf(h.a), current.id, BigInt(current.table_id), rows(1, 5), ['analyzing']);
      const live = await repo.liveStagingRuns(tenantOf(h.a), current.id);
      expect(live.map((r) => [r.public_id, r.rows])).toEqual([[ready.public_id, 30]]);
      expect(await rowsToLoad(h.tx as never, current.id)).toBe(5);
      // The row cap counts only rows that would load: not excluded, table not ignored.
      await h.tx.$executeRawUnsafe(
        'UPDATE import_staging_rows SET excluded = true WHERE run_id = $1 AND row_number = 1',
        current.id,
      );
      expect(await rowsToLoad(h.tx as never, current.id)).toBe(4);
      await h.tx.$executeRawUnsafe("UPDATE import_tables SET status = 'skipped' WHERE id = $1", BigInt(current.table_id));
      expect(await rowsToLoad(h.tx as never, current.id)).toBe(0);
    });
  });

  it('updateRows, conteos por tabla, ancho y valores de relación corren con el tenant explícito', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a, { status: 'analyzing' });
      const t = BigInt(run.table_id);
      await repo.insertChunk(tenantOf(h.a), run.id, t, rows(1, 3), ['analyzing']);
      const ids = await h.tx.$queryRawUnsafe<{ id: bigint }[]>('SELECT id FROM import_staging_rows WHERE table_id = $1 ORDER BY row_number', t);
      const n = await repo.updateRows(tenantOf(h.a), run.id, [
        { id: BigInt(ids[0].id), action: 'update', status: 'warning', existing_id: 7, match_key: 'k1', data: { sku: 'A', category: 'Bebidas' }, errors: [{ code: 'x', message: 'y', severity: 'warning' }] },
        { id: BigInt(ids[1].id), excluded: true, status: 'excluded', data: { sku: 'B', category: 'Aseo' } },
      ]);
      expect(n).toBe(2);
      // another store's tenant updates nothing
      expect(await repo.updateRows(tenantOf(h.b), run.id, [{ id: BigInt(ids[2].id), action: 'skip' }])).toBe(0);
      const counts = await repo.tableCounts(tenantOf(h.a), run.id);
      expect(counts.find((c) => c.excluded)?.n).toBe(1);
      expect(counts.find((c) => c.action === 'update')).toMatchObject({ status: 'warning', n: 1 });
      expect(await repo.maxWidth(tenantOf(h.a), run.id, t)).toBe(2);
      expect(await repo.distinctValues(tenantOf(h.a), run.id, t, 'category', 10)).toEqual(['bebidas']);
      expect([...(await repo.valuesInTables(tenantOf(h.a), run.id, [t], 'category', ['bebidas', 'aseo']))]).toEqual(['bebidas']);
      const [row] = await h.tx.$queryRawUnsafe<any[]>('SELECT existing_id, match_key FROM import_staging_rows WHERE id = $1', ids[0].id);
      expect(row).toMatchObject({ existing_id: 7, match_key: 'k1' });
      // Confidence of the row (u4-03): written, kept when it is not named, cleared with null.
      const confidence = async () =>
        (await h.tx.$queryRawUnsafe<{ c: string | null }[]>('SELECT extraction_confidence::text AS c FROM import_staging_rows WHERE id = $1', ids[0].id))[0].c;
      await repo.updateRows(tenantOf(h.a), run.id, [{ id: BigInt(ids[0].id), extraction_confidence: 0.5 }]);
      expect(await confidence()).toBe('0.500');
      await repo.updateRows(tenantOf(h.a), run.id, [{ id: BigInt(ids[0].id), status: 'valid' }]);
      expect(await confidence()).toBe('0.500');
      await repo.updateRows(tenantOf(h.a), run.id, [{ id: BigInt(ids[0].id), extraction_confidence: null }]);
      expect(await confidence()).toBeNull();
    });
  });

  it('los cuatro resolvedores (productos, cuentas, proveedores, clientes) son SQL válido y respetan el tenant', async () => {
    await withTwoStores(async (h) => {
      const entityB = await h.insert('accounting_entities', {
        organization_id: h.b.organization_id,
        store_id: h.b.store_id,
        scope: 'STORE',
        fiscal_scope: 'STORE',
        name: 'Entidad B',
      });
      const entities = new Map<number, number | null>([[h.b.store_id, entityB]]);
      const fiscal = { findFiscalAccountingEntityId: async (p: { store_id: number }) => entities.get(p.store_id) ?? null };
      const repo = new ImportStagingRepository(h.tx as any, fiscal as any);
      for (const spec of Object.values(IMPORT_LOOKUPS)) {
        await expect(repo.lookup(spec, tenantOf(h.a), ['no-existe'])).resolves.toEqual(new Map());
      }
      await h.insert('chart_of_accounts', {
        organization_id: h.b.organization_id,
        accounting_entity_id: entityB,
        code: '110505',
        name: 'Caja',
        is_active: false,
      });
      expect((await repo.lookup(IMPORT_LOOKUPS.chart_of_accounts, tenantOf(h.a), ['110505'])).size).toBe(0);
      expect((await repo.lookup(IMPORT_LOOKUPS.chart_of_accounts, tenantOf(h.b), ['110505'])).get('110505')).toMatchObject({
        inactive: true,
        before: { is_active: false },
      });
    });
  });
  it('cuentas: otra entidad contable de la MISMA organización no resuelve para la tienda', async () => {
    await withTwoStores(async (h) => {
      const entityA = await h.insert('accounting_entities', {
        organization_id: h.a.organization_id,
        store_id: h.a.store_id,
        scope: 'STORE',
        fiscal_scope: 'STORE',
        name: 'Entidad A',
      });
      // Another fiscal entity of the same organization (its PUC is not store A's).
      const other = await h.insert('accounting_entities', {
        organization_id: h.a.organization_id,
        scope: 'ORGANIZATION',
        fiscal_scope: 'ORGANIZATION',
        name: 'Otra entidad',
      });
      await h.insert('chart_of_accounts', { organization_id: h.a.organization_id, accounting_entity_id: other, code: '110505', name: 'Caja de otra', is_active: true });
      const fiscal = { findFiscalAccountingEntityId: async () => entityA };
      const repo = new ImportStagingRepository(h.tx as any, fiscal as any);
      expect((await repo.lookup(IMPORT_LOOKUPS.chart_of_accounts, tenantOf(h.a), ['110505'])).size).toBe(0);
      await h.insert('chart_of_accounts', { organization_id: h.a.organization_id, accounting_entity_id: entityA, code: '110505', name: 'Caja A', is_active: true });
      expect((await repo.lookup(IMPORT_LOOKUPS.chart_of_accounts, tenantOf(h.a), ['110505'])).get('110505')).toMatchObject({ label: 'Caja A' });
      // Without a fiscal entity there is nothing to match.
      const none = new ImportStagingRepository(h.tx as any, { findFiscalAccountingEntityId: async () => null } as any);
      expect((await none.lookup(IMPORT_LOOKUPS.chart_of_accounts, tenantOf(h.a), ['110505'])).size).toBe(0);
    });
  });

  /** One page of `updateRows` as Postgres runs it, with what it reads of the staging. */
  async function explained(h: TwoStoreHarness, store: HarnessStore, runId: number, updates: { id: bigint; status: string }[]) {
    let sent: Prisma.Sql | undefined;
    const client = { $executeRaw: async (sql: Prisma.Sql) => ((sent = sql), 0) };
    await new ImportStagingRepository(client as any).updateRows(tenantOf(store), runId, updates as any);
    const [found] = await h.tx.$queryRaw<{ 'QUERY PLAN': any[] }[]>(Prisma.sql`EXPLAIN (ANALYZE, FORMAT JSON) ${sent as Prisma.Sql}`);
    const scans: { index: string | null; read: number }[] = [];
    let pageReads = 0;
    let written = 0;
    const walk = (node: any): void => {
      if (node['Node Type'] === 'Function Scan') pageReads += node['Actual Loops'];
      if (node['Node Type'] === 'ModifyTable') written = node.Plans[0]['Actual Rows'];
      else if (node['Relation Name'] === 'import_staging_rows' || node['Node Type'] === 'Bitmap Index Scan') {
        const read = (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'];
        // A bitmap heap scan reads what its own index scan, below it, finds.
        scans.push({ index: node['Index Name'] ?? (node['Node Type'] === 'Bitmap Heap Scan' ? 'bitmap' : null), read });
      }
      for (const child of node.Plans ?? []) walk(child);
    };
    walk(found['QUERY PLAN'][0].Plan);
    return { scans, written, pageReads };
  }

  it('una página de 500 se busca por su llave aunque Postgres todavía crea que la tabla es pequeña (u2-14)', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const fill = (store: HarnessStore, run: HarnessRun, n: number) =>
        h.tx.$executeRawUnsafe(
          `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, group_key, data, raw, action, status, errors, created_at, updated_at)
           SELECT $1, $2, $3, $4, '1:s1:' || g, g, '1:s1:' || g, jsonb_build_object('sku', 'S' || g), jsonb_build_object('cells', ARRAY['S' || g, repeat('n', 80)]),
             'create', 'valid', '[]'::jsonb, now(), now() FROM generate_series(1, $5::int) g`,
          run.id, store.store_id, store.organization_id, run.table_id, n,
        );
      // What the statistics remember: a few small imports. Nobody analyses the table after them.
      for (let i = 0; i < 10; i += 1) await fill(h.b, await h.createRun(h.b, { status: 'ready' }), 20);
      await h.tx.$executeRawUnsafe('ANALYZE import_staging_rows');
      const run = await h.createRun(h.a, { status: 'analyzing' });
      const other = await h.createRun(h.a, { status: 'ready' });
      const foreign = await h.createRun(h.b, { status: 'ready' });
      await fill(h.a, run, 50_000);
      await fill(h.a, other, 40_000);
      await fill(h.b, foreign, 20_000);
      const page = async (from: HarnessRun, offset: number, limit = 500): Promise<bigint[]> =>
        (await h.tx.$queryRawUnsafe<{ id: bigint }[]>('SELECT id FROM import_staging_rows WHERE table_id = $1 ORDER BY row_number OFFSET $2 LIMIT $3', from.table_id, offset, limit)).map((r) => BigInt(r.id));
      const ids = await page(run, 30_000);

      const { scans, written, pageReads } = await explained(h, h.a, run.id, ids.map((id) => ({ id, status: 'warning' })));
      expect(written).toBe(500);
      // The page itself is gone over once, not again for each of its rows.
      expect(pageReads).toBe(1);
      expect(scans.length).toBeGreaterThan(0);
      for (const { index, read } of scans) {
        expect(['import_staging_rows_pkey', 'bitmap']).toContain(index);
        // The page, and at most the version of each row this same transaction already replaced.
        expect(read).toBeLessThanOrEqual(1_000);
      }

      // The same rows and only them, with the same count.
      const photo = () =>
        h.tx.$queryRawUnsafe<{ run_id: number; status: string; n: number }[]>(
          `SELECT run_id, status, count(*)::int AS n FROM import_staging_rows WHERE run_id = ANY($1::int[]) GROUP BY 1, 2 ORDER BY 1, 2`,
          [run.id, other.id, foreign.id],
        );
      const untouched = [{ run_id: other.id, status: 'valid', n: 40_000 }, { run_id: foreign.id, status: 'valid', n: 20_000 }];
      const mine = [{ run_id: run.id, status: 'valid', n: 49_500 }, { run_id: run.id, status: 'warning', n: 500 }];
      const byRun = (rows: { run_id: number; status: string }[]) => [...rows].sort((x, y) => x.run_id - y.run_id || x.status.localeCompare(y.status));
      expect(await photo()).toEqual(byRun([...mine, ...untouched]));
      const strangers = [...(await page(other, 0, 3)), ...(await page(foreign, 0, 3))];
      expect(await repo.updateRows(tenantOf(h.a), run.id, strangers.map((id) => ({ id, status: 'error' as const })))).toBe(0);
      expect(await repo.updateRows(tenantOf(h.b), run.id, ids.slice(0, 5).map((id) => ({ id, status: 'error' as const })))).toBe(0);
      expect(await photo()).toEqual(byRun([...mine, ...untouched]));
      // The same once Postgres knows how big the table is.
      await h.tx.$executeRawUnsafe('ANALYZE import_staging_rows');
      const known = await explained(h, h.a, run.id, ids.map((id) => ({ id, status: 'warning' })));
      expect([known.written, known.pageReads, known.scans.map((s) => s.index)]).toEqual([500, 1, ['import_staging_rows_pkey']]);
      // Of a mixed page, only its own rows.
      expect(await repo.updateRows(tenantOf(h.a), run.id, [...strangers, ids[0]].map((id) => ({ id, status: 'error' as const })))).toBe(1);
    });
  }, 120_000);

  it('clave compuesta con separador U+001F: updateRows (jsonb) y duplicateGroups (text) no fallan', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a, { status: 'analyzing' });
      const t = BigInt(run.table_id);
      await repo.insertChunk(tenantOf(h.a), run.id, t, rows(1, 3), ['analyzing']);
      const ids = await h.tx.$queryRawUnsafe<{ id: bigint }[]>('SELECT id FROM import_staging_rows WHERE table_id = $1 ORDER BY row_number', t);
      const key = 'cc\u001f123';
      const n = await repo.updateRows(
        tenantOf(h.a),
        run.id,
        ids.slice(0, 2).map((r) => ({ id: BigInt(r.id), match_key: key, data: { document_type: 'CC', document_number: '123' } })),
      );
      expect(n).toBe(2);
      expect(await repo.duplicateGroups(tenantOf(h.a), run.id, t, [key])).toEqual([{ match_key: key, count: 2, first_row: 1, last_row: 2 }]);
      const found = await h.tx.$queryRawUnsafe<{ id: bigint }[]>(
        'SELECT id FROM import_staging_rows WHERE table_id = $1 AND match_key = ANY($2::text[])',
        t,
        [key],
      );
      expect(found).toHaveLength(2);
    });
  });

  it('createdValues agrupa lo que traen las filas que crean, sin excluidas ni las de otra tienda (u5-04)', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a, { status: 'analyzing' });
      const t = BigInt(run.table_id);
      const base = await repo.maxRowNumber(tenantOf(h.a), run.id, t);
      await repo.insertChunk(tenantOf(h.a), run.id, t, rows(base + 1, base + 5), ['analyzing']);
      const set = (n: number, sql: string) =>
        h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET ${sql} WHERE table_id = $1 AND row_number = $2`, t, base + n);
      for (const n of [1, 2]) await set(n, `action = 'create', data = '{"is_user":"Sí"}'`);
      await set(3, `action = 'create', excluded = true, data = '{"is_user":"Sí"}'`);
      await set(4, `action = 'update', data = '{"is_user":"Sí"}'`);
      await set(5, `action = 'create', data = '{"sku":"X"}'`);
      expect(await repo.createdValues(tenantOf(h.a), run.id, t, 'is_user')).toEqual([{ value: 'Sí', n: 2 }]);
      expect(await repo.createdValues(tenantOf(h.b), run.id, t, 'is_user')).toEqual([]);
    });
  });

  it('newReferenceCells y catalogReferences: lo que se creará y lo que la tienda ya tiene, sin mirar la otra (u5-04)', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a, { status: 'analyzing' });
      const t = BigInt(run.table_id);
      const base = await repo.maxRowNumber(tenantOf(h.a), run.id, t);
      await repo.insertChunk(tenantOf(h.a), run.id, t, rows(base + 1, base + 6), ['analyzing']);
      const set = (n: number, sql: string) =>
        h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET ${sql} WHERE table_id = $1 AND row_number = $2`, t, base + n);
      const says = (field: string) => JSON.stringify([{ code: 'will_create_reference', field, message: 'x', severity: 'warning' }]);
      const data = '{"category_names":" Aseo, Bebidas ","brand_name":"Andina"}';
      for (const n of [1, 2]) await set(n, `action = 'create', status = 'warning', data = '${data}', errors = '${says('category_names')}'`);
      await set(3, `action = 'create', status = 'error', data = '{"category_names":"Con error"}', errors = '${says('category_names')}'`);
      await set(4, `action = 'update', status = 'valid', matched_by = 'sku', data = '{"category_names":"Otra","brand_name":"Nueva"}', raw = '{"cells":[],"shown":{"changes":[{"field":"brand_name"}]}}'`);
      await set(5, `action = 'update', status = 'valid', matched_by = 'sku', data = '{"brand_name":"Sin elegir"}', raw = '{"cells":[]}'`);
      await set(6, `action = 'create', status = 'warning', excluded = true, data = '{"brand_name":"Fuera"}', errors = '${says('brand_name')}'`);
      const cells = await repo.newReferenceCells(tenantOf(h.a), run.id, [t]);
      expect(cells.sort((x, y) => x.kind.localeCompare(y.kind))).toEqual([
        { kind: 'brands', value: 'Nueva' },
        { kind: 'categories', value: 'Aseo, Bebidas' },
      ]);
      expect(await repo.newReferenceCells(tenantOf(h.b), run.id, [t])).toEqual([]);
      expect(await repo.newReferenceCells(tenantOf(h.a), run.id, [])).toEqual([]);

      await h.insert('categories', { store_id: h.a.store_id, name: 'Aseo', slug: 'aseo' });
      await h.insert('categories', { store_id: h.b.store_id, name: 'Bebidas', slug: 'bebidas' });
      await h.insert('brands', { store_id: h.a.store_id, name: 'NUEVA' });
      const found = await repo.catalogReferences(tenantOf(h.a), { slugs: ['aseo', 'bebidas'], brands: ['nueva', 'otra'] });
      expect([[...found.slugs], [...found.brands]]).toEqual([['aseo'], ['nueva']]);
    });
  });

  it('revertedCreations de registros de la organización busca por organización', async () => {
    await withTwoStores(async (h) => {
      const repo = new ImportStagingRepository(h.tx as any);
      const run = await h.createRun(h.a);
      await h.insert('import_run_items', {
        run_id: run.id,
        store_id: h.a.store_id,
        organization_id: h.a.organization_id,
        table_id: run.table_id,
        entity: 'customers',
        entity_id: 5151,
        action: 'created',
        revert_status: 'reverted',
      });
      // Another store of the same organization (store id not A's).
      const sibling = { store_id: h.a.store_id + 100_000, organization_id: h.a.organization_id };
      expect((await repo.revertedCreations(sibling, 'customers', [5151])).size).toBe(0);
      expect([...(await repo.revertedCreations(sibling, 'customers', [5151], 'organization'))]).toEqual([5151]);
      expect((await repo.revertedCreations(tenantOf(h.b), 'customers', [5151], 'organization')).size).toBe(0);
    });
  });
});
