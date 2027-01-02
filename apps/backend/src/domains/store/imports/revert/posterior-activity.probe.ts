import { LAYAWAY_RESERVED_KEY } from './import-revert-words';
import { Prisma } from '@prisma/client';
import { computeImportAfterHash } from '../adapters/bulk-import-target.adapter';
import { entryReconciliationSql } from '../accounting/import-entry-reversal.adapter';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import {
  IMPORT_REVERT_DEPENDENCIES,
  importRevertSourceModule,
  importSourceModule,
  type ImportOpeningReceipt,
  type ImportProvisioningReceipt,
  type ImportRunEffect,
  type ImportRunItem,
  type LaterActivity,
  type RevertBlockReason,
} from '../contracts/imports-contract';
import type { RevertCtx } from '../contracts/import-target-handler.types';
import {
  VARIANT_REFERENCING_TABLES,
  type VariantReference,
} from './variant-references';

/**
 * «Movimiento posterior» probe of the undo (odd/tasks/importador-universal.md
 * §9.3, unit u3-01). Building blocks every target handler composes in its
 * `laterActivity(items, ctx)`; the undo engine (u3-13) runs them in the
 * pre-pass and again inside the Serializable transaction of each item.
 *
 * Rules every probe keeps:
 * - Read only, inside `ctx.tx`. That transaction goes to the base client with
 *   no store scope (`base-prisma.service.ts:45-47`), so EVERY raw query is
 *   built with `importScopedSql` and a `tenantSql` predicate (§4.5).
 * - No business exception: a condition becomes a typed `LaterActivity`. A
 *   database error is NOT swallowed: inside a Serializable transaction it has
 *   already aborted the transaction, and reporting «free» after it would let
 *   the undo rewrite data. It propagates so the engine rolls back and retries.
 * - What this run did never counts as later activity: rows marked with
 *   `importSourceModule(run.public_id)` or `importRevertSourceModule(revert
 *   .public_id)` of its own reverts (always `public_id`, never
 *   `import_runs.id`) and rows that belong to other items of the same run.
 *   A sibling run of «Dividir» is another run: what it wrote blocks, until
 *   that sibling is undone; then its own marks and the items its undo
 *   reverted (or kept at 0 by compensating their stock) stop counting.
 * - Legacy and synchronous writers (customers bulk/upload, employees upload,
 *   products `upload/file` and `upload-session`, old adjustments, sales)
 *   leave no import mark or another one, so whatever they wrote blocks: the
 *   probe is writer-agnostic by design.
 *
 * - Items of another run or store are skipped by every method; merge
 *   `outOfRun(items)` so they fail closed as `not_found`.
 *
 * Not here: the §9.3 row «Ajuste en tienda gobernada → approval_required»
 * needs the public `adjustmentGateInput(…, db?)` of u3-05
 * (`inventory-adjustments.service.ts`, still private); u3-05 composes it in
 * its `laterActivity`.
 *
 * Every SQL identifier interpolated with `Prisma.raw` comes from code
 * constants (handler specs, `VARIANT_REFERENCING_TABLES`) and is validated by
 * `ident`; values always go as bound parameters.
 */

// ─── Types ───────────────────────────────────────────────────────────────────

/** The run whose items are probed, with the marks of everything it wrote. */
export interface PosteriorProbeRun {
  run_id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  undo_until: Date | null;
  /** `source_module` marks of the run and of every revert of the run. */
  own_source_modules: readonly string[];
  /**
   * Sibling runs of «Dividir» (same `split_group_id`, same store) that were
   * already undone (`reverted` / `partially_reverted`). What they wrote and
   * then compensated stops counting once they are undone (§9.3: «tras
   * deshacer la parte 2, se deshace»); third-party rows still block.
   */
  settled_sibling_run_ids: readonly number[];
  /**
   * Marks that never count: the reverts of every settled sibling (they only
   * compensate) and the load of a sibling fully `reverted` (nothing of it is
   * alive, §9.5).
   */
  settled_sibling_source_modules: readonly string[];
  /**
   * Siblings `partially_reverted`: «algo deshecho y algo vivo» (§9.5), so
   * their load mark alone proves nothing. A stock movement with that mark
   * stops counting only when the sibling has no live (not compensated) stock
   * effect on the same product, variant and location (`movementMarkFilter`);
   * a row of any other table with that mark still blocks (`markFilter`).
   */
  partial_sibling_run_ids: readonly number[];
  /** Load marks (`importSourceModule`) of the `partially_reverted` siblings. */
  partial_sibling_source_modules: readonly string[];
}

/** Run statuses of a «Dividir» sibling whose undo already ran. */
const SETTLED_SIBLING_STATUSES = ['reverted', 'partially_reverted'];

/** Effect kinds that carry stock of an item (compensated by its undo). */
const STOCK_EFFECT_KINDS = ['inventory_adjustment', 'inventory_movement'];

type TenantColumn = 'store_id' | 'organization_id';

/**
 * Table of the records an item points to, with the column that proves they
 * belong to the run's tenant. `via` reaches the tenant through a parent
 * (e.g. `product_variants` → `products.store_id`).
 */
export interface ProbeEntityTable {
  table: string;
  tenant?: TenantColumn;
  via?: { table: string; fk: string; tenant: TenantColumn };
}

/**
 * A table whose rows make a created record «already used» (§9.3 row
 * `created`). Rows outside the run's organization never count.
 */
export interface ProbeDependent {
  table: string;
  /** Column holding the id of the probed record. */
  column: string;
  /** Column reported as `ref.ref_id`; default `id`. */
  ref_column?: string;
  /** Static SQL over alias `d` (code constant) reported as `ref.ref_id` instead of a column. */
  ref_sql?: string;
  /**
   * Tenant column of the dependent table: `store_id` → a store of the run's
   * organization (a use in another store of the same organization blocks);
   * `organization_id` → the run's organization; `none` → only through the
   * ownership of the probed record (tables without a tenant column).
   */
  tenant: TenantColumn | 'none';
  /** Column with `source_module` marks: rows of the run or its reverts are skipped. */
  source_module_column?: string;
  /**
   * Rows that are items of the same run and not blocked: dragged or already
   * reverted, never blocking (§9.5). A blocked item of the run stays alive,
   * so its row counts.
   */
  own_items?: { entity: string; column: string };
  /** Static SQL over alias `d` (code constant): the row only counts when it holds. */
  where?: string;
}

export interface CreatedDependentsSpec {
  entity_table: ProbeEntityTable;
  dependents: readonly ProbeDependent[];
}

/** Variant probed against `VARIANT_REFERENCING_TABLES`. */
export interface VariantProbeTarget {
  item_id: number;
  variant_id: number;
}

/** (product, variant, location, qty) of a stock item, from its effects. */
interface StockTarget {
  item_id: number;
  product_id: number;
  variant_id: number | null;
  location_id: number;
  applied_at: string;
  qty: number;
}

/** Signal of a block with its typed reason. */
type Found = LaterActivity;

/** Item states the probe still evaluates (the rest have nothing to undo). */
const PROBED_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'blocked',
  'failed',
]);

/**
 * Item states of the run that stay alive after this undo: a `blocked` item is
 * not undone and a `failed` one rolled back (§9.5). Their rows and their cost
 * layer consumption are not given back by the reverse-order undo.
 */
const ALIVE_OWN_ITEM_STATUSES = ['blocked', 'failed'];

/** Accounting entry statuses of a presented declaration (`resolveVoidPlacement`). */
const PRESENTED_DECLARATION_STATUSES = ['submitted', 'accepted', 'paid'];

/** Payroll run statuses that settle the employees in it. */
const SETTLED_PAYROLL_STATUSES = ['approved', 'sent', 'accepted', 'paid'];

/** §9.4 step 2: an entry not written yet is «pending» during this window. */
export const ENTRY_PENDING_GRACE_MS = 10 * 60 * 1000;

/** `source_type` of the entry and failure of an inventory adjustment. */
export const INVENTORY_ADJUSTED_SOURCE_TYPE = 'inventory.adjusted';

/**
 * Columns the stock load of the same run rewrites (§9.3 «Regla de costo»),
 * by the table of the `cost_price_change` effect.
 */
export const COST_RULE_COLUMNS: Readonly<Record<string, string>> = {
  products: 'cost_price',
  product_variants: 'cost_price',
  stock_levels: 'cost_per_unit',
};

/** Ownership of the tables the cost rule reads. */
const COST_RULE_TABLES: Readonly<Record<string, ProbeEntityTable>> = {
  products: { table: 'products', tenant: 'store_id' },
  product_variants: {
    table: 'product_variants',
    via: { table: 'products', fk: 'product_id', tenant: 'store_id' },
  },
  stock_levels: {
    table: 'stock_levels',
    via: {
      table: 'inventory_locations',
      fk: 'location_id',
      tenant: 'organization_id',
    },
  },
};

/** Ownership of a product variant (no tenant column of its own, H22). */
export const PRODUCT_VARIANT_ENTITY_TABLE: ProbeEntityTable =
  COST_RULE_TABLES.product_variants;

/**
 * Entity of a variant item. `product_variants` is not an `ImportTargetKey`;
 * the probe and the group rule recognise it by this string (u3-03 records
 * variant items with it).
 */
export const PROBE_VARIANT_ENTITY: string = 'product_variants';

// ─── Run context, marks and window ──────────────────────────────────────────

/**
 * Marks that identify what the run wrote: its load and every revert of it
 * (§9.3 «No cuenta como posterior»). Always built with the u0-03 builders.
 */
export function importOwnSourceModules(
  runPublicId: string,
  revertPublicIds: readonly string[],
): string[] {
  return [
    importSourceModule(runPublicId),
    ...revertPublicIds.map((id) => importRevertSourceModule(id)),
  ];
}

export type RevertWindowCheck =
  | { open: true }
  | { open: false; reason: 'window_expired'; undo_until: Date | null };

/**
 * Window validation when an undo is enqueued (D2: 7 days) and again per item:
 * closed at `now ≥ undo_until`, or when the run never fixed `undo_until`
 * (it never left `applying`, so there is nothing to undo yet).
 */
export function checkRevertWindow(
  undoUntil: Date | string | null,
  now: Date,
): RevertWindowCheck {
  const until = undoUntil === null ? null : new Date(undoUntil);
  if (
    until === null ||
    Number.isNaN(until.getTime()) ||
    now.getTime() >= until.getTime()
  ) {
    return { open: false, reason: 'window_expired', undo_until: until };
  }
  return { open: true };
}

/**
 * Loads the run and the public ids of its reverts inside `tx`, with the store
 * explicit, plus the «Dividir» siblings already undone. `null` when the run
 * is not of that store: callers must treat it as an error (fail closed),
 * never as «no blocks».
 */
export async function loadPosteriorProbeRun(
  tx: Prisma.TransactionClient,
  ref: { run_id: number; store_id: number },
): Promise<PosteriorProbeRun | null> {
  const scope: ImportTenantScope = { store_id: ref.store_id };
  const runs = await raw<{
    id: number;
    public_id: string;
    organization_id: number;
    undo_until: Date | null;
    split_group_id: string | null;
  }>(
    tx,
    importScopedSql`
      SELECT r."id", r."public_id"::text AS public_id, r."organization_id", r."undo_until",
        r."split_group_id"::text AS split_group_id
      FROM "import_runs" r
      WHERE r."id" = ${ref.run_id} AND ${tenantSql(scope, 'r')}`,
  );
  const run = runs[0];
  if (!run) return null;
  const reverts = await raw<{ public_id: string }>(
    tx,
    importScopedSql`
      SELECT v."public_id"::text AS public_id
      FROM "import_reverts" v
      WHERE v."run_id" = ${ref.run_id} AND ${tenantSql(scope, 'v')}
      ORDER BY v."id"`,
  );
  const siblings =
    run.split_group_id === null
      ? []
      : await raw<{ id: number; public_id: string; status: string }>(
          tx,
          importScopedSql`
            SELECT s."id", s."public_id"::text AS public_id, s."status"::text AS status
            FROM "import_runs" s
            WHERE s."split_group_id" = ${run.split_group_id}::uuid
              AND s."id" <> ${ref.run_id}
              AND s."status" = ANY(${SETTLED_SIBLING_STATUSES}::text[])
              AND ${tenantSql(scope, 's')}
            ORDER BY s."id"`,
        );
  const siblingReverts =
    siblings.length === 0
      ? []
      : await raw<{ run_id: number; public_id: string }>(
          tx,
          importScopedSql`
            SELECT v."run_id", v."public_id"::text AS public_id
            FROM "import_reverts" v
            WHERE v."run_id" = ANY(${siblings.map((s) => s.id)}::int[])
              AND ${tenantSql(scope, 'v')}
            ORDER BY v."id"`,
        );
  const partial = siblings.filter((s) => s.status === 'partially_reverted');
  return {
    run_id: run.id,
    public_id: run.public_id,
    store_id: ref.store_id,
    organization_id: run.organization_id,
    undo_until: run.undo_until,
    own_source_modules: importOwnSourceModules(
      run.public_id,
      reverts.map((r) => r.public_id),
    ),
    settled_sibling_run_ids: siblings.map((s) => toId(s.id)),
    settled_sibling_source_modules: [
      ...siblings
        .filter((s) => s.status === 'reverted')
        .map((s) => importSourceModule(s.public_id)),
      ...siblingReverts.map((v) => importRevertSourceModule(v.public_id)),
    ],
    partial_sibling_run_ids: partial.map((s) => toId(s.id)),
    partial_sibling_source_modules: partial.map((s) =>
      importSourceModule(s.public_id),
    ),
  };
}

// ─── Cost rule (§9.3) ───────────────────────────────────────────────────────

export interface CostRuleVerdict {
  /** Value the column must hold for the run to own it. */
  expected: string;
  /** `value_before` of the first effect: what the item itself wrote. */
  hash_value: string | null;
  /** Item that answers for a mismatch: owner of the last live effect, or `null`. */
  live_owner_item_id: number | null;
}

/** `cost_price_change` effects of one column, ordered by id. */
function sortedCostEffects(
  effects: readonly ImportRunEffect[],
): ImportRunEffect[] {
  return [...effects]
    .filter((e) => e.kind === 'cost_price_change')
    .sort((a, b) => a.id - b.id);
}

/**
 * Expected value of a column with `cost_price_change` effects of the run:
 * `value_after` of the last live effect (no `compensated_by_ref_id`); when all
 * of them were restored, `value_before` of the first. `null` without effects.
 * `after_hash` is never recomputed: this is what the probe compares against.
 */
export function costRuleVerdict(
  effects: readonly ImportRunEffect[],
): CostRuleVerdict | null {
  const sorted = sortedCostEffects(effects);
  if (sorted.length === 0) return null;
  const live = sorted.filter((e) => e.compensated_by_ref_id === null);
  const lastLive = live[live.length - 1];
  const expected = lastLive ? lastLive.value_after : sorted[0].value_before;
  return {
    expected: expected ?? '',
    hash_value: sorted[0].value_before,
    live_owner_item_id: lastLive ? lastLive.item_id : null,
  };
}

/** Numeric equality of two stored decimals (`null` only equals `null`). */
export function sameDecimal(a: unknown, b: unknown): boolean {
  const left = a === null || a === undefined || a === '' ? null : String(a);
  const right = b === null || b === undefined || b === '' ? null : String(b);
  if (left === null || right === null) return left === right;
  try {
    return new Prisma.Decimal(left).equals(new Prisma.Decimal(right));
  } catch {
    return left === right;
  }
}

/** `${ref_table}:${ref_id}` key of a cost column. */
const costKey = (refTable: string, refId: number): string =>
  `${refTable}:${refId}`;

// ─── Group rule (§9.3 «Propagación de bloqueos») ────────────────────────────

/**
 * Direct signals that never propagate to parents: the item is already undone
 * outside (§9.5) or its record no longer exists.
 */
const NON_PROPAGATING_REASONS: ReadonlySet<RevertBlockReason> = new Set([
  'already_reverted',
  'not_found',
]);

/** Adds to the list of `key` without copying it. */
function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Parent → children of the group rule: the u0-03 graph plus product → variant. */
const GROUP_DEPENDENCIES: Readonly<Record<string, readonly string[]>> = {
  ...IMPORT_REVERT_DEPENDENCIES,
  products: [...IMPORT_REVERT_DEPENDENCIES.products, PROBE_VARIANT_ENTITY],
};

/** Entities a child entity depends on directly (one edge of the graph). */
function parentEntities(entity: string): Set<string> {
  const found = new Set<string>();
  for (const [parent, children] of Object.entries(GROUP_DEPENDENCIES)) {
    if (children.includes(entity)) found.add(parent);
  }
  return found;
}

/** Parents of `IMPORT_REVERT_DEPENDENCIES` only (without product → variant). */
function contractParentEntities(entity: string): Set<string> {
  const found = new Set<string>();
  for (const [parent, children] of Object.entries(IMPORT_REVERT_DEPENDENCIES)) {
    if ((children as readonly string[]).includes(entity)) found.add(parent);
  }
  return found;
}

/** Every entity a child entity depends on, transitively. */
function ancestorEntities(entity: string): Set<string> {
  const found = new Set<string>();
  const queue = [entity];
  while (queue.length > 0) {
    const child = queue.shift() as string;
    for (const parent of parentEntities(child)) {
      if (!found.has(parent)) {
        found.add(parent);
        queue.push(parent);
      }
    }
  }
  return found;
}

/**
 * Record a child item points to (§9.5 references the adapters declare: an
 * opening balance → its accounts, a receivable → its customer, a recipe →
 * its product…). Exact links of the group rule.
 */
export interface RevertItemReference {
  item_id: number;
  entity: string;
  entity_id: number;
}

/**
 * Propagation of the pre-pass blocks (§9.3): a blocked item blocks the items
 * it depends on, with `used_downstream` and a reference to the blocking item:
 * - its `group_key` parent (same sheet row group);
 * - the records it points to along `IMPORT_REVERT_DEPENDENCIES`, across
 *   groups: exact through the `product_id`/`variant_id` of its effects and
 *   the `references` the adapters declare; when nothing exact is known for a
 *   parent entity, conservatively every item of that entity the run CREATED
 *   (§9.3: «un saldo inicial bloqueado por declaración deja las cuentas del
 *   PUC que creó el run en blocked/used_downstream»). Adapters that declare
 *   their references avoid that over-blocking.
 * - the variant items it points to (effect `variant_id` or a reference),
 *   whatever its entity: a variant has no state and deleting it cascades
 *   over the rows of the blocked item (H22, §5.3.1).
 * A product CREATED by the run falls with its whole tree: its variants have
 * no state (H22), so when it is blocked every variant item of its group, or
 * linked to it from another sheet, is blocked too. Variants added to a
 * foreign product stay independent: the product → variant edge only links by
 * `group_key`, effects or references. One that stays does not hold the
 * product either: its undo only gives back the data it had (§9.3, `updated`),
 * the product stays in the store and so does the variant.
 * `already_reverted` and `not_found` are kept as direct signals but never
 * propagate (nothing alive uses the parents).
 *
 * Pure and order independent: signals start in id order until a fixpoint, so
 * any input order gives the same result. Direct reasons are never replaced.
 */
export function propagateRevertBlocks(
  items: readonly ImportRunItem[],
  found: readonly LaterActivity[],
  effects: readonly ImportRunEffect[] = [],
  references: readonly RevertItemReference[] = [],
): LaterActivity[] {
  const rule = revertBlockRule(items, effects, references);
  rule.add(found);
  return [...rule.held.values()].sort((a, b) => a.item_id - b.item_id);
}

/**
 * An item as the group rule reads it. The plan of an undo loads the items
 * without `before`/`after`, so the store says apart whether the run left the
 * `state` of the record as it was.
 */
export type RevertRuleItem = ImportRunItem & { state_kept?: boolean };

/**
 * The run left the `state` of the record as it was. An `updated` item only
 * keeps the columns the file wrote, so no `state` on either side means it was
 * not touched; a reactivated product always keeps both. Without its data it is
 * not known. Same rule as `state_kept` of the store.
 */
function keptItsState(item: RevertRuleItem): boolean {
  return item.state_kept ?? (!!item.before && !!item.after && item.before.state === item.after.state);
}

/**
 * A variant the run added to a product that was already there. If the undo
 * archives the product again (its `state` changed), or it is not known, the
 * variant keeps holding it.
 */
function addedToStayingProduct(variant: ImportRunItem, product: RevertRuleItem): boolean {
  return (
    variant.entity === PROBE_VARIANT_ENTITY &&
    variant.action === 'created' &&
    product.entity === 'products' &&
    product.action === 'updated' &&
    keptItsState(product)
  );
}

/** The group rule over fixed items: each `add` only walks what it newly blocks. */
export interface RevertBlockRule {
  /** Block of each held item. */
  readonly held: Map<number, LaterActivity>;
  /** Adds direct signals and returns every block that is new, propagated ones included. */
  add(found: readonly LaterActivity[]): LaterActivity[];
}

/**
 * {@link propagateRevertBlocks} without starting over: the undo of a big run
 * finds blocks one by one, and indexing its items again for each of them
 * would cost blocks × items.
 */
export function revertBlockRule(
  items: readonly ImportRunItem[],
  effects: readonly ImportRunEffect[] = [],
  references: readonly RevertItemReference[] = [],
): RevertBlockRule {
  const live = [...items]
    .filter((item) => PROBED_STATUSES.has(item.revert_status))
    .sort((a, b) => a.id - b.id);
  const byId = new Map(live.map((item) => [item.id, item]));
  const byEntity = new Map<string, ImportRunItem[]>();
  for (const item of live) {
    if (item.entity_id === null) continue;
    pushTo(byEntity, `${item.entity}:${item.entity_id}`, item);
  }
  const byGroup = new Map<string, ImportRunItem[]>();
  const createdByEntity = new Map<string, ImportRunItem[]>();
  for (const item of live) {
    if (item.group_key) pushTo(byGroup, item.group_key, item);
    if (item.action === 'created') pushTo(createdByEntity, item.entity, item);
  }
  const linksByItem = new Map<number, [string, number][]>();
  const addLink = (itemId: number, entity: string, id: number | null) => {
    if (id !== null) pushTo(linksByItem, itemId, [entity, id]);
  };
  for (const effect of effects) {
    addLink(effect.item_id, 'products', effect.product_id);
    addLink(effect.item_id, PROBE_VARIANT_ENTITY, effect.variant_id);
  }
  for (const reference of references) {
    addLink(reference.item_id, reference.entity, reference.entity_id);
  }

  /** Variant items by the product they point to. */
  const variantsOfProduct = new Map<number, ImportRunItem[]>();
  for (const item of live) {
    if (item.entity !== PROBE_VARIANT_ENTITY) continue;
    for (const [entity, id] of linksByItem.get(item.id) ?? []) {
      if (entity === 'products') pushTo(variantsOfProduct, id, item);
    }
  }
  /** Entities whose created items were all blocked by the conservative rule. */
  const allHeld = new Set<string>();

  const parentsOf = (item: ImportRunItem): number[] => {
    const ancestors = ancestorEntities(item.entity);
    const parents = new Set<number>();
    /** Parent entities with an exact link (group, effect or reference). */
    const linked = new Set<string>();
    if (item.group_key) {
      for (const other of byGroup.get(item.group_key) ?? []) {
        if (other.id !== item.id && ancestors.has(other.entity)) {
          if (!addedToStayingProduct(item, other)) parents.add(other.id);
          linked.add(other.entity);
        }
      }
    }
    for (const [entity, id] of linksByItem.get(item.id) ?? []) {
      // A variant has no state and anything may reference it (H22): a
      // blocked item that points to a variant of the run keeps it alive
      // (deleting it would cascade over that item's rows, §5.3.1).
      if (!ancestors.has(entity) && entity !== PROBE_VARIANT_ENTITY) continue;
      linked.add(entity);
      for (const parent of byEntity.get(`${entity}:${id}`) ?? []) {
        if (parent.id !== item.id && !addedToStayingProduct(item, parent)) parents.add(parent.id);
      }
    }
    for (const entity of contractParentEntities(item.entity)) {
      if (linked.has(entity) || allHeld.has(entity)) continue;
      allHeld.add(entity);
      for (const other of createdByEntity.get(entity) ?? []) {
        if (other.id !== item.id) parents.add(other.id);
      }
    }
    return [...parents].sort((a, b) => a - b);
  };

  /**
   * Stateless tree of a product created by the run: its variant items, in
   * its `group_key` or in another sheet when they point to it (effect
   * `product_id` or a declared reference).
   */
  const treeOf = (item: ImportRunItem): number[] =>
    item.entity === 'products' && item.action === 'created'
      ? [
          ...(item.group_key ? (byGroup.get(item.group_key) ?? []) : []).filter(
            (o) => o.entity === PROBE_VARIANT_ENTITY,
          ),
          ...(item.entity_id !== null
            ? (variantsOfProduct.get(item.entity_id) ?? [])
            : []),
        ].map((o) => o.id)
      : [];

  const held = new Map<number, LaterActivity>();
  const add = (found: readonly LaterActivity[]): LaterActivity[] => {
    const added: LaterActivity[] = [];
    const hold = (block: LaterActivity) => {
      held.set(block.item_id, block);
      added.push(block);
    };
    for (const signal of [...found].sort((a, b) => a.item_id - b.item_id)) {
      if (byId.has(signal.item_id) && !held.has(signal.item_id)) hold(signal);
    }

    // Signals that do not keep the record alive are reported but never
    // propagate: `already_reverted` counts as undone (§9.5) and `not_found`
    // has no record left that could use its parents.
    const queue = added
      .filter((signal) => !NON_PROPAGATING_REASONS.has(signal.reason))
      .map((signal) => signal.item_id);
    // First in, first out from an order by id: the same result for any input
    // order, and linear (a run has up to 50 000 items).
    for (let next = 0; next < queue.length; next++) {
      const blockedId = queue[next];
      const blocked = byId.get(blockedId) as ImportRunItem;
      const targets = [...parentsOf(blocked), ...treeOf(blocked)].sort(
        (a, b) => a - b,
      );
      for (const target of targets) {
        if (held.has(target)) continue;
        hold({
          item_id: target,
          reason: 'used_downstream',
          ref: { ref_table: 'import_run_items', ref_id: blockedId },
        });
        queue.push(target);
      }
    }
    return added;
  };
  return { held, add };
}

/** First signal per item, in the order of `lists` (higher priority first). */
export function mergeLaterActivity(
  ...lists: readonly (readonly LaterActivity[])[]
): LaterActivity[] {
  const result = new Map<number, LaterActivity>();
  for (const list of lists) {
    for (const signal of list) {
      if (!result.has(signal.item_id)) result.set(signal.item_id, signal);
    }
  }
  return [...result.values()].sort((a, b) => a.item_id - b.item_id);
}

// ─── SQL helpers ─────────────────────────────────────────────────────────────

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/** Quoted identifier from a code constant; anything else is a programming error. */
function ident(name: string, alias?: string): Prisma.Sql {
  if (
    !IDENTIFIER.test(name) ||
    (alias !== undefined && !IDENTIFIER.test(alias))
  ) {
    throw new Error(
      `posterior-activity probe: invalid SQL identifier "${alias ? `${alias}.` : ''}${name}"`,
    );
  }
  return Prisma.raw(alias ? `"${alias}"."${name}"` : `"${name}"`);
}

/**
 * `e`: the records of `table` with these ids, one lookup by key each
 * (`OFFSET 0`). With `"id" = ANY(…)` next to the tenant, and no statistics of
 * the table, the planner takes `(store_id, id)` by the store alone and reads
 * every record of it for each one: undoing 50.000 products went through all
 * of them several times per product (u6-12). `products` never has statistics
 * by itself: autoanalyze fails there on the indexes of `immutable_unaccent`.
 */
function byKey(table: string, ids: readonly number[]): Prisma.Sql {
  return Prisma.sql`unnest(${[...new Set(ids)]}::int[]) AS k(id) CROSS JOIN LATERAL (SELECT x.* FROM ${ident(table)} x WHERE x."id" = k.id OFFSET 0) e`;
}

type RawClient = { $queryRaw<T>(query: Prisma.Sql): Promise<T> };

function raw<T>(
  tx: Prisma.TransactionClient,
  query: ImportScopedSql,
): Promise<T[]> {
  return importScopedQueryRaw<T[]>(tx as unknown as RawClient, query);
}

const toId = (value: unknown): number => Number(value);

// ─── The probe ───────────────────────────────────────────────────────────────

/** Context of the probe: the one of the handlers plus what a preview knows. */
export type PosteriorProbeCtx = Pick<RevertCtx, 'tx' | 'now'> & {
  /**
   * Preview of a retry: the only `blocked` / `failed` items of the run that
   * stay alive. The others are about to be tried again, and the preview says
   * so without writing them back to `pending`. Absent = what the rows say.
   */
  kept_item_ids?: readonly number[];
  /**
   * A preview reads the same run page after page: what is equal for all of
   * them is read once. An undo has a new one per transaction and never calls
   * `know`: it only keeps the run and the columns of the tables, and what the
   * items themselves change (effects, costs, stock) is read every time.
   */
  shared?: PosteriorProbeShared;
  /**
   * What this same undo takes out, before it does: a layaway plan among them
   * lets its reservation go first. Absent = only what is already written.
   */
  going_item_ids?: readonly number[];
};

/** See {@link PosteriorProbeCtx.shared}. */
export class PosteriorProbeShared {
  readonly runs = new Map<string, Promise<PosteriorProbeRun | null>>();
  readonly columns = new Map<string, Promise<ReadonlySet<string>>>();
  /** Cost effects of what was already undone, by column (`costKey`). */
  readonly settledCosts = new Map<string, Promise<ReadonlyMap<string, readonly ImportRunEffect[]>>>();
  private ofItem: ReadonlyMap<number, readonly ImportRunEffect[]> | null = null;
  private costs: ReadonlyMap<string, readonly ImportRunEffect[]> = new Map();

  /** `effects` = every one of `itemIds`, all the records still to be undone: they are not read again. */
  know(itemIds: Iterable<number>, effects: readonly ImportRunEffect[]): void {
    const ofItem = new Map<number, ImportRunEffect[]>([...itemIds].map((id) => [id, []]));
    for (const effect of effects) ofItem.get(effect.item_id)?.push(effect);
    this.ofItem = ofItem;
    this.costs = byCostColumn(effects);
  }

  /** Effects of `ids` in the order of the table; `null` when one of them is not known. */
  effectsOf(ids: readonly number[]): ImportRunEffect[] | null {
    const known = this.ofItem;
    if (!known || !ids.every((id) => known.has(id))) return null;
    return ids.flatMap((id) => known.get(id) as readonly ImportRunEffect[]).sort((a, b) => a.id - b.id);
  }

  /** Cost effects, of any item, over the columns `ids` wrote; same as {@link effectsOf}. */
  async costEffectsOf(
    ids: readonly number[],
    settled: () => Promise<ReadonlyMap<string, readonly ImportRunEffect[]>>,
  ): Promise<ImportRunEffect[] | null> {
    const own = this.effectsOf(ids);
    if (!own) return null;
    const undone = await settled();
    return [...byCostColumn(own).keys()]
      .flatMap((key) => [
        ...(this.costs.get(key) ?? []),
        ...(undone.get(key) ?? []).filter((effect) => !this.ofItem?.has(effect.item_id)),
      ])
      .sort((a, b) => a.id - b.id);
  }
}

/** `cost_price_change` effects by the column they wrote. */
function byCostColumn(effects: readonly ImportRunEffect[]): Map<string, ImportRunEffect[]> {
  const out = new Map<string, ImportRunEffect[]>();
  for (const effect of effects) {
    if (effect.kind === 'cost_price_change' && effect.ref_id !== null) pushTo(out, costKey(effect.ref_table, effect.ref_id), effect);
  }
  return out;
}

/** `map.get(key)`, read the first time. */
function once<K, V>(map: Map<K, V>, key: K, read: () => V): V {
  const known = map.get(key);
  if (known !== undefined) return known;
  const value = read();
  map.set(key, value);
  return value;
}

/** Effects by item: a page has hundreds of items and thousands of effects. */
function byItem(effects: readonly ImportRunEffect[]): Map<number, ImportRunEffect[]> {
  const out = new Map<number, ImportRunEffect[]>();
  for (const effect of effects) pushTo(out, effect.item_id, effect);
  return out;
}

/**
 * Probe bound to one run and one transaction. Every method returns the
 * blocks it found (at most one per item and method) and never writes.
 */
export class PosteriorActivityProbe {
  constructor(
    private readonly tx: Prisma.TransactionClient,
    readonly run: PosteriorProbeRun,
    readonly now: Date,
    /** See {@link PosteriorProbeCtx.kept_item_ids}. */
    private readonly keptItemIds: readonly number[] | null = null,
    /** Catalog reads: of this probe, or of the whole preview. */
    private readonly shared: PosteriorProbeShared = new PosteriorProbeShared(),
    /** See {@link PosteriorProbeCtx.going_item_ids}. */
    private readonly going_item_ids: readonly number[] = [],
  ) {}

  /**
   * Probe for the items of `laterActivity(items, ctx)`: loads the run of the
   * first item with its store explicit. `null` without items or when the run
   * is not of that store.
   */
  static async open(
    items: readonly ImportRunItem[],
    ctx: PosteriorProbeCtx,
  ): Promise<PosteriorActivityProbe | null> {
    const first = items[0];
    if (!first) return null;
    const shared = ctx.shared ?? new PosteriorProbeShared();
    const { run_id, store_id } = first;
    const run = await once(shared.runs, `${store_id}:${run_id}`, () => loadPosteriorProbeRun(ctx.tx, { run_id, store_id }));
    return run ? new PosteriorActivityProbe(ctx.tx, run, ctx.now, ctx.kept_item_ids ?? null, shared, ctx.going_item_ids) : null;
  }

  /**
   * Marks that never count as later activity: the run, its reverts and the
   * «Dividir» siblings already undone (with their reverts).
   */
  private get excludedSourceModules(): string[] {
    return [
      ...this.run.own_source_modules,
      ...this.run.settled_sibling_source_modules,
    ];
  }

  /**
   * A row with `mark` counts as later activity: no mark, or a mark that is
   * not excluded. The load mark of a `partially_reverted` sibling still counts
   * (fails closed): outside `inventory_movements` there is no live-effect
   * check that could prove the row was compensated.
   */
  private markFilter(mark: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`(${mark} IS NULL OR ${mark} <> ALL(${this.excludedSourceModules}::text[]))`;
  }

  /**
   * `markFilter` for `inventory_movements` (alias `m`): a load movement of a
   * `partially_reverted` sibling still counts while that sibling keeps a live
   * stock effect on the same product, variant and location (§9.5: its undo
   * compensated only part of what it loaded).
   */
  private movementMarkFilter(alias: string): Prisma.Sql {
    const mark = ident('source_module', alias);
    return Prisma.sql`(${mark} IS NULL OR (${mark} <> ALL(${this.excludedSourceModules}::text[])
      AND (${mark} <> ALL(${[...this.run.partial_sibling_source_modules]}::text[])
        OR EXISTS (SELECT 1 FROM "import_run_effects" sf
          WHERE sf."run_id" = ANY(${[...this.run.partial_sibling_run_ids]}::int[])
            AND sf."store_id" = ${this.run.store_id}
            AND sf."kind" = ANY(${STOCK_EFFECT_KINDS}::text[])
            AND sf."compensated_by_ref_id" IS NULL
            AND sf."product_id" = ${ident('product_id', alias)}
            AND sf."variant_id" IS NOT DISTINCT FROM ${ident('product_variant_id', alias)}
            AND sf."location_id" IN (${ident('from_location_id', alias)}, ${ident('to_location_id', alias)})))))`;
  }

  /** Item `i` of this run is not `blocked` / `failed` for good: the undo takes it. */
  private get ownItemFalls(): Prisma.Sql {
    const falls = Prisma.sql`i."revert_status" <> ALL(${ALIVE_OWN_ITEM_STATUSES}::text[])`;
    return this.keptItemIds === null
      ? falls
      : Prisma.sql`(${falls} OR i."id" <> ALL(${[...this.keptItemIds]}::bigint[]))`;
  }

  /**
   * An entry of this run whose record this undo still has to take out: it goes
   * first (§9.5), so it is no use yet. Once decided, the entry counts unless
   * it was compensated. `entry` = SQL of the entry id.
   */
  ownEntryStillToFall(entry: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`EXISTS (
      SELECT 1 FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id"
      WHERE f."run_id" = ${this.run.run_id} AND f."store_id" = ${this.run.store_id}
        AND f."kind" = 'accounting_entry' AND f."ref_id" = ${entry}
        AND ${this.ownItemPending})`;
  }

  /** Item `i` is still to be decided; in the preview of a retry, what is tried again too. */
  private get ownItemPending(): Prisma.Sql {
    const pending = Prisma.sql`i."revert_status" = 'pending'`;
    return this.keptItemIds === null
      ? pending
      : Prisma.sql`(${pending} OR (i."revert_status" = ANY(${ALIVE_OWN_ITEM_STATUSES}::text[])
          AND i."id" <> ALL(${[...this.keptItemIds]}::bigint[])))`;
  }

  private get storeScope(): ImportTenantScope {
    return { store_id: this.run.store_id };
  }

  private get orgScope(): ImportTenantScope {
    return { organization_id: this.run.organization_id };
  }

  private scopeFor(column: TenantColumn): ImportTenantScope {
    return column === 'store_id' ? this.storeScope : this.orgScope;
  }

  /** Items of this run and store that still have something to undo. */
  probed(items: readonly ImportRunItem[]): ImportRunItem[] {
    return items.filter(
      (item) =>
        item.run_id === this.run.run_id &&
        item.store_id === this.run.store_id &&
        PROBED_STATUSES.has(item.revert_status),
    );
  }

  /**
   * Items of another run or store passed by mistake: every other method skips
   * them, so the handler merges this to fail closed (`not_found`) instead of
   * reporting them free.
   */
  outOfRun(items: readonly ImportRunItem[]): Found[] {
    return items
      .filter(
        (item) =>
          item.run_id !== this.run.run_id ||
          item.store_id !== this.run.store_id,
      )
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
  }

  /**
   * «Cualquiera» row: `now ≥ undo_until` blocks every item, except an undo
   * that started in time, which finishes (§9.5 «Ventana»): pass its
   * `import_reverts.started_at` and the window is checked at that instant.
   * `now` keeps driving the other time rules (entry grace, open period).
   */
  windowExpired(
    items: readonly ImportRunItem[],
    revertStartedAt: Date | null = null,
  ): Found[] {
    const check = checkRevertWindow(
      this.run.undo_until,
      revertStartedAt ?? this.now,
    );
    if (check.open) return [];
    return this.probed(items).map((item) => ({
      item_id: item.id,
      reason: 'window_expired',
    }));
  }

  /** Effects of `items` (ids and numbers only), store explicit. */
  async loadEffects(
    items: readonly ImportRunItem[],
  ): Promise<ImportRunEffect[]> {
    const ids = items.map((item) => item.id);
    if (ids.length === 0) return [];
    const known = this.shared.effectsOf(ids);
    if (known) return known;
    return this.readEffects(
      importScopedSql`
        SELECT ${effectColumns()} FROM "import_run_effects" f
        WHERE f."run_id" = ${this.run.run_id} AND ${tenantSql(this.storeScope, 'f')}
          AND f."item_id" = ANY(${ids}::bigint[])
        ORDER BY f."id"`,
    );
  }

  /**
   * `cost_price_change` effects of the run. The cost rule spans items (§9.3):
   * with `items`, every effect, of any item, over the cost columns those items
   * wrote; without them, the whole run (as many rows as the import).
   */
  async loadCostEffects(items?: readonly ImportRunItem[]): Promise<ImportRunEffect[]> {
    if (items) {
      const ids = items.map((item) => item.id);
      if (ids.length === 0) return [];
      const known = await this.shared.costEffectsOf(ids, () => this.settledCosts());
      if (known) return known;
      return this.readEffects(
        importScopedSql`
          SELECT ${effectColumns()} FROM "import_run_effects" f
          WHERE f."run_id" = ${this.run.run_id} AND ${tenantSql(this.storeScope, 'f')}
            AND f."kind" = 'cost_price_change'
            AND (f."ref_table", f."ref_id") IN (
              SELECT own."ref_table", own."ref_id" FROM "import_run_effects" own
              WHERE own."run_id" = ${this.run.run_id} AND ${tenantSql(this.storeScope, 'own')}
                AND own."kind" = 'cost_price_change' AND own."item_id" = ANY(${ids}::bigint[]))
          ORDER BY f."id"`,
      );
    }
    return this.readEffects(
      importScopedSql`
        SELECT ${effectColumns()} FROM "import_run_effects" f
        WHERE f."run_id" = ${this.run.run_id} AND ${tenantSql(this.storeScope, 'f')}
          AND f."kind" = 'cost_price_change'
        ORDER BY f."id"`,
    );
  }

  private settledCosts(): Promise<ReadonlyMap<string, readonly ImportRunEffect[]>> {
    return once(this.shared.settledCosts, `${this.run.store_id}:${this.run.run_id}`, async () =>
      byCostColumn(
        await this.readEffects(
          importScopedSql`
            SELECT ${effectColumns()} FROM "import_run_effects" f
            JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
            WHERE f."run_id" = ${this.run.run_id} AND ${tenantSql(this.storeScope, 'f')}
              AND f."kind" = 'cost_price_change' AND i."revert_status" NOT IN ('pending', 'blocked', 'failed')
            ORDER BY f."id"`,
        ),
      ),
    );
  }

  private async readEffects(
    query: ImportScopedSql,
  ): Promise<ImportRunEffect[]> {
    const rows = await raw<Record<string, unknown>>(this.tx, query);
    return rows.map((row) => ({
      id: toId(row.id),
      run_id: toId(row.run_id),
      item_id: toId(row.item_id),
      kind: row.kind as ImportRunEffect['kind'],
      ref_table: String(row.ref_table),
      ref_id: row.ref_id === null ? null : toId(row.ref_id),
      product_id: row.product_id === null ? null : toId(row.product_id),
      variant_id: row.variant_id === null ? null : toId(row.variant_id),
      location_id: row.location_id === null ? null : toId(row.location_id),
      qty: (row.qty as string | null) ?? null,
      amount: (row.amount as string | null) ?? null,
      value_before: (row.value_before as string | null) ?? null,
      value_after: (row.value_after as string | null) ?? null,
      ref_status: (row.ref_status as ImportRunEffect['ref_status']) ?? null,
      compensated_by_ref_id:
        row.compensated_by_ref_id === null
          ? null
          : toId(row.compensated_by_ref_id),
    }));
  }

  // ── Ownership ──────────────────────────────────────────────────────────────

  /** Ids of `<table> e [JOIN parent]` that exist and are of the tenant. */
  private ownershipSql(
    table: ProbeEntityTable,
    ids: readonly number[],
  ): ImportScopedSql {
    if (table.via) {
      return importScopedSql`
        SELECT e."id" FROM ${byKey(table.table, ids)}
        JOIN ${ident(table.via.table)} p ON p."id" = ${ident(table.via.fk, 'e')}
        WHERE ${tenantSql(this.scopeFor(table.via.tenant), 'p')}`;
    }
    return importScopedSql`
      SELECT e."id" FROM ${byKey(table.table, ids)}
      WHERE ${tenantSql(this.scopeFor(table.tenant ?? 'store_id'), 'e')}`;
  }

  /** Ids among `ids` whose record exists and belongs to the run's tenant. */
  async ownedIds(
    table: ProbeEntityTable,
    ids: readonly number[],
  ): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const rows = await raw<{ id: number }>(
      this.tx,
      this.ownershipSql(table, ids),
    );
    return new Set(rows.map((r) => toId(r.id)));
  }

  /** Items whose record no longer exists (or is not of the tenant) → `not_found`. */
  async notFound(
    items: readonly ImportRunItem[],
    table: ProbeEntityTable,
  ): Promise<Found[]> {
    const targets = this.probed(items).filter(
      (item) => item.entity_id !== null,
    );
    const owned = await this.ownedIds(
      table,
      targets.map((item) => item.entity_id as number),
    );
    return targets
      .filter((item) => !owned.has(item.entity_id as number))
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
  }

  /**
   * Rows whose record is gone are already undone outside (§9.3/§9.5: ZIP
   * image or segment member already deleted) → `already_reverted`, which
   * keeps `revert_status = 'reverted'`.
   */
  async alreadyGone(
    items: readonly ImportRunItem[],
    table: ProbeEntityTable,
  ): Promise<Found[]> {
    return (await this.notFound(items, table)).map((f) => ({
      item_id: f.item_id,
      reason: 'already_reverted' as const,
    }));
  }

  // ── Dependents (created) and variants ──────────────────────────────────────

  /**
   * First foreign row per record, in the first of `dependents` that has one,
   * with its index in the list. One query for all of them: a page of a preview
   * would wait for a dozen round trips. Ownership of the probed records
   * carries the tenant predicate; the dependent row also has to be of the
   * run's organization when it has a tenant column.
   */
  private async foreignRows(
    owner: ProbeEntityTable,
    ids: readonly number[],
    dependents: readonly ProbeDependent[],
  ): Promise<Map<number, { at: number; ref_id: number | null }>> {
    if (ids.length === 0 || dependents.length === 0) return new Map();
    const branches = dependents.map((dependent, at) => {
      const column = ident(dependent.column, 'd');
      const refColumn = dependent.ref_sql ? Prisma.raw(dependent.ref_sql) : ident(dependent.ref_column ?? 'id', 'd');
      return Prisma.sql`(
        SELECT DISTINCT ON (${column}) ${at}::int AS at, ${column}::int AS entity_id, ${refColumn}::int AS ref_id
        FROM ${ident(dependent.table)} d
        WHERE ${column} IN (SELECT o."id" FROM owned o) ${this.foreignFilter(dependent)}
        ORDER BY ${column}, ${refColumn})`;
    });
    const ownerScope = this.scopeFor(owner.via ? owner.via.tenant : (owner.tenant ?? 'store_id'));
    const ownerJoin = owner.via
      ? Prisma.sql`JOIN ${ident(owner.via.table)} p ON p."id" = ${ident(owner.via.fk, 'e')}`
      : Prisma.empty;
    const rows = await raw<{ at: number; entity_id: number; ref_id: number | null }>(
      this.tx,
      importScopedSql`
        WITH owned AS MATERIALIZED (
          SELECT e."id" FROM ${byKey(owner.table, ids)} ${ownerJoin}
          WHERE ${tenantSql(ownerScope, owner.via ? 'p' : 'e')}
        )
        SELECT DISTINCT ON (f.entity_id) f.at, f.entity_id, f.ref_id
        FROM (${Prisma.join(branches, ' UNION ALL ')}) f
        ORDER BY f.entity_id, f.at`,
    );
    return new Map(
      rows.map((r) => [toId(r.entity_id), { at: toId(r.at), ref_id: r.ref_id === null ? null : toId(r.ref_id) }]),
    );
  }

  /** What makes a row of `dependent` (alias `d`) foreign: `AND …`, or nothing. */
  private foreignFilter(dependent: ProbeDependent): Prisma.Sql {
    const filters: Prisma.Sql[] = [];
    if (dependent.tenant === 'store_id') {
      filters.push(
        Prisma.sql`d."store_id" IN (SELECT s."id" FROM "stores" s WHERE s."organization_id" = ${this.run.organization_id})`,
      );
    } else if (dependent.tenant === 'organization_id') {
      filters.push(
        Prisma.sql`d."organization_id" = ${this.run.organization_id}`,
      );
    }
    if (dependent.where)
      filters.push(Prisma.sql`(${Prisma.raw(dependent.where)})`);
    if (dependent.source_module_column) {
      filters.push(
        dependent.table === 'inventory_movements'
          ? this.movementMarkFilter('d')
          : this.markFilter(ident(dependent.source_module_column, 'd')),
      );
    }
    if (dependent.own_items) {
      // Items of this run still `pending` are dragged by the undo, and the
      // `reverted` (or `not_applicable`) ones left nothing alive (§9.5): never
      // blocking. A BLOCKED or FAILED item of the run stays alive (a failed
      // undo rolled back; §9.5 «Reintentar los fallidos»), so its row is a use
      // like any other (an approved purchase order of the run keeps the
      // variant: deleting it would cascade over the order line). Contract with
      // u3-13: in the previous pass every item is still `pending`, so an own
      // row only blocks there through the group rule (the adapter declares
      // `references` to the variant) or when the engine persists the blocks of
      // the previous pass before the per-item transactions re-probe. Items of a «Dividir» sibling
      // already undone stop counting when their undo reverted them, or kept
      // them only because their own stock was compensated to 0 (§5.3.1
      // «queda en 0 y bloqueada»).
      // `OFFSET 0` keeps it one index lookup per row: right after an import the
      // tables have no statistics yet, and as a join the planner compared every
      // product with every item of the run.
      filters.push(Prisma.sql`NOT EXISTS (
        SELECT 1 FROM "import_run_items" i
        WHERE i."store_id" = ${this.run.store_id}
          AND i."entity" = ${dependent.own_items.entity}
          AND i."entity_id" = ${ident(dependent.own_items.column, 'd')}
          AND ((i."run_id" = ${this.run.run_id} AND ${this.ownItemFalls})
            OR (i."run_id" = ANY(${[...this.run.settled_sibling_run_ids]}::int[])
              AND (i."revert_status" = 'reverted'
                OR (i."revert_status" = 'blocked'
                  AND EXISTS (SELECT 1 FROM "import_run_effects" f
                    WHERE f."item_id" = i."id" AND f."store_id" = ${this.run.store_id}
                      AND f."kind" = ANY(${STOCK_EFFECT_KINDS}::text[]))
                  AND NOT EXISTS (SELECT 1 FROM "import_run_effects" f
                    WHERE f."item_id" = i."id" AND f."store_id" = ${this.run.store_id}
                      AND f."kind" = ANY(${STOCK_EFFECT_KINDS}::text[])
                      AND f."compensated_by_ref_id" IS NULL)))))
        OFFSET 0)`);
    }
    return filters.length > 0
      ? Prisma.sql`AND ${Prisma.join(filters, ' AND ')}`
      : Prisma.empty;
  }

  /** §9.3 row `created`: a foreign row in a dependent table → `used_downstream`. */
  async createdDependents(
    items: readonly ImportRunItem[],
    spec: CreatedDependentsSpec,
  ): Promise<Found[]> {
    const targets = this.probed(items).filter(
      (item) => item.action === 'created' && item.entity_id !== null,
    );
    if (targets.length === 0) return [];
    const ids = [...new Set(targets.map((item) => item.entity_id as number))];
    const firstUse = new Map<number, Found['ref']>();
    for (const [entityId, { at, ref_id }] of await this.foreignRows(spec.entity_table, ids, spec.dependents)) {
      // A null reference column (no row id to point at) omits `ref`
      // instead of reporting id 0; the block itself stays.
      firstUse.set(entityId, ref_id === null ? undefined : { ref_table: spec.dependents[at].table, ref_id });
    }
    return targets
      .filter((item) => firstUse.has(item.entity_id as number))
      .map((item) => ({
        item_id: item.id,
        reason: 'used_downstream' as const,
        ref: firstUse.get(item.entity_id as number),
      }));
  }

  /**
   * §9.3 row «variante de un producto ajeno»: a foreign row in ANY table of
   * `VARIANT_REFERENCING_TABLES` (or the run's own stock) → `used_downstream`.
   */
  async variantReferences(
    targets: readonly VariantProbeTarget[],
    references: readonly VariantReference[] = VARIANT_REFERENCING_TABLES,
  ): Promise<Found[]> {
    if (targets.length === 0) return [];
    const ids = [...new Set(targets.map((t) => t.variant_id))];
    const firstUse = new Map<number, Found['ref']>();
    const rows = await this.foreignRows(
      PRODUCT_VARIANT_ENTITY_TABLE,
      ids,
      references.map((reference) => ({
        table: reference.table,
        column: reference.column,
        ref_column: reference.ref_column,
        tenant: 'none' as const,
        own_items: reference.own_items,
        where: reference.blocks_when,
      })),
    );
    for (const [variantId, { at, ref_id }] of rows) {
      const { ref_table, table } = references[at];
      firstUse.set(variantId, ref_id === null ? undefined : { ref_table: ref_table ?? table, ref_id });
    }
    return targets
      .filter((t) => firstUse.has(t.variant_id))
      .map((t) => ({
        item_id: t.item_id,
        reason: 'used_downstream' as const,
        ref: firstUse.get(t.variant_id),
      }));
  }

  // ── after_hash with the cost rule (C9) ─────────────────────────────────────

  /**
   * §9.3 rows `created`/`updated`: the current values of the columns the item
   * wrote must still hash to `after_hash` (a `created` edited afterwards also
   * blocks, C9). Columns with `cost_price_change` effects of the run follow
   * the cost rule: they must hold the expected value (otherwise the owner of
   * the last live effect — or this item when none is live — gets
   * `changed_after_import` with `effect_kind: 'cost_price_change'`) and they
   * enter the hash with the `value_before` of the first effect.
   */
  async changedAfterImport(
    items: readonly ImportRunItem[],
    table: ProbeEntityTable,
    costEffects: readonly ImportRunEffect[] = [],
  ): Promise<Found[]> {
    const targets = this.probed(items).filter(
      (item) =>
        (item.action === 'created' || item.action === 'updated') &&
        item.entity_id !== null,
    );
    if (targets.length === 0) return [];
    const scopeIds = new Set(this.probed(items).map((item) => item.id));
    const found: Found[] = [];
    const keysOf = (item: ImportRunItem): string[] =>
      Object.keys(item.after ?? item.before ?? {}).filter((c) => c !== 'id');
    // Only keys that are real columns of the table reach the SQL: a key that
    // is not an identifier, or not a column (a relation, a Prisma field with
    // `@map`), would make the query fail and abort the Serializable
    // transaction. Such an item fails closed below instead.
    const existing = await this.columnsOfTable(table.table);
    const columnsOf = (item: ImportRunItem): string[] =>
      keysOf(item).filter((c) => IDENTIFIER.test(c) && existing.has(c));

    const allColumns = [...new Set(targets.flatMap(columnsOf))];
    const current = await this.readRows(
      table,
      [...new Set(targets.map((item) => item.entity_id as number))],
      allColumns,
    );
    const costColumn = COST_RULE_COLUMNS[table.table];
    const costOf = new Map<number, ImportRunEffect[]>();
    for (const effect of costEffects) {
      if (effect.ref_table === table.table && effect.ref_id !== null) pushTo(costOf, effect.ref_id, effect);
    }

    for (const item of targets) {
      const columns = columnsOf(item);
      const row = current.get(item.entity_id as number);
      if (!row) {
        found.push({ item_id: item.id, reason: 'not_found' });
        continue;
      }
      if (
        !item.after_hash ||
        columns.length === 0 ||
        columns.length !== keysOf(item).length
      ) {
        // Fail closed: without `after_hash`, without captured columns (a
        // `created` with no `after`) or with a key that is not a column of
        // the table, nothing proves the record is still what the run wrote
        // (C9).
        found.push({ item_id: item.id, reason: 'changed_after_import' });
        continue;
      }
      const values: Record<string, unknown> = { ...row };
      if (costColumn && columns.includes(costColumn)) {
        const verdict = costRuleVerdict(costOf.get(item.entity_id as number) ?? []);
        if (verdict) {
          if (!sameDecimal(row[costColumn], verdict.expected)) {
            const blamed =
              verdict.live_owner_item_id !== null &&
              scopeIds.has(verdict.live_owner_item_id)
                ? verdict.live_owner_item_id
                : item.id;
            found.push({
              item_id: blamed,
              reason: 'changed_after_import',
              effect_kind: 'cost_price_change',
            });
            if (blamed === item.id) continue;
          }
          values[costColumn] =
            verdict.hash_value === null
              ? null
              : new Prisma.Decimal(verdict.hash_value);
        }
      }
      if (computeImportAfterHash(values, columns) !== item.after_hash) {
        found.push({ item_id: item.id, reason: 'changed_after_import' });
      }
    }
    return found;
  }

  private columnsOfTable(table: string): Promise<ReadonlySet<string>> {
    return once(this.shared.columns, table, () => this.readColumns(table));
  }

  /**
   * Column names of `table` in the current schema, from
   * `information_schema.columns` (a catalog read: no tenant data).
   */
  private async readColumns(table: string): Promise<ReadonlySet<string>> {
    // Schema catalog, not tenant rows: there is no store or organization to
    // scope, so this is the one query that does not go through
    // `importScopedSql` (it requires a tenant predicate, which a catalog
    // query cannot have). Values stay bound parameters.
    const rows = await (this.tx as unknown as RawClient).$queryRaw<
      { column_name: string }[]
    >(Prisma.sql`
      SELECT c."column_name"::text AS column_name
      FROM information_schema.columns c
      WHERE c."table_schema" = current_schema() AND c."table_name" = ${table}`);
    return new Set(rows.map((r) => r.column_name));
  }

  /** Current values of `columns` of the owned records of `table`. */
  private async readRows(
    table: ProbeEntityTable,
    ids: readonly number[],
    columns: readonly string[],
  ): Promise<Map<number, Record<string, unknown>>> {
    if (ids.length === 0) return new Map();
    const select =
      columns.length > 0
        ? Prisma.sql`, ${Prisma.join(
            columns.map((c) => ident(c, 'e')),
            ', ',
          )}`
        : Prisma.empty;
    const scope = table.via
      ? this.scopeFor(table.via.tenant)
      : this.scopeFor(table.tenant ?? 'store_id');
    const join = table.via
      ? Prisma.sql`JOIN ${ident(table.via.table)} p ON p."id" = ${ident(table.via.fk, 'e')}`
      : Prisma.empty;
    const rows = await raw<Record<string, unknown>>(
      this.tx,
      importScopedSql`
        SELECT e."id" AS __probe_id ${select}
        FROM ${byKey(table.table, ids)} ${join}
        WHERE ${tenantSql(scope, table.via ? 'p' : 'e')}`,
    );
    return new Map(
      rows.map((row) => {
        const { __probe_id, ...values } = row;
        return [toId(__probe_id), values];
      }),
    );
  }

  /**
   * §9.3 row «Ajuste initial_load con cost_price_change»: every cost column
   * touched by the run must hold its expected value. A mismatch blocks the
   * owner of the last live effect, or the product item when none is live.
   * When that item is outside `items` no signal is returned here: the undo
   * engine drags the dependents of the blamed item (§9.5) and probes it in
   * its own scope (u3-13).
   */
  async costRule(
    items: readonly ImportRunItem[],
    costEffects: readonly ImportRunEffect[],
  ): Promise<Found[]> {
    const scope = this.probed(items);
    const scopeIds = new Set(scope.map((item) => item.id));
    const groups = new Map<string, ImportRunEffect[]>();
    for (const effect of sortedCostEffects(costEffects)) {
      if (effect.ref_id === null || !COST_RULE_COLUMNS[effect.ref_table])
        continue;
      const key = costKey(effect.ref_table, effect.ref_id);
      pushTo(groups, key, effect);
    }
    const found: Found[] = [];
    for (const refTable of Object.keys(COST_RULE_COLUMNS)) {
      const keys = [...groups.keys()].filter((k) =>
        k.startsWith(`${refTable}:`),
      );
      if (keys.length === 0) continue;
      const column = COST_RULE_COLUMNS[refTable];
      const ids = keys.map((k) => Number(k.slice(refTable.length + 1)));
      const rows = await this.readRows(COST_RULE_TABLES[refTable], ids, [
        column,
      ]);
      for (const id of ids) {
        const effects = groups.get(costKey(refTable, id)) as ImportRunEffect[];
        const verdict = costRuleVerdict(effects) as CostRuleVerdict;
        const row = rows.get(id);
        if (row && sameDecimal(row[column], verdict.expected)) continue;
        const productId =
          effects[0].product_id ?? (refTable === 'products' ? id : null);
        const blamed =
          verdict.live_owner_item_id ??
          scope.find(
            (item) =>
              item.entity === 'products' && item.entity_id === productId,
          )?.id ??
          null;
        if (blamed !== null && scopeIds.has(blamed)) {
          found.push({
            item_id: blamed,
            reason: 'changed_after_import',
            effect_kind: 'cost_price_change',
          });
        }
      }
    }
    return mergeLaterActivity(found);
  }

  // ── Stock (§9.3 «Ajuste de stock», «Ajuste de organización») ───────────────

  /**
   * Later movements of the same product/variant in the same location
   * (`from_location_id = L OR to_location_id = L`) after `applied_at` and not
   * written by this run or its reverts → `stock_moved_after`. Legacy and
   * synchronous paths (old importers, sales) carry another or no mark, so
   * they block. `inventory_movements.created_at` is a timestamp WITHOUT zone
   * written in UTC: it is compared with `applied_at AT TIME ZONE 'UTC'`, so
   * the session `TimeZone` cannot move the boundary; a movement without
   * `created_at` counts (fail closed). A load movement of a
   * `partially_reverted` «Dividir» sibling counts while that sibling keeps a
   * live stock effect there (`movementMarkFilter`).
   */
  async stockMovedAfter(
    items: readonly ImportRunItem[],
    effects: readonly ImportRunEffect[],
  ): Promise<Found[]> {
    const targets = this.stockTargets(items, effects);
    if (targets.length === 0) return [];
    const rows = await raw<{ item_id: string; ref_id: number | null }>(
      this.tx,
      importScopedSql`
        SELECT t.item_id::text AS item_id, (
          SELECT m."id" FROM "inventory_movements" m
          WHERE ${tenantSql(this.orgScope, 'm')}
            AND m."product_id" = t.product_id
            AND m."product_variant_id" IS NOT DISTINCT FROM t.variant_id
            AND (m."from_location_id" = t.location_id OR m."to_location_id" = t.location_id)
            AND (m."created_at" IS NULL OR m."created_at" > (t.applied_at AT TIME ZONE 'UTC'))
            AND ${this.movementMarkFilter('m')}
          ORDER BY m."created_at", m."id" LIMIT 1
        ) AS ref_id
        FROM unnest(
          ${targets.map((t) => t.item_id)}::bigint[],
          ${targets.map((t) => t.product_id)}::int[],
          ${targets.map((t) => t.variant_id)}::int[],
          ${targets.map((t) => t.location_id)}::int[],
          ${targets.map((t) => t.applied_at)}::timestamptz[]
        ) AS t(item_id, product_id, variant_id, location_id, applied_at)`,
    );
    return rows
      .filter((r) => r.ref_id !== null)
      .map((r) => ({
        item_id: Number(r.item_id),
        reason: 'stock_moved_after' as const,
        ref: { ref_table: 'inventory_movements', ref_id: toId(r.ref_id) },
        effect_kind: 'inventory_movement' as const,
      }));
  }

  /**
   * Cost layers of the item: a `cost_layer` with `quantity_remaining < qty`
   * or gone, or a `cost_layer_consumed` whose layer no longer exists →
   * `cost_layer_consumed`. What OTHER items of this run that the undo will
   * still drag (`pending`) consumed from the same layer is not later activity
   * (§9.3): the reverse-order undo restores it first, so it is added back
   * before comparing. A `blocked` or `failed` item of the run stays alive
   * (`ALIVE_OWN_ITEM_STATUSES`): what it consumed never comes back, so it is
   * not added back (fails closed, like `own_items`).
   */
  async costLayerConsumed(
    items: readonly ImportRunItem[],
    effects: readonly ImportRunEffect[],
  ): Promise<Found[]> {
    const scopeIds = new Set(this.probed(items).map((item) => item.id));
    const layered = effects.filter(
      (e) =>
        scopeIds.has(e.item_id) &&
        (e.kind === 'cost_layer' || e.kind === 'cost_layer_consumed') &&
        e.ref_id !== null &&
        e.compensated_by_ref_id === null,
    );
    if (layered.length === 0) return [];
    const rows = await raw<{ id: number; quantity_remaining: number }>(
      this.tx,
      importScopedSql`
        SELECT l."id", l."quantity_remaining" FROM "inventory_cost_layers" l
        WHERE l."id" = ANY(${layered.map((e) => e.ref_id as number)}::int[]) AND ${tenantSql(this.orgScope, 'l')}`,
    );
    const remaining = new Map(
      rows.map((r) => [toId(r.id), Number(r.quantity_remaining)]),
    );
    const ownConsumed = await raw<{
      item_id: number;
      ref_id: number;
      qty: string | null;
    }>(
      this.tx,
      importScopedSql`
        SELECT f."item_id", f."ref_id", f."qty"::text AS qty
        FROM "import_run_effects" f
        JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
        WHERE f."run_id" = ${this.run.run_id} AND ${tenantSql(this.storeScope, 'f')}
          AND f."kind" = 'cost_layer_consumed' AND f."compensated_by_ref_id" IS NULL
          AND f."ref_id" = ANY(${layered.map((e) => e.ref_id as number)}::int[])
          AND (i."revert_status" = 'pending'
            OR (i."revert_status" = ANY(${ALIVE_OWN_ITEM_STATUSES}::text[]) AND ${this.ownItemFalls}))`,
    );
    const consumedOf = new Map<number, typeof ownConsumed>();
    for (const row of ownConsumed) pushTo(consumedOf, toId(row.ref_id), row);
    const ownBackOf = (layerId: number, itemId: number): number =>
      (consumedOf.get(layerId) ?? [])
        .filter((c) => toId(c.item_id) !== itemId)
        .reduce((sum, c) => sum + Math.abs(Number(c.qty ?? 0)), 0);
    const found: Found[] = [];
    for (const effect of layered) {
      const stored = remaining.get(effect.ref_id as number);
      const left =
        stored === undefined
          ? undefined
          : stored + ownBackOf(effect.ref_id as number, effect.item_id);
      const consumed =
        left === undefined ||
        (effect.kind === 'cost_layer' &&
          effect.qty !== null &&
          left < Math.abs(Number(effect.qty)));
      if (consumed) {
        found.push({
          item_id: effect.item_id,
          reason: 'cost_layer_consumed',
          ref: {
            ref_table: 'inventory_cost_layers',
            ref_id: effect.ref_id as number,
          },
          effect_kind: effect.kind,
        });
      }
    }
    return mergeLaterActivity(found);
  }

  /**
   * Reservations: compensating an entry of `qty` must not leave the available
   * stock of the level below zero → `stock_moved_after`. When a layaway plan
   * holds it, the plan is named: a plan is never left without its reservation
   * (u6-10). The ones this undo cancels first do not count; one whose entry
   * cannot be reversed (closed month, reconciliation) is not among them.
   */
  async reservationsShort(
    items: readonly ImportRunItem[],
    effects: readonly ImportRunEffect[],
  ): Promise<Found[]> {
    const targets = this.stockTargets(items, effects).filter((t) => t.qty > 0);
    if (targets.length === 0) return [];
    const held = await this.heldLayaways();
    const rows = await raw<{ item_id: string; level_id: number; plan_id: number | null }>(
      this.tx,
      importScopedSql`
        WITH going AS MATERIALIZED (
          SELECT p."id" FROM "import_run_items" i JOIN "layaway_plans" p ON p."id" = i."entity_id" AND p."store_id" = i."store_id"
          WHERE i."run_id" = ${this.run.run_id} AND ${tenantSql(this.storeScope, 'i')} AND i."entity" = 'layaway_opening'
            AND i."id" = ANY(${this.going_item_ids.map(BigInt)}::bigint[]) AND i."revert_status" <> 'reverted'
            AND i."id" <> ALL(${held.map(BigInt)}::bigint[])
            -- One with something paid stays, and so does its reservation.
            AND p."state"::text NOT IN ('completed', 'cancelled') AND p."paid_amount" = p."down_payment_amount"
            AND NOT EXISTS (SELECT 1 FROM "layaway_payments" y WHERE y."layaway_plan_id" = p."id")
        )
        SELECT t.item_id::text AS item_id, s."id" AS level_id, held.plan_id
        FROM unnest(
          ${targets.map((t) => t.item_id)}::bigint[],
          ${targets.map((t) => t.product_id)}::int[],
          ${targets.map((t) => t.variant_id)}::int[],
          ${targets.map((t) => t.location_id)}::int[],
          ${targets.map((t) => t.qty)}::int[]
        ) AS t(item_id, product_id, variant_id, location_id, qty)
        JOIN "stock_levels" s ON s."product_id" = t.product_id
          AND s."product_variant_id" IS NOT DISTINCT FROM t.variant_id
          AND s."location_id" = t.location_id
        JOIN "inventory_locations" l ON l."id" = s."location_id"
        CROSS JOIN LATERAL (
          SELECT COALESCE(SUM(r."quantity") FILTER (WHERE r."reserved_for_id" IN (SELECT "id" FROM going)), 0)::int AS freed,
            MIN(r."reserved_for_id") FILTER (WHERE r."reserved_for_id" NOT IN (SELECT "id" FROM going)) AS plan_id
          FROM "stock_reservations" r
          WHERE r."product_id" = s."product_id" AND r."product_variant_id" IS NOT DISTINCT FROM s."product_variant_id" AND r."location_id" = s."location_id"
            AND r."status"::text = 'active' AND r."reserved_for_type"::text = 'layaway'
        ) held
        WHERE ${tenantSql(this.orgScope, 'l')}
          AND s."quantity_reserved" - held.freed > 0
          AND s."quantity_on_hand" - t.qty - (s."quantity_reserved" - held.freed) < 0`,
    );
    return rows.map((r) => ({
      item_id: Number(r.item_id),
      reason: 'stock_moved_after' as const,
      ...(r.plan_id === null
        ? { ref: { ref_table: 'stock_levels', ref_id: toId(r.level_id) } }
        : { ref: { ref_table: 'layaway_plans', ref_id: toId(r.plan_id) }, message_key: LAYAWAY_RESERVED_KEY }),
    }));
  }

  /** Layaway plans of this undo that stay because their opening entry cannot be reversed, with the rules of that entry. */
  private async heldLayaways(): Promise<number[]> {
    if (this.going_item_ids.length === 0) return [];
    const found = await raw<{ id: string; entry_id: number }>(
      this.tx,
      importScopedSql`SELECT i."id"::text AS id, (i."receipt" ->> 'opening_entry_id')::int AS entry_id FROM "import_run_items" i
        WHERE i."run_id" = ${this.run.run_id} AND ${tenantSql(this.storeScope, 'i')} AND i."entity" = 'layaway_opening'
          AND i."id" = ANY(${this.going_item_ids.map(BigInt)}::bigint[]) AND i."revert_status" <> 'reverted'
          AND i."receipt" ->> 'opening_entry_id' IS NOT NULL`,
    );
    return (await this.blockedEntries(found.map((f) => ({ item_id: Number(f.id), entry_id: toId(f.entry_id) }))))
      .filter((f) => f.reason !== 'already_reverted')
      .map((f) => f.item_id);
  }

  /**
   * (product, variant, location, qty) of each stock item, from its
   * `inventory_adjustment` effect (signed `quantity_change`) or, without one,
   * its `inventory_movement` effect.
   */
  private stockTargets(
    items: readonly ImportRunItem[],
    effects: readonly ImportRunEffect[],
  ): StockTarget[] {
    const result: StockTarget[] = [];
    const effectsOf = byItem(effects);
    for (const item of this.probed(items)) {
      const own = (effectsOf.get(item.id) ?? []).filter(
        (e) =>
          e.product_id !== null &&
          e.location_id !== null &&
          e.compensated_by_ref_id === null,
      );
      const effect =
        own.find((e) => e.kind === 'inventory_adjustment') ??
        own.find((e) => e.kind === 'inventory_movement');
      if (!effect) continue;
      result.push({
        item_id: item.id,
        product_id: effect.product_id as number,
        variant_id: effect.variant_id,
        location_id: effect.location_id as number,
        applied_at: new Date(item.applied_at).toISOString(),
        qty: effect.qty === null ? 0 : Math.trunc(Number(effect.qty)),
      });
    }
    return result;
  }

  /**
   * §9.4 step 2 — entry of the original adjustment, by
   * `(organization_id, source_type = 'inventory.adjusted', source_id)`:
   * `emit_pending` → `entry_pending`; entry written or `skipped_by_decision`
   * → free (u3-02 reverses a posted one); no entry with an open failure that
   * is a real failure → `entry_pending` (an omission `SKIPPED_*` /
   * `skip_cause` is compensated by u3-05); no entry and no failure within
   * `ENTRY_PENDING_GRACE_MS` of `applied_at` → `entry_pending`.
   */
  async entryPending(
    items: readonly ImportRunItem[],
    effects: readonly ImportRunEffect[],
  ): Promise<Found[]> {
    const targets: {
      item: ImportRunItem;
      adjustment_id: number;
      ref_status: string | null;
    }[] = [];
    const effectsOf = byItem(effects);
    for (const item of this.probed(items)) {
      const own = effectsOf.get(item.id) ?? [];
      const adjustment = own.find(
        (e) => e.kind === 'inventory_adjustment' && e.ref_id !== null,
      );
      if (!adjustment) continue;
      const entry = own.find((e) => e.kind === 'accounting_entry');
      targets.push({
        item,
        adjustment_id: adjustment.ref_id as number,
        ref_status: entry?.ref_status ?? null,
      });
    }
    if (targets.length === 0) return [];
    const adjustmentIds = targets.map((t) => t.adjustment_id);
    const entries = await raw<{ source_id: number }>(
      this.tx,
      importScopedSql`
        SELECT DISTINCT e."source_id" FROM "accounting_entries" e
        WHERE ${tenantSql(this.orgScope, 'e')}
          AND e."source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE}
          AND e."source_id" = ANY(${adjustmentIds}::int[])`,
    );
    const failures = await raw<{
      source_id: number;
      id: number;
      omission: boolean;
    }>(
      this.tx,
      importScopedSql`
        SELECT f."source_id", f."id",
          (f."event_payload" ? 'skip_cause' OR f."error_message" LIKE 'SKIPPED\\_%') AS omission
        FROM "accounting_entry_failures" f
        WHERE ${tenantSql(this.orgScope, 'f')}
          AND f."source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE}
          AND f."source_id" = ANY(${adjustmentIds}::int[])
          AND f."resolved_at" IS NULL
        ORDER BY f."id"`,
    );
    const written = new Set(entries.map((e) => toId(e.source_id)));
    const failuresBy = new Map<number, { id: number; omission: boolean }[]>();
    for (const f of failures) {
      const key = toId(f.source_id);
      failuresBy.set(key, [
        ...(failuresBy.get(key) ?? []),
        { id: toId(f.id), omission: Boolean(f.omission) },
      ]);
    }
    const found: Found[] = [];
    for (const { item, adjustment_id, ref_status } of targets) {
      const pending = (ref?: Found['ref']): Found => ({
        item_id: item.id,
        reason: 'entry_pending',
        effect_kind: 'accounting_entry',
        ...(ref ? { ref } : {}),
      });
      if (ref_status === 'emit_pending') {
        found.push(pending());
        continue;
      }
      if (ref_status === 'skipped_by_decision' || written.has(adjustment_id))
        continue;
      const open = failuresBy.get(adjustment_id) ?? [];
      const real = open.find((f) => !f.omission);
      if (real) {
        found.push(
          pending({ ref_table: 'accounting_entry_failures', ref_id: real.id }),
        );
        continue;
      }
      if (open.length > 0) continue;
      if (
        this.now.getTime() - new Date(item.applied_at).getTime() <
        ENTRY_PENDING_GRACE_MS
      ) {
        found.push(pending());
      }
    }
    return found;
  }

  // ── Accounting entries (§6.6 steps 2-4) ────────────────────────────────────

  /**
   * `posted` items (`entity_id` = the entry): voided with its reversal →
   * `already_reverted`; in a bank reconciliation, in any state and in any way
   * (`entryReconciliationSql`) → `entry_reconciled`; a
   * declaration `submitted/accepted/paid` covering `entry_date` →
   * `declaration_presented` (also in an open period; an entry without
 * `accounting_entity_id` matches any declaration of the organization, fail
 * closed); a closed or closing
   * period of another year, or with no open period for today →
   * `period_closed` (same rules as `resolveVoidPlacement`, read only).
   */
  async postedEntries(items: readonly ImportRunItem[]): Promise<Found[]> {
    return this.blockedEntries(
      this.probed(items).flatMap((item) =>
        item.action === 'posted' && item.entity_id !== null ? [{ item_id: item.id, entry_id: item.entity_id }] : [],
      ),
    );
  }

  /** {@link postedEntries}, by the entry each item reverses. */
  private async blockedEntries(targets: readonly { item_id: number; entry_id: number }[]): Promise<Found[]> {
    if (targets.length === 0) return [];
    const nowIso = this.now.toISOString();
    const rows = await raw<{
      id: number;
      status: string;
      entry_year: number;
      period_status: string;
      reversal_id: number | null;
      reconciliation_id: number | null;
      declaration_id: number | null;
      open_period_id: number | null;
    }>(
      this.tx,
      importScopedSql`
        SELECT e."id", e."status"::text AS status,
          EXTRACT(YEAR FROM e."entry_date")::int AS entry_year,
          fp."status"::text AS period_status,
          (SELECT r."id" FROM "accounting_entries" r
            WHERE r."reversal_of_entry_id" = e."id" AND r."organization_id" = e."organization_id"
            ORDER BY r."id" LIMIT 1) AS reversal_id,
          ${entryReconciliationSql(Prisma.sql`e."id"`)} AS reconciliation_id,
          (SELECT d."id" FROM "tax_declaration_drafts" d
            WHERE d."organization_id" = e."organization_id"
              AND (d."accounting_entity_id" = e."accounting_entity_id"
                OR e."accounting_entity_id" IS NULL)
              AND d."status"::text = ANY(${PRESENTED_DECLARATION_STATUSES}::text[])
              AND d."period_start" <= e."entry_date"
              AND d."period_end" >= date_trunc('day', e."entry_date")
            ORDER BY d."id" LIMIT 1) AS declaration_id,
          (SELECT p."id" FROM "fiscal_periods" p
            WHERE p."organization_id" = e."organization_id"
              AND p."accounting_entity_id" = e."accounting_entity_id"
              AND p."status" = 'open'
              AND p."start_date" <= (${nowIso}::timestamptz AT TIME ZONE 'UTC')
              AND p."end_date" >= date_trunc('day', ${nowIso}::timestamptz AT TIME ZONE 'UTC')
            ORDER BY p."id" LIMIT 1) AS open_period_id
        FROM "accounting_entries" e
        JOIN "fiscal_periods" fp ON fp."id" = e."fiscal_period_id"
        WHERE e."id" = ANY(${targets.map((t) => t.entry_id)}::int[])
          AND ${tenantSql(this.orgScope, 'e')}`,
    );
    const byId = new Map(rows.map((r) => [toId(r.id), r]));
    const found: Found[] = [];
    for (const { item_id, entry_id } of targets) {
      const entry = byId.get(entry_id);
      const block = (reason: RevertBlockReason, ref?: Found['ref']): void => {
        found.push({
          item_id,
          reason,
          ...(ref ? { ref } : {}),
          effect_kind: 'accounting_entry',
        });
      };
      if (!entry) block('not_found');
      else if (entry.status === 'voided' || entry.reversal_id !== null) {
        block(
          'already_reverted',
          entry.reversal_id !== null
            ? {
                ref_table: 'accounting_entries',
                ref_id: toId(entry.reversal_id),
              }
            : undefined,
        );
      } else if (entry.reconciliation_id !== null) {
        block('entry_reconciled', {
          ref_table: 'bank_reconciliations',
          ref_id: toId(entry.reconciliation_id),
        });
      } else if (entry.declaration_id !== null) {
        block('declaration_presented', {
          ref_table: 'tax_declaration_drafts',
          ref_id: toId(entry.declaration_id),
        });
      } else if (
        entry.period_status !== 'open' &&
        (Number(entry.entry_year) !== this.now.getUTCFullYear() ||
          entry.open_period_id === null)
      ) {
        block('period_closed');
      }
    }
    return found;
  }

  // ── Employees (provisioned) ────────────────────────────────────────────────

  /**
   * `provisioned` items: the employee in a payroll settled after
   * `applied_at` → `payroll_settled`; a user the run CREATED that logged in (or used a
   * password reset, which `invite` counts as a first login) after
   * `applied_at` → `user_logged_in_after_import`.
   */
  async provisioned(items: readonly ImportRunItem[]): Promise<Found[]> {
    const targets = this.probed(items)
      .filter((item) => item.action === 'provisioned' && item.receipt)
      .map((item) => ({
        item,
        receipt: item.receipt as ImportProvisioningReceipt,
      }))
      .filter(({ receipt }) => Number.isInteger(receipt.employee_id));
    if (targets.length === 0) return [];
    // Only payrolls that took the employee after `applied_at` (item added or
    // payroll approved later): one settled before the import does not make
    // its provisioning impossible to undo.
    const settled = await raw<{ item_id: string; run_id: number }>(
      this.tx,
      importScopedSql`
        SELECT DISTINCT ON (t.item_id) t.item_id::text AS item_id, pr."id" AS run_id
        FROM unnest(
          ${targets.map((t) => t.item.id)}::bigint[],
          ${targets.map((t) => t.receipt.employee_id)}::int[],
          ${targets.map((t) => new Date(t.item.applied_at).toISOString())}::timestamptz[]
        ) AS t(item_id, employee_id, applied_at)
        JOIN "payroll_items" pi ON pi."employee_id" = t.employee_id
        JOIN "payroll_runs" pr ON pr."id" = pi."payroll_run_id"
        WHERE ${tenantSql(this.orgScope, 'pr')}
          AND pr."status"::text = ANY(${SETTLED_PAYROLL_STATUSES}::text[])
          AND (pi."created_at" > (t.applied_at AT TIME ZONE 'UTC')
            OR pr."approved_at" > (t.applied_at AT TIME ZONE 'UTC')
            OR pr."created_at" > (t.applied_at AT TIME ZONE 'UTC'))
        ORDER BY t.item_id, pr."id"`,
    );
    const settledBy = new Map(
      settled.map((r) => [Number(r.item_id), toId(r.run_id)]),
    );
    const created = targets.filter(
      (t) => t.receipt.user_created && t.receipt.user_id !== null,
    );
    const logins =
      created.length === 0
        ? []
        : await raw<{ item_id: string }>(
            this.tx,
            importScopedSql`
            SELECT t.item_id::text AS item_id
            FROM unnest(
              ${created.map((t) => t.item.id)}::bigint[],
              ${created.map((t) => t.receipt.user_id as number)}::int[],
              ${created.map((t) => new Date(t.item.applied_at).toISOString())}::timestamptz[]
            ) AS t(item_id, user_id, applied_at)
            JOIN "users" u ON u."id" = t.user_id
            WHERE ${tenantSql(this.orgScope, 'u')}
              AND (u."last_login" > (t.applied_at AT TIME ZONE 'UTC')
                OR EXISTS (SELECT 1 FROM "password_reset_tokens" k
                  WHERE k."user_id" = u."id" AND k."used" = true
                    AND k."created_at" > (t.applied_at AT TIME ZONE 'UTC')))`,
          );
    const loggedIn = new Set(logins.map((r) => Number(r.item_id)));
    const found: Found[] = [];
    for (const { item, receipt } of targets) {
      const run = settledBy.get(item.id);
      if (run !== undefined) {
        found.push({
          item_id: item.id,
          reason: 'payroll_settled',
          ref: { ref_table: 'payroll_runs', ref_id: run },
        });
      } else if (loggedIn.has(item.id)) {
        found.push({
          item_id: item.id,
          reason: 'user_logged_in_after_import',
          ref: { ref_table: 'users', ref_id: receipt.user_id as number },
        });
      }
    }
    return found;
  }

  // ── Opening receivables and payables ───────────────────────────────────────

  /**
   * CxC de apertura: `paid_amount > 0` or `ar_payments` →
   * `payment_registered`; `written_off`, `payment_agreements` or
   * `ar_collection_activities` → `used_downstream`.
   */
  async receivablesOpening(items: readonly ImportRunItem[]): Promise<Found[]> {
    const targets = this.openingTargets(items, 'ar_id');
    if (targets.length === 0) return [];
    const rows = await raw<{
      id: number;
      paid: boolean;
      written_off: boolean;
      payment_id: number | null;
      agreement_id: number | null;
      activity_id: number | null;
    }>(
      this.tx,
      importScopedSql`
        SELECT a."id", a."paid_amount" > 0 AS paid, a."status" = 'written_off' AS written_off,
          (SELECT p."id" FROM "ar_payments" p WHERE p."accounts_receivable_id" = a."id" ORDER BY p."id" LIMIT 1) AS payment_id,
          (SELECT g."id" FROM "payment_agreements" g WHERE g."accounts_receivable_id" = a."id" ORDER BY g."id" LIMIT 1) AS agreement_id,
          (SELECT c."id" FROM "ar_collection_activities" c WHERE c."accounts_receivable_id" = a."id" ORDER BY c."id" LIMIT 1) AS activity_id
        FROM "accounts_receivable" a
        WHERE a."id" = ANY(${targets.map((t) => t.record_id)}::int[]) AND ${tenantSql(this.orgScope, 'a')}`,
    );
    const byId = new Map(rows.map((r) => [toId(r.id), r]));
    return this.openingVerdicts(targets, (id) => {
      const r = byId.get(id);
      if (!r) return { reason: 'not_found' };
      if (r.payment_id !== null)
        return {
          reason: 'payment_registered',
          ref: { ref_table: 'ar_payments', ref_id: toId(r.payment_id) },
        };
      if (r.paid)
        return {
          reason: 'payment_registered',
          ref: { ref_table: 'accounts_receivable', ref_id: id },
        };
      if (r.agreement_id !== null)
        return {
          reason: 'used_downstream',
          ref: {
            ref_table: 'payment_agreements',
            ref_id: toId(r.agreement_id),
          },
        };
      if (r.activity_id !== null)
        return {
          reason: 'used_downstream',
          ref: {
            ref_table: 'ar_collection_activities',
            ref_id: toId(r.activity_id),
          },
        };
      if (r.written_off)
        return {
          reason: 'used_downstream',
          ref: { ref_table: 'accounts_receivable', ref_id: id },
        };
      return null;
    });
  }

  /**
   * CxP de apertura: `paid_amount > 0`, `ap_payments` or an
   * `ap_payment_schedules` nobody cancelled → `payment_registered`; `written_off`,
   * `ap_reception_links` or `received_document_links` → `used_downstream`.
   */
  async payablesOpening(items: readonly ImportRunItem[]): Promise<Found[]> {
    const targets = this.openingTargets(items, 'ap_id');
    if (targets.length === 0) return [];
    const rows = await raw<{
      id: number;
      paid: boolean;
      written_off: boolean;
      payment_id: number | null;
      schedule_id: number | null;
      reception_id: number | null;
      document_link_id: number | null;
    }>(
      this.tx,
      importScopedSql`
        SELECT a."id", a."paid_amount" > 0 AS paid, a."status" = 'written_off' AS written_off,
          (SELECT p."id" FROM "ap_payments" p WHERE p."accounts_payable_id" = a."id" ORDER BY p."id" LIMIT 1) AS payment_id,
          (SELECT s."id" FROM "ap_payment_schedules" s WHERE s."accounts_payable_id" = a."id" AND s."status" <> 'cancelled' ORDER BY s."id" LIMIT 1) AS schedule_id,
          (SELECT r."id" FROM "ap_reception_links" r WHERE r."accounts_payable_id" = a."id" ORDER BY r."id" LIMIT 1) AS reception_id,
          (SELECT l."id" FROM "received_document_links" l WHERE l."accounts_payable_id" = a."id" ORDER BY l."id" LIMIT 1) AS document_link_id
        FROM "accounts_payable" a
        WHERE a."id" = ANY(${targets.map((t) => t.record_id)}::int[]) AND ${tenantSql(this.orgScope, 'a')}`,
    );
    const byId = new Map(rows.map((r) => [toId(r.id), r]));
    return this.openingVerdicts(targets, (id) => {
      const r = byId.get(id);
      if (!r) return { reason: 'not_found' };
      if (r.payment_id !== null)
        return {
          reason: 'payment_registered',
          ref: { ref_table: 'ap_payments', ref_id: toId(r.payment_id) },
        };
      if (r.schedule_id !== null)
        return {
          reason: 'payment_registered',
          ref: {
            ref_table: 'ap_payment_schedules',
            ref_id: toId(r.schedule_id),
          },
        };
      if (r.paid)
        return {
          reason: 'payment_registered',
          ref: { ref_table: 'accounts_payable', ref_id: id },
        };
      if (r.reception_id !== null)
        return {
          reason: 'used_downstream',
          ref: {
            ref_table: 'ap_reception_links',
            ref_id: toId(r.reception_id),
          },
        };
      if (r.document_link_id !== null)
        return {
          reason: 'used_downstream',
          ref: {
            ref_table: 'received_document_links',
            ref_id: toId(r.document_link_id),
          },
        };
      if (r.written_off)
        return {
          reason: 'used_downstream',
          ref: { ref_table: 'accounts_payable', ref_id: id },
        };
      return null;
    });
  }

  /** Record of an opening item: `receipt.ar_id`/`ap_id`, else `entity_id`. */
  private openingTargets(
    items: readonly ImportRunItem[],
    key: 'ar_id' | 'ap_id',
  ): { item: ImportRunItem; record_id: number }[] {
    return this.probed(items)
      .map((item) => {
        const receipt = item.receipt as ImportOpeningReceipt | null;
        const id = receipt?.[key] ?? item.entity_id;
        return id === null || id === undefined ? null : { item, record_id: id };
      })
      .filter(
        (t): t is { item: ImportRunItem; record_id: number } => t !== null,
      );
  }

  private openingVerdicts(
    targets: readonly { item: ImportRunItem; record_id: number }[],
    decide: (
      id: number,
    ) => { reason: RevertBlockReason; ref?: Found['ref'] } | null,
  ): Found[] {
    const found: Found[] = [];
    for (const { item, record_id } of targets) {
      const verdict = decide(record_id);
      if (verdict) found.push({ item_id: item.id, ...verdict });
    }
    return found;
  }

  // ── Other targets of §9.3 ──────────────────────────────────────────────────

  /** One query per target: `decide` maps the row to a verdict. */
  private async simpleProbe<R extends { id: number }>(
    items: readonly ImportRunItem[],
    query: (ids: number[]) => ImportScopedSql,
    decide: (
      row: R,
    ) => { reason: RevertBlockReason; ref?: Found['ref'] } | null,
  ): Promise<Found[]> {
    const targets = this.probed(items).filter(
      (item) => item.entity_id !== null,
    );
    if (targets.length === 0) return [];
    const rows = await raw<R>(
      this.tx,
      query([...new Set(targets.map((t) => t.entity_id as number))]),
    );
    const byId = new Map(rows.map((r) => [toId(r.id), r]));
    const found: Found[] = [];
    for (const item of targets) {
      const row = byId.get(item.entity_id as number);
      const verdict = row ? decide(row) : { reason: 'not_found' as const };
      if (verdict) found.push({ item_id: item.id, ...verdict });
    }
    return found;
  }

  /** OC en borrador: status ≠ `draft` or a payment → `used_downstream`. */
  purchaseDrafts(items: readonly ImportRunItem[]): Promise<Found[]> {
    return this.simpleProbe<{
      id: number;
      status: string;
      payment_status: string;
    }>(
      items,
      (ids) => importScopedSql`
        SELECT o."id", o."status"::text AS status, o."payment_status"::text AS payment_status
        FROM "purchase_orders" o
        WHERE o."id" = ANY(${ids}::int[]) AND ${tenantSql(this.orgScope, 'o')}`,
      (row) =>
        row.status !== 'draft' || row.payment_status !== 'unpaid'
          ? {
              reason: 'used_downstream',
              ref: { ref_table: 'purchase_orders', ref_id: toId(row.id) },
            }
          : null,
    );
  }

  /**
   * Gasto: `paid`/`refunded` → `payment_registered`; `cancelled` is already
   * undone outside (§9.5 «gasto cancelado») → `already_reverted`; a
   * `received_document_links` or any other state than `pending` (approved,
   * rejected) → `used_downstream`.
   */
  expenses(items: readonly ImportRunItem[]): Promise<Found[]> {
    return this.simpleProbe<{
      id: number;
      state: string;
      link_id: number | null;
    }>(
      items,
      (ids) => importScopedSql`
        SELECT x."id", x."state"::text AS state,
          (SELECT l."id" FROM "received_document_links" l WHERE l."expense_id" = x."id" ORDER BY l."id" LIMIT 1) AS link_id
        FROM "expenses" x
        WHERE x."id" = ANY(${ids}::int[]) AND ${tenantSql(this.storeScope, 'x')}`,
      (row) => {
        if (row.state === 'paid' || row.state === 'refunded') {
          return {
            reason: 'payment_registered',
            ref: { ref_table: 'expenses', ref_id: toId(row.id) },
          };
        }
        if (row.state === 'cancelled') {
          return {
            reason: 'already_reverted',
            ref: { ref_table: 'expenses', ref_id: toId(row.id) },
          };
        }
        if (row.link_id !== null) {
          return {
            reason: 'used_downstream',
            ref: {
              ref_table: 'received_document_links',
              ref_id: toId(row.link_id),
            },
          };
        }
        return row.state !== 'pending'
          ? {
              reason: 'used_downstream',
              ref: { ref_table: 'expenses', ref_id: toId(row.id) },
            }
          : null;
      },
    );
  }

  /** Transacción bancaria: `is_reconciled` or a reconciliation match → `entry_reconciled`. */
  bankTransactions(items: readonly ImportRunItem[]): Promise<Found[]> {
    return this.simpleProbe<{
      id: number;
      is_reconciled: boolean;
      match_id: number | null;
    }>(
      items,
      (ids) => importScopedSql`
        SELECT t."id", t."is_reconciled",
          (SELECT m."id" FROM "bank_reconciliation_matches" m WHERE m."bank_transaction_id" = t."id" ORDER BY m."id" LIMIT 1) AS match_id
        FROM "bank_transactions" t
        JOIN "bank_accounts" b ON b."id" = t."bank_account_id"
        WHERE t."id" = ANY(${ids}::int[]) AND ${tenantSql(this.orgScope, 'b')}`,
      (row) => {
        if (row.match_id !== null) {
          return {
            reason: 'entry_reconciled',
            ref: {
              ref_table: 'bank_reconciliation_matches',
              ref_id: toId(row.match_id),
            },
          };
        }
        return row.is_reconciled
          ? {
              reason: 'entry_reconciled',
              ref: { ref_table: 'bank_transactions', ref_id: toId(row.id) },
            }
          : null;
      },
    );
  }

  /**
   * Serial: state ≠ available → `used_downstream`. The ODD's «available» is
   * `serial_status_enum.in_stock` in the schema.
   */
  serials(items: readonly ImportRunItem[]): Promise<Found[]> {
    return this.simpleProbe<{ id: number; status: string }>(
      items,
      (ids) => importScopedSql`
        SELECT n."id", n."status"::text AS status
        FROM "inventory_serial_numbers" n
        JOIN "products" p ON p."id" = n."product_id"
        WHERE n."id" = ANY(${ids}::int[]) AND ${tenantSql(this.storeScope, 'p')}`,
      (row) =>
        row.status !== 'in_stock'
          ? {
              reason: 'used_downstream',
              ref: {
                ref_table: 'inventory_serial_numbers',
                ref_id: toId(row.id),
              },
            }
          : null,
    );
  }

  /** Habitación: a reservation room or a room night on the unit → `used_downstream`. */
  rooms(items: readonly ImportRunItem[]): Promise<Found[]> {
    return this.simpleProbe<{
      id: number;
      reservation_room_id: number | null;
      night_id: number | null;
    }>(
      items,
      (ids) => importScopedSql`
        SELECT u."id",
          (SELECT r."id" FROM "lodging_reservation_rooms" r WHERE r."unit_id" = u."id" ORDER BY r."id" LIMIT 1) AS reservation_room_id,
          (SELECT n."id" FROM "lodging_room_nights" n WHERE n."unit_id" = u."id" ORDER BY n."id" LIMIT 1) AS night_id
        FROM "lodging_units" u
        WHERE u."id" = ANY(${ids}::int[]) AND ${tenantSql(this.storeScope, 'u')}`,
      (row) => {
        if (row.reservation_room_id !== null) {
          return {
            reason: 'used_downstream',
            ref: {
              ref_table: 'lodging_reservation_rooms',
              ref_id: toId(row.reservation_room_id),
            },
          };
        }
        return row.night_id !== null
          ? {
              reason: 'used_downstream',
              ref: {
                ref_table: 'lodging_room_nights',
                ref_id: toId(row.night_id),
              },
            }
          : null;
      },
    );
  }
}

/** Columns of `import_run_effects` with decimals as text and ids as numbers. */
function effectColumns(): Prisma.Sql {
  return Prisma.sql`f."id"::text AS id, f."run_id", f."item_id"::text AS item_id, f."kind", f."ref_table",
    f."ref_id", f."product_id", f."variant_id", f."location_id",
    f."qty"::text AS qty, f."amount"::text AS amount,
    f."value_before"::text AS value_before, f."value_after"::text AS value_after,
    f."ref_status", f."compensated_by_ref_id"`;
}
