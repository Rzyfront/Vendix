import { USED_IN_OTHER_STORE_KEY } from '../revert/import-revert-words';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { generateSlug } from '@common/utils/slug.util';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import {
  buildProductTree,
  type StoreProductRef,
} from '../../bulk-import/handlers/product-tree.util';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { ProductsBulkService } from '../../products/products-bulk.service';
import { TAX_APPROVE_PERMISSION } from '../../products/tax-review/product-tax-approval';
import { CostingService } from '../../inventory/shared/services/costing.service';
import { StockLevelManager } from '../../inventory/shared/services/stock-level-manager.service';
import { InventoryTransactionsService } from '../../inventory/transactions/inventory-transactions.service';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  importSourceModule,
  type ImportRunItem,
  type ImportStagingRow,
  type MovementKind,
} from '../contracts/imports-contract';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import {
  InventoryAdjustmentsImportTarget,
  type InventoryApplyRowResult,
} from './inventory-adjustments.import-target';
import {
  PRODUCTS_REVERT_MESSAGE_KEYS,
  ProductsImportTargetAdapter,
  variantZeroedMessage,
  type ProductsApplyRowResult,
  type ProductsImportItem,
} from './products-import-target.adapter';

/**
 * u3-03 · productos con variantes como el writer, precios, categorías e
 * impuestos (odd/tasks/importador-universal.md §5.3.1; R4, R5, R8, D2).
 *
 * Como dueño de una tienda que migra su catálogo con el Importador, quiero
 * cargar productos con sus variantes, precios, categorías, marcas e impuestos
 * desde un archivo para no digitarlos, y si me equivoco, deshacer la carga y
 * que todo quede como estaba sin perder lo que otros ya usaron.
 *
 * Pasos en pantalla (cuando exista la UI de O5): Importar → subir el Excel de
 * productos → revisar (se ve «Camiseta» con sus tallas como un solo producto,
 * «Se creará la categoría «Lácteos»») → Cargar → Historial → «Deshacer». Lo
 * que se ve: los productos creados quedan archivados con sus variantes, la
 * categoría creada queda archivada, los precios, categorías e impuestos de los
 * productos actualizados vuelven a los de antes; una talla agregada a un
 * producto que ya existía se borra si nadie la usó, y si tenía stock de la
 * carga queda en 0 con «XL quedó en 0; elimínala desde el producto si ya no la
 * necesitas»; si alguien la puso en una orden de compra, queda bloqueada.
 *
 * The Postgres block runs the adapter and the REAL stock target of u3-05
 * (with the real `InventoryAdjustmentsService`, `StockLevelManager`,
 * `CostingService`) inside the two-store harness transaction (always rolled
 * back). The products writer is a stand-in that writes products, variants,
 * categories and taxes with the writer's semantics on the same transaction
 * (find by SKU among live products, upsert variants by SKU, replace category
 * and tax lists); the writer's own specs cover the real service. Items and
 * effects are persisted as the runner (u2-05) does.
 */

const HOUR = 3600 * 1000;
const parsers = new BulkColumnMapperService();

// ─── Pure contract checks (always run) ───────────────────────────────────────

describe('ProductsImportTargetAdapter · contract', () => {
  const handler = { entity: 'products' } as never;
  const target = new ProductsImportTargetAdapter(handler, {} as never, {} as never, parsers);

  it('declares the §5.5 permissions, the u0-03 movements and the registry accepts it', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toBe(IMPORT_TARGET_PERMISSIONS.products.load);
    expect(target.revertPermission).toEqual(IMPORT_TARGET_PERMISSIONS.products.revert);
    expect([...target.movements]).toEqual(['create', 'update', 'upsert', 'price_update']);
    expect(target.atomicity).toBe('page');
    expect(target.undo).toBe('best_effort');
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.get('products')).toBe(target);
  });

  it('exposes «Cantidad», categories, brand and taxes as fields; categories and brands are created on ask', () => {
    const byKey = new Map(target.fields.map((f) => [f.key, f]));
    expect(byKey.get('stock_quantity')?.label).toBe('Cantidad');
    expect(byKey.get('name')?.required).toBe(true);
    // §18.4.1: the supplier column is not a field nor creates suppliers.
    expect(target.fields.flatMap((f) => f.synonyms ?? []).filter((s) => /proveedor|supplier/.test(s))).toEqual([]);
    expect(target.relations.map((r) => r.target)).not.toContain('suppliers');
    const relation = (field: string) => target.relations.find((r) => r.field === field);
    expect(relation('category_names')?.on_missing).toBe('ask_create');
    expect(relation('brand_name')?.on_missing).toBe('ask_create');
    expect(relation('tax_category_names')?.on_missing).toBe('error');
  });

  it('stockRows emits one u3-05 row per applied row whose quantity has a single owner (stock_sku)', () => {
    const rows = [
      { id: 1, row_ref: '1:s1:2', row_number: 2, data: { stock_quantity: '10', cost_price: '5' } },
      { id: 2, row_ref: '1:s1:3', row_number: 3, data: { stock_quantity: '4' } },
      { id: 3, row_ref: '1:s1:4', row_number: 4, data: {} },
      { id: 4, row_ref: '1:s1:5', row_number: 5, data: { stock_quantity: '2' } },
    ] as unknown as ImportStagingRow[];
    const results: ProductsApplyRowResult[] = [
      { row_id: 1n, status: 'created', group_key: '1:s1:2', stock_sku: 'A' },
      // B row: several variants from one cell, no single owner.
      { row_id: 2n, status: 'created', group_key: '1:s1:3' },
      { row_id: 3n, status: 'created', group_key: '1:s1:4', stock_sku: 'C' },
      { row_id: 4n, status: 'error', group_key: '1:s1:5', stock_sku: 'D' },
    ];
    expect(target.stockRows(rows, results)).toEqual([
      { row_id: 1, row_ref: '1:s1:2', group_key: '1:s1:2', data: { sku: 'A', quantity: 10, unit_cost: 5 } },
    ]);
  });

  it('stockRows skips a 0 on a record the row created, and keeps it on an existing one (a count to 0)', () => {
    const rows = [
      { id: 1, row_ref: '1:s1:2', row_number: 2, data: { stock_quantity: '0' } },
      { id: 2, row_ref: '1:s1:3', row_number: 3, data: { stock_quantity: '0' } },
    ] as unknown as ImportStagingRow[];
    const results: ProductsApplyRowResult[] = [
      { row_id: 1n, status: 'created', group_key: '1:s1:2', stock_sku: 'A' },
      { row_id: 2n, status: 'updated', group_key: '1:s1:3', stock_sku: 'B' },
    ];
    expect(target.stockRows(rows, results)).toEqual([
      { row_id: 2, row_ref: '1:s1:3', group_key: '1:s1:3', data: { sku: 'B', quantity: 0 } },
    ]);
  });

  it('a type the writer does not know («simple» from WooCommerce) is not sent, so the row still loads (QUI-1274)', async () => {
    const payloadTypeOf = async (product_type: string) => {
      const row = { row_number: 1, mapped: { name: 'Camiseta', sku: 'CAM', base_price: '100', product_type } };
      const { nodes } = buildProductTree([row], new Map(), parsers);
      const { payload } = await (
        target as unknown as {
          payloadOf(...args: unknown[]): Promise<{ payload: Record<string, unknown> }>;
        }
      ).payloadOf({ node: nodes[0] }, { data: row.mapped }, 'create', undefined, { snapshot: { store_id: 7 } });
      return payload.product_type;
    };
    expect(await payloadTypeOf('simple')).toBeUndefined();
    expect(await payloadTypeOf('Servicio')).toBe('Servicio');
    expect(await payloadTypeOf('Producto')).toBe('Producto');
  });
});

describe('ProductsImportTargetAdapter · un producto que la tienda lleva en gramos (u5-60)', () => {
  const g = { id: 1, code: 'g', dimension: 'mass', factor_to_base: 1 };
  const kg = { id: 2, code: 'kg', dimension: 'mass', factor_to_base: 1000 };
  /** «Lo que cambia» of a row, before anybody chooses. */
  const changes = async (data: Record<string, unknown>, stock_uom: object | null) => {
    const product = {
      id: 5, name: 'Queso', sku: 'QUESO', barcode: null, state: 'active', base_price: 32_000, cost_price: 21, stock_quantity: 12_375, track_inventory: true,
      is_on_sale: false, sale_price: null, description: null, weight: null, brands: null, product_categories: [], product_tax_assignments: [], product_variants: [],
      stock_uom, price_unit_quantity: stock_uom ? 1000 : 1, pricing_type: stock_uom ? 'weight' : 'unit',
    };
    const prisma = { products: { findMany: jest.fn(async () => [product]) }, units_of_measure: { findMany: jest.fn(async () => [g, kg]) } };
    const target = new ProductsImportTargetAdapter({ entity: 'products' } as never, prisma as never, {} as never, parsers);
    const described = { id: 1, existing_id: 5, matched_by: 'sku', data: { sku: 'QUESO', ...data } };
    return JSON.stringify([...(await (target as any).describeExisting([described], { tx: prisma, snapshot: { store_id: 7 } })).values()]);
  };

  it('la cantidad se compara en gramos, y sin unidad no se compara', async () => {
    const said = await changes({ stock_quantity: '10', __stated_units: { quantity: 'kg' } }, g);
    expect(said).toContain('10000');
    expect(await changes({ stock_quantity: '777' }, g)).not.toContain('777');
  });

  it('uno por unidades se compara como hoy', async () => {
    expect(await changes({ stock_quantity: '777' }, null)).toContain('777');
  });
});

describe('ProductsImportTargetAdapter · page isolation', () => {
  it('applyPage refuses a page transaction that is not READ COMMITTED (it could not read what the writer committed)', async () => {
    const target = new ProductsImportTargetAdapter({ entity: 'products' } as never, {} as never, { uploadProducts: jest.fn() } as never, parsers);
    const queryRaw = jest.fn(async () => [{ level: 'repeatable read' }]);
    const ctx = {
      tx: { $queryRaw: queryRaw },
      run_public_id: '00000000-0000-0000-0000-000000000001',
      snapshot: { run_id: 1, public_id: '00000000-0000-0000-0000-000000000001', store_id: 7, organization_id: 3, user_id: 1, roles: [], permissions: [], request_id: 'r' },
    } as unknown as ApplyCtx;
    const context = { organization_id: 3, store_id: 7, user_id: 1, is_super_admin: false, is_owner: true };
    await expect(
      RequestContextService.runIsolated(context as never, () => target.applyPage([], ctx)),
    ).rejects.toThrow(/READ COMMITTED \(got repeatable read\)/);
    queryRaw.mockResolvedValueOnce([{ level: 'read committed' }]).mockResolvedValueOnce([]);
    await expect(RequestContextService.runIsolated(context as never, () => target.applyPage([], ctx))).resolves.toEqual([]);
  });
});

describe('ProductsImportTargetAdapter · grupos de una tabla muy grande (u2-10)', () => {
  it('40.000 variantes con padres distintos: ninguna consulta pasa de lo que Postgres acepta y no se pierde ningún padre', async () => {
    const sizes: number[] = [];
    // The store has every parent, written in capitals: its id is the number of the SKU plus one.
    const $queryRaw = jest.fn(async ({ values }: Prisma.Sql) => {
      const skus = values.find((value): value is string[] => Array.isArray(value)) ?? [];
      sizes.push(skus.length);
      return skus.map((sku) => ({ id: Number(sku.slice(2)) + 1 }));
    });
    const findMany = jest.fn(async ({ where }: { where: { id: { in: number[] } } }) =>
      where.id.in.map((id) => ({ id, sku: `P-${id - 1}`, name: `P-${id - 1}`, base_price: 1, has_multiple_price_tiers: false })),
    );
    const target = new ProductsImportTargetAdapter(
      { entity: 'products' } as never,
      { products: { findMany }, withoutScope: () => ({ $queryRaw }) } as never,
      {} as never,
      parsers,
    );
    const rows = Array.from({ length: 40_000 }, (_, i) => ({
      id: i + 1,
      row_number: i + 1,
      row_ref: `1:s1:${i + 1}`,
      status: 'valid',
      action: 'create',
      errors: [],
      data: { name: 'Camisa', sku: `V-${i}`, parent_sku: `P-${i}`, variant_size: 'S' },
    }));
    const groups = await RequestContextService.runIsolated({ store_id: 1, organization_id: 1, is_super_admin: false, is_owner: true } as never, () =>
      target.previewTree(rows as never),
    );
    expect(Math.max(...sizes)).toBeLessThanOrEqual(5_000);
    expect(sizes.reduce((sum, n) => sum + n, 0)).toBe(40_000);
    expect(groups.filter((g) => g.node.store_parent_id)).toHaveLength(40_000);
  });
});

describe('ProductsImportTargetAdapter · una pasada por la tabla entera (u5-38)', () => {
  type Row = { id: number; row_number: number; row_ref: string; action: string; status: string; matched_by: null; data: Record<string, unknown> };
  const shirt = (id: number, product: number, size: string | null): Row => ({
    id,
    row_number: id,
    row_ref: `1:s1:${id}`,
    action: 'create',
    status: 'valid',
    matched_by: null,
    data: size ? { name: `Camisa ${product}`, sku: `C-${product}-${size}`, parent_sku: `C-${product}`, variant_size: size } : { name: `Camisa ${product}`, sku: `C-${product}` },
  });
  /** The table as the database has it, and how many times each reading of it was asked. */
  const store = (table: Row[]) => {
    const asked = { signals: 0, counting: 0, rows: 0 };
    const counted = () => table.filter((row) => row.action !== 'skip');
    const $queryRaw = jest.fn(async (sql: Prisma.Sql) => {
      if (sql.sql.includes('AS yes')) return (asked.signals++, [{ yes: table.some((row) => 'parent_sku' in row.data) }]);
      if (sql.sql.includes('AS counting')) return (asked.counting++, [{ counting: counted().map((row) => row.id).join() }]);
      if (sql.sql.includes('ORDER BY r."row_number"')) return (asked.rows++, counted().map((row) => ({ ...row })));
      return [];
    });
    const prisma = {
      import_staging_rows: { findMany: jest.fn(async () => [{ run_id: 1, store_id: 1 }]) },
      products: { findMany: jest.fn(async () => []) },
      withoutScope: () => ({ $queryRaw }),
    };
    const target = new ProductsImportTargetAdapter({ entity: 'products' } as never, prisma as never, {} as never, parsers);
    const together = (page: Row[], scope: object) =>
      RequestContextService.runIsolated({ store_id: 1, organization_id: 1, is_super_admin: false, is_owner: true } as never, () =>
        target.rowsTogether(page.map((row) => ({ ...row, issues: [] })) as never, { table_id: '1', run_id: 1, ...scope } as never),
      );
    return { asked, together };
  };

  it('sin variantes: la tabla se recorre una vez, no una por página', async () => {
    const table = Array.from({ length: 6 }, (_, i) => shirt(i + 1, i + 1, null));
    const { asked, together } = store(table);
    const scope = { pass: new Map(), whole_table: true };
    for (let i = 0; i < 6; i += 2) expect(await together(table.slice(i, i + 2), scope)).toEqual([]);
    expect(asked).toEqual({ signals: 1, counting: 0, rows: 0 });
  });

  it('con variantes: las páginas comparten los grupos, y si una fila deja de contar se arman otra vez', async () => {
    const table = [1, 2, 3].flatMap((p) => [shirt(p * 10, p, null), shirt(p * 10 + 1, p, 'S'), shirt(p * 10 + 2, p, 'M')]);
    const { asked, together } = store(table);
    const scope = { pass: new Map(), whole_table: true };
    // Pages that cut a product: each one still gets the rest of it.
    expect(await together(table.slice(0, 2), scope)).toEqual([10, 11, 12]);
    expect(await together(table.slice(2, 5), scope)).toEqual([10, 11, 12, 20, 21, 22]);
    expect(await together(table.slice(5, 9), scope)).toEqual([20, 21, 22, 30, 31, 32]);
    expect(asked).toEqual({ signals: 0, counting: 3, rows: 1 });

    table[7].action = 'skip';
    expect(await together(table.slice(6, 7), scope)).toEqual([30, 32]);
    expect(asked.rows).toBe(2);
  });

  it('editar celdas no usa lo que se leyó antes de escribirlas', async () => {
    const table = [shirt(1, 1, null), shirt(2, 2, null), shirt(3, 1, 'S')];
    const { together } = store(table);
    const scope = { pass: new Map() };
    expect(await together(table.slice(2), scope)).toEqual([1, 3]);
    table[2].data = { ...table[2].data, parent_sku: 'C-2' };
    expect(await together(table.slice(2), scope)).toEqual([2, 3]);
  });
});

// ─── Postgres (two stores) ───────────────────────────────────────────────────

let seq = 0;
const uid = () => `${process.pid}${Date.now().toString(36)}${++seq}`;

interface Loaded {
  results: ProductsApplyRowResult[];
  items: ImportRunItem[];
  staging: ImportStagingRow[];
}

interface World {
  h: TwoStoreHarness;
  store: HarnessStore;
  run: HarnessRun;
  target: ProductsImportTargetAdapter;
  /** StorePrismaService stand-in on the harness transaction (as the adapter gets it). */
  prisma: never;
  stock: InventoryAdjustmentsImportTarget;
  payloads: Record<string, unknown>[];
  as<T>(fn: () => Promise<T>): Promise<T>;
  all<T>(sql: Prisma.Sql): Promise<T[]>;
  one<T>(sql: Prisma.Sql): Promise<T>;
  ctx(run?: HarnessRun): ApplyCtx;
  stage(rows: Record<string, unknown>[], run?: HarnessRun): Promise<ImportStagingRow[]>;
  load(movement: MovementKind, rows: Record<string, unknown>[], run?: HarnessRun): Promise<Loaded>;
  loadStock(loaded: Loaded): Promise<ImportRunItem[]>;
  revert(items: ImportRunItem[], run?: HarnessRun): ReturnType<ProductsImportTargetAdapter['revert']>;
  laterActivity(items: ImportRunItem[], run?: HarnessRun): ReturnType<ProductsImportTargetAdapter['laterActivity']>;
  product(values?: Record<string, unknown>): Promise<number>;
  variant(productId: number, values?: Record<string, unknown>): Promise<number>;
  category(name: string, values?: Record<string, unknown>): Promise<number>;
  tax(name: string): Promise<number>;
}

/** The writer stand-in: `uploadProducts` semantics on the harness transaction. */
function writerOn(h: TwoStoreHarness, payloads: Record<string, unknown>[]) {
  const tx = h.tx;
  return {
    uploadProducts: jest.fn(async (dto: { products: Record<string, unknown>[] }) => {
      const storeId = RequestContextService.asyncLocalStorage.getStore()?.store_id as number;
      const results: { status: string; action: string; product: { id: number }; message: string }[] = [];
      for (const p of dto.products) {
        payloads.push(p);
        const [live] = await tx.$queryRaw<{ id: number }[]>(
          Prisma.sql`SELECT id FROM products WHERE store_id = ${storeId} AND state <> 'archived'
            AND lower(sku) = lower(${String(p.sku)}) LIMIT 1`,
        );
        const data: Record<string, unknown> = {};
        for (const key of ['name', 'base_price', 'sale_price', 'is_on_sale', 'description', 'brand_id', 'weight', 'barcode']) {
          if (p[key] !== undefined) data[key] = p[key];
        }
        let id: number;
        if (live) {
          id = live.id;
          if (Object.keys(data).length > 0) await tx.products.update({ where: { id }, data: data as never });
        } else {
          id = (await h.insert('products', {
            store_id: storeId,
            slug: `p-${uid()}`,
            sku: String(p.sku),
            state: 'active',
            product_type: 'physical',
            track_inventory: true,
            ...(p.cost_price !== undefined ? { cost_price: p.cost_price as number } : {}),
            ...(data as Record<string, string | number | boolean>),
          })) as number;
        }
        if (Array.isArray(p.category_ids)) {
          await tx.product_categories.deleteMany({ where: { product_id: id } });
          for (const category_id of p.category_ids as number[]) {
            await tx.product_categories.create({ data: { product_id: id, category_id } });
          }
        }
        if (Array.isArray(p.tax_category_ids)) {
          await tx.product_tax_assignments.deleteMany({ where: { product_id: id } });
          for (const tax_category_id of p.tax_category_ids as number[]) {
            await tx.product_tax_assignments.create({ data: { product_id: id, tax_category_id } });
          }
        }
        for (const v of (p.variants as Record<string, unknown>[] | undefined) ?? []) {
          const [existing] = await tx.$queryRaw<{ id: number }[]>(
            Prisma.sql`SELECT id FROM product_variants WHERE product_id = ${id} AND lower(sku) = lower(${String(v.sku)}) LIMIT 1`,
          );
          const values = {
            name: v.name as string,
            attributes: (v.attributes ?? {}) as Record<string, unknown>,
            ...(v.price_override !== undefined ? { price_override: v.price_override as number } : {}),
          };
          if (existing) await tx.product_variants.update({ where: { id: existing.id }, data: values as never });
          else await h.insert('product_variants', { product_id: id, sku: String(v.sku), image_id: null, ...values });
        }
        results.push({ status: 'success', action: live ? 'update' : 'create', product: { id }, message: 'ok' });
      }
      return { results };
    }),
  };
}

async function world(h: TwoStoreHarness, store: HarnessStore = h.a): Promise<World> {
  const tx = h.tx;
  const unscoped = new Proxy(tx as object, {
    get: (target, key) => {
      if (key === '$transaction') {
        return (arg: unknown) =>
          typeof arg === 'function' ? (arg as (t: unknown) => unknown)(tx) : Promise.all(arg as unknown[]);
      }
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const prisma = new Proxy(tx as object, {
    get: (target, key) => (key === 'withoutScope' ? () => unscoped : Reflect.get(target, key)),
  }) as never;

  // u3-05 with its real writer (as in its own spec).
  const resolver = { resolveCostingMethod: jest.fn(async () => 'weighted_average') };
  const operatingScope = {
    resolveAccountingEntity: jest.fn(async () => ({ id: null })),
    getOperatingScope: jest.fn(async () => 'STORE'),
  };
  const costing = new CostingService(prisma, prisma, operatingScope as never);
  const emitter = new EventEmitter2();
  const stockLevels = new StockLevelManager(prisma, new InventoryTransactionsService(prisma), emitter, operatingScope as never, costing, resolver as never);
  const adjustments = new InventoryAdjustmentsService(prisma, stockLevels, emitter, {} as never, costing, resolver as never);
  const reversal = {
    check: jest.fn(async () => ({ kind: 'revertible', placement: {} })),
    revert: jest.fn(async () => ({ status: 'reverted', compensation: { ref_table: 'accounting_entries', ref_id: 999 } })),
  };
  const stock = new InventoryAdjustmentsImportTarget(prisma, adjustments, reversal as never);

  const payloads: Record<string, unknown>[] = [];
  const target = new ProductsImportTargetAdapter(
    { entity: 'products' } as never,
    prisma,
    writerOn(h, payloads) as never,
    parsers,
  );
  const run = await h.createRun(store);
  await tx.$executeRaw(
    Prisma.sql`UPDATE import_tables SET target_key = 'products', movement = 'upsert' WHERE id = ${run.table_id}`,
  );
  const context = {
    organization_id: store.organization_id,
    store_id: store.store_id,
    user_id: store.user_id,
    is_super_admin: false,
    is_owner: true,
    // Whoever may change taxes (u6-29); without it the taxes of a product of the store stay.
    permissions: [TAX_APPROVE_PERMISSION],
  };
  const as = <T>(fn: () => Promise<T>) => RequestContextService.runIsolated(context as never, fn);
  const all = <T>(sql: Prisma.Sql) => tx.$queryRaw<T[]>(sql);
  const one = async <T>(sql: Prisma.Sql) => (await all<T>(sql))[0];
  const ctx = (r: HarnessRun = run): ApplyCtx & { options: { granted: 'all'; movement?: undefined } } => ({
    options: { granted: 'all' },
    tx,
    run_public_id: r.public_id,
    snapshot: {
      run_id: r.id,
      public_id: r.public_id,
      store_id: store.store_id,
      organization_id: store.organization_id,
      user_id: store.user_id,
      roles: [],
      permissions: [],
      request_id: `import-${r.public_id}`,
    },
  });

  let rowNumber = 1;
  const stage = async (rows: Record<string, unknown>[], r: HarnessRun = run, tableId = r.table_id) => {
    const out: ImportStagingRow[] = [];
    for (const data of rows) {
      rowNumber += 1;
      const row_ref = `1:s1:${rowNumber}`;
      const id = (await h.insert('import_staging_rows', {
        run_id: r.id,
        store_id: store.store_id,
        organization_id: store.organization_id,
        table_id: tableId,
        row_ref,
        row_number: rowNumber,
        data,
        action: 'create',
        status: 'valid',
      })) as number;
      out.push({ id, table_id: String(tableId), row_ref, row_number: rowNumber, data, action: 'create', status: 'valid', issues: [] });
    }
    return out;
  };

  const appliedAt = new Date(Date.now() - HOUR);
  const record = async (
    r: HarnessRun,
    item: ProductsImportItem | { entity: string; entity_id: number; action: string; before: unknown; after: unknown; after_hash: string | null },
    row_ref: string,
    group_key: string | null,
    movement: string,
    tableId = r.table_id,
  ): Promise<ImportRunItem> => {
    const id = (await h.insert('import_run_items', {
      run_id: r.id,
      store_id: store.store_id,
      organization_id: store.organization_id,
      table_id: tableId,
      row_ref,
      entity: item.entity,
      entity_id: item.entity_id,
      action: item.action,
      movement,
      group_key,
      before: (item.before ?? null) as Record<string, unknown> | null,
      after: (item.after ?? null) as Record<string, unknown> | null,
      after_hash: item.after_hash,
      applied_at: appliedAt,
    })) as number;
    return {
      id,
      run_id: r.id,
      store_id: store.store_id,
      table_id: String(tableId),
      row_ref,
      entity: item.entity as ImportRunItem['entity'],
      entity_id: item.entity_id,
      action: item.action as ImportRunItem['action'],
      movement: movement as MovementKind,
      group_key,
      undo_mode: 'best_effort',
      normalized_row: null,
      before: (item.before ?? null) as Record<string, unknown> | null,
      after: (item.after ?? null) as Record<string, unknown> | null,
      after_hash: item.after_hash,
      receipt: null,
      applied_at: appliedAt.toISOString(),
      revert_status: 'pending',
      revert_reason: null,
      revert_message: null,
      revert_ref: null,
      revert_id: null,
      reverted_at: null,
    } as ImportRunItem;
  };

  const w: World = {
    h,
    store,
    run,
    target,
    prisma,
    stock,
    payloads,
    as,
    all,
    one,
    ctx,
    stage: (rows, r) => stage(rows, r),
    load: async (movement, rows, r = run) => {
      await tx.$executeRaw(Prisma.sql`UPDATE import_tables SET movement = ${movement} WHERE id = ${r.table_id}`);
      const staging = await stage(rows, r);
      const items: ImportRunItem[] = [];
      // Step 1 (own transaction in the runner, committed before the page).
      const refs = await as(() => target.prepareReferences(staging, ctx(r)));
      for (const ref of refs) {
        const row = staging.find((s) => s.id === ref.row_ids[0]) as ImportStagingRow;
        items.push(await record(r, ref, row.row_ref, ref.group_key, movement));
      }
      // Step 2.
      const results = await as(() => target.applyPage(staging, ctx(r)));
      // The page rewrites after/after_hash of a product reactivated in step 1.
      for (const item of items) {
        const [row] = await all<{ after: Record<string, unknown> | null; after_hash: string | null }>(
          Prisma.sql`SELECT after, after_hash FROM import_run_items WHERE id = ${item.id}`,
        );
        item.after = row.after;
        item.after_hash = row.after_hash;
      }
      for (const [i, result] of results.entries()) {
        for (const item of result.items ?? []) {
          items.push(await record(r, item, staging[i].row_ref, result.group_key ?? null, movement));
        }
      }
      return { results, items, staging };
    },
    loadStock: async ({ results, staging }) => {
      // Step 3: the stock rows go to the u3-05 target, in a table whose movement is the card's.
      const stockRows = target.stockRows(staging, results);
      const [{ source_id }] = await all<{ source_id: number }>(
        Prisma.sql`SELECT source_id FROM import_tables WHERE id = ${run.table_id}`,
      );
      const tableId = (await h.insert('import_tables', {
        run_id: run.id,
        store_id: store.store_id,
        organization_id: store.organization_id,
        source_id,
        table_key: `stock-${uid()}`,
        target_key: 'inventory_adjustments',
        movement: 'initial_stock',
      })) as number;
      const stockStaging: ImportStagingRow[] = stockRows.map((s, i) => ({
        id: 900000 + seq * 10 + i,
        table_id: String(tableId),
        row_ref: s.row_ref,
        row_number: i + 2,
        group_key: s.group_key,
        data: s.data,
        action: 'create',
        status: 'valid',
        issues: [],
      }));
      const stockResults = (await as(() => stock.applyPage(stockStaging, ctx()))) as InventoryApplyRowResult[];
      const items: ImportRunItem[] = [];
      for (const [i, result] of stockResults.entries()) {
        expect(result).toEqual(expect.objectContaining({ status: 'created' }));
        const item = await record(
          run,
          { entity: 'inventory_adjustments', entity_id: result.entity_id as number, action: 'stock_set', before: null, after: null, after_hash: null },
          stockStaging[i].row_ref,
          stockStaging[i].group_key ?? null,
          'initial_stock',
          tableId,
        );
        for (const e of result.effects ?? []) {
          await h.insert('import_run_effects', {
            run_id: run.id,
            store_id: store.store_id,
            organization_id: store.organization_id,
            item_id: item.id,
            kind: e.kind,
            ref_table: e.ref_table,
            ref_id: e.ref_id,
            product_id: e.product_id,
            variant_id: e.variant_id,
            location_id: e.location_id,
            qty: e.qty ?? null,
            amount: e.amount ?? null,
            value_before: e.value_before ?? null,
            value_after: e.value_after ?? null,
            ref_status: e.ref_status ?? null,
          });
        }
        items.push(item);
      }
      // The runner emits the pending entry after the commit (u3-05 §9.4).
      await h.tx.$executeRaw(
        Prisma.sql`UPDATE import_run_effects SET ref_status = 'pending' WHERE run_id = ${run.id} AND kind = 'accounting_entry'`,
      );
      return items;
    },
    revert: async (items, r = run) => {
      const publicId = await h.createRevert(r, { status: 'running' });
      return as(() => target.revert(items, [], { tx, revert_public_id: publicId, now: new Date() }));
    },
    laterActivity: async (items, r = run) => {
      const publicId = await h.createRevert(r, { status: 'running' });
      return as(() => target.laterActivity(items, { tx, revert_public_id: publicId, now: new Date() }));
    },
    product: async (values = {}) =>
      (await h.insert('products', {
        store_id: store.store_id,
        name: `Camiseta ${uid()}`,
        slug: `camiseta-${uid()}`,
        sku: `CAM-${uid()}`,
        base_price: 100,
        cost_price: 40,
        state: 'active',
        product_type: 'physical',
        track_inventory: true,
        ...(values as Record<string, string | number | boolean | null>),
      })) as number,
    variant: async (productId, values = {}) =>
      (await h.insert('product_variants', {
        product_id: productId,
        sku: `VAR-${uid()}`,
        name: 'Variante',
        attributes: { talla: 'S' },
        image_id: null,
        ...(values as Record<string, string | number | null>),
      })) as number,
    category: async (name, values = {}) =>
      (await h.insert('categories', {
        store_id: store.store_id,
        name,
        slug: generateSlug(name),
        state: 'active',
        ...(values as Record<string, string | number>),
      })) as number,
    tax: async (name) =>
      (await h.insert('tax_categories', {
        store_id: store.store_id,
        organization_id: null,
        name,
        archived_at: null,
      })) as number,
  };
  return w;
}

describeTwoStores('ProductsImportTargetAdapter · Postgres (two stores)', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  const productOf = (w: World, id: number) =>
    w.one<{ state: string; base_price: string; name: string }>(
      Prisma.sql`SELECT state::text AS state, base_price::text AS base_price, name FROM products WHERE id = ${id}`,
    );
  const variantsOf = (w: World, productId: number) =>
    w.all<{ id: number; sku: string; attributes: Record<string, string> }>(
      Prisma.sql`SELECT id, sku, attributes FROM product_variants WHERE product_id = ${productId} ORDER BY id`,
    );
  const outcomeOf = (outcomes: { item_id: number }[], item: ImportRunItem) =>
    outcomes.find((o) => o.item_id === item.id);

  // ── Patterns A, B and C: the same tree as the writer ─────────────────────

  it('C: «Camiseta | S» and «Camiseta | M» → 1 product with 2 variants, the same tree as buildProductTree', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `CAM-${uid()}`;
      const rows = [
        { name: 'Camiseta', sku, base_price: '45000', variant_size: 'S', stock_quantity: '3' },
        { name: 'Camiseta', sku: `${sku}-M`, base_price: '45000', variant_size: 'M', stock_quantity: '5' },
      ];
      const staging = await w.stage(rows);
      const validations = await w.as(() => w.target.validateRows(staging, { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' }));
      expect(validations.map((v) => v.status)).toEqual(['valid', 'valid']);
      expect(validations.map((v) => v.action)).toEqual(['create', 'create']);

      const groups = await w.target.previewTree(staging);
      const legacy = buildProductTree(
        rows.map((m, i) => ({ row_number: i + 1, mapped: m as Record<string, string> })),
        new Map<string, StoreProductRef>(),
        parsers,
      ).nodes;
      expect(groups).toHaveLength(1);
      expect(legacy).toHaveLength(1);
      expect(groups[0].row_ids).toEqual(staging.map((s) => s.id));
      expect(groups[0].group_key).toBe(staging[0].row_ref);
      expect(groups[0].node.variants.map((v) => [v.sku, v.attributes])).toEqual(
        legacy[0].variants.map((v) => [v.sku, v.attributes]),
      );

      const loaded = await w.load('create', rows);
      expect(loaded.results.map((r) => r.status)).toEqual(['created', 'created']);
      expect(new Set(loaded.results.map((r) => r.group_key))).toEqual(new Set([loaded.staging[0].row_ref]));
      const productItems = loaded.items.filter((i) => i.entity === 'products');
      expect(productItems).toHaveLength(1);
      expect(await variantsOf(w, productItems[0].entity_id as number)).toHaveLength(2);
      expect(loaded.items.filter((i) => (i.entity as string) === 'product_variants')).toHaveLength(2);
      // Each row's quantity is its variant's, loaded by u3-05; the writer never gets it.
      expect((w.payloads[0].variants as Record<string, unknown>[]).every((v) => !('stock_quantity' in v))).toBe(true);
      expect(w.target.stockRows(loaded.staging, loaded.results).map((r) => [r.data.sku, r.data.quantity])).toEqual(
        groups[0].node.variants.map((v, i) => [v.sku, [3, 5][i]]),
      );
    }));

  it('only the row of the product announces (and creates) a new category: the one of a variant row is never created', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `CAT-${uid()}`;
      const rows = [
        { name: 'Camiseta', sku, base_price: '45000', variant_size: 'S', category_names: `Ropa ${sku}` },
        { name: 'Camiseta', sku: `${sku}-M`, base_price: '45000', variant_size: 'M', category_names: `Otra ${sku}` },
      ];
      const staging = await w.stage(rows);
      const validations = await w.as(() => w.target.validateRows(staging, { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' }));
      expect(validations.map((v) => v.issues.filter((i) => i.code === 'will_create_reference').map((i) => i.message))).toEqual([
        [`Se creará la categoría «Ropa ${sku}».`],
        [],
      ]);
      // El nombre va aparte del texto: con él la pantalla junta los avisos del mismo registro.
      expect(validations[0].issues.find((i) => i.code === 'will_create_reference')).toMatchObject({ field: 'category_names', reference: `Ropa ${sku}` });
      const loaded = await w.load('create', rows);
      expect(loaded.items.filter((i) => (i.entity as string) === 'categories')).toHaveLength(1);
    }));

  it('B: «S; M; L» in one cell → 1 product with 3 variants (the writer splits on ; and |, a comma is a decimal: «37,5»)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `POLO-${uid()}`;
      const rows = [{ name: 'Polo', sku, base_price: '30000', variant_size: 'S; M; L' }];
      const staging = await w.stage(rows);
      const validations = await w.as(() => w.target.validateRows(staging, { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' }));
      expect(validations[0].status).toBe('valid');
      const groups = await w.target.previewTree(staging);
      expect(groups[0].node.variants.map((v) => v.attributes)).toEqual([
        { Talla: 'S' },
        { Talla: 'M' },
        { Talla: 'L' },
      ]);
      const loaded = await w.load('create', rows);
      const product = loaded.items.find((i) => i.entity === 'products') as ImportRunItem;
      expect((await variantsOf(w, product.entity_id as number)).map((v) => v.sku)).toEqual([`${sku}-S`, `${sku}-M`, `${sku}-L`]);
    }));

  it('A: contiguous variant rows hang from the product above; a variant row with no product is an error', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `GORRA-${uid()}`;
      const staging = await w.stage([
        { name: 'Gorra', sku, base_price: '20000', row_type: 'producto' },
        { row_type: 'variante', sku: `${sku}-R`, variant_color: 'Rojo' },
        { row_type: 'variante', sku: `${sku}-A`, variant_color: 'Azul' },
      ]);
      const validations = await w.as(() => w.target.validateRows(staging, { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' }));
      expect(validations.map((v) => v.status)).toEqual(['valid', 'valid', 'valid']);
      const groups = await w.target.previewTree(staging);
      expect(groups).toHaveLength(1);
      expect(groups[0].node.variants.map((v) => v.sku)).toEqual([`${sku}-R`, `${sku}-A`]);

      const w2 = await world(h);
      const orphan = await w2.stage([{ row_type: 'variante', sku: `X-${uid()}`, variant_color: 'Rojo' }]);
      const [v] = await w2.as(() => w2.target.validateRows(orphan, { table_id: String(w2.run.table_id), run_id: w2.run.id, movement: 'create' }));
      expect(v).toEqual(expect.objectContaining({ status: 'error', action: 'error' }));
      expect(v.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'orphan_variant' })]));
    }));

  // ── Stock as an item of u3-05 ─────────────────────────────────────────────

  it('a row with Cantidad 10 → 1 products item + 1 inventory_adjustments item marked imports:<run>; the undo archives the product', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `LECHE-${uid()}`;
      const loaded = await w.load('create', [{ name: 'Leche', sku, base_price: '4500', cost_price: '3000', stock_quantity: '10' }]);
      // The writer never got stock nor an initial load.
      expect(w.payloads).toHaveLength(1);
      expect(w.payloads[0]).not.toHaveProperty('stock_quantity');
      const products = loaded.items.filter((i) => i.entity === 'products');
      expect(products).toHaveLength(1);
      const productId = products[0].entity_id as number;
      const before = await w.one<{ n: number }>(Prisma.sql`SELECT count(*)::int AS n FROM stock_levels WHERE product_id = ${productId}`);
      expect(before.n).toBe(0);

      const stockItems = await w.loadStock(loaded);
      expect(stockItems).toHaveLength(1);
      expect(stockItems[0].group_key).toBe(products[0].group_key);
      const moves = await w.all<{ source_module: string; quantity: number }>(
        Prisma.sql`SELECT source_module, quantity FROM inventory_movements WHERE product_id = ${productId}`,
      );
      expect(moves).toEqual([expect.objectContaining({ source_module: importSourceModule(w.run.public_id), quantity: 10 })]);

      // Undo: u3-05 compensates its item first, then the product is archived.
      const publicId = await h.createRevert(w.run, { status: 'running' });
      const [stockOutcome] = await w.as(() => w.stock.revert(stockItems, [], { tx: h.tx, revert_public_id: publicId, now: new Date() }));
      expect(stockOutcome).toEqual(expect.objectContaining({ status: 'reverted' }));
      const blocks = await w.laterActivity(products);
      expect(blocks).toEqual([]);
      const [outcome] = await w.revert(products);
      expect(outcome).toEqual(expect.objectContaining({ status: 'reverted', message_key: PRODUCTS_REVERT_MESSAGE_KEYS.product_archived }));
      expect((await productOf(w, productId)).state).toBe('archived');
    }));

  // ── Categories and brands ────────────────────────────────────────────────

  it('a run that created «Lácteos» records it as an item; the undo archives it; another store\'s «Lácteos» is never reused', () =>
    withTwoStores(async (h) => {
      const b = await world(h, h.b);
      const foreign = await b.category('Lácteos');
      const w = await world(h);
      const loaded = await w.load('create', [
        { name: 'Yogur', sku: `YOG-${uid()}`, base_price: '3500', category_names: 'Lácteos', brand_name: `Alpina ${uid()}` },
      ]);
      const category = loaded.items.find((i) => i.entity === 'categories') as ImportRunItem;
      const brand = loaded.items.find((i) => i.entity === 'brands') as ImportRunItem;
      expect(category).toEqual(expect.objectContaining({ action: 'created' }));
      expect(brand).toEqual(expect.objectContaining({ action: 'created' }));
      expect(category.entity_id).not.toBe(foreign);
      const product = loaded.items.find((i) => i.entity === 'products') as ImportRunItem;
      const links = await w.all<{ category_id: number }>(Prisma.sql`SELECT category_id FROM product_categories WHERE product_id = ${product.entity_id}`);
      expect(links).toEqual([{ category_id: category.entity_id }]);
      const [{ brand_id }] = await w.all<{ brand_id: number }>(Prisma.sql`SELECT brand_id FROM products WHERE id = ${product.entity_id}`);
      expect(brand_id).toBe(brand.entity_id);

      const outcomes = await w.revert(loaded.items);
      expect(outcomes.every((o) => o.status === 'reverted')).toBe(true);
      const [{ state }] = await w.all<{ state: string }>(Prisma.sql`SELECT state::text AS state FROM categories WHERE id = ${category.entity_id}`);
      expect(state).toBe('archived');
      const [{ state: brandState }] = await w.all<{ state: string }>(Prisma.sql`SELECT state::text AS state FROM brands WHERE id = ${brand.entity_id}`);
      expect(brandState).toBe('archived');
      const [{ state: foreignState }] = await w.all<{ state: string }>(Prisma.sql`SELECT state::text AS state FROM categories WHERE id = ${foreign}`);
      expect(foreignState).toBe('active');
    }));

  it('a created category a foreign product now uses stays: used_downstream', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const loaded = await w.load('create', [{ name: 'Queso', sku: `QUE-${uid()}`, base_price: '9000', category_names: `Quesos ${uid()}` }]);
      const category = loaded.items.find((i) => i.entity === 'categories') as ImportRunItem;
      const other = await w.product();
      await h.insert('product_categories', { product_id: other, category_id: category.entity_id as number });
      const outcomes = await w.revert(loaded.items);
      expect(outcomeOf(outcomes, category)).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
    }));

  it('QUI-1471 · a created product another store sold, moved or bought stays and says in which one; the rest is undone', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const loaded = await w.load('create', ['VEN', 'MOV', 'COM', 'LIB'].map((code) => ({ name: `${code} ${uid()}`, sku: `${code}-${uid()}`, base_price: '9000' })));
      const [sold, moved, bought, free] = loaded.items.filter((i) => i.entity === 'products') as ImportRunItem[];
      const order = (await h.insert('orders', { store_id: h.c.store_id, order_number: `O-${uid()}` })) as number;
      await h.insert('order_items', { order_id: order, product_id: sold.entity_id as number, product_name: 'x', quantity: 1, unit_price: '9000', total_price: '9000' });
      await h.insert('inventory_movements', {
        organization_id: h.c.organization_id, product_id: moved.entity_id as number, to_location_id: h.c.location_id, quantity: 2, movement_type: 'adjustment',
      });
      const supplier = (await h.insert('suppliers', { organization_id: h.c.organization_id, name: `Prov ${uid()}` })) as number;
      const po = (await h.insert('purchase_orders', { organization_id: h.c.organization_id, supplier_id: supplier, location_id: h.c.location_id, order_number: `OC-${uid()}` })) as number;
      await h.insert('purchase_order_items', { purchase_order_id: po, product_id: bought.entity_id as number, quantity_ordered: 1 });

      const outcomes = await w.revert([sold, moved, bought, free]);

      for (const item of [sold, moved, bought]) {
        expect(outcomeOf(outcomes, item)).toEqual(
          expect.objectContaining({ status: 'blocked', reason: 'used_downstream', message_key: USED_IN_OTHER_STORE_KEY, ref: { ref_table: 'stores', ref_id: h.c.store_id } }),
        );
        expect((await productOf(w, item.entity_id as number)).state).toBe('active');
      }
      expect(outcomeOf(outcomes, free)).toEqual(expect.objectContaining({ status: 'reverted' }));
    }));

  // ── Variant added to a foreign product ───────────────────────────────────

  async function addXl(w: World, extra: Record<string, unknown> = {}) {
    const parentSku = `CAMI-${uid()}`;
    const parent = await w.product({ sku: parentSku, name: 'Camiseta' });
    await w.variant(parent, { sku: `${parentSku}-S`, attributes: { talla: 'S' } as never });
    const loaded = await w.load('upsert', [{ parent_sku: parentSku, sku: `${parentSku}-XL`, variant_size: 'XL', ...extra }]);
    const xl = loaded.items.find((i) => (i.entity as string) === 'product_variants') as ImportRunItem;
    return { parent, loaded, xl };
  }

  it('XL added to an existing t-shirt, without stock nor foreign rows, is deleted by the undo', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { parent, loaded, xl } = await addXl(w);
      expect(loaded.items.filter((i) => i.entity === 'products')).toEqual([]);
      expect(xl).toEqual(expect.objectContaining({ action: 'created' }));
      expect(await variantsOf(w, parent)).toHaveLength(2);
      const [outcome] = await w.revert([xl]);
      expect(outcome).toEqual(expect.objectContaining({ status: 'reverted', message_key: PRODUCTS_REVERT_MESSAGE_KEYS.variant_deleted }));
      expect((await variantsOf(w, parent)).map((v) => v.attributes)).toEqual([{ talla: 'S' }]);
      expect((await productOf(w, parent)).state).toBe('active');
    }));

  it('XL on a draft purchase order → blocked/used_downstream and the order keeps its line', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { parent, xl } = await addXl(w);
      const supplier = (await h.insert('suppliers', { organization_id: w.store.organization_id, name: `Prov ${uid()}` })) as number;
      const po = (await h.insert('purchase_orders', {
        organization_id: w.store.organization_id,
        supplier_id: supplier,
        location_id: w.store.location_id,
        order_number: `OC-${uid()}`,
        status: 'draft',
      })) as number;
      const line = (await h.insert('purchase_order_items', {
        purchase_order_id: po,
        product_id: parent,
        product_variant_id: xl.entity_id as number,
        quantity_ordered: 3,
      })) as number;
      const [outcome] = await w.revert([xl]);
      expect(outcome).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
      const [kept] = await w.all<{ product_variant_id: number }>(Prisma.sql`SELECT product_variant_id FROM purchase_order_items WHERE id = ${line}`);
      expect(kept.product_variant_id).toBe(xl.entity_id);
      expect(await variantsOf(w, parent)).toHaveLength(2);
    }));

  it('XL with stock of the run → u3-05 leaves it at 0, it is not deleted and says «XL quedó en 0…»', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { parent, loaded, xl } = await addXl(w, { stock_quantity: '6', cost_price: '20000' });
      const stockItems = await w.loadStock(loaded);
      expect(stockItems).toHaveLength(1);
      const publicId = await h.createRevert(w.run, { status: 'running' });
      const [stockOutcome] = await w.as(() => w.stock.revert(stockItems, [], { tx: h.tx, revert_public_id: publicId, now: new Date() }));
      expect(stockOutcome.status).toBe('reverted');
      // The engine (u3-13) records the u3-05 undo before the products one.
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_items SET revert_status = 'reverted' WHERE id = ${stockItems[0].id}`);
      const [{ qty }] = await w.all<{ qty: number }>(
        Prisma.sql`SELECT coalesce(sum(quantity_on_hand), 0)::int AS qty FROM stock_levels WHERE product_variant_id = ${xl.entity_id}`,
      );
      expect(qty).toBe(0);
      const [outcome] = await w.revert([xl]);
      expect(outcome).toEqual(
        expect.objectContaining({
          status: 'blocked',
          reason: 'used_downstream',
          message_key: PRODUCTS_REVERT_MESSAGE_KEYS.variant_zeroed,
          message: variantZeroedMessage('XL'),
        }),
      );
      expect(variantZeroedMessage('XL')).toBe('XL quedó en 0; elimínala desde el producto si ya no la necesitas');
      expect(await variantsOf(w, parent)).toHaveLength(2);
    }));

  it('XL with stock of the run that u3-05 could NOT compensate → used_downstream without «quedó en 0»', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { loaded, xl } = await addXl(w, { stock_quantity: '6', cost_price: '20000' });
      expect(await w.loadStock(loaded)).toHaveLength(1);
      // The stock item stays (e.g. the units were sold): nothing went to 0.
      const [outcome] = await w.revert([xl]);
      expect(outcome).toEqual(
        expect.objectContaining({ status: 'blocked', reason: 'used_downstream', message_key: PRODUCTS_REVERT_MESSAGE_KEYS.variant_used }),
      );
      expect(outcome).not.toHaveProperty('message');
    }));

  // ── Update, price_update and their undo ──────────────────────────────────

  it('the undo of an update gives back price, categories and taxes while after_hash holds; a later change → changed_after_import', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const old = await w.category(`Ropa ${uid()}`);
      const next = await w.category(`Verano ${uid()}`);
      const [{ name: nextName }] = await w.all<{ name: string }>(Prisma.sql`SELECT name FROM categories WHERE id = ${next}`);
      const iva19 = await w.tax(`IVA 19 ${uid()}`);
      const iva5 = await w.tax(`IVA 5 ${uid()}`);
      const [{ name: iva5Name }] = await w.all<{ name: string }>(Prisma.sql`SELECT name FROM tax_categories WHERE id = ${iva5}`);
      const sku = `UPD-${uid()}`;
      const id = await w.product({ sku, base_price: 100 });
      await h.insert('product_categories', { product_id: id, category_id: old });
      await h.insert('product_tax_assignments', { product_id: id, tax_category_id: iva19, is_inclusive: false });

      const loaded = await w.load('update', [{ name: 'Camiseta nueva', sku, base_price: '150', category_names: nextName, tax_category_names: iva5Name }]);
      const item = loaded.items.find((i) => i.entity === 'products') as ImportRunItem;
      expect(item).toEqual(expect.objectContaining({ action: 'updated' }));
      expect(item.before).toEqual(expect.objectContaining({ base_price: '100', category_ids: [old] }));
      expect(w.payloads[0]).toEqual(expect.objectContaining({ category_ids: [next], tax_category_ids: [iva5] }));
      expect(w.payloads[0]).not.toHaveProperty('cost_price');

      const [outcome] = await w.revert([item]);
      expect(outcome).toEqual(expect.objectContaining({ status: 'reverted', message_key: PRODUCTS_REVERT_MESSAGE_KEYS.product_restored }));
      const restored = await productOf(w, id);
      expect(Number(restored.base_price)).toBe(100);
      expect(restored.name).not.toBe('Camiseta nueva');
      expect(await w.all(Prisma.sql`SELECT category_id FROM product_categories WHERE product_id = ${id}`)).toEqual([{ category_id: old }]);
      expect(await w.all(Prisma.sql`SELECT tax_category_id FROM product_tax_assignments WHERE product_id = ${id}`)).toEqual([{ tax_category_id: iva19 }]);

      // Someone touched it after the import: the undo leaves it.
      const sku2 = `UPD-${uid()}`;
      const id2 = await w.product({ sku: sku2, base_price: 100 });
      const loaded2 = await w.load('update', [{ name: 'Otra', sku: sku2, base_price: '150' }]);
      const item2 = loaded2.items.find((i) => i.entity === 'products') as ImportRunItem;
      await h.tx.$executeRaw(Prisma.sql`UPDATE products SET base_price = 170 WHERE id = ${id2}`);
      expect(await w.laterActivity([item2])).toEqual([expect.objectContaining({ item_id: item2.id, reason: 'changed_after_import' })]);
      const [blocked] = await w.revert([item2]);
      expect(blocked).toEqual(expect.objectContaining({ status: 'blocked', reason: 'changed_after_import' }));
      expect(Number((await productOf(w, id2)).base_price)).toBe(170);
    }));

  it('price_update only writes prices; its undo restores the price; an unknown SKU is an error', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `PRC-${uid()}`;
      const id = await w.product({ sku, base_price: 100, name: 'Arroz' });
      const loaded = await w.load('price_update', [
        { sku, base_price: '120' },
        { sku: `NOPE-${uid()}`, base_price: '10' },
      ]);
      expect(loaded.results.map((r) => r.status)).toEqual(['updated', 'error']);
      expect(loaded.results[1].error?.code).toBe('not_found_for_update');
      expect(w.payloads).toEqual([{ sku, name: 'Arroz', base_price: 120 }]);
      const item = loaded.items.find((i) => i.entity === 'products') as ImportRunItem;
      expect(Object.keys(item.after ?? {})).toEqual(['base_price']);
      await w.revert([item]);
      expect(Number((await productOf(w, id)).base_price)).toBe(100);
    }));

  it('validateRows warns a price change above 50 % (price_change)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `PRW-${uid()}`;
      await w.product({ sku, base_price: 100 });
      const staging = await w.stage([{ sku, base_price: '300' }]);
      const [v] = await w.as(() => w.target.validateRows(staging, { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'price_update' }));
      expect(v.status).toBe('warning');
      expect(v.issues).toEqual([expect.objectContaining({ code: 'price_change', field: 'base_price', severity: 'warning' })]);
    }));

  // ── Reimport after an undo ───────────────────────────────────────────────

  it('reimporting a product a previous undo archived reactivates it instead of creating another', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `RE-${uid()}`;
      const first = await w.load('create', [{ name: 'Panela', sku, base_price: '2000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      await w.revert([created]);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_run_items SET revert_status = 'reverted' WHERE id = ${created.id}`);
      expect((await productOf(w, created.entity_id as number)).state).toBe('archived');

      const run2 = await h.createRun(w.store);
      await h.tx.$executeRaw(Prisma.sql`UPDATE import_tables SET target_key = 'products' WHERE id = ${run2.table_id}`);
      const staging = await w.stage([{ name: 'Panela', sku, base_price: '2500' }], run2);
      const [v] = await w.as(() => w.target.validateRows(staging, { table_id: String(run2.table_id), run_id: run2.id, movement: 'upsert' }));
      expect(v.issues).toEqual([expect.objectContaining({ code: 'will_reactivate' })]);

      const second = await w.load('upsert', [{ name: 'Panela', sku, base_price: '2500' }], run2);
      expect(second.results[0]).toEqual(expect.objectContaining({ status: 'updated', entity_id: created.entity_id }));
      const items = second.items.filter((i) => i.entity === 'products');
      expect(items).toEqual([expect.objectContaining({ entity_id: created.entity_id, action: 'updated' })]);
      const reactivated = await productOf(w, created.entity_id as number);
      expect(reactivated.state).toBe('active');
      expect(Number(reactivated.base_price)).toBe(2500);
      const [{ n }] = await w.all<{ n: number }>(Prisma.sql`SELECT count(*)::int AS n FROM products WHERE store_id = ${w.store.store_id} AND sku = ${sku}`);
      expect(n).toBe(1);

      // Undoing the reimport puts it back archived with its old price.
      const [outcome] = await w.revert(items, run2);
      expect(outcome.status).toBe('reverted');
      const back = await productOf(w, created.entity_id as number);
      expect(back.state).toBe('archived');
      expect(Number(back.base_price)).toBe(2000);
    }));

  /** Undo of a whole run, recorded as the engine (u3-13) does. */
  async function undoRun(w: World, items: ImportRunItem[], r: HarnessRun) {
    const outcomes = await w.revert(items, r);
    for (const o of outcomes.filter((x) => x.status === 'reverted')) {
      await w.h.tx.$executeRaw(Prisma.sql`UPDATE import_run_items SET revert_status = 'reverted' WHERE id = ${o.item_id}`);
    }
    return outcomes;
  }

  async function secondRun(w: World) {
    const run2 = await w.h.createRun(w.store);
    await w.h.tx.$executeRaw(Prisma.sql`UPDATE import_tables SET target_key = 'products' WHERE id = ${run2.table_id}`);
    return run2;
  }

  it('reimporting with «Crear» reactivates the product the undo archived and loads the row (no exists_in_store)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REC-${uid()}`;
      const first = await w.load('create', [{ name: 'Panela', sku, base_price: '2000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      await undoRun(w, [created], w.run);

      const run2 = await secondRun(w);
      const staging = await w.stage([{ name: 'Panela', sku, base_price: '2600' }], run2);
      const [v] = await w.as(() => w.target.validateRows(staging, { table_id: String(run2.table_id), run_id: run2.id, movement: 'create' }));
      expect(v.status).toBe('warning');
      expect(v.issues).toEqual([expect.objectContaining({ code: 'will_reactivate' })]);

      const second = await w.load('create', [{ name: 'Panela', sku, base_price: '2600' }], run2);
      expect(second.results[0]).toEqual(expect.objectContaining({ status: 'updated', entity_id: created.entity_id }));
      expect(second.results[0].error).toBeUndefined();
      const product = await productOf(w, created.entity_id as number);
      expect(product.state).toBe('active');
      expect(Number(product.base_price)).toBe(2600);
      const [{ n }] = await w.all<{ n: number }>(Prisma.sql`SELECT count(*)::int AS n FROM products WHERE store_id = ${w.store.store_id} AND sku = ${sku}`);
      expect(n).toBe(1);
      // The item covers what the page wrote, not only the state.
      const item = second.items.find((i) => i.entity === 'products') as ImportRunItem;
      expect(item.after).toEqual(expect.objectContaining({ state: 'active', base_price: '2600' }));
      expect(item.before).toEqual(expect.objectContaining({ state: 'archived', base_price: '2000' }));
    }));

  it('reimporting with «Actualizar» finds the product it reactivates: no not_found_for_update, the row loads', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REU-${uid()}`;
      const first = await w.load('create', [{ name: 'Panela', sku, base_price: '2000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      await undoRun(w, [created], w.run);

      const run2 = await secondRun(w);
      const staging = await w.stage([{ name: 'Panela', sku, base_price: '2700' }], run2);
      const [v] = await w.as(() => w.target.validateRows(staging, { table_id: String(run2.table_id), run_id: run2.id, movement: 'update' }));
      expect(v).toEqual(expect.objectContaining({ status: 'warning', action: 'update', existing_id: created.entity_id }));
      expect(v.issues.map((i) => i.code)).toEqual(['will_reactivate']);

      const second = await w.load('update', [{ name: 'Panela', sku, base_price: '2700' }], run2);
      expect(second.results[0]).toEqual(expect.objectContaining({ status: 'updated', entity_id: created.entity_id }));
      expect(Number((await productOf(w, created.entity_id as number)).base_price)).toBe(2700);
    }));

  it('a «price_update» table never reactivates a product nor creates categories', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REP-${uid()}`;
      const first = await w.load('create', [{ name: 'Panela', sku, base_price: '2000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      await undoRun(w, [created], w.run);
      const run2 = await secondRun(w);
      const second = await w.load('price_update', [{ sku, base_price: '2100', category_names: `Nueva ${uid()}` }], run2);
      expect(second.items).toEqual([]);
      expect(second.results[0]).toEqual(expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'not_found_for_update' }) }));
      expect((await productOf(w, created.entity_id as number)).state).toBe('archived');
    }));

  it('the undo of a reactivated product someone edited afterwards → changed_after_import, the edit stays', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REE-${uid()}`;
      const first = await w.load('create', [{ name: 'Panela', sku, base_price: '2000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      await undoRun(w, [created], w.run);
      const run2 = await secondRun(w);
      const second = await w.load('upsert', [{ name: 'Panela', sku, base_price: '2500' }], run2);
      const item = second.items.find((i) => i.entity === 'products') as ImportRunItem;
      await h.tx.$executeRaw(Prisma.sql`UPDATE products SET base_price = 3000 WHERE id = ${created.entity_id}`);
      expect(await w.laterActivity([item], run2)).toEqual([expect.objectContaining({ item_id: item.id, reason: 'changed_after_import' })]);
      const [outcome] = await w.revert([item], run2);
      expect(outcome).toEqual(expect.objectContaining({ status: 'blocked', reason: 'changed_after_import' }));
      const kept = await productOf(w, created.entity_id as number);
      expect(kept.state).toBe('active');
      expect(Number(kept.base_price)).toBe(3000);
    }));

  it('the undo of a reactivated product that entered a draft purchase order → used_downstream, it stays active', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REO-${uid()}`;
      const first = await w.load('create', [{ name: 'Panela', sku, base_price: '2000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      await undoRun(w, [created], w.run);
      const run2 = await secondRun(w);
      const second = await w.load('upsert', [{ name: 'Panela', sku, base_price: '2500' }], run2);
      const item = second.items.find((i) => i.entity === 'products') as ImportRunItem;
      const supplier = (await h.insert('suppliers', { organization_id: w.store.organization_id, name: `Prov ${uid()}` })) as number;
      const po = (await h.insert('purchase_orders', {
        organization_id: w.store.organization_id,
        supplier_id: supplier,
        location_id: w.store.location_id,
        order_number: `OC-${uid()}`,
        status: 'draft',
      })) as number;
      await h.insert('purchase_order_items', { purchase_order_id: po, product_id: created.entity_id as number, quantity_ordered: 2 });
      const [outcome] = await w.revert([item], run2);
      expect(outcome).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
      expect((await productOf(w, created.entity_id as number)).state).toBe('active');
    }));

  it('a category and a brand an undo archived are reactivated by the reimport, without duplicates; its undo archives them again', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const categoryName = `Lácteos ${uid()}`;
      const brandName = `Alpina ${uid()}`;
      const first = await w.load('create', [{ name: 'Kumis', sku: `KUM-${uid()}`, base_price: '3000', category_names: categoryName, brand_name: brandName }]);
      const category = first.items.find((i) => i.entity === 'categories') as ImportRunItem;
      const brand = first.items.find((i) => i.entity === 'brands') as ImportRunItem;
      expect(category.group_key).toBe(`ref:categories:${category.entity_id}`);
      await undoRun(w, first.items, w.run);
      const stateOf = async (table: 'categories' | 'brands', id: number) =>
        (await w.one<{ state: string }>(Prisma.sql`SELECT state::text AS state FROM ${Prisma.raw(table)} WHERE id = ${id}`)).state;
      expect(await stateOf('categories', category.entity_id as number)).toBe('archived');
      expect(await stateOf('brands', brand.entity_id as number)).toBe('archived');

      const run2 = await secondRun(w);
      const staging = await w.stage([{ name: 'Avena', sku: `AVE-${uid()}`, base_price: '4000', category_names: categoryName }], run2);
      const [v] = await w.as(() => w.target.validateRows(staging, { table_id: String(run2.table_id), run_id: run2.id, movement: 'create' }));
      expect(v.issues).toEqual([expect.objectContaining({ code: 'will_reactivate', field: 'category_names' })]);

      const second = await w.load('create', [{ name: 'Avena', sku: `AVE-${uid()}`, base_price: '4000', category_names: categoryName, brand_name: brandName }], run2);
      const reCategory = second.items.find((i) => i.entity === 'categories') as ImportRunItem;
      const reBrand = second.items.find((i) => i.entity === 'brands') as ImportRunItem;
      expect(reCategory).toEqual(expect.objectContaining({ action: 'updated', entity_id: category.entity_id }));
      expect(reBrand).toEqual(expect.objectContaining({ action: 'updated', entity_id: brand.entity_id }));
      expect(await stateOf('categories', category.entity_id as number)).toBe('active');
      const [{ n }] = await w.all<{ n: number }>(
        Prisma.sql`SELECT count(*)::int AS n FROM categories WHERE store_id = ${w.store.store_id} AND name = ${categoryName}`,
      );
      expect(n).toBe(1);

      const outcomes = await w.revert(second.items, run2);
      expect(outcomes.every((o) => o.status === 'reverted')).toBe(true);
      expect(await stateOf('categories', category.entity_id as number)).toBe('archived');
      expect(await stateOf('brands', brand.entity_id as number)).toBe('archived');
    }));

  it('a reactivated category a live foreign product took afterwards → used_downstream', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const categoryName = `Granos ${uid()}`;
      const first = await w.load('create', [{ name: 'Arroz', sku: `ARZ-${uid()}`, base_price: '3000', category_names: categoryName }]);
      await undoRun(w, first.items, w.run);
      const run2 = await secondRun(w);
      const second = await w.load('create', [{ name: 'Frijol', sku: `FRI-${uid()}`, base_price: '5000', category_names: categoryName }], run2);
      const reCategory = second.items.find((i) => i.entity === 'categories') as ImportRunItem;
      const other = await w.product();
      await h.insert('product_categories', { product_id: other, category_id: reCategory.entity_id as number });
      const outcomes = await w.revert(second.items, run2);
      expect(outcomeOf(outcomes, reCategory)).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
    }));

  it('XL used in a recipe → blocked/used_downstream (no Restrict error) and the recipe keeps it', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const { parent, xl } = await addXl(w);
      const recipe = (await h.insert('recipes', {
        store_id: w.store.store_id,
        product_id: parent,
        product_variant_id: xl.entity_id as number,
        yield_quantity: 1,
        yield_unit: 'unit',
      })) as number;
      const [outcome] = await w.revert([xl]);
      expect(outcome).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
      const [kept] = await w.all<{ product_variant_id: number }>(Prisma.sql`SELECT product_variant_id FROM recipes WHERE id = ${recipe}`);
      expect(kept.product_variant_id).toBe(xl.entity_id);
    }));

  it('a product another recipe takes as an ingredient → blocked/used_downstream', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const loaded = await w.load('create', [{ name: 'Harina', sku: `HAR-${uid()}`, base_price: '3000' }]);
      const flour = loaded.items.find((i) => i.entity === 'products') as ImportRunItem;
      const dish = await w.product();
      const recipe_id = (await h.insert('recipes', { store_id: w.store.store_id, product_id: dish, yield_quantity: 1, yield_unit: 'unit' })) as number;
      await h.insert('recipe_items', { recipe_id, component_product_id: flour.entity_id as number, quantity: 1 });
      const outcomes = await w.revert(loaded.items);
      expect(outcomeOf(outcomes, flour)).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
    }));

  it('variants added to a store product get one group per row (independent undo)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const parentSku = `CAMG-${uid()}`;
      await w.product({ sku: parentSku, name: 'Camiseta' });
      const loaded = await w.load('upsert', [
        { parent_sku: parentSku, sku: `${parentSku}-XL`, variant_size: 'XL' },
        { parent_sku: parentSku, sku: `${parentSku}-M`, variant_size: 'M' },
      ]);
      expect(loaded.results.map((r) => r.group_key)).toEqual(loaded.staging.map((s) => s.row_ref));
    }));

  it('Revisar warns a «Cantidad» with no single owner and an axis cell with commas', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const staging = await w.stage([
        { name: 'Polo', sku: `POL-${uid()}`, base_price: '30000', variant_size: 'S; M; L', stock_quantity: '30' },
        { name: 'Gorra', sku: `GOR-${uid()}`, base_price: '20000', variant_size: 'S, M, L' },
      ]);
      const validations = await w.as(() => w.target.validateRows(staging, { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' }));
      expect(validations[0].issues).toEqual([expect.objectContaining({ code: 'parent_stock_ignored', field: 'stock_quantity', severity: 'warning' })]);
      expect(validations[1].issues).toEqual([expect.objectContaining({ code: 'variant_values_comma', field: 'variant_size', severity: 'warning' })]);
    }));

  it('QUI-1471 · un producto de una sola fila con talla y color avisa que no los guarda', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const staging = await w.stage([
        { name: 'Camisa', sku: `CAM-${uid()}`, base_price: '30000', variant_size: 'M', variant_color: 'Azul' },
        { name: 'Polo', sku: `POL-${uid()}-S`, base_price: '30000', variant_size: 'S' },
        { name: 'Polo', sku: `POL-${uid()}-M`, base_price: '30000', variant_size: 'M' },
      ]);
      const validations = await w.as(() => w.target.validateRows(staging, { table_id: String(w.run.table_id), run_id: w.run.id, movement: 'create' }));
      const lost = validations.map((v) => v.issues.filter((i) => i.code === 'variant_data_not_saved'));
      expect(lost[0]).toEqual([expect.objectContaining({ field: 'variant_size', severity: 'warning', message: expect.stringContaining('«Talla M», «Color Azul»') })]);
      expect(lost.slice(1)).toEqual([[], []]);
    }));

  it('a product a person archived is not reactivated: the writer creates a new one (QUI-1097)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `ARC-${uid()}`;
      const archived = await w.product({ sku, state: 'archived' });
      const loaded = await w.load('upsert', [{ name: 'Nuevo', sku, base_price: '10' }]);
      const item = loaded.items.find((i) => i.entity === 'products') as ImportRunItem;
      expect(item).toEqual(expect.objectContaining({ action: 'created' }));
      expect(item.entity_id).not.toBe(archived);
      expect((await productOf(w, archived)).state).toBe('archived');
    }));

  // ── Review 2 (u3-03) ─────────────────────────────────────────────────────

  /** Another table of the same run (multi-import, D11). */
  async function otherTable(w: World): Promise<HarnessRun> {
    const [{ source_id }] = await w.all<{ source_id: number }>(Prisma.sql`SELECT source_id FROM import_tables WHERE id = ${w.run.table_id}`);
    const tableId = (await w.h.insert('import_tables', {
      run_id: w.run.id,
      store_id: w.store.store_id,
      organization_id: w.store.organization_id,
      source_id,
      table_key: `precios-${uid()}`,
      target_key: 'products',
      movement: 'price_update',
    })) as number;
    return { ...w.run, table_id: tableId };
  }

  const itemRow = (w: World, id: number) =>
    w.one<{ before: Record<string, unknown> | null; after: Record<string, unknown>; after_hash: string }>(
      Prisma.sql`SELECT before, after, after_hash FROM import_run_items WHERE id = ${id}`,
    );

  it('an update row with only SKU + «Cantidad» emits no products item (no false changed_after_import) and its stock still goes to u3-05', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `CNT-${uid()}`;
      const id = await w.product({ sku });
      const loaded = await w.load('update', [{ sku, stock_quantity: '7' }]);
      expect(loaded.results[0]).toEqual(expect.objectContaining({ status: 'updated', entity_id: id, stock_sku: sku }));
      expect(loaded.items.filter((i) => i.entity === 'products')).toEqual([]);
      // The writer keeps the product's own name and price (no 0 from a missing column).
      expect(w.payloads[0]).toEqual(expect.objectContaining({ sku, base_price: 100 }));
      const kept = await productOf(w, id);
      expect(Number(kept.base_price)).toBe(100);
      expect(kept.name).toMatch(/^Camiseta /);
      expect(w.target.stockRows(loaded.staging, loaded.results)).toEqual([
        expect.objectContaining({ row_id: loaded.staging[0].id, data: expect.objectContaining({ sku, quantity: 7 }) }),
      ]);
    }));

  it('a product created by one table and re-priced by another of the same run keeps one created item; the undo archives it with no false block', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `MT-${uid()}`;
      const first = await w.load('create', [{ name: 'Café', sku, base_price: '1000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      const prices = await otherTable(w);
      const second = await w.load('price_update', [{ sku, base_price: '1300' }], prices);
      expect(second.results[0]).toEqual(expect.objectContaining({ status: 'updated', entity_id: created.entity_id }));
      expect(second.items.filter((i) => i.entity === 'products')).toEqual([]);
      const merged = await itemRow(w, created.id);
      expect(merged.before).toBeNull();
      expect(merged.after).toEqual(expect.objectContaining({ base_price: '1300' }));
      created.after = merged.after;
      created.after_hash = merged.after_hash;
      expect(await w.laterActivity([created])).toEqual([]);
      const [outcome] = await w.revert([created]);
      expect(outcome).toEqual(expect.objectContaining({ status: 'reverted', message_key: PRODUCTS_REVERT_MESSAGE_KEYS.product_archived }));
      expect((await productOf(w, created.entity_id as number)).state).toBe('archived');
    }));

  it('a «Crear» table on a product another table of the run created is a clash (exists_in_store)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `MT2-${uid()}`;
      await w.load('create', [{ name: 'Té', sku, base_price: '1000' }]);
      const again = await otherTable(w);
      const second = await w.load('create', [{ name: 'Té', sku, base_price: '1100' }], again);
      expect(second.results[0]).toEqual(expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'exists_in_store' }) }));
    }));

  it('an updated product re-priced by another table keeps one item whose before covers both tables; the undo restores both', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `MT3-${uid()}`;
      const id = await w.product({ sku, name: 'Azúcar', base_price: 100 });
      const first = await w.load('update', [{ sku, name: 'Azúcar morena' }]);
      const updated = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      expect(Object.keys(updated.after ?? {})).not.toContain('base_price');
      const prices = await otherTable(w);
      const second = await w.load('price_update', [{ sku, base_price: '140' }], prices);
      expect(second.items.filter((i) => i.entity === 'products')).toEqual([]);
      const merged = await itemRow(w, updated.id);
      expect(merged.before).toEqual(expect.objectContaining({ base_price: '100' }));
      expect(merged.after).toEqual(expect.objectContaining({ base_price: '140', name: 'Azúcar morena' }));
      Object.assign(updated, merged);
      const [outcome] = await w.revert([updated]);
      expect(outcome.status).toBe('reverted');
      const back = await productOf(w, id);
      expect(Number(back.base_price)).toBe(100);
      expect(back.name).toBe('Azúcar');
    }));

  it('a run product that stays blocked in the same undo pass keeps the category and the brand the run created for it', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const loaded = await w.load('create', [
        { name: 'Kumis', sku: `KUM-${uid()}`, base_price: '3000', category_names: `Fermentados ${uid()}`, brand_name: `Colanta ${uid()}` },
      ]);
      const product = loaded.items.find((i) => i.entity === 'products') as ImportRunItem;
      const category = loaded.items.find((i) => i.entity === 'categories') as ImportRunItem;
      const brand = loaded.items.find((i) => i.entity === 'brands') as ImportRunItem;
      const supplier = (await h.insert('suppliers', { organization_id: w.store.organization_id, name: `Prov ${uid()}` })) as number;
      const po = (await h.insert('purchase_orders', {
        organization_id: w.store.organization_id,
        supplier_id: supplier,
        location_id: w.store.location_id,
        order_number: `OC-${uid()}`,
        status: 'draft',
      })) as number;
      await h.insert('purchase_order_items', { purchase_order_id: po, product_id: product.entity_id as number, quantity_ordered: 2 });

      const outcomes = await w.revert(loaded.items);
      expect(outcomeOf(outcomes, product)).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
      expect(outcomeOf(outcomes, category)).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
      expect(outcomeOf(outcomes, brand)).toEqual(expect.objectContaining({ status: 'blocked', reason: 'used_downstream' }));
      const [{ state }] = await w.all<{ state: string }>(Prisma.sql`SELECT state::text AS state FROM categories WHERE id = ${category.entity_id}`);
      expect(state).toBe('active');
      const [{ state: brandState }] = await w.all<{ state: string }>(Prisma.sql`SELECT state::text AS state FROM brands WHERE id = ${brand.entity_id}`);
      expect(brandState).toBe('active');
      expect((await productOf(w, product.entity_id as number)).state).toBe('active');
    }));

  it('the variants of a run product that stays blocked stay with it (never «reverted with its parent»)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const name = `Polo ${uid()}`;
      const sku = `POLO-${uid()}`;
      const loaded = await w.load('create', [
        { name, sku, base_price: '30000', variant_size: 'S' },
        { name, sku: `${sku}-M`, base_price: '30000', variant_size: 'M' },
      ]);
      const product = loaded.items.find((i) => i.entity === 'products') as ImportRunItem;
      const variants = loaded.items.filter((i) => (i.entity as string) === 'product_variants');
      expect(variants).toHaveLength(2);
      await h.tx.$executeRaw(Prisma.sql`UPDATE products SET base_price = 99 WHERE id = ${product.entity_id}`);
      const outcomes = await w.revert(loaded.items);
      expect(outcomeOf(outcomes, product)).toEqual(expect.objectContaining({ status: 'blocked', reason: 'changed_after_import' }));
      for (const v of variants) {
        expect(outcomeOf(outcomes, v)).toEqual(expect.objectContaining({ status: 'blocked', reason: 'changed_after_import' }));
      }
      expect((await productOf(w, product.entity_id as number)).state).toBe('active');
    }));

  it('a reactivated product whose row fails goes back to archived; the undo reverts its item without a false block', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REF-${uid()}`;
      const first = await w.load('create', [{ name: 'Panela', sku, base_price: '2000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      await undoRun(w, [created], w.run);

      const run2 = await secondRun(w);
      // The writer rejects the row after step 1 reactivated the product.
      const writer = (w.target as unknown as { writer: { uploadProducts: jest.Mock } }).writer;
      writer.uploadProducts.mockImplementationOnce(async () => ({
        results: [{ status: 'error', message: 'El precio no es válido', error_code: 'invalid_price' }],
      }));
      const second = await w.load('upsert', [{ name: 'Panela', sku, base_price: '2500' }], run2);
      expect(second.results[0]).toEqual(expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'invalid_price' }) }));
      const product = await productOf(w, created.entity_id as number);
      expect(product.state).toBe('archived');
      expect(Number(product.base_price)).toBe(2000);
      const item = second.items.find((i) => i.entity === 'products') as ImportRunItem;
      expect(item.after).toEqual(expect.objectContaining({ state: 'archived' }));
      expect(await w.laterActivity([item], run2)).toEqual([]);
      const [outcome] = await w.revert([item], run2);
      expect(outcome.status).toBe('reverted');
      expect((await productOf(w, created.entity_id as number)).state).toBe('archived');
    }));

  it('a row the page rejects anyway (unknown tax, «Crear» on a live SKU) creates no category or brand and reactivates nothing', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const sku = `REF-${uid()}`;
      const first = await w.load('create', [{ name: 'Panela', sku, base_price: '2000' }]);
      const created = first.items.find((i) => i.entity === 'products') as ImportRunItem;
      await undoRun(w, [created], w.run);

      const run2 = await secondRun(w);
      const live = await w.product();
      const [liveSku] = (await w.all<{ sku: string }>(Prisma.sql`SELECT sku FROM products WHERE id = ${live}`)).map((r) => r.sku);
      const category = `Dulces ${uid()}`;
      const brand = `Marca ${uid()}`;
      const loaded = await w.load(
        'create',
        [
          { name: 'Panela', sku, base_price: '2500', category_names: category, brand_name: brand, tax_category_names: `No existe ${uid()}` },
          { name: 'Otra', sku: liveSku, base_price: '10', category_names: category, brand_name: brand },
        ],
        run2,
      );
      expect(loaded.results.map((r) => r.error?.code)).toEqual(['tax_not_found', 'exists_in_store']);
      expect(loaded.items).toEqual([]);
      expect(await w.all(Prisma.sql`SELECT id FROM categories WHERE store_id = ${w.store.store_id} AND lower(name) = lower(${category})`)).toEqual([]);
      expect(await w.all(Prisma.sql`SELECT id FROM brands WHERE store_id = ${w.store.store_id} AND lower(name) = lower(${brand})`)).toEqual([]);
      expect((await productOf(w, created.entity_id as number)).state).toBe('archived');
    }));

  // ── Taxes of a sister store, references across connections, real writer ──

  it('QUI-1471 · «Porcentaje IVA» → 19: el producto entra con el IVA 19 % de la tienda, también al actualizar; uno que no hay deja la fila en error', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const withRate = async (rate: string): Promise<number> => {
        const id = await w.tax(`Impuesto ${uid()}`);
        await h.insert('tax_rates', { tax_category_id: id, store_id: w.store.store_id, rate, name: 'Tarifa' });
        return id;
      };
      const iva19 = await withRate('0.19');
      const iva5 = await withRate('0.05');
      const loaded = await w.load('create', [{ name: 'Gaseosa', sku: `GAS-${uid()}`, base_price: '3000', tax_category_names: '19' }]);
      expect(loaded.results[0].status).toBe('created');
      expect(w.payloads[0]).toEqual(expect.objectContaining({ tax_category_ids: [iva19] }));

      const sku = `UPD-${uid()}`;
      await w.product({ sku, base_price: 100 });
      const updated = await w.load('update', [{ name: 'Leche', sku, base_price: '150', tax_category_names: '0,05' }], await secondRun(w));
      expect(updated.results[0].status).toBe('updated');
      expect(w.payloads.at(-1)).toEqual(expect.objectContaining({ tax_category_ids: [iva5] }));

      const run3 = await secondRun(w);
      const none = await w.load('create', [{ name: 'Postre', sku: `POS-${uid()}`, base_price: '3000', tax_category_names: '16%' }], run3);
      expect(none.results[0].error?.code).toBe('tax_not_found');
      const [validation] = await w.as(() => w.target.validateRows(none.staging, { table_id: String(run3.table_id), run_id: run3.id, movement: 'create' }));
      expect(validation.issues.find((i) => i.field === 'tax_category_names')?.message).toContain('no tiene un impuesto del 16 %');
    }));

  it('a tax named like one of a sister store of the organization resolves to this store\'s, never the sister\'s', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const name = `IVA 19% ${uid()}`;
      // The default-taxes seeder writes each store's taxes with store AND organization.
      const sister = (await h.insert('tax_categories', { store_id: h.c.store_id, organization_id: h.c.organization_id, name, archived_at: null })) as number;
      const own = (await h.insert('tax_categories', { store_id: w.store.store_id, organization_id: w.store.organization_id, name, archived_at: null })) as number;
      expect(sister).toBeLessThan(own);
      const loaded = await w.load('create', [{ name: 'Gaseosa', sku: `GAS-${uid()}`, base_price: '3000', tax_category_names: name }]);
      expect(loaded.results[0].status).toBe('created');
      expect(w.payloads[0]).toEqual(expect.objectContaining({ tax_category_ids: [own] }));

      // Only the sister has it: not found here (never borrowed).
      const onlySister = `INC 8% ${uid()}`;
      await h.insert('tax_categories', { store_id: h.c.store_id, organization_id: h.c.organization_id, name: onlySister, archived_at: null });
      const run2 = await secondRun(w);
      const other = await w.load('create', [{ name: 'Postre', sku: `POS-${uid()}`, base_price: '3000', tax_category_names: onlySister }], run2);
      expect(other.results[0].error?.code).toBe('tax_not_found');
      const [validation] = await w.as(() => w.target.validateRows(other.staging, { table_id: String(run2.table_id), run_id: run2.id, movement: 'create' }));
      expect(validation.issues.map((i) => i.field)).toContain('tax_category_names');
    }));

  it('a category, brand or reactivated product of step 1 not COMMITTED yet fails the row closed: the writer never runs for it', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      // A client on its own connection sees only committed rows, like the writer.
      const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
      const committed = new PrismaClient({ adapter: new PrismaPg(pool) });
      try {
        const writer = { uploadProducts: jest.fn(async () => ({ results: [] })) };
        const strict = new ProductsImportTargetAdapter(
          { entity: 'products' } as never,
          { withoutScope: () => committed } as never,
          writer as never,
          parsers,
        );
        await h.tx.$executeRaw(Prisma.sql`UPDATE import_tables SET movement = 'create' WHERE id = ${w.run.table_id}`);
        const staging = await w.stage([
          { name: 'Kumis', sku: `KUM-${uid()}`, base_price: '2500', category_names: `Lácteos ${uid()}`, brand_name: `Colanta ${uid()}` },
          { name: 'Arepa', sku: `ARE-${uid()}`, base_price: '1500' },
        ]);
        // Step 1 run INSIDE the page transaction (the contract breach).
        const refs = await w.as(() => strict.prepareReferences(staging, w.ctx()));
        expect(refs.map((r) => r.entity).sort()).toEqual(['brands', 'categories']);
        const results = await w.as(() => strict.applyPage(staging, w.ctx()));
        expect(results[0]).toEqual(expect.objectContaining({ status: 'error', error: expect.objectContaining({ code: 'reference_uncommitted' }) }));
        expect(writer.uploadProducts).toHaveBeenCalledTimes(1);
        const sent = (writer.uploadProducts.mock.calls[0] as unknown as [{ products: { sku: string }[] }])[0].products;
        expect(sent.map((p) => p.sku)).toEqual([staging[1].data.sku]);
      } finally {
        await committed.$disconnect();
        await pool.end();
      }
    }));

  it('with the REAL ProductsBulkService: ids reach create/update, the brand is kept, no stock or initial load, update keeps name and price', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const tx = h.tx;
      const productsService = {
        create: jest.fn(async (dto: Record<string, unknown>) => {
          const id = (await h.insert('products', {
            store_id: w.store.store_id,
            name: dto.name as string,
            sku: dto.sku as string,
            slug: `p-${uid()}`,
            base_price: dto.base_price as number,
            brand_id: (dto.brand_id as number | undefined) ?? null,
            state: 'active',
            product_type: 'physical',
            track_inventory: true,
          })) as number;
          for (const category_id of (dto.category_ids as number[] | undefined) ?? []) {
            await tx.product_categories.create({ data: { product_id: id, category_id } });
          }
          for (const tax_category_id of (dto.tax_category_ids as number[] | undefined) ?? []) {
            await tx.product_tax_assignments.create({ data: { product_id: id, tax_category_id } });
          }
          return { id };
        }),
        update: jest.fn(async (id: number, dto: Record<string, unknown>) => {
          const data: Record<string, unknown> = {};
          for (const key of ['name', 'base_price', 'brand_id']) if (dto[key] !== undefined) data[key] = dto[key];
          if (Object.keys(data).length > 0) await tx.products.update({ where: { id }, data: data as never });
          return { id };
        }),
        createVariant: jest.fn(),
        updateVariant: jest.fn(),
      };
      const noStock = new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : () => { throw new Error(`stock path touched: ${String(key)}`); }) });
      const real = new ProductsBulkService(
        w.prisma,
        productsService as never,
        { validateStoreAccess: jest.fn(async () => undefined) } as never,
        {} as never,
        noStock as never,
        noStock as never,
      );
      const target = new ProductsImportTargetAdapter({ entity: 'products' } as never, w.prisma, real, parsers);
      const tax = await w.tax(`IVA ${uid()}`);
      const [{ name: taxName }] = await w.all<{ name: string }>(Prisma.sql`SELECT name FROM tax_categories WHERE id = ${tax}`);
      const existingSku = `EXI-${uid()}`;
      const existing = await w.product({ sku: existingSku });

      await tx.$executeRaw(Prisma.sql`UPDATE import_tables SET movement = 'upsert' WHERE id = ${w.run.table_id}`);
      const newSku = `YOG-${uid()}`;
      const staging = await w.stage([
        { name: 'Yogur', sku: newSku, base_price: '3500', cost_price: '2000', stock_quantity: '10', category_names: `Lácteos ${uid()}`, brand_name: `Alpina ${uid()}`, tax_category_names: taxName },
        { sku: existingSku, stock_quantity: '7', cost_price: '55' },
      ]);
      const refs = await w.as(() => target.prepareReferences(staging, w.ctx()));
      const brandId = refs.find((r) => r.entity === 'brands')?.entity_id;
      const categoryId = refs.find((r) => r.entity === 'categories')?.entity_id;
      const results = await w.as(() => target.applyPage(staging, w.ctx()));
      expect(results.map((r) => r.status)).toEqual(['created', 'updated']);

      expect(productsService.create).toHaveBeenCalledTimes(1);
      const createDto = productsService.create.mock.calls[0][0];
      expect(createDto).toEqual(expect.objectContaining({ sku: newSku, brand_id: brandId, category_ids: [categoryId], tax_category_ids: [tax] }));
      expect(createDto).not.toHaveProperty('stock_quantity');
      const createdId = results[0].entity_id as number;
      const [row] = await w.all<{ brand_id: number | null }>(Prisma.sql`SELECT brand_id FROM products WHERE id = ${createdId}`);
      // validateProductData saw the committed brand: not dropped («sin marca»).
      expect(row.brand_id).toBe(brandId);

      expect(productsService.update).toHaveBeenCalledTimes(1);
      const [updatedId, updateDto] = productsService.update.mock.calls[0];
      expect(updatedId).toBe(existing);
      expect(updateDto).toEqual(expect.objectContaining({ base_price: 100 }));
      expect(String(updateDto.name)).toMatch(/^Camiseta /);
      expect(updateDto).not.toHaveProperty('cost_price');
      expect(Number((await productOf(w, existing)).base_price)).toBe(100);
      // The stock goes to u3-05 only.
      const [{ n }] = await w.all<{ n: number }>(Prisma.sql`SELECT count(*)::int AS n FROM stock_levels WHERE product_id IN (${createdId}, ${existing})`);
      expect(n).toBe(0);
      expect(target.stockRows(staging, results).map((r) => r.data)).toEqual([
        { sku: newSku, quantity: 10, unit_cost: 2000 },
        { sku: existingSku, quantity: 7, unit_cost: 55 },
      ]);

      // price_update through the real writer: only the prices change.
      const run2 = await secondRun(w);
      await tx.$executeRaw(Prisma.sql`UPDATE import_tables SET movement = 'price_update' WHERE id = ${run2.table_id}`);
      const priceRows = await w.stage([{ sku: existingSku, base_price: '150' }], run2);
      const priced = await w.as(() => target.applyPage(priceRows, w.ctx(run2)));
      expect(priced[0].status).toBe('updated');
      expect(productsService.update.mock.calls[1][1]).toEqual(expect.objectContaining({ base_price: 150 }));
      expect(Number((await productOf(w, existing)).base_price)).toBe(150);
    }));
});
