import { toTitleCase } from '@common/utils/format.util';
import { generateSlug, slugLookupCandidates } from '@common/utils/slug.util';

/**
 * Find-or-create of the catalog references of a product row (categories and
 * brands), shared by the products writer and the universal importer
 * (odd/tasks/importador-universal.md H21, §5.3.1 «Categorías y marcas»).
 *
 * Moved out of `ProductsBulkService.findOrCreateCategory/findOrCreateBrand`
 * with the client as an additive argument: the writer keeps calling them with
 * its store-scoped client (same queries, same result), and the importer
 * (u3-03) calls them with the runner's transaction, so a category it creates
 * lives in the same transaction as its import item. The store always goes
 * explicit in the query: a transaction client has no store scope.
 *
 * Matching rules (unchanged):
 * - category: unique by `(store_id, slug)`; an older import saved accented
 *   names without their letters («lcteos»), so every slug candidate matches
 *   (`slugLookupCandidates`, S23). Archived categories match too: the
 *   uniqueness does not exclude them.
 * - brand: by name, case-insensitive, in the store (archived ones match too).
 * New records get the name in Title Case and `state = 'active'`. The queries
 * are exactly the writer's (no `select`): its characterization pins them.
 */

/** A catalog record a product row points to. */
export interface CatalogRef {
  id: number;
  name: string;
  /** `category_state_enum` / `brand_state_enum` (`active`, `inactive`, `archived`). */
  state: string;
  /** Whether this call created it. */
  created: boolean;
}

/** Description of the records the legacy bulk upload creates. */
export const CATALOG_REF_BULK_DESCRIPTION =
  'Creada automáticamente por carga masiva';

interface CatalogRecord {
  id: number;
  name: string;
  state: string;
}

interface CatalogDelegate {
  findFirst(args: { where: Record<string, unknown> }): Promise<CatalogRecord | null>;
  create(args: { data: Record<string, unknown> }): Promise<CatalogRecord>;
}

/**
 * Minimal surface of the client: the store-scoped service, the base client or
 * a transaction client.
 */
export interface CatalogRefsDb {
  categories: unknown;
  brands: unknown;
}

export interface ResolveCatalogRefOptions {
  /** Description of a created record; default {@link CATALOG_REF_BULK_DESCRIPTION}. */
  description?: string;
  /** Only look up: never create (`null` when it does not exist). */
  findOnly?: boolean;
}

const delegate = (db: CatalogRefsDb, model: 'categories' | 'brands') =>
  db[model] as CatalogDelegate;

const toRef = (record: CatalogRecord, created: boolean): CatalogRef => ({
  id: Number(record.id),
  name: record.name,
  state: record.state,
  created,
});

/**
 * Category of the store for `name`: the existing one (any state) or a new
 * active one. `null` for a blank name, or when `findOnly` finds nothing.
 */
export async function resolveCategory(
  db: CatalogRefsDb,
  storeId: number,
  name: string,
  options: ResolveCatalogRefOptions = {},
): Promise<CatalogRef | null> {
  // Normalize: trim + lowercase for slug/search
  const normalizedName = name.trim().toLowerCase();
  if (!normalizedName) return null;

  const categories = delegate(db, 'categories');
  const existing = await categories.findFirst({
    where: {
      store_id: storeId,
      slug: { in: slugLookupCandidates(normalizedName) },
    },
  });
  if (existing) return toRef(existing, false);
  if (options.findOnly) return null;

  const created = await categories.create({
    data: {
      name: toTitleCase(name.trim()),
      slug: generateSlug(normalizedName),
      store_id: storeId,
      description: options.description ?? CATALOG_REF_BULK_DESCRIPTION,
      state: 'active',
    },
  });
  return toRef(created, true);
}

/**
 * Brand of the store for `name`: the existing one (any state) or a new active
 * one. `null` for a blank name, or when `findOnly` finds nothing.
 */
export async function resolveBrand(
  db: CatalogRefsDb,
  storeId: number,
  name: string,
  options: ResolveCatalogRefOptions = {},
): Promise<CatalogRef | null> {
  const normalizedName = name.trim().toLowerCase();
  if (!normalizedName) return null;

  const brands = delegate(db, 'brands');
  const existing = await brands.findFirst({
    where: {
      store_id: storeId,
      name: { equals: normalizedName, mode: 'insensitive' },
    },
  });
  if (existing) return toRef(existing, false);
  if (options.findOnly) return null;

  const titleCaseName = toTitleCase(name.trim());
  const created = await brands.create({
    data: {
      store_id: storeId,
      name: titleCaseName,
      slug: generateSlug(titleCaseName),
      description: options.description ?? CATALOG_REF_BULK_DESCRIPTION,
      state: 'active',
    },
  });
  return toRef(created, true);
}
