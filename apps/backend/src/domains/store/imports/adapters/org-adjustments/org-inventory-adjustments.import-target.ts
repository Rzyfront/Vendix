import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { OperatingScopeService } from '@common/services/operating-scope.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { InventoryAdjustmentsService } from '../../../inventory/adjustments/inventory-adjustments.service';
import type { ImportEntryReversalAdapter } from '../../accounting/import-entry-reversal.adapter';
import type { ImportStockEntryCheck } from '../../accounting/import-stock-entry.check';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type ImportTargetKey,
  type LaterActivity,
  type MovementKind,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import type {
  ApplyCtx,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import { PosteriorActivityProbe } from '../../revert/posterior-activity.probe';
import { STAGING_IGNORED_TABLE_STATUSES, isStagingTableReplaced } from '../../staging/staging.types';
import { isSubledgersYes, subledgersSpeakFor, subledgersStoresOfRun, type SubledgersStores } from '../import-subledgers-answer';
import {
  INVENTORY_ADJUSTMENT_IMPORT_FIELDS,
  INVENTORY_APPROVAL_DECISION,
  INVENTORY_SUBLEDGERS_KEY,
  ImportApprovalRequiredError,
  InventoryAdjustmentsImportTarget,
  decisionReader,
  issue,
  looseKey,
  stockKey,
  subledgersAnswer,
  text,
  type Catalog,
  type Db,
  type ExistingCountLine,
  type InitialStockLine,
  type InventoryApplyRowResult,
  type InventoryApprovalCard,
  type InventoryApprovalCounts,
  type LocationRow,
  type ParsedRow,
  type ProductRef,
  type ProductRefusal,
  type RowPlan,
  type RowPlanInput,
  type StoredDecision,
} from '../inventory-adjustments.import-target';

/**
 * Organization stock target of the universal importer (odd/tasks/
 * importador-universal.md §5.3.2 «Ajustes de organización», SP33; unit
 * u3-19). Covers R7, D2, D10, D11.
 *
 * Como administrador de una organización con varias tiendas, quiero cargar en
 * un solo archivo los ajustes de las bodegas de todas mis tiendas y de la
 * bodega central, para no repetir la carga tienda por tienda; y si me
 * equivoco, deshacerla dejando cada bodega como estaba.
 *
 * It is the stock target of u3-05 ({@link InventoryAdjustmentsImportTarget}:
 * same writer, effects, gate and undo) with another tenancy:
 * - The run belongs to the store it was opened from (`context.scope =
 *   'organization'`); `import_*` rows keep that store. The stock does not:
 *   its predicate is the organization of the run, and a page is split by the
 *   store of each location. Each part runs inside `runIsolated` with THAT
 *   store (central warehouse: no store), so its flows, its approvals and its
 *   accounting are the ones of the store that holds the stock.
 * - It adjusts products that are ALREADY in the stores (this run creates
 *   none in the other ones), so the rule «el stock inicial solo entra a lo que
 *   crea la importación» of a store does not fit. As §5.3.2 says, an initial
 *   stock is an initial load where there is nothing yet, and a count (with its
 *   approval) where there is. The accounts of each initial load are checked in
 *   the preview and again in the load (accounting contract §3).
 * - A run without the organization scope writes nothing: the runner would
 *   neither lock nor check the permission in the other stores.
 */

type RawDb = Pick<Db, '$queryRaw'>;

interface OrgLocation extends LocationRow {
  /** `null`: central warehouse. */
  store_id: number | null;
}

interface OrgStore {
  id: number;
  name: string;
  slug: string;
  store_code: string | null;
}

interface OrgCatalog extends Catalog {
  organization_id: number;
  locations: OrgLocation[];
  stores: OrgStore[];
  /** SKU → product, of each store that has any of the SKUs of the page. */
  by_store: Map<number, Catalog['products']>;
  /** Locations `enforceLocationAccess` already answered for. */
  access: Map<number, boolean>;
  central_available?: boolean;
  /** Why a store (`null`: the central warehouse) cannot post an initial load; `null` = it can. */
  accounts: Map<number | null, string | null>;
  /** The catalog of a page that is being written, not of a preview. */
  loading?: boolean;
  /** Costs of its products, read once when a row of a preview needs them. */
  costs?: Promise<(product: ProductRef) => number>;
  /** What to say of the central warehouse, when some store posts its stock and it does not. */
  central_warning?: string | null;
}

/** How long a load trusts what it read of the accounting of a store (its entries are made after the page anyway). */
const ACCOUNTS_OK_MS = 30_000;

/** Column of a warehouse row of a store with stock of its own, for the costs of the preview. */
interface CostedStock {
  product_id: number;
  variant_id: number | null;
  location_id: number;
  store_id: number | null;
  quantity: number;
  cost: number;
}

/** Entries the initial stock of the file will make, each one in the store of its location. */
export interface OrgStockPlan {
  initial: InitialStockLine[];
  counts: ExistingCountLine[];
}

/**
 * The accounts could not be read in the middle of a load: no row is wrong.
 * With this code the runner repeats the page and, if it goes on, stops the
 * run so «Continuar» resumes it.
 */
class AccountsNotReadError extends Error {
  readonly code = 'P2024';
}

type OrgParsedRow = ParsedRow & { store?: string | null };

type Where = { store: OrgStore | null; location: OrgLocation } | { issue: ImportRowIssue };

/** Store whose tenant a group runs with: `null` = central warehouse. */
type StoreGroups<T> = Map<number | null, T[]>;

const FIELD_OVERRIDES: Readonly<Record<string, Partial<FieldSpec>>> = {
  location: {
    // «Sede» and «Sucursal» name the store here, not the warehouse.
    synonyms: ['bodega', 'ubicación', 'ubicacion', 'almacén', 'almacen', 'location', 'warehouse'],
    description:
      'Nombre o código de cualquier bodega de la organización, incluida la central; si falta, la única bodega de la tienda',
  },
};

export const ORG_INVENTORY_ADJUSTMENT_IMPORT_FIELDS: readonly FieldSpec[] =
  INVENTORY_ADJUSTMENT_IMPORT_FIELDS.flatMap((field) => {
    const own = { ...field, ...FIELD_OVERRIDES[field.key] };
    if (field.key !== 'location') return [own];
    const store: FieldSpec = {
      key: 'store',
      label: 'Tienda',
      type: 'string',
      required: false,
      synonyms: ['tienda', 'sucursal', 'sede', 'punto de venta', 'store'],
      examples: ['Tienda Norte'],
      description: 'Nombre o código de la tienda; hace falta si dos tiendas tienen una bodega con el mismo nombre',
    };
    return [store, own];
  });

export const ORG_SCOPE_REQUIRED_MESSAGE =
  'Este archivo ajusta bodegas de la organización: impórtalo desde el panel de la organización, en Inventario → Ajustes de Stock';
/** Code of an initial stock whose store has no accounts for its entry. */
const ACCOUNTS_NOT_READY_CODE = 'accounts_not_ready';
/** Code the preview leaves on an initial stock that will load as a count. */
const COUNT_FALLBACK_CODE = 'count_fallback';
const COUNT_FALLBACK_WARNING =
  'Ya hay existencias de este producto en la bodega: se registrará como diferencia de conteo';
const COST_NOT_USED = ', sin usar el costo del archivo';
export const CENTRAL_WITHOUT_ENTRY_WARNING =
  'La bodega central no tiene contabilidad propia porque cada tienda lleva la suya: cambia la existencia, pero no se registra un asiento, y tampoco entrará a los libros de una tienda cuando lo traslades. Si este inventario ya es de una tienda, cárgalo en la bodega de esa tienda';
export const CENTRAL_NOT_CHECKED_WARNING =
  'No pudimos comprobar si la bodega central registra asientos. Si cada tienda lleva su contabilidad, este inventario no entrará a los libros, tampoco cuando lo traslades a una tienda. Si ya es de una tienda, cárgalo en la bodega de esa tienda';
export const COUNT_WITHOUT_STOCK_WARNING =
  'Este producto no tiene existencias en esa bodega: entrará con la cantidad contada. Revisa que la bodega sea la correcta';
/** The location changed of store after the run took its locks. */
export const STORE_CHANGED_MESSAGE =
  'La bodega cambió de tienda mientras se cargaba el archivo: vuelve a importar esta fila';
/** Issue the staging leaves on the row «Quedarme con la última» left out. */
const DUPLICATE_CODE = 'duplicate_in_file';
const CENTRAL_NOT_AVAILABLE_MESSAGE =
  'La bodega central no recibe ajustes mientras cada tienda de la organización lleva su propio inventario';

/** Key of the rows of a table, kept while one pass validates its pages. */
const SEEN_IN_PASS = 'org_stock_seen';

interface AccountsPlace {
  organization_id: number;
  store_id: number | null;
}
const costsKey = (product: Pick<ProductRef, 'product_id' | 'variant_id'>): string =>
  `${product.product_id}:${product.variant_id ?? 'base'}`;
const productsOf = (catalog: OrgCatalog): ProductRef[] =>
  [...catalog.by_store.values()].flatMap((bySku) => [...bySku.values()].flatMap((p) => ('error' in p ? [] : [p])));

/**
 * Rows `r` of the initial stock sheets whose stock would load. `waiting`: also
 * the ones that only lack the accounts of their entry, because «Sí» to D17
 * leaves them without one: without them nobody would ask.
 */
const initialStockRows = (waiting: boolean): Prisma.Sql => {
  const ready = Prisma.sql`(r."action" = 'create' AND r."status" IN ('valid', 'warning'))`;
  if (!waiting) return ready;
  return Prisma.sql`(${ready} OR (r."status" = 'error'
    AND COALESCE(r."errors", '[]'::jsonb) @> ${JSON.stringify([{ code: ACCOUNTS_NOT_READY_CODE }])}::jsonb
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(r."errors", '[]'::jsonb)) e
      WHERE e ->> 'severity' = 'error' AND e ->> 'code' <> ${ACCOUNTS_NOT_READY_CODE})))`;
};
const accountsKey = (place: AccountsPlace): string => `${place.organization_id}:${place.store_id ?? 'central'}`;

const refusal = (product: ProductRefusal): { issue: ImportRowIssue } => ({
  issue: issue('sku', product.ambiguous ? 'ambiguous' : 'invalid', product.error),
});

export class OrgInventoryAdjustmentsImportTarget extends InventoryAdjustmentsImportTarget {
  override readonly key: ImportTargetKey = 'org_inventory_adjustments';
  override readonly fields = ORG_INVENTORY_ADJUSTMENT_IMPORT_FIELDS;
  override readonly matchKeys: readonly (readonly string[])[] = [
    ['store', 'location', 'sku'],
    ['location', 'sku'],
    // In another order: a store and a warehouse with the same name are not the same place.
    ['sku', 'store'],
  ];
  override readonly requiredPermission: ImportTargetHandler['requiredPermission'] =
    IMPORT_TARGET_PERMISSIONS.org_inventory_adjustments.load;
  override readonly revertPermission =
    IMPORT_TARGET_PERMISSIONS.org_inventory_adjustments.revert as readonly string[];

  /** Catalog of the page each transaction is writing: its stores share it. */
  private readonly pages = new WeakMap<object, OrgCatalog>();
  /** Until when the accounts of a store (`organization:store`) are known to work. */
  private readonly accountsOk = new Map<string, number>();
  /** Whether a store makes entries of its stock, and until when that is trusted. */
  private readonly posting = new Map<string, { posts: boolean; until: number }>();

  constructor(
    prisma: StorePrismaService,
    adjustments: InventoryAdjustmentsService,
    private readonly operatingScope: OperatingScopeService,
    private readonly stockEntry: Pick<ImportStockEntryCheck, 'accountsBlock' | 'posts'>,
    reversal?: ImportEntryReversalAdapter,
    opening?: ConstructorParameters<typeof InventoryAdjustmentsImportTarget>[4],
    requests?: ConstructorParameters<typeof InventoryAdjustmentsImportTarget>[5],
  ) {
    super(prisma, adjustments, reversal, undefined, opening, requests);
  }

  // ── Tenant of a row ────────────────────────────────────────────────────────

  /** Like `OrgAdjustmentsService.runWithLocationContext`, without touching the caller's context. */
  protected override inStoreTenant<T>(storeId: number | null, fn: () => Promise<T>): Promise<T> {
    const current = RequestContextService.getContext();
    if (!current) throw new Error('Organization adjustments need a request context');
    return RequestContextService.runIsolated({ ...current, store_id: storeId ?? undefined }, fn);
  }

  /** The store of the location: every gate is read inside its tenant. */
  protected override gateStoreId(runStoreId: number): number {
    return RequestContextService.getStoreId() ?? runStoreId;
  }

  /** A transfer may leave a product of one store in the location of another. */
  protected override async productStoreId(
    db: RawDb,
    organizationId: number,
    productId: number,
    runStoreId: number,
  ): Promise<number> {
    return (await this.productStores(db, organizationId, [productId])).get(productId) ?? runStoreId;
  }

  /** Its products are not of the import: the next try asks again. */
  protected override get openingRetry(): string {
    return 'Vuelve a intentar esta fila y responde otra vez';
  }

  protected override stockStoreId(): number | null {
    return RequestContextService.getStoreId() ?? null;
  }

  /**
   * The engine answers nothing for a store that keeps no accounting, or for
   * the central warehouse when each store has its own: announced, the stock
   * would wait for ever for an entry. Unread, the engine decides.
   */
  protected override async postsStock(storeId: number | null): Promise<boolean> {
    return (await this.postsOf({ organization_id: Number(RequestContextService.getOrganizationId()), store_id: storeId })) !== false;
  }

  /**
   * Read outside the pages and kept for a while: a page is a transaction.
   * `fresh`: a «no» from before is asked again, because trusted by mistake it
   * leaves the stock without its entry and without a trace.
   */
  private async postsOf(place: AccountsPlace, fresh = false): Promise<boolean | null> {
    const known = this.posting.get(accountsKey(place));
    if (known && known.until > Date.now() && (known.posts || !fresh)) return known.posts;
    const posts = await this.stockEntry.posts(place);
    if (posts === null) this.posting.delete(accountsKey(place));
    else this.posting.set(accountsKey(place), { posts, until: Date.now() + ACCOUNTS_OK_MS });
    return posts;
  }

  /** The request opens in the store of the location, which does not see the products of the others. */
  protected override async approvalProductNames(
    db: Db,
    dtos: readonly { product_id: number }[],
  ): Promise<ReadonlyMap<number, string>> {
    const org = { organization_id: Number(RequestContextService.getOrganizationId()) };
    const found = await importScopedQueryRaw<{ id: number; name: string }[]>(
      db,
      importScopedSql`SELECT p."id", p."name" FROM "products" p JOIN "stores" st ON st."id" = p."store_id"
        WHERE ${tenantSql(org, 'st')} AND p."id" = ANY(${[...new Set(dtos.map((dto) => dto.product_id))]}::int[])`,
    );
    return new Map(found.map((p) => [Number(p.id), p.name]));
  }

  /** «Sí» of D17 is only about the stores its card named; if it named none, about the one of the import. */
  protected override async emitsInPreview(db: Db, scope: ImportValidateScope, location: LocationRow): Promise<boolean> {
    if (!isSubledgersYes(scope.decisions?.[INVENTORY_SUBLEDGERS_KEY])) return true;
    const runStore = Number(RequestContextService.getStoreId());
    const { store_id } = location as OrgLocation;
    if (scope.run_id === undefined) return !subledgersSpeakFor(null, store_id, runStore);
    const key = 'org_stock_answered';
    let stores = scope.pass?.get(key) as SubledgersStores | null | undefined;
    if (stores === undefined) {
      stores = await subledgersStoresOfRun(db, scope.run_id, runStore);
      scope.pass?.set(key, stores);
    }
    return !subledgersSpeakFor(stores, store_id, runStore);
  }

  private async productStores(db: RawDb, organizationId: number, ids: number[]): Promise<Map<number, number>> {
    if (ids.length === 0) return new Map();
    const found = await importScopedQueryRaw<{ id: number; store_id: number }[]>(
      db,
      importScopedSql`
        SELECT p."id", p."store_id" FROM "products" p
        JOIN "stores" st ON st."id" = p."store_id"
        WHERE ${tenantSql({ organization_id: organizationId }, 'st')} AND p."id" = ANY(${ids}::int[])`,
    );
    return new Map(found.map((p) => [Number(p.id), Number(p.store_id)]));
  }

  /** The probe reads products by store: one pass per store that owns them. */
  protected override async costRule(
    probe: PosteriorActivityProbe,
    items: ImportRunItem[],
    costEffects: ImportRunEffect[],
    ctx: Pick<RevertCtx, 'tx' | 'now'>,
  ): Promise<LaterActivity[]> {
    const { run } = probe;
    const productIds = [...new Set(costEffects.flatMap((e) => e.product_id ?? []))];
    const owners = await this.productStores(ctx.tx, run.organization_id, productIds);
    const byStore = new Map<number, ImportRunEffect[]>();
    for (const effect of costEffects) {
      const owner = (effect.product_id !== null ? owners.get(effect.product_id) : undefined) ?? run.store_id;
      byStore.set(owner, [...(byStore.get(owner) ?? []), effect]);
    }
    const out: LaterActivity[] = [];
    for (const [store_id, effects] of byStore) {
      const reader = new PosteriorActivityProbe(ctx.tx, { ...run, store_id }, ctx.now);
      out.push(...(await reader.costRule(items.map((item) => ({ ...item, store_id })), effects)));
    }
    return out;
  }

  // ── Catalog of the organization ────────────────────────────────────────────

  protected override parse(
    data: Record<string, unknown>,
    movement: MovementKind,
  ): { parsed?: OrgParsedRow; issues: ImportRowIssue[] } {
    const { parsed, issues } = super.parse(data, movement);
    return { issues, ...(parsed ? { parsed: { ...parsed, store: text(data.store) } } : {}) };
  }

  /** The organization of the context (`runIsolated` of the run), never the store. */
  protected override async loadCatalog(
    db: RawDb,
    _storeId: number,
    skus: string[],
    runId: number | null,
  ): Promise<OrgCatalog> {
    const page = this.pages.get(db);
    if (page) return page;
    const organizationId = Number(RequestContextService.getOrganizationId());
    const org = { organization_id: organizationId };
    const catalog = await this.loadPlaces(db, organizationId);
    const keys = [...new Set(skus.map((sku) => sku.trim().toLowerCase()))];
    if (keys.length === 0) return catalog;
    const owners = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`
        SELECT st."id" FROM "stores" st
        WHERE ${tenantSql(org, 'st')} AND EXISTS (
          SELECT 1 FROM "products" p
          WHERE p."store_id" = st."id" AND p."state"::text <> 'archived'
            AND (lower(btrim(p."sku")) = ANY(${keys}::text[])
              OR EXISTS (SELECT 1 FROM "product_variants" v
                WHERE v."product_id" = p."id" AND lower(btrim(v."sku")) = ANY(${keys}::text[]))))
        ORDER BY st."id"`,
    );
    for (const { id } of owners) {
      catalog.by_store.set(Number(id), (await super.loadCatalog(db, Number(id), skus, runId)).products);
    }
    return catalog;
  }

  /** Stores and active locations of the organization. */
  private async loadPlaces(db: RawDb, organizationId: number): Promise<OrgCatalog> {
    const org = { organization_id: organizationId };
    const stores = await importScopedQueryRaw<OrgStore[]>(
      db,
      importScopedSql`SELECT st."id", st."name", st."slug", st."store_code" FROM "stores" st
        WHERE ${tenantSql(org, 'st')} ORDER BY st."id"`,
    );
    const locations = await importScopedQueryRaw<OrgLocation[]>(
      db,
      importScopedSql`SELECT l."id", l."name", l."code", l."store_id" FROM "inventory_locations" l
        WHERE ${tenantSql(org, 'l')} AND l."is_active" = true ORDER BY l."id"`,
    );
    return {
      organization_id: organizationId,
      products: new Map(),
      stores: stores.map((s) => ({ ...s, id: Number(s.id) })),
      locations: locations.map((l) => ({
        ...l,
        id: Number(l.id),
        store_id: l.store_id === null ? null : Number(l.store_id),
      })),
      by_store: new Map(),
      access: new Map(),
      accounts: new Map(),
    };
  }

  /**
   * Location of a row: by code, else by name, within «Tienda» when the file
   * brings it. The central warehouse has no store, so «Tienda» then says whose
   * product it is. A name two stores share is never guessed.
   */
  private locate(catalog: OrgCatalog, storeValue: string | null, locationValue: string | null): Where {
    let store: OrgStore | null = null;
    if (storeValue) {
      const key = looseKey(storeValue);
      const named = catalog.stores.filter((s) =>
        [s.store_code, s.slug, s.name].some((value) => value !== null && looseKey(value) === key),
      );
      if (named.length === 0) {
        return { issue: issue('store', 'not_found', `La tienda «${storeValue}» no existe en esta organización`) };
      }
      if (named.length > 1) {
        return { issue: issue('store', 'ambiguous', `Hay varias tiendas «${storeValue}»: usa el código de la tienda`) };
      }
      store = named[0];
    }
    const ofStore = store ? catalog.locations.filter((l) => l.store_id === store.id) : catalog.locations;
    if (!locationValue) {
      if (ofStore.length === 1) return { store, location: ofStore[0] };
      const where = store ? `La tienda «${store.name}»` : 'La organización';
      return {
        issue:
          ofStore.length === 0
            ? issue('location', 'not_found', `${where} no tiene bodegas activas`)
            : issue('location', 'required', `${where} tiene varias bodegas: escribe la bodega en el archivo`),
      };
    }
    const key = looseKey(locationValue);
    const named = (list: OrgLocation[]): OrgLocation[] => {
      const byCode = list.filter((l) => looseKey(l.code) === key);
      return byCode.length > 0 ? byCode : list.filter((l) => looseKey(l.name) === key);
    };
    let found = named(ofStore);
    if (store && found.length === 0) found = named(catalog.locations.filter((l) => l.store_id === null));
    if (found.length === 1) return { store, location: found[0] };
    if (found.length > 1) {
      return {
        issue: issue(
          'location',
          'ambiguous',
          store
            ? `La tienda «${store.name}» tiene varias bodegas «${locationValue}»: usa el código de la bodega`
            : `Varias tiendas tienen una bodega «${locationValue}»: agrega la columna Tienda o usa el código de la bodega`,
        ),
      };
    }
    return {
      issue: issue(
        'location',
        'not_found',
        `La bodega «${locationValue}» no existe en ${store ? `la tienda «${store.name}»` : 'esta organización'}`,
      ),
    };
  }

  /**
   * Location first (it says the store), then the product: the one of that
   * store or, for stock a transfer left there and for the central warehouse,
   * the one that already has stock in the location.
   */
  protected override async resolvePlace(
    db: Db,
    catalog: Catalog,
    parsed: OrgParsedRow,
  ): Promise<{ product: ProductRef; location: LocationRow } | { issue: ImportRowIssue }> {
    const org = catalog as OrgCatalog;
    const where = this.locate(org, parsed.store ?? null, parsed.location);
    if ('issue' in where) return where;
    const { location, store } = where;
    if (!(await this.allowed(db, org, location.id))) {
      return { issue: issue('location', 'not_found', `La bodega «${location.name}» no existe en esta organización`) };
    }
    if (location.store_id === null && !(org.central_available ??= await this.centralAvailable(db, org.organization_id))) {
      return { issue: issue('location', 'invalid', CENTRAL_NOT_AVAILABLE_MESSAGE) };
    }
    const owner = location.store_id ?? store?.id ?? null;
    const own = owner === null ? undefined : org.by_store.get(owner)?.get(parsed.sku);
    if (own) return 'error' in own ? refusal(own) : { product: own, location };

    const others = [...org.by_store.values()].flatMap((products) => products.get(parsed.sku) ?? []);
    const usable = others.filter((p): p is ProductRef => !('error' in p));
    // «Tienda» with the central warehouse says whose product it is: the one of
    // another store is never adjusted instead.
    const named = location.store_id === null && store !== null;
    const here: ProductRef[] = [];
    for (const product of named ? [] : usable) {
      const known = org.on_hand?.has(stockKey(product, location.id));
      if (known ?? (await this.stockOf(db, org.organization_id, product.product_id, product.variant_id, location.id))) here.push(product);
    }
    // Central warehouse with nothing there yet: the only product of the
    // organization with that SKU, unless the file named another store.
    const candidates = here.length === 0 && owner === null ? usable : here;
    if (candidates.length === 1) return { product: candidates[0], location };
    if (candidates.length > 1) {
      return {
        issue: issue('sku', 'ambiguous', `Varias tiendas tienen un producto con SKU «${parsed.sku}»: escribe en la columna Tienda de cuál es`),
      };
    }
    const refused = owner === null ? others.find((p): p is ProductRefusal => 'error' in p) : undefined;
    if (refused) return refusal(refused);
    const at = org.stores.find((s) => s.id === owner);
    return {
      issue: issue(
        'sku',
        'not_found',
        `Producto con SKU «${parsed.sku}» no encontrado${at ? ` en la tienda «${at.name}»` : ''}. Si es nuevo, créalo primero en su tienda`,
      ),
    };
  }

  // ── What a row writes ──────────────────────────────────────────────────────

  /** Only the duplicate card leaves a row out: one with no change is compared again, also after an edit. */
  protected override leftOut(row: ImportStagingRow): boolean {
    return row.action === 'skip' && (row.issues ?? []).some((i) => i.code === DUPLICATE_CODE);
  }

  /** Any movement may end up as a count. */
  protected override mayNeedApproval(): boolean {
    return true;
  }

  /**
   * The same product and warehouse may be written with the store or without
   * it, which is another match key, and in another page: compared here by what
   * each row finds.
   */
  protected override seenInPreview(scope: ImportValidateScope): Map<string, number> {
    const known = scope.pass?.get(SEEN_IN_PASS) as Map<string, number> | undefined;
    const seen = known ?? new Map<string, number>();
    if (!known) scope.pass?.set(SEEN_IN_PASS, seen);
    return seen;
  }

  /** What the previous pages of the run already wrote of these products. */
  protected override async seenInLoad(
    tx: Db,
    run: { id: number; store_id: number },
    catalog: Catalog,
  ): Promise<Map<string, number>> {
    const products = [...(catalog as OrgCatalog).by_store.values()].flatMap((bySku) =>
      [...bySku.values()].map((product) => product.product_id),
    );
    if (products.length === 0) return new Map();
    const written = await importScopedQueryRaw<
      { table_id: string; product_id: number; variant_id: number | null; location_id: number; row_number: number }[]
    >(
      tx,
      importScopedSql`
        SELECT i."table_id"::text AS table_id, f."product_id", f."variant_id", f."location_id", s."row_number"
        FROM "import_run_effects" f
        JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
        JOIN "import_staging_rows" s ON s."run_id" = i."run_id" AND s."table_id" = i."table_id" AND s."row_ref" = i."row_ref"
        WHERE ${tenantSql({ store_id: run.store_id }, 'f')} AND f."run_id" = ${run.id}
          AND f."kind" = 'inventory_adjustment' AND f."product_id" = ANY(${[...new Set(products)]}::int[])`,
    );
    return new Map(
      written.map((w) => [`${w.table_id}:${w.product_id}:${w.variant_id ?? 'base'}:${w.location_id}`, Number(w.row_number)]),
    );
  }

  protected override async planRow(db: Db, catalog: Catalog, input: RowPlanInput): Promise<RowPlan> {
    const org = catalog as OrgCatalog;
    let plan = await this.planOrgRow(db, catalog, input);
    if (!('dto' in plan) || org.loading) return plan;
    const { product, location } = input;
    if (
      input.movement === 'stock_count' &&
      input.current === 0 &&
      !(org.on_hand
        ? org.on_hand.has(stockKey(product, location.id))
        : await this.stockOf(db, org.organization_id, product.product_id, product.variant_id, location.id))
    ) {
      plan = { ...plan, warning: COUNT_WITHOUT_STOCK_WARNING, warning_code: 'count_without_stock' };
    }
    // D17 only silences what loads as an initial stock: an existing product is counted, and a count posts.
    if ((location as OrgLocation).store_id !== null || (!input.emits && plan.movement === 'initial_stock')) return plan;
    if (org.central_warning === undefined) org.central_warning = await this.centralWarning(org);
    if (org.central_warning === null) return plan;
    return plan.warning
      ? { ...plan, warning: `${plan.warning}. ${org.central_warning}` }
      : { ...plan, warning: org.central_warning, warning_code: 'central_without_entry' };
  }

  /** Any store of the organization may be the one that later receives this stock, not only the one of the run. */
  private async centralWarning({ organization_id, stores }: OrgCatalog): Promise<string | null> {
    const central = await this.postsOf({ organization_id, store_id: null });
    if (central === true) return null;
    let unread = central === null;
    for (const { id } of stores) {
      const posts = await this.postsOf({ organization_id, store_id: id });
      if (posts === true) return central === null ? CENTRAL_NOT_CHECKED_WARNING : CENTRAL_WITHOUT_ENTRY_WARNING;
      unread ||= posts === null;
    }
    // No store keeps accounting: there is nothing to say of the central one.
    return unread ? CENTRAL_NOT_CHECKED_WARNING : null;
  }

  private async planOrgRow(db: Db, catalog: Catalog, input: RowPlanInput): Promise<RowPlan> {
    const { parsed, movement, product, current, emits } = input;
    const location = input.location as OrgLocation;
    if (movement !== 'initial_stock') return super.planRow(db, catalog, input);
    if (current !== 0) {
      const count = await super.planRow(db, catalog, { ...input, movement: 'stock_count' });
      const warning = `${COUNT_FALLBACK_WARNING}${parsed.unit_cost === null ? '' : COST_NOT_USED}`;
      return 'dto' in count ? { ...count, warning } : count;
    }
    if (emits) {
      const problem = await this.accountsProblem(catalog as OrgCatalog, location);
      if (problem && (await this.initialCostIsPositive(db, catalog as OrgCatalog, product, location.id, parsed.unit_cost))) {
        return { error: problem, code: ACCOUNTS_NOT_READY_CODE };
      }
    }
    return super.planRow(db, catalog, input);
  }

  /**
   * Accounts of the store that holds the stock, read once per store and page.
   * A load does not read again for a while the ones that work: they are read
   * on another connection, and its page is a transaction.
   */
  private async accountsProblem(catalog: OrgCatalog, location: OrgLocation): Promise<string | null> {
    const known = catalog.accounts.get(location.store_id);
    if (known !== undefined) return known;
    const place = { organization_id: catalog.organization_id, store_id: location.store_id };
    if (catalog.loading && (this.accountsOk.get(accountsKey(place)) ?? 0) > Date.now()) {
      catalog.accounts.set(location.store_id, null);
      return null;
    }
    const block = await this.readAccounts(place);
    // Without keys nobody says the accounts are wrong: they could not be read.
    if (block && catalog.loading && block.mapping_keys.length === 0) throw new AccountsNotReadError(block.message);
    const store = catalog.stores.find((s) => s.id === location.store_id);
    const answer = block ? `${store?.name ?? location.name}: ${block.message}` : null;
    catalog.accounts.set(location.store_id, answer);
    return answer;
  }

  private async readAccounts(place: AccountsPlace): ReturnType<ImportStockEntryCheck['accountsBlock']> {
    const block = await this.stockEntry.accountsBlock(place);
    if (block) this.accountsOk.delete(accountsKey(place));
    else this.accountsOk.set(accountsKey(place), Date.now() + ACCOUNTS_OK_MS);
    return block;
  }

  /** Without a cost there is no entry (`resolveInitialLoadEntryCost`: the row, else the variant, else the product). */
  private async initialCostIsPositive(db: Db, catalog: OrgCatalog, product: ProductRef, locationId: number, own: number | null): Promise<boolean> {
    if (own !== null) return own > 0;
    const organizationId = catalog.organization_id;
    if (!catalog.loading) {
      catalog.costs ??= this.costsOf(db, organizationId, productsOf(catalog)).then(({ of }) => of);
      return (await catalog.costs)(product) > 0;
    }
    return this.costsSomething(db, organizationId, Number(RequestContextService.getStoreId()), product, locationId, own);
  }

  /** The guard of the organization panel, once per location and page. */
  private async allowed(db: Db, catalog: OrgCatalog, locationId: number): Promise<boolean> {
    const known = catalog.access.get(locationId);
    if (known !== undefined) return known;
    let answer = true;
    try {
      await this.operatingScope.enforceLocationAccess(catalog.organization_id, locationId, { allowCentral: true, tx: db });
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      answer = false;
    }
    catalog.access.set(locationId, answer);
    return answer;
  }

  /**
   * With one inventory per store, the valuation of the writer needs a store
   * and rejects the central warehouse (`resolveAccountingEntity`): said in the
   * preview instead of failing in the load.
   */
  private async centralAvailable(db: Db, organizationId: number): Promise<boolean> {
    if ((await this.operatingScope.getOperatingScope(organizationId, db)) === 'ORGANIZATION') return true;
    return (await db.stores.count({ where: { organization_id: organizationId, is_active: true } })) === 1;
  }

  // ── Stores a page writes ───────────────────────────────────────────────────

  /** Stores whose locks and permissions the runner takes; the central has none. */
  async affectedStoreIds(rows: ImportStagingRow[]): Promise<number[]> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const catalog = await this.loadPlaces(db, Number(RequestContextService.getOrganizationId()));
    const stores = new Set<number>();
    for (const row of rows) {
      const where = this.locate(catalog, text(row.data.store), text(row.data.location));
      if ('location' in where && where.location.store_id !== null) stores.add(where.location.store_id);
    }
    return [...stores].sort((a, b) => a - b);
  }

  /** Rows by the store of their location; the unresolved ones stay with the run (their error says why). */
  private async rowsByStore(
    db: RawDb,
    rows: ImportStagingRow[],
    places?: OrgCatalog,
  ): Promise<StoreGroups<ImportStagingRow>> {
    const catalog = places ?? (await this.loadPlaces(db, Number(RequestContextService.getOrganizationId())));
    const runStore = RequestContextService.getStoreId() ?? null;
    const groups: StoreGroups<ImportStagingRow> = new Map();
    for (const row of rows) {
      const where = this.locate(catalog, text(row.data.store), text(row.data.location));
      const store = 'location' in where ? where.location.store_id : runStore;
      groups.set(store, [...(groups.get(store) ?? []), row]);
    }
    return groups;
  }

  /** The run was opened from the organization panel (`context.scope`). */
  private async isOrganizationRun(db: RawDb, storeId: number, run: { id: number } | { public_id: string }): Promise<boolean> {
    const which =
      'id' in run ? Prisma.sql`r."id" = ${run.id}` : Prisma.sql`r."public_id" = ${run.public_id}::uuid`;
    const found = await importScopedQueryRaw<{ scope: string | null }[]>(
      db,
      importScopedSql`SELECT r."context"->>'scope' AS scope FROM "import_runs" r
        WHERE ${which} AND ${tenantSql({ store_id: storeId }, 'r')}`,
    );
    return found[0]?.scope === 'organization';
  }

  // ── What the file will post (§18.4.2) ──────────────────────────────────────

  /** Answers of the person in a run, of each table and of the whole of it. */
  private async answersOf(runId: number): Promise<StoredDecision[]> {
    const found = (await this.prisma.import_decisions.findMany({
      where: { run_id: runId, status: 'resolved' },
      select: { kind: true, chosen: true, table_id: true, suggested: true },
    })) as { kind: string; chosen: unknown; suggested: unknown; table_id: bigint | null }[];
    return found.map((d) => ({ ...d, table_id: d.table_id === null ? null : String(d.table_id) }));
  }

  /** Initial stock sheets that load: neither replaced nor left out with «Excluir conteos y ajustes». */
  private async initialStockTables(runId: number, answers: readonly StoredDecision[]): Promise<{ id: bigint }[]> {
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: runId, target_key: this.key, movement: 'initial_stock' },
      select: { id: true, status: true, decided_by: true },
      orderBy: { id: 'asc' },
    })) as { id: bigint; status: string; decided_by: unknown }[];
    const decided = decisionReader(answers);
    return sheets.filter(
      (sheet) =>
        !STAGING_IGNORED_TABLE_STATUSES.includes(sheet.status) &&
        !isStagingTableReplaced(sheet) &&
        decided(INVENTORY_APPROVAL_DECISION.kind, String(sheet.id)) !== INVENTORY_APPROVAL_DECISION.exclude,
    );
  }

  /**
   * Stores (`null`: the central warehouse) where the file puts an initial
   * stock: D17 asks about their balances. A row over existing stock is a
   * count and has nothing to do with an opening balance.
   */
  async initialStockStores(run: { id: number; store_id: number; organization_id: number }): Promise<(number | null)[]> {
    const tables = await this.initialStockTables(run.id, await this.answersOf(run.id));
    if (tables.length === 0) return [];
    const db = this.prisma.withoutScope() as unknown as Db;
    const places = await importScopedQueryRaw<{ store: string | null; location: string | null }[]>(
      db,
      importScopedSql`SELECT DISTINCT r."data" ->> 'store' AS store, r."data" ->> 'location' AS location FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: run.store_id }, 'r')} AND r."run_id" = ${run.id} AND r."table_id" = ANY(${tables.map((t) => t.id)}::bigint[])
          AND r."excluded" = false AND ${initialStockRows(true)}
          AND NOT (COALESCE(r."errors", '[]'::jsonb) @> ${JSON.stringify([{ code: COUNT_FALLBACK_CODE }])}::jsonb)`,
    );
    if (places.length === 0) return [];
    const catalog = await this.loadPlaces(db, run.organization_id);
    const stores = new Set<number | null>();
    for (const place of places) {
      const where = this.locate(catalog, text(place.store), text(place.location));
      if ('location' in where) stores.add(where.location.store_id);
    }
    return [...stores].sort((a, b) => (a ?? 0) - (b ?? 0));
  }

  /**
   * What the initial stock sheets of the run will write, in the order of the
   * load and with its rules: an initial load where there is nothing, a count
   * where there is. Read-only, and in bulk: it is part of every reading of
   * «Revisar». `waiting`: also what D17 asks about and does not load yet
   * ({@link initialStockRows}).
   */
  async orgStockPlan(
    run: { id: number; store_id: number; organization_id: number },
    { waiting = false }: { waiting?: boolean } = {},
  ): Promise<OrgStockPlan> {
    const out: OrgStockPlan = { initial: [], counts: [] };
    const answers = await this.answersOf(run.id);
    const loads = await this.initialStockTables(run.id, answers);
    if (loads.length === 0) return out;
    const db = this.prisma.withoutScope() as unknown as Db;
    const staged = await importScopedQueryRaw<{ id: bigint | number; table_id: string; data: Record<string, unknown> | null }[]>(
      db,
      importScopedSql`SELECT r."id", r."table_id"::text AS table_id, r."data" FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: run.store_id }, 'r')} AND r."run_id" = ${run.id} AND r."table_id" = ANY(${loads.map((t) => t.id)}::bigint[])
          AND r."excluded" = false AND ${initialStockRows(waiting)}
        ORDER BY r."table_id", r."row_number", r."id"`,
    );
    const parsed = staged.flatMap((row) => {
      const values = this.parse(row.data ?? {}, 'initial_stock').parsed;
      return values ? [{ row_id: Number(row.id), table_id: row.table_id, values }] : [];
    });
    if (parsed.length === 0) return out;
    const catalog = await this.loadCatalog(db, run.store_id, parsed.map((p) => p.values.sku), null);
    await this.readOnHand(db, catalog);
    const placed: { row_id: number; table_id: string; values: OrgParsedRow; product: ProductRef; location: OrgLocation }[] = [];
    for (const row of parsed) {
      const place = await this.resolvePlace(db, catalog, row.values);
      if (!('issue' in place)) placed.push({ ...row, product: place.product, location: place.location as OrgLocation });
    }
    const costs = await this.costsOf(db, run.organization_id, placed.map((p) => p.product));
    const shared = (await this.operatingScope.getOperatingScope(run.organization_id)) === 'ORGANIZATION';
    const seen = new Set<string>();
    for (const { row_id, table_id, values, product, location } of placed) {
      const at = stockKey(product, location.id);
      if (seen.has(`${table_id}:${at}`)) continue;
      seen.add(`${table_id}:${at}`);
      const levels = costs.stock.get(costsKey(product)) ?? [];
      const level = levels.find((l) => l.location_id === location.id);
      const current = level?.quantity ?? 0;
      const store_id = location.store_id;
      if (current !== 0) {
        const unit_cost = level?.cost || costs.of(product);
        if (values.quantity !== current) out.counts.push({ row_id, store_id, change: values.quantity - current, unit_cost });
        if (level) level.quantity = values.quantity;
        continue;
      }
      const unit_cost = values.unit_cost ?? costs.of(product);
      out.initial.push({
        table_id, row_id, store_id, sku: values.sku, location_id: location.id, quantity: values.quantity, unit_cost,
        emits: !isSubledgersYes(subledgersAnswer(answers, store_id, run.store_id)),
      });
      costs.receive(product, location, values.quantity, unit_cost, shared);
    }
    return out;
  }

  /** Where the organization holds stock of the products of a catalog. */
  protected override async readOnHand(db: Db, catalog: OrgCatalog): Promise<void> {
    const products = productsOf(catalog).map((p) => p.product_id);
    catalog.on_hand = new Map();
    if (products.length === 0) return;
    const found = await importScopedQueryRaw<{ product_id: number; variant_id: number | null; location_id: number; quantity: number }[]>(
      db,
      importScopedSql`SELECT s."product_id", s."product_variant_id" AS variant_id, s."location_id", s."quantity_on_hand" AS quantity
        FROM "stock_levels" s JOIN "inventory_locations" l ON l."id" = s."location_id"
        WHERE ${tenantSql({ organization_id: catalog.organization_id }, 'l')}
          AND s."product_id" = ANY(${[...new Set(products)]}::int[])`,
    );
    catalog.on_hand = new Map(
      found.map((s) => [
        stockKey({ product_id: Number(s.product_id), variant_id: s.variant_id === null ? null : Number(s.variant_id) }, Number(s.location_id)),
        Number(s.quantity),
      ]),
    );
  }

  /**
   * Cost each product gives an initial load that brings none (the one of the
   * variant, else of the product), and how a load moves it: the next one of
   * the same product in another warehouse sees the average the writer left.
   */
  private async costsOf(db: Db, organizationId: number, products: readonly ProductRef[]) {
    const org = { organization_id: organizationId };
    const ids = [...new Set(products.map((p) => p.product_id))];
    const variants = [...new Set(products.flatMap((p) => p.variant_id ?? []))];
    const base = await importScopedQueryRaw<{ id: number; cost: string | null }[]>(
      db,
      importScopedSql`SELECT p."id", p."cost_price"::text AS cost FROM "products" p JOIN "stores" st ON st."id" = p."store_id"
        WHERE ${tenantSql(org, 'st')} AND p."id" = ANY(${ids}::int[])`,
    );
    const own = await importScopedQueryRaw<{ id: number; cost: string | null }[]>(
      db,
      importScopedSql`SELECT v."id", v."cost_price"::text AS cost FROM "product_variants" v
        JOIN "products" p ON p."id" = v."product_id" JOIN "stores" st ON st."id" = p."store_id"
        WHERE ${tenantSql(org, 'st')} AND v."id" = ANY(${variants}::int[])`,
    );
    const levels = await importScopedQueryRaw<(Omit<CostedStock, 'cost'> & { cost: string | null })[]>(
      db,
      importScopedSql`SELECT s."product_id", s."product_variant_id" AS variant_id, s."location_id", l."store_id",
          s."quantity_on_hand" AS quantity, s."cost_per_unit"::text AS cost
        FROM "stock_levels" s JOIN "inventory_locations" l ON l."id" = s."location_id"
        WHERE ${tenantSql(org, 'l')} AND s."product_id" = ANY(${ids}::int[])`,
    );
    const productCost = new Map(base.map((p) => [Number(p.id), Number(p.cost ?? 0)]));
    const variantCost = new Map(own.map((v) => [Number(v.id), Number(v.cost ?? 0)]));
    const stock = new Map<string, CostedStock[]>();
    for (const l of levels) {
      const level: CostedStock = {
        product_id: Number(l.product_id),
        variant_id: l.variant_id === null ? null : Number(l.variant_id),
        location_id: Number(l.location_id),
        store_id: l.store_id === null ? null : Number(l.store_id),
        quantity: Number(l.quantity),
        cost: Number(l.cost ?? 0),
      };
      stock.set(costsKey(level), [...(stock.get(costsKey(level)) ?? []), level]);
    }
    const costOf = (p: ProductRef): number =>
      (p.variant_id === null ? 0 : (variantCost.get(p.variant_id) ?? 0)) || (productCost.get(p.product_id) ?? 0);
    const receive = (p: ProductRef, at: OrgLocation, quantity: number, cost: number, shared: boolean): void => {
      const levels = stock.get(costsKey(p)) ?? [];
      // One inventory for the organization, or the one of a store with the central warehouse.
      const counted = levels.filter((l) => l.quantity > 0 && (shared || at.store_id === null || l.store_id === null || l.store_id === at.store_id));
      const units = counted.reduce((sum, l) => sum + l.quantity, 0);
      const value = counted.reduce((sum, l) => sum + l.quantity * (l.cost || costOf(p)), 0);
      const average = (value + quantity * cost) / (units + quantity);
      if (p.variant_id === null) productCost.set(p.product_id, average);
      else variantCost.set(p.variant_id, average);
      stock.set(costsKey(p), [
        ...levels.filter((l) => l.location_id !== at.id),
        { product_id: p.product_id, variant_id: p.variant_id, location_id: at.id, store_id: at.store_id, quantity, cost },
      ]);
    };
    return { of: costOf, stock, receive };
  }

  // ── Validation, approvals and load ─────────────────────────────────────────

  override async validateRows(rows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const storeId = Number(RequestContextService.getStoreId());
    if (scope.run_id !== undefined && (await this.isOrganizationRun(db, storeId, { id: scope.run_id }))) {
      return super.validateRows(await this.withDuplicates(db, storeId, rows), scope);
    }
    return rows
      .filter((row) => row.status !== 'excluded')
      .map((row): ImportRowValidation => ({
        row_id: row.id,
        status: 'error',
        action: 'error',
        existing_id: null,
        issues: [issue(undefined, 'organization_scope_required', ORG_SCOPE_REQUIRED_MESSAGE)],
      }));
  }

  /** The staging hands the rows without their issues: the ones the duplicate card left out are read back. */
  private async withDuplicates(db: RawDb, storeId: number, rows: ImportStagingRow[]): Promise<ImportStagingRow[]> {
    const skipped = rows.filter((row) => row.action === 'skip').map((row) => row.id);
    if (skipped.length === 0) return rows;
    const found = await importScopedQueryRaw<{ id: bigint | number }[]>(
      db,
      importScopedSql`SELECT r."id" FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."id" = ANY(${skipped}::bigint[])
          AND r."errors" @> ${JSON.stringify([{ code: DUPLICATE_CODE }])}::jsonb`,
    );
    const left = new Set(found.map((r) => Number(r.id)));
    return rows.map((row) =>
      left.has(row.id) ? { ...row, issues: [issue(undefined, DUPLICATE_CODE, DUPLICATE_CODE, 'warning')] } : row,
    );
  }

  override async approvalCard(
    rows: ImportStagingRow[],
    scope: Pick<ImportValidateScope, 'movement' | 'decisions'>,
  ): Promise<InventoryApprovalCard | null> {
    const db = this.prisma.withoutScope() as unknown as Db;
    let governed = 0;
    let stores = 0;
    for (const [store, group] of await this.rowsByStore(db, rows)) {
      const card = await this.inStoreTenant(store, () => super.approvalCard(group, scope));
      if (!card) continue;
      governed += card.governed;
      stores += 1;
    }
    if (governed === 0) return null;
    return this.approvalCardOf(governed, stores === 1 ? 'Una tienda exige' : `${stores} tiendas exigen`);
  }

  override async requestApprovals(
    rows: ImportStagingRow[],
    scope: Pick<ImportValidateScope, 'movement' | 'decisions'>,
  ): Promise<InventoryApprovalCounts> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const groups = await this.rowsByStore(db, rows);
    // The runner calls this before the first page of a table: the accounts are
    // read now, and not while its transactions are open.
    const organization_id = Number(RequestContextService.getOrganizationId());
    for (const store_id of groups.keys()) await this.postsOf({ organization_id, store_id }, true);
    if (scope.movement === 'initial_stock') {
      for (const store_id of groups.keys()) {
        const place = { organization_id, store_id };
        if ((this.accountsOk.get(accountsKey(place)) ?? 0) <= Date.now()) await this.readAccounts(place);
      }
    }
    return this.askEachStore(groups, (group) => super.requestApprovals(group, scope));
  }

  override async requestRevertApprovals(items: ImportRunItem[]): Promise<InventoryApprovalCounts> {
    const db = this.prisma.withoutScope() as unknown as Db;
    const runStore = Number(RequestContextService.getStoreId());
    const own = items.filter((item) => item.store_id === runStore);
    return this.askEachStore(await this.itemsByStore(db, own), (group) => this.askRevertApprovals(group, db));
  }

  override async revertApprovalState(items: ImportRunItem[], db: Db): Promise<InventoryApprovalCounts> {
    const runStore = Number(RequestContextService.getStoreId());
    const own = items.filter((item) => item.store_id === runStore);
    return this.askEachStore(await this.itemsByStore(db, own), (group) => this.readRevertApprovals(group, db));
  }

  override async revertRejections(items: ImportRunItem[], db: Db, closed: boolean): Promise<{ item_id: number; gate_id: number }[]> {
    const runStore = Number(RequestContextService.getStoreId());
    const own = items.filter((item) => item.store_id === runStore);
    const out: { item_id: number; gate_id: number }[] = [];
    for (const [store, group] of await this.itemsByStore(db, own)) {
      out.push(...(await this.inStoreTenant(store, () => this.readRevertRejections(group, db, closed))));
    }
    return out;
  }

  /** Every store opens its requests before the run waits for any of them. */
  private async askEachStore<T>(
    groups: StoreGroups<T>,
    ask: (group: T[]) => Promise<InventoryApprovalCounts>,
  ): Promise<InventoryApprovalCounts> {
    const total: InventoryApprovalCounts = { required: 0, approved: 0, rejected: 0, pending: 0 };
    let waiting: ImportApprovalRequiredError | null = null;
    for (const [store, group] of groups) {
      try {
        const counts = await this.inStoreTenant(store, () => ask(group));
        for (const key of ['required', 'approved', 'rejected', 'pending'] as const) total[key] += counts[key];
        if (counts.rejections) total.rejections = [...(total.rejections ?? []), ...counts.rejections];
      } catch (error) {
        if (!(error instanceof ImportApprovalRequiredError)) throw error;
        waiting ??= error;
        total.required += error.required;
        total.approved += error.approved;
        total.rejected += error.rejected;
      }
    }
    if (waiting) {
      throw new ImportApprovalRequiredError('pending', total.required, total.approved, waiting.gate_id, total.rejected);
    }
    return total;
  }

  override async applyPage(
    rows: ImportStagingRow[],
    ctx: ApplyCtx & { options?: { movement?: MovementKind | null; store_ids?: readonly number[] } },
  ): Promise<InventoryApplyRowResult[]> {
    const run = { public_id: ctx.run_public_id };
    if (!(await this.isOrganizationRun(ctx.tx, ctx.snapshot.store_id, run))) {
      return rows.map((row): InventoryApplyRowResult => ({
        row_id: BigInt(row.id),
        status: 'error',
        error: { code: 'organization_scope_required', message: ORG_SCOPE_REQUIRED_MESSAGE },
      }));
    }
    const results = new Map<string, InventoryApplyRowResult>();
    const locked = new Set(ctx.options?.store_ids ?? [ctx.snapshot.store_id]);
    const skus = rows.flatMap((row) => text(row.data.sku) ?? []);
    const page = await this.loadCatalog(ctx.tx, ctx.snapshot.store_id, skus, null);
    page.loading = true;
    this.pages.set(ctx.tx, page);
    try {
      const groups = await this.rowsByStore(ctx.tx, rows, page);
      // Each part takes the turn of its own books: with several, all of them go first and in one order.
      if (groups.size > 1 && ctx.options?.movement === 'initial_stock') {
        await this.takeTurns(ctx.tx, { store_id: ctx.snapshot.store_id, organization_id: page.organization_id }, [...groups.keys()].filter((id) => id === null || locked.has(id)));
      }
      for (const [store, group] of groups) {
        const part =
          store === null || locked.has(store)
            ? await this.inStoreTenant(store, () => super.applyPage(group, ctx))
            : group.map((row): InventoryApplyRowResult => ({
                row_id: BigInt(row.id),
                status: 'error',
                error: { code: 'location_store_changed', field: 'location', message: STORE_CHANGED_MESSAGE },
              }));
        for (const result of part) results.set(String(result.row_id), result);
      }
    } finally {
      this.pages.delete(ctx.tx);
    }
    return rows.flatMap((row) => results.get(String(row.id)) ?? []);
  }

  // ── Undo: each item in the store of its location (§9.4) ────────────────────

  /** Location each item wrote (`import_run_effects.location_id`) and the store it is of now. */
  private async placesOf(db: RawDb, items: ImportRunItem[]): Promise<Map<number, { location_id: number; store_id: number | null }>> {
    if (items.length === 0) return new Map();
    const found = await importScopedQueryRaw<{ item_id: string; location_id: number; store_id: number | null }[]>(
      db,
      importScopedSql`
        SELECT f."item_id"::text AS item_id, l."id" AS location_id, l."store_id" FROM "import_run_effects" f
        JOIN "inventory_locations" l
          ON l."id" = f."location_id" AND l."organization_id" = f."organization_id"
        WHERE ${tenantSql({ store_id: items[0].store_id }, 'f')} AND f."run_id" = ${items[0].run_id}
          AND f."kind" = 'inventory_adjustment'
          AND f."item_id" = ANY(${items.map((item) => item.id)}::bigint[])`,
    );
    return new Map(
      found.map((f) => [Number(f.item_id), { location_id: Number(f.location_id), store_id: f.store_id === null ? null : Number(f.store_id) }]),
    );
  }

  /** Items by the store of the location they wrote. */
  private async itemsByStore(db: RawDb, items: ImportRunItem[]): Promise<StoreGroups<ImportRunItem>> {
    const groups: StoreGroups<ImportRunItem> = new Map();
    const places = await this.placesOf(db, items);
    // Without a location (incomplete effect) the base handler holds the item.
    const current = RequestContextService.getStoreId() ?? null;
    for (const item of items) {
      const known = places.get(item.id);
      const store = known === undefined ? current : known.store_id;
      groups.set(store, [...(groups.get(store) ?? []), item]);
    }
    return groups;
  }

  override async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    const out: LaterActivity[] = [];
    for (const [store, group] of await this.itemsByStore(ctx.tx, items)) {
      out.push(...(await this.inStoreTenant(store, () => super.laterActivity(group, ctx))));
    }
    return out;
  }

  /** Item by item, in the order of the engine. */
  override async revert(items: ImportRunItem[], effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const places = await this.placesOf(ctx.tx, items);
    const current = RequestContextService.getStoreId() ?? null;
    /** The locks and the permission were taken for the store the warehouse had then (`null`: the central one). */
    const moved = (place: { location_id: number; store_id: number | null } | undefined): boolean => {
      if (!place) return false;
      if (place.store_id !== null) return !!ctx.store_ids && !ctx.store_ids.includes(place.store_id);
      return !!ctx.central_location_ids && !ctx.central_location_ids.includes(place.location_id);
    };
    const out: RevertOutcome[] = [];
    for (const item of items) {
      const place = places.get(item.id);
      if (moved(place)) {
        out.push({ item_id: item.id, status: 'blocked', reason: 'location_store_changed', message_key: 'imports.revert.blocked.location_store_changed' });
        continue;
      }
      out.push(...(await this.inStoreTenant(place ? place.store_id : current, () => super.revert([item], effects, ctx))));
    }
    return out;
  }
}
