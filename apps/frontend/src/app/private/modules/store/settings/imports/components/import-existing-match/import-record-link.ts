/** Where a record of Vendix opens; `query`, when its page is a list that opens one. */
export interface ImportRecordLink {
  route: string;
  query?: Readonly<Record<string, number>>;
}

/**
 * Page of a record an import wrote or found, by `entity`: the only map, for
 * the review and for «Datos del sistema anterior». What is not here has no page
 * of its own.
 */
const RECORD_LINKS: Readonly<Record<string, (id: number) => ImportRecordLink>> = {
  products: (id) => ({ route: `/admin/products/edit/${id}` }),
  customers: (id) => ({ route: `/admin/customers/${id}` }),
  suppliers: (id) => ({ route: `/admin/inventory/suppliers/${id}` }),
  purchase_orders: (id) => ({ route: `/admin/orders/purchase-orders/${id}` }),
  // Its id is the one of the adjustment, never the one of the product.
  inventory_adjustments: (id) => ({ route: '/admin/inventory/adjustments', query: { adjustmentId: id } }),
};

/** Link to the record `id` of `entity`. */
export const importRecordLink = (entity: string, id: number): ImportRecordLink | null => RECORD_LINKS[entity]?.(id) ?? null;

/**
 * Link to what a row of `target` repeats. Stock repeats a product the store
 * already had, so `id` is that product.
 */
export const importMatchLink = (target: string, id: number): ImportRecordLink | null =>
  importRecordLink(target === 'inventory_adjustments' || target === 'inventory_batches' ? 'products' : target, id);
