import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma } from '@prisma/client';
import {
  PROBE_VARIANT_ENTITY,
  PosteriorActivityProbe,
  loadPosteriorProbeRun,
} from './posterior-activity.probe';
import {
  VARIANT_REFERENCING_TABLES,
  variantReferenceKey,
  type VariantReference,
  type VariantReferenceOnDelete,
} from './variant-references';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessValue,
} from '../../../../../test/imports/two-store.harness';

/**
 * `VARIANT_REFERENCING_TABLES` (H22, §5.3.1): shape of the list, drift
 * against `pg_constraint` and one foreign row per table → `used_downstream`.
 * The database part runs against a disposable Postgres (see the harness).
 */

/** Short unique suffix (codes are often varchar(20)). */
const uid = (): string => Math.random().toString(36).slice(2, 10);
/** Supplier product the implicit join row points at (FK triggers are off for it). */
const SUPPLIER_PRODUCT_ID = 424242;

describe('VARIANT_REFERENCING_TABLES · shape (H22)', () => {
  const fks = VARIANT_REFERENCING_TABLES.filter((r) => r.kind === 'fk');

  it('lists the 31 models (26 by product_variant_id + variant_id + component_variant_id + 3 of the loyalty card), the implicit table and the 2 relation-less columns', () => {
    expect(fks).toHaveLength(31);
    expect(fks.filter((r) => r.column === 'product_variant_id')).toHaveLength(
      26,
    );
    expect(fks.map(variantReferenceKey)).toEqual(
      expect.arrayContaining([
        'product_price_tier_overrides.variant_id',
        'product_options.component_variant_id',
        'loyalty_program_store_items.variant_id',
        'loyalty_program_versions.reward_variant_id',
        'loyalty_rewards.variant_id',
      ]),
    );
    expect(
      VARIANT_REFERENCING_TABLES.filter((r) => r.kind === 'implicit').map(
        variantReferenceKey,
      ),
    ).toEqual(['_product_variantsTosupplier_products.A']);
    // The join row reports the supplier product it links, not itself.
    expect(
      VARIANT_REFERENCING_TABLES.filter((r) => r.kind === 'implicit').map(
        (r) => r.ref_table,
      ),
    ).toEqual(['supplier_products']);
    expect(
      VARIANT_REFERENCING_TABLES.filter((r) => r.kind === 'column')
        .map(variantReferenceKey)
        .sort(),
    ).toEqual([
      'order_item_options.component_variant_id',
      'production_order_lines.component_variant_id',
    ]);
    expect(
      new Set(VARIANT_REFERENCING_TABLES.map(variantReferenceKey)).size,
    ).toBe(VARIANT_REFERENCING_TABLES.length);
  });

  it('14 models delete in cascade (purchase, sales, transfer, return items and cost layers among them) and recipes is Restrict', () => {
    const cascade = fks
      .filter((r) => r.on_delete === 'cascade')
      .map((r) => r.table);
    expect(cascade).toHaveLength(14);
    expect(cascade).toEqual(
      expect.arrayContaining([
        'purchase_order_items',
        'sales_order_items',
        'stock_transfer_items',
        'return_order_items',
        'inventory_cost_layers',
        'inventory_movements',
        'stock_reservations',
      ]),
    );
    expect(fks.find((r) => r.table === 'recipes')?.on_delete).toBe('restrict');
  });
});

// ─── Drift without a database (runs in every CI lane) ──────────────────────

/** Table name of every model (`@@map` wins over the model name). */
interface SchemaModel {
  name: string;
  table: string;
  body: string;
}

function readSchemaModels(): SchemaModel[] {
  const schema = readFileSync(
    join(__dirname, '../../../../../prisma/schema.prisma'),
    'utf8',
  );
  const models: SchemaModel[] = [];
  for (const match of schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const [, name, body] = match;
    const mapped = /^\s*@@map\("([^"]+)"\)/m.exec(body);
    models.push({ name, table: mapped ? mapped[1] : name, body });
  }
  return models;
}

const PRISMA_ON_DELETE: Record<string, VariantReferenceOnDelete> = {
  Cascade: 'cascade',
  Restrict: 'restrict',
  SetNull: 'set_null',
  NoAction: 'no_action',
};

/** Integer `*variant_id` columns that do not point to `product_variants`. */
const NOT_A_VARIANT_REFERENCE = new Set(['import_run_effects.variant_id']);

describe('VARIANT_REFERENCING_TABLES · drift against schema.prisma (no database)', () => {
  const models = readSchemaModels();

  it('every relation to product_variants in schema.prisma is listed, with the same onDelete, and nothing else', () => {
    const inSchema: string[] = [];
    for (const model of models) {
      for (const line of model.body.split('\n')) {
        const field =
          /^\s*\w+\s+product_variants\??\s+@relation\(([^)]*)\)/.exec(line);
        if (!field) continue;
        const column = /fields:\s*\[(\w+)\]/.exec(field[1]);
        const onDelete = /onDelete:\s*(\w+)/.exec(field[1]);
        // Prisma's default for an optional relation is SetNull.
        const action = onDelete ? PRISMA_ON_DELETE[onDelete[1]] : 'set_null';
        inSchema.push(`${model.table}.${column ? column[1] : '?'}:${action}`);
      }
    }
    const listed = VARIANT_REFERENCING_TABLES.filter((r) => r.kind === 'fk')
      .map((r) => `${variantReferenceKey(r)}:${r.on_delete}`)
      .sort();
    // A new relation that is not listed (or a listed one that is gone) fails here.
    expect(inSchema.sort()).toEqual(listed);
  });

  it('the implicit many-to-many with supplier_products is the only many-to-many of product_variants and is listed', () => {
    const variants = models.find((m) => m.name === 'product_variants');
    const listTypes = new Set(
      [...(variants?.body ?? '').matchAll(/^\s*\w+\s+(\w+)\[\]/gm)].map(
        (m) => m[1],
      ),
    );
    // Both sides are lists only in a many-to-many (its join table is implicit).
    const manyToMany = models
      .filter(
        (m) =>
          m.name !== 'product_variants' &&
          listTypes.has(m.name) &&
          /^\s*\w+\s+product_variants\[\]/m.test(m.body),
      )
      .map((m) => m.table);
    expect(manyToMany).toEqual(['supplier_products']);
    expect(
      VARIANT_REFERENCING_TABLES.filter((r) => r.kind === 'implicit').map(
        variantReferenceKey,
      ),
    ).toEqual(['_product_variantsTosupplier_products.A']);
  });

  it('every integer *variant_id column without a relation is listed as kind column', () => {
    const relationColumns = new Set<string>();
    const columns: string[] = [];
    for (const model of models) {
      for (const line of model.body.split('\n')) {
        const rel = /@relation\([^)]*fields:\s*\[(\w+)\]/.exec(line);
        if (rel) relationColumns.add(`${model.table}.${rel[1]}`);
        const col = /^\s*(\w*variant_id)\s+Int\??(?:\s|$)/.exec(line);
        if (col) columns.push(`${model.table}.${col[1]}`);
      }
    }
    const relationLess = columns
      .filter((c) => !relationColumns.has(c) && !NOT_A_VARIANT_REFERENCE.has(c))
      .sort();
    expect(relationLess).toEqual(
      VARIANT_REFERENCING_TABLES.filter((r) => r.kind === 'column')
        .map(variantReferenceKey)
        .sort(),
    );
  });
});

const ON_DELETE: Record<string, VariantReferenceOnDelete> = {
  c: 'cascade',
  r: 'restrict',
  n: 'set_null',
  a: 'no_action',
};

describeTwoStores('VARIANT_REFERENCING_TABLES · Postgres', () => {
  jest.setTimeout(180_000);
  afterAll(() => closeTwoStoreHarness());

  it('drift: every FK to product_variants in pg_constraint is listed, with the same ON DELETE, and nothing else', async () => {
    await withTwoStores(async (h) => {
      const rows = await h.tx.$queryRaw<
        { table_name: string; column_name: string; action: string }[]
      >(Prisma.sql`
        SELECT c.conrelid::regclass::text AS table_name, a.attname AS column_name, c.confdeltype::text AS action
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'product_variants'::regclass`);
      const inDatabase = rows
        .map((r) => `${r.table_name.replace(/"/g, '')}.${r.column_name}`)
        .sort();
      const listed = VARIANT_REFERENCING_TABLES.filter(
        (r) => r.kind !== 'column',
      )
        .map(variantReferenceKey)
        .sort();
      // A new FK that is not listed (or a listed one that is gone) fails here.
      expect(inDatabase).toEqual(listed);
      for (const row of rows) {
        const key = `${row.table_name.replace(/"/g, '')}.${row.column_name}`;
        const ref = VARIANT_REFERENCING_TABLES.find(
          (r) => variantReferenceKey(r) === key,
        ) as VariantReference;
        expect({ key, on_delete: ref.on_delete }).toEqual({
          key,
          on_delete: ON_DELETE[row.action],
        });
      }
    });
  });

  it('the relation-less columns exist as integers and have no FK', async () => {
    await withTwoStores(async (h) => {
      for (const ref of VARIANT_REFERENCING_TABLES.filter(
        (r) => r.kind === 'column',
      )) {
        const columns = await h.tx.$queryRaw<{ udt_name: string }[]>(Prisma.sql`
          SELECT udt_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = ${ref.table} AND column_name = ${ref.column}`);
        expect({
          key: variantReferenceKey(ref),
          type: columns[0]?.udt_name,
        }).toEqual({ key: variantReferenceKey(ref), type: 'int4' });
        const fk = await h.tx.$queryRaw<unknown[]>(Prisma.sql`
          SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
          WHERE c.contype = 'f' AND c.conrelid = ${ref.table}::regclass AND a.attname = ${ref.column}`);
        expect(fk).toEqual([]);
      }
    });
  });

  it.each(
    VARIANT_REFERENCING_TABLES.map((r) => [variantReferenceKey(r), r] as const),
  )('a foreign row in %s → used_downstream', async (_key, ref) => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const product = (await h.insert('products', {
        store_id: h.a.store_id,
        name: 'Ajeno',
        slug: `ajeno-${uid()}`,
        base_price: 1,
      })) as number;
      const variant = (await h.insert('product_variants', {
        product_id: product,
        sku: 'XL',
      })) as number;
      const item = (await h.insert('import_run_items', {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        table_id: run.table_id,
        entity: PROBE_VARIANT_ENTITY,
        entity_id: variant,
        action: 'created',
      })) as number;
      const loaded = await loadPosteriorProbeRun(h.tx, {
        run_id: run.id,
        store_id: run.store_id,
      });
      const probe = new PosteriorActivityProbe(h.tx, loaded!, new Date());
      expect(
        await probe.variantReferences([{ item_id: item, variant_id: variant }]),
      ).toEqual([]);

      // Only the variant column matters: other FKs of the referencing row
      // are not under test, so their triggers are off for this row.
      await h.tx.$executeRawUnsafe(
        `SET LOCAL session_replication_role = replica`,
      );
      const values: Record<string, HarnessValue> = { [ref.column]: variant };
      if (ref.table === 'stock_levels') values.quantity_on_hand = 1;
      // The implicit join row points at a supplier product: that is what
      // the block reports (`ref_table: 'supplier_products'`).
      if (ref.kind === 'implicit') values[ref.ref_column] = SUPPLIER_PRODUCT_ID;
      if (
        ref.kind === 'fk' &&
        ref.table !== 'product_price_tier_overrides' &&
        ref.table !== 'product_options'
      ) {
        // Most rows also name the product of the variant.
        values.product_id = product;
      }
      const id = await h.insert(
        ref.table,
        await onlyExisting(h.tx, ref.table, values),
      );
      await h.tx.$executeRawUnsafe(
        `SET LOCAL session_replication_role = origin`,
      );

      const found = await probe.variantReferences([
        { item_id: item, variant_id: variant },
      ]);
      expect(found).toEqual([
        {
          item_id: item,
          reason: 'used_downstream',
          ref: {
            ref_table: ref.ref_table ?? ref.table,
            ref_id: ref.kind === 'implicit' ? SUPPLIER_PRODUCT_ID : id,
          },
        },
      ]);
    });
  });

  it('an empty stock level (no stock, nothing reserved) is not a use', async () => {
    await withTwoStores(async (h) => {
      const run = await h.createRun(h.a);
      const product = (await h.insert('products', {
        store_id: h.a.store_id,
        name: 'Ajeno',
        slug: `ajeno-${uid()}`,
        base_price: 1,
      })) as number;
      const variant = (await h.insert('product_variants', {
        product_id: product,
        sku: 'M',
      })) as number;
      await h.insert('stock_levels', {
        product_id: product,
        product_variant_id: variant,
        location_id: h.a.location_id,
        quantity_on_hand: 0,
        quantity_reserved: 0,
      });
      const item = (await h.insert('import_run_items', {
        run_id: run.id,
        store_id: run.store_id,
        organization_id: run.organization_id,
        table_id: run.table_id,
        entity: PROBE_VARIANT_ENTITY,
        entity_id: variant,
        action: 'created',
      })) as number;
      const probe = new PosteriorActivityProbe(
        h.tx,
        (await loadPosteriorProbeRun(h.tx, {
          run_id: run.id,
          store_id: run.store_id,
        }))!,
        new Date(),
      );
      expect(
        await probe.variantReferences([{ item_id: item, variant_id: variant }]),
      ).toEqual([]);
    });
  });
});

/** Keeps the keys of `values` that are columns of `table`. */
async function onlyExisting(
  tx: Prisma.TransactionClient,
  table: string,
  values: Record<string, HarnessValue>,
): Promise<Record<string, HarnessValue>> {
  const rows = await tx.$queryRaw<{ column_name: string }[]>(Prisma.sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${table}`);
  const names = new Set(rows.map((r) => r.column_name));
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => names.has(key)),
  );
}
