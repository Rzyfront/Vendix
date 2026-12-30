import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { importRunEntitiesWhere, importRunRangesWhere, type ImportRunEntity } from './import-run-entities.filter';

/**
 * e2-11 · «Ver lo importado» (odd/tasks/importador-universal.md §16.5, SP17).
 *
 * Como dueño de una tienda, quiero abrir desde el resultado de una importación
 * los productos y clientes que cargó, para revisarlos sin buscarlos uno por uno.
 *
 * The second block runs the SQL and the list against a real Postgres:
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */
const RUN = '00000000-0000-4000-8000-000000000012';

describe('importRunRangesWhere', () => {
  it('sin registros no deja ninguno: nunca una condición vacía', () => {
    expect(importRunRangesWhere([])).toEqual({ id: { in: [] } });
  });

  it('muchos rangos cortos van como ids; los largos siguen siendo rangos y no sobra ni falta nadie', () => {
    const short = Array.from({ length: 5_000 }, (_, i) => ({ from: i * 10, to: i * 10 + 2 }));
    const long = { from: 100_000, to: 190_000 };
    const where = importRunRangesWhere([...short, long]) as { OR: { id: { in?: number[]; gte?: number; lte?: number } }[] };
    const [{ id: ids }, ...ranges] = where.OR;
    expect(ranges).toHaveLength(20);
    expect(ranges).toContainEqual({ id: { gte: 100_000, lte: 190_000 } });
    expect(ids.in!.length + 19 * 3).toBe(15_000);
    // Never more values than one query accepts.
    const scattered = Array.from({ length: 12_000 }, (_, i) => ({ from: i * 10, to: i * 10 + 3 }));
    const big = importRunRangesWhere(scattered) as typeof where;
    expect(big.OR[0].id.in!.length + (big.OR.length - 1) * 2).toBeLessThanOrEqual(28_000);
    expect(big.OR[0].id.in!.length + (big.OR.length - 1) * 4).toBe(48_000);
  });

  it('una carga seguida es un solo rango; lo suelto va por id', () => {
    expect(importRunRangesWhere([{ from: 501, to: 620 }])).toEqual({ id: { gte: 501, lte: 620 } });
    expect(importRunRangesWhere([{ from: 3, to: 3 }, { from: 9, to: 9 }])).toEqual({ id: { in: [3, 9] } });
    expect(importRunRangesWhere([{ from: 3, to: 3 }, { from: 5, to: 8 }])).toEqual({
      OR: [{ id: { in: [3] } }, { id: { gte: 5, lte: 8 } }],
    });
  });
});

describe('importRunEntitiesWhere', () => {
  const client = (rows: unknown[]) => ({ $queryRaw: jest.fn().mockResolvedValue(rows) });

  it('la tienda, la importación y el destino viajan como parámetros', async () => {
    const db = client([{ from: 1, to: 2 }]);
    expect(await importRunEntitiesWhere(db as never, 7, RUN.toUpperCase(), 'products')).toEqual({ id: { gte: 1, lte: 2 } });
    const query = db.$queryRaw.mock.calls[0][0] as Prisma.Sql;
    // Run, items and records: the three carry the store.
    expect(query.values.filter((v) => v === 7)).toHaveLength(3);
    expect(query.values).toEqual(expect.arrayContaining([RUN, 'products']));
  });

  it('dentro de un segmento quedan los dos: solo sus ids que son de la importación, sin sumar parámetros', async () => {
    const db = client([{ from: 1, to: 2 }, { from: 8, to: 8 }, { from: 40, to: 60 }]);
    expect(await importRunEntitiesWhere(db as never, 7, RUN, 'customers', [90, 60, 8, 3, 40, 1])).toEqual({ id: { in: [60, 8, 40, 1] } });
    expect(await importRunEntitiesWhere(client([]) as never, 7, RUN, 'customers', [90])).toEqual({ id: { in: [] } });
    const scattered = Array.from({ length: 28_000 }, (_, i) => ({ from: i * 2, to: i * 2 }));
    const segment = Array.from({ length: 30_000 }, (_, i) => i);
    const both = await importRunEntitiesWhere(client(scattered) as never, 7, RUN, 'customers', segment);
    expect((both as { id: { in: number[] } }).id.in).toHaveLength(15_000);
  });

  it.each([undefined, null, '', '12', ['a'], `${RUN}' OR 1=1`])('un id ilegible (%p) no consulta y no deja ninguno', async (id) => {
    const db = client([]);
    expect(await importRunEntitiesWhere(db as never, 7, id, 'customers')).toEqual({ id: { in: [] } });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
});

describeTwoStores('«Ver lo importado» en Postgres real', () => {
  afterAll(closeTwoStoreHarness);
  jest.setTimeout(300_000);

  const item = (h: TwoStoreHarness, run: HarnessRun, entity: string, entity_id: number, over: Record<string, string> = {}) =>
    h.insert('import_run_items', {
      run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, table_id: run.table_id,
      entity, entity_id, action: 'created', revert_status: 'pending', ...over,
    });
  const product = async (h: TwoStoreHarness, store: HarnessStore) =>
    (await h.insert('products', { store_id: store.store_id, state: 'active' }))!;
  const customer = async (h: TwoStoreHarness, store: HarnessStore) => {
    const id = (await h.insert('users', { organization_id: store.organization_id }))!;
    await h.insert('store_users', { store_id: store.store_id, user_id: id });
    return id;
  };
  /** The ids each list shows, with the store filter both lists already carry. */
  const shown = async (h: TwoStoreHarness, store: HarnessStore, publicId: string, entity: ImportRunEntity) => {
    const imported = await importRunEntitiesWhere(h.tx as never, store.store_id, publicId, entity);
    const query = { select: { id: true }, orderBy: { id: 'asc' as const } };
    const rows =
      entity === 'products'
        ? await h.tx.products.findMany({ ...query, where: { AND: [{ store_id: store.store_id }, imported] } })
        : await h.tx.users.findMany({ ...query, where: { AND: [{ store_users: { some: { store_id: store.store_id } } }, imported] } });
    return rows.map((r) => r.id);
  };

  it('120 productos y 40 clientes; al deshacer 10 quedan 110; otra tienda no ve nada', () =>
    withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const products: number[] = [];
      for (let i = 0; i < 120; i += 1) {
        // Products of the same store that this import did not touch, and of another store.
        if (i % 25 === 0) await product(h, h.a);
        if (i % 10 === 0) await product(h, h.b);
        products.push(await product(h, h.a));
        await item(h, run, 'products', products[i], { action: i < 100 ? 'created' : 'updated' });
      }
      const customers: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        if (i % 7 === 0) await customer(h, h.b);
        customers.push(await customer(h, h.a));
        await item(h, run, 'customers', customers[i]);
      }

      expect(await shown(h, h.a, run.public_id, 'products')).toEqual(products);
      expect(await shown(h, h.a, run.public_id, 'customers')).toEqual(customers);
      for (const other of [h.b, h.c]) {
        expect(await shown(h, other, run.public_id, 'products')).toEqual([]);
        expect(await shown(h, other, run.public_id, 'customers')).toEqual([]);
      }
      expect(await shown(h, h.a, randomUUID(), 'products')).toEqual([]);

      const undone = products.filter((_, i) => i % 12 === 0);
      expect(undone).toHaveLength(10);
      await h.tx.import_run_items.updateMany({
        where: { run_id: run.id, store_id: run.store_id, entity: 'products', entity_id: { in: undone } },
        data: { revert_status: 'reverted' },
      });
      expect(await shown(h, h.a, run.public_id, 'products')).toEqual(products.filter((id) => !undone.includes(id)));
    }));

  /** Another table of the same import, with its own target. */
  const tableOf = async (h: TwoStoreHarness, run: HarnessRun, target_key: string): Promise<HarnessRun> => {
    const { source_id } = await h.tx.import_tables.findUniqueOrThrow({ where: { id: BigInt(run.table_id) }, select: { source_id: true } });
    const table_id = (await h.insert('import_tables', {
      run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, source_id, table_key: `t-${target_key}`, target_key,
    }))!;
    return { ...run, table_id };
  };

  it('lo que solo quedó nombrado no es importado; lo que no se pudo deshacer sigue', () =>
    withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const [linked, blocked, failed] = [await product(h, h.a), await product(h, h.a), await product(h, h.a)];
      await item(h, run, 'products', linked, { action: 'linked' });
      await item(h, run, 'products', blocked, { revert_status: 'blocked' });
      await item(h, run, 'products', failed, { revert_status: 'failed' });
      expect(await shown(h, h.a, run.public_id, 'products')).toEqual([blocked, failed]);
    }));

  it('un producto que solo cambió en sus tallas sale una vez; con la talla deshecha, o de otra tienda, no sale', () =>
    withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const variant = async (product_id: number, over: Record<string, string> = {}) =>
        item(h, run, 'product_variants', (await h.insert('product_variants', { product_id }))!, { action: 'updated', ...over });
      const [prices, added, undone, partly, foreign, removed] = [
        await product(h, h.a), await product(h, h.a), await product(h, h.a), await product(h, h.a), await product(h, h.b), await product(h, h.a),
      ];
      await variant(prices);
      await variant(prices);
      await variant(added, { action: 'created' });
      await variant(undone, { revert_status: 'reverted' });
      await variant(partly, { revert_status: 'reverted' });
      await variant(partly, { revert_status: 'blocked' });
      await variant(foreign);
      // The product this import created is undone: whatever is left of it does not bring it back.
      await item(h, run, 'products', removed, { revert_status: 'reverted' });
      await variant(removed, { action: 'created', revert_status: 'not_applicable' });
      expect(await shown(h, h.a, run.public_id, 'products')).toEqual([prices, added, partly]);
      expect(await shown(h, h.b, run.public_id, 'products')).toEqual([]);
    }));

  it('la cantidad de la lista de productos cuenta; un archivo de inventario no', () =>
    withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const [list, inventory] = [await tableOf(h, run, 'products'), await tableOf(h, run, 'inventory_adjustments')];
      const counted = async (from: HarnessRun, product_id: number, over: Record<string, string> = {}) =>
        item(h, from, 'inventory_adjustments', (await h.insert('inventory_adjustments', {
          organization_id: h.a.organization_id, product_id, location_id: h.a.location_id,
        }))!, { action: 'stock_set', ...over });
      const [stock, undone, other] = [await product(h, h.a), await product(h, h.a), await product(h, h.a)];
      await counted(list, stock);
      await counted(list, undone, { revert_status: 'reverted' });
      await counted(inventory, other);
      expect(await shown(h, h.a, run.public_id, 'products')).toEqual([stock]);
    }));

  it('el cliente de otra tienda que la lista de clientes agregó a esta cuenta; el que solo nombró una membresía no', () =>
    withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const [list, memberships] = [await tableOf(h, run, 'customers'), await tableOf(h, run, 'memberships')];
      const [added, undone, named, created] = [await customer(h, h.a), await customer(h, h.a), await customer(h, h.a), await customer(h, h.a)];
      await item(h, list, 'customers', added, { action: 'linked' });
      await item(h, list, 'customers', undone, { action: 'linked', revert_status: 'reverted' });
      await item(h, memberships, 'customers', named, { action: 'linked' });
      await item(h, memberships, 'customers', created);
      expect(await shown(h, h.a, run.public_id, 'customers')).toEqual([added, created]);
    }));

  it('50.000 productos cargados, y 30.000 salteados de un catálogo de 60.000, se listan y se cuentan', () =>
    withTwoStores(async (h) => {
      const bulk = async (run: HarnessRun, total: number, every: string) => {
        await h.tx.$executeRaw(Prisma.sql`
          INSERT INTO products (store_id, name, slug, base_price, state, created_at, updated_at)
          SELECT ${h.a.store_id}, 'P' || g, ${run.public_id} || g, 1, 'active', now(), now() FROM generate_series(1, ${total}::int) g`);
        return h.tx.$executeRaw(Prisma.sql`
          INSERT INTO import_run_items (run_id, store_id, organization_id, table_id, entity, entity_id, action)
          SELECT ${run.id}, ${run.store_id}, ${run.organization_id}, ${run.table_id}, 'products', p.id, 'created'
            FROM products p WHERE p.store_id = ${h.a.store_id} AND p.slug LIKE ${`${run.public_id}%`} AND ${Prisma.raw(every)}`);
      };
      for (const [total, every, expected] of [
        [50_000, 'true', 50_000],
        // Pseudo-random halves: the shape with the most ranges.
        [60_000, `get_byte(decode(md5(p.name), 'hex'), 0) < 128`, 30_000],
      ] as const) {
        const run = await h.createRun(h.a);
        const loaded = await bulk(run, total, every);
        expect(Math.abs(loaded - expected)).toBeLessThan(1_000);
        const imported = await importRunEntitiesWhere(h.tx as never, h.a.store_id, run.public_id, 'products');
        const where = { AND: [{ store_id: h.a.store_id }, imported] };
        // Thousands of ranges took 11 s here: most of them go as ids.
        expect('OR' in imported ? imported.OR.length : 1).toBeLessThan(1_000);
        expect(await h.tx.products.count({ where })).toBe(loaded);
        const page = await h.tx.products.findMany({ where, orderBy: { created_at: 'desc' }, skip: 40, take: 20, select: { id: true } });
        expect(page).toHaveLength(20);
      }
    }));
});
