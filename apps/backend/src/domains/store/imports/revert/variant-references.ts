/**
 * Every place that references a `product_variants` row (odd/tasks/
 * importador-universal.md H22, §5.3.1 «Variante en producto ajeno», §9.3).
 *
 * `product_variants` has no state column, and 14 of the referencing models
 * delete in cascade: deleting a variant the run added to a foreign product can
 * wipe purchase orders, sales orders, transfers, returns and the cost layers
 * of the kardex. The probe of u3-01 reads EVERY entry of this list and any row
 * outside the run blocks the variant with `used_downstream`.
 *
 * The drift spec (`variant-references.spec.ts`) reads `pg_constraint`
 * (`confrelid = 'product_variants'::regclass`) and fails when a foreign key is
 * missing here, so a new relation cannot silently escape the probe.
 */

/** `pg_constraint.confdeltype` spelled out. */
export type VariantReferenceOnDelete =
  | 'cascade'
  | 'restrict'
  | 'set_null'
  | 'no_action';

export interface VariantReference {
  /** SQL table name (quoted as is). */
  readonly table: string;
  /** Column holding the variant id. */
  readonly column: string;
  /**
   * - `fk`: a Prisma relation with a foreign key.
   * - `implicit`: the join table of an implicit many-to-many relation.
   * - `column`: an integer column with no relation (no FK in the database).
   */
  readonly kind: 'fk' | 'implicit' | 'column';
  /** Referential action of the FK; `null` for `column`. */
  readonly on_delete: VariantReferenceOnDelete | null;
  /** Column reported as `ref.ref_id` (the row id, or the other side of a join table). */
  readonly ref_column: string;
  /**
   * Table `ref.ref_id` belongs to when it is not `table` (the implicit join
   * table reports the supplier product, not a join row).
   */
  readonly ref_table?: string;
  /**
   * Rows that belong to an item of the same run that is not `blocked`: the
   * undo engine drags or already reverted them (§9.5), so they never block.
   * A blocked item of the run stays alive and its row counts as a use.
   * `column` holds the `entity_id` of an `import_run_items` row with `entity`.
   */
  readonly own_items?: { readonly entity: string; readonly column: string };
  /**
   * Static extra predicate over alias `d`: the row only blocks when it holds.
   * Only `stock_levels`: an empty level (no stock, nothing reserved) is what
   * `cleanupVariantForeignKeys` deletes, not a use.
   */
  readonly blocks_when?: string;
}

const fk = (
  table: string,
  on_delete: VariantReferenceOnDelete,
  extra: Partial<VariantReference> = {},
): VariantReference => ({
  table,
  column: 'product_variant_id',
  kind: 'fk',
  on_delete,
  ref_column: 'id',
  ...extra,
});

/**
 * The 31 models of `schema.prisma` that reference a variant (26 by
 * `product_variant_id`, plus `product_price_tier_overrides.variant_id`,
 * `product_options.component_variant_id` and the three of the loyalty card), the implicit join table with
 * `supplier_products` and the two relation-less columns.
 *
 * Stock traces (`inventory_movements`, `inventory_adjustments`,
 * `inventory_transactions`, `inventory_cost_layers`,
 * `inventory_valuation_snapshots`, `inventory_batches`) carry no own-run
 * exclusion on purpose: «el run le cargó stock» also blocks the variant — the
 * stock is compensated to 0 and the variant is kept, because deleting it would
 * cascade over the kardex (§9.3).
 */
export const VARIANT_REFERENCING_TABLES: readonly VariantReference[] = [
  // ── ON DELETE CASCADE (14) ────────────────────────────────────────────────
  fk('stock_levels', 'cascade', {
    blocks_when: 'd."quantity_on_hand" <> 0 OR d."quantity_reserved" <> 0',
  }),
  fk('inventory_movements', 'cascade'),
  fk('inventory_batches', 'cascade'),
  fk('inventory_serial_numbers', 'cascade', {
    own_items: { entity: 'serial_numbers', column: 'id' },
  }),
  fk('inventory_adjustments', 'cascade'),
  fk('stock_reservations', 'cascade'),
  fk('purchase_order_items', 'cascade', {
    own_items: { entity: 'purchase_orders', column: 'purchase_order_id' },
  }),
  fk('sales_order_items', 'cascade'),
  fk('stock_transfer_items', 'cascade'),
  fk('return_order_items', 'cascade'),
  fk('cart_items', 'cascade'),
  fk('wishlist_items', 'cascade'),
  fk('inventory_cost_layers', 'cascade'),
  {
    table: 'product_price_tier_overrides',
    column: 'variant_id',
    kind: 'fk',
    on_delete: 'cascade',
    ref_column: 'id',
    own_items: { entity: 'price_tier_overrides', column: 'id' },
  },
  // ── ON DELETE RESTRICT (11) ──────────────────────────────────────────────
  fk('inventory_transactions', 'restrict'),
  fk('order_items', 'restrict'),
  fk('invoice_items', 'restrict'),
  fk('quotation_items', 'restrict'),
  fk('layaway_items', 'restrict'),
  fk('dispatch_note_items', 'restrict'),
  fk('inventory_valuation_snapshots', 'restrict'),
  fk('recipes', 'restrict', { own_items: { entity: 'recipes', column: 'id' } }),
  fk('received_document_items', 'restrict'),
  {
    table: 'loyalty_program_store_items',
    column: 'variant_id',
    kind: 'fk',
    on_delete: 'restrict',
    ref_column: 'id',
  },
  {
    table: 'loyalty_program_versions',
    column: 'reward_variant_id',
    kind: 'fk',
    on_delete: 'restrict',
    ref_column: 'id',
  },
  // ── ON DELETE SET NULL (5) ────────────────────────────────────────────────
  fk('bookings', 'set_null'),
  fk('kitchen_ticket_items', 'set_null'),
  fk('booking_series', 'set_null'),
  {
    table: 'product_options',
    column: 'component_variant_id',
    kind: 'fk',
    on_delete: 'set_null',
    ref_column: 'id',
  },
  {
    table: 'loyalty_rewards',
    column: 'variant_id',
    kind: 'fk',
    on_delete: 'set_null',
    ref_column: 'id',
  },
  // ── ON DELETE NO ACTION (1) ───────────────────────────────────────────────
  fk('production_orders', 'no_action'),
  // ── Implicit many-to-many with supplier_products (A = variant, B = supplier product)
  {
    table: '_product_variantsTosupplier_products',
    column: 'A',
    kind: 'implicit',
    on_delete: 'cascade',
    ref_column: 'B',
    ref_table: 'supplier_products',
  },
  // ── Columns without a relation (no FK) ────────────────────────────────────
  {
    table: 'production_order_lines',
    column: 'component_variant_id',
    kind: 'column',
    on_delete: null,
    ref_column: 'id',
  },
  {
    table: 'order_item_options',
    column: 'component_variant_id',
    kind: 'column',
    on_delete: null,
    ref_column: 'id',
  },
];

/** `table.column` key used by the drift spec. */
export const variantReferenceKey = (
  ref: Pick<VariantReference, 'table' | 'column'>,
): string => `${ref.table}.${ref.column}`;
