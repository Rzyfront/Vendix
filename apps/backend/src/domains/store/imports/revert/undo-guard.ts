import type { ImportRunItem, LaterActivity } from '../contracts/imports-contract';
import { USED_IN_OTHER_STORE_KEY } from './import-revert-words';
import type { CreatedDependentsSpec, PosteriorActivityProbe, ProbeDependent } from './posterior-activity.probe';

/**
 * The one check every target makes before its undo withdraws a record: an
 * organization shares its people, its suppliers and its warehouses, so a
 * record this store loaded may be in use in another one. Then the row is not
 * undone and says in which store it is used; the rest of the import is.
 */

const through = (parent: string, key: string): string =>
  `(SELECT p."store_id" FROM "${parent}" p WHERE p."id" = d."${key}")`;
const warehouse = (key: string): string => through('inventory_locations', key);
/** Of the two warehouses of a movement, the one that is not of the store of the product. */
const otherWarehouse = (from: string, to: string): string =>
  `(SELECT MIN(l."store_id") FROM "inventory_locations" l WHERE l."id" IN (${from}, ${to})
    AND l."store_id" <> (SELECT p."store_id" FROM "products" p WHERE p."id" = d."product_id"))`;

/** Store of a row (alias `d`) of the tables without `store_id`; `null` = it says none. */
const STORE_OF: Readonly<Record<string, string | null>> = {
  sales_orders: null,
  sales_order_items: null,
  return_order_items: null,
  loyalty_program_versions: null,
  loyalty_program_items: null,
  employee_advances: null,
  payments: through('orders', 'order_id'),
  refunds: through('orders', 'order_id'),
  coupon_uses: through('orders', 'order_id'),
  order_items: through('orders', 'order_id'),
  quotation_items: through('quotations', 'quotation_id'),
  invoice_items: through('invoices', 'invoice_id'),
  dispatch_note_items: through('dispatch_notes', 'dispatch_note_id'),
  layaway_items: through('layaway_plans', 'layaway_plan_id'),
  recipe_items: through('recipes', 'recipe_id'),
  supplier_products: through('products', 'product_id'),
  payroll_items: through('payroll_runs', 'payroll_run_id'),
  purchase_orders: warehouse('location_id'),
  purchase_order_items: `(SELECT l."store_id" FROM "purchase_orders" o JOIN "inventory_locations" l ON l."id" = o."location_id" WHERE o."id" = d."purchase_order_id")`,
  stock_reservations: warehouse('location_id'),
  stock_transfer_items: otherWarehouse(
    `(SELECT t."from_location_id" FROM "stock_transfers" t WHERE t."id" = d."stock_transfer_id")`,
    `(SELECT t."to_location_id" FROM "stock_transfers" t WHERE t."id" = d."stock_transfer_id")`,
  ),
  inventory_movements: otherWarehouse('d."from_location_id"', 'd."to_location_id"'),
  loyalty_accounts: 'd."enrolled_store_id"',
};

const storeOf = (table: string): string | null => (table in STORE_OF ? STORE_OF[table] : 'd."store_id"');
const and = (...conditions: (string | undefined)[]): string =>
  conditions.flatMap((condition) => (condition ? [`(${condition})`] : [])).join(' AND ');

/** `items` whose record another store of the organization uses, with that store. Read only, inside `ctx.tx`. */
export async function usedInOtherStore(
  probe: PosteriorActivityProbe,
  items: readonly ImportRunItem[],
  spec: CreatedDependentsSpec,
): Promise<LaterActivity[]> {
  const { store_id, organization_id } = probe.run;
  if (![store_id, organization_id].every((id) => Number.isSafeInteger(id) && id > 0)) throw new Error('usedInOtherStore: a run with its store is required');
  const dependents = spec.dependents.flatMap((dependent): ProbeDependent[] => {
    const store = storeOf(dependent.table);
    if (store === null) return [];
    const elsewhere = `${store} IN (SELECT s."id" FROM "stores" s WHERE s."organization_id" = ${organization_id} AND s."id" <> ${store_id})`;
    return [{ ...dependent, ref_sql: store, where: and(elsewhere, dependent.where) }];
  });
  const found = await probe.createdDependents(
    items.map((item) => ({ ...item, action: 'created' as const })),
    { entity_table: spec.entity_table, dependents },
  );
  return found.map(({ item_id, ref }) => ({
    item_id,
    reason: 'used_downstream' as const,
    message_key: USED_IN_OTHER_STORE_KEY,
    ...(ref ? { ref: { ref_table: 'stores', ref_id: ref.ref_id } } : {}),
  }));
}

/** `created_at` of these is a moment; of the rest, the clock of UTC. */
const WITH_ZONE: ReadonlySet<string> = new Set(['service_deposits', 'booking_series', 'service_reminder_logs', 'loyalty_accounts', 'service_plan_activities']);
/** They keep no date; each one comes with an order or a membership, which do. */
const WITHOUT_DATE: ReadonlySet<string> = new Set(['coupon_uses', 'platform_crm_links', 'membership_access_logs']);

/**
 * Only the uses that came after the run loaded the record: for one that was
 * there before, whose older uses are not of this import.
 */
export function usesSinceLoad(probe: PosteriorActivityProbe, entity: string, spec: CreatedDependentsSpec): CreatedDependentsSpec {
  const { run_id, store_id } = probe.run;
  if (![run_id, store_id].every((id) => Number.isSafeInteger(id) && id > 0) || !/^[a-z_]+$/.test(entity)) {
    throw new Error('usesSinceLoad: a run and an entity are required');
  }
  return {
    entity_table: spec.entity_table,
    dependents: spec.dependents
      .filter(({ table }) => !WITHOUT_DATE.has(table))
      .map((dependent) => {
        const loaded = `(SELECT MIN(li."applied_at") FROM "import_run_items" li WHERE li."run_id" = ${run_id} AND li."store_id" = ${store_id}
          AND li."entity" = '${entity}' AND li."entity_id" = d."${dependent.column}")`;
        const since = (column: string) => `${column} > ${WITH_ZONE.has(dependent.table) ? loaded : `(${loaded} AT TIME ZONE 'UTC')`}`;
        if (dependent.table === 'store_users') return { ...dependent, where: and(since('d."createdAt"'), dependent.where) };
        // A wallet is opened on first view: what counts is what moved it. The opening balance of an import is undone on its own.
        if (dependent.table !== 'wallets') return { ...dependent, where: and(since('d."created_at"'), dependent.where) };
        return {
          ...dependent,
          where: `EXISTS (SELECT 1 FROM "wallet_transactions" wt WHERE wt."wallet_id" = d."id"
            AND wt."reference_type" IS DISTINCT FROM 'import_opening' AND ${since('wt."created_at"')})`,
        };
      }),
  };
}
