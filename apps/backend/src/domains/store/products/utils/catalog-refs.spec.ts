import { ProductsBulkService } from '../products-bulk.service';
import {
  CATALOG_REF_BULK_DESCRIPTION,
  resolveBrand,
  resolveCategory,
  type CatalogRefsDb,
} from './catalog-refs';

/**
 * u3-03 · `resolveCategory` / `resolveBrand` extracted from the products
 * writer (odd/tasks/importador-universal.md H21, §5.3.1 «Categorías y
 * marcas»). The writer keeps the same behaviour (it delegates with its scoped
 * client) and the importer calls them with the runner's transaction.
 */

interface Row {
  id: number;
  store_id: number;
  name: string;
  slug: string;
  state: string;
  description?: string;
}

/** In-memory `categories` / `brands` with the filters the functions use. */
function fakeDb(seed: { categories?: Row[]; brands?: Row[] } = {}) {
  const tables: Record<'categories' | 'brands', Row[]> = {
    categories: [...(seed.categories ?? [])],
    brands: [...(seed.brands ?? [])],
  };
  let nextId = 100;
  const matches = (row: Row, where: Record<string, any>): boolean =>
    Object.entries(where).every(([key, cond]) => {
      const value = (row as any)[key];
      if (cond && typeof cond === 'object') {
        if (Array.isArray(cond.in)) return cond.in.includes(value);
        if (typeof cond.equals === 'string') {
          return cond.mode === 'insensitive'
            ? String(value).toLowerCase() === cond.equals.toLowerCase()
            : value === cond.equals;
        }
      }
      return value === cond;
    });
  const delegate = (table: 'categories' | 'brands') => ({
    findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const row = tables[table].find((r) => matches(r, where));
      return row ? { id: row.id, name: row.name, state: row.state } : null;
    }),
    create: jest.fn(async ({ data }: { data: Omit<Row, 'id'> }) => {
      const row = { id: nextId++, ...data };
      tables[table].push(row);
      return { id: row.id, name: row.name, state: row.state };
    }),
  });
  const db = { categories: delegate('categories'), brands: delegate('brands') };
  return { db: db as CatalogRefsDb & typeof db, tables };
}

describe('catalog-refs · resolveCategory', () => {
  it('creates an active category in Title Case with the slug of the lowercase name, store explicit', async () => {
    const { db, tables } = fakeDb();
    const ref = await resolveCategory(db, 7, '  lácteos ');
    expect(ref).toEqual({ id: 100, name: 'Lácteos', state: 'active', created: true });
    expect(tables.categories[0]).toEqual({
      id: 100,
      store_id: 7,
      name: 'Lácteos',
      slug: 'lacteos',
      state: 'active',
      description: CATALOG_REF_BULK_DESCRIPTION,
    });
    expect(db.categories.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { store_id: 7, slug: { in: expect.arrayContaining(['lacteos']) } },
      }),
    );
  });

  it('reuses an existing category, also one saved by an older import without its accented letters (S23)', async () => {
    const { db } = fakeDb({
      categories: [{ id: 5, store_id: 7, name: 'Lcteos', slug: 'lcteos', state: 'active' }],
    });
    await expect(resolveCategory(db, 7, 'Lácteos')).resolves.toEqual({
      id: 5,
      name: 'Lcteos',
      state: 'active',
      created: false,
    });
    expect(db.categories.create).not.toHaveBeenCalled();
  });

  it('an archived category matches (uniqueness does not exclude it) and reports its state', async () => {
    const { db } = fakeDb({
      categories: [{ id: 9, store_id: 7, name: 'Lácteos', slug: 'lacteos', state: 'archived' }],
    });
    await expect(resolveCategory(db, 7, 'LÁCTEOS')).resolves.toEqual(
      expect.objectContaining({ id: 9, state: 'archived', created: false }),
    );
  });

  it('never reads another store: the same slug in store 8 is not reused', async () => {
    const { db } = fakeDb({
      categories: [{ id: 5, store_id: 8, name: 'Lácteos', slug: 'lacteos', state: 'active' }],
    });
    await expect(resolveCategory(db, 7, 'Lácteos')).resolves.toEqual(
      expect.objectContaining({ id: 100, created: true }),
    );
  });

  it('blank name → null without queries; findOnly never creates; description is overridable', async () => {
    const { db, tables } = fakeDb();
    await expect(resolveCategory(db, 7, '   ')).resolves.toBeNull();
    expect(db.categories.findFirst).not.toHaveBeenCalled();
    await expect(resolveCategory(db, 7, 'Frutas', { findOnly: true })).resolves.toBeNull();
    expect(db.categories.create).not.toHaveBeenCalled();
    await resolveCategory(db, 7, 'Frutas', { description: 'Creada por la importación' });
    expect(tables.categories[0].description).toBe('Creada por la importación');
  });
});

describe('catalog-refs · resolveBrand', () => {
  it('creates an active brand in Title Case with the slug of the Title Case name', async () => {
    const { db, tables } = fakeDb();
    await expect(resolveBrand(db, 7, 'acme industrial')).resolves.toEqual({
      id: 100,
      name: 'Acme Industrial',
      state: 'active',
      created: true,
    });
    expect(tables.brands[0]).toEqual(
      expect.objectContaining({ store_id: 7, slug: 'acme-industrial', description: CATALOG_REF_BULK_DESCRIPTION }),
    );
  });

  it('matches an existing brand by name, case-insensitive, in the store only', async () => {
    const { db } = fakeDb({
      brands: [
        { id: 3, store_id: 7, name: 'ACME', slug: 'acme', state: 'archived' },
        { id: 4, store_id: 8, name: 'Zeta', slug: 'zeta', state: 'active' },
      ],
    });
    await expect(resolveBrand(db, 7, 'acme')).resolves.toEqual(
      expect.objectContaining({ id: 3, state: 'archived', created: false }),
    );
    await expect(resolveBrand(db, 7, 'zeta')).resolves.toEqual(
      expect.objectContaining({ id: 100, created: true }),
    );
    await expect(resolveBrand(db, 7, '')).resolves.toBeNull();
  });
});

describe('catalog-refs · the products writer delegates unchanged', () => {
  type Finders = {
    findOrCreateCategory(name: string, storeId: number): Promise<number>;
    findOrCreateBrand(name: string, storeId: number): Promise<number>;
  };
  const writer = (db: CatalogRefsDb): Finders => {
    const proto = ProductsBulkService.prototype as unknown as Finders;
    const self = { prisma: db };
    return {
      findOrCreateCategory: (n, s) => proto.findOrCreateCategory.call(self, n, s),
      findOrCreateBrand: (n, s) => proto.findOrCreateBrand.call(self, n, s),
    };
  };

  it('returns the id it found or created, and 0 for a blank name (as before)', async () => {
    const { db, tables } = fakeDb({
      brands: [{ id: 3, store_id: 7, name: 'Acme', slug: 'acme', state: 'active' }],
    });
    const w = writer(db);
    await expect(w.findOrCreateBrand('ACME', 7)).resolves.toBe(3);
    await expect(w.findOrCreateBrand(' ', 7)).resolves.toBe(0);
    await expect(w.findOrCreateCategory('Lácteos', 7)).resolves.toBe(100);
    await expect(w.findOrCreateCategory('lacteos', 7)).resolves.toBe(100);
    await expect(w.findOrCreateCategory('', 7)).resolves.toBe(0);
    expect(tables.categories).toHaveLength(1);
    expect(tables.categories[0]).toEqual(
      expect.objectContaining({ name: 'Lácteos', slug: 'lacteos', description: CATALOG_REF_BULK_DESCRIPTION }),
    );
  });
});
