import { returnedParts } from './returned-parts.util';

/** De qué salida son las unidades que vuelven cuando la línea tuvo una reposición. */
describe('returnedParts', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 11, n));
  const line = {
    id: 5,
    order_id: 9,
    quantity: 2,
    product_id: 3,
    product_variant_id: null,
    addons_consumed_at: null,
  };
  /** Una volvió el día 1 y se repuso el día 2. */
  const replaced = {
    id: 70, order_item_id: 5, decision: 'replace', quantity: 1, inventory_action: 'restock',
    replacement_status: 'delivered', replacement_at: day(2), created_at: day(1),
  };
  const cancelled = (payload: Record<string, unknown>) => ({
    created_at: day(3),
    payload: { partial: true, delivered: true, destination: 'restock', quantity_cancelled: 1, ...payload },
  });
  const tx = (events: unknown[], decisions: unknown[] = [replaced]) =>
    ({
      inventory_transactions: { findMany: async () => [] },
      order_return_decisions: { findMany: async () => decisions },
      orders: { findFirst: async () => ({ order_number: 'V-1' }) },
      refund_items: { findMany: async () => [] },
      dispatch_notes: { findMany: async () => [] },
      order_events: { findMany: async () => events },
    }) as any;
  const origin = async (db: unknown) =>
    (await returnedParts(db as any, line, 1)).map((part) => [part.is_sale, part.units]);

  it('vuelve primero la repuesta', async () => {
    expect(await origin(tx([]))).toEqual([[false, 1]]);
  });

  it('si la repuesta ya volvió con una cancelación parcial, la siguiente es de la venta', async () => {
    expect(await origin(tx([cancelled({})]))).toEqual([[true, 1]]);
  });

  it('si su «Listo» se había deshecho, también cuenta lo que volvió', async () => {
    const undone = { delivered: undefined, destination: undefined, restocked_after_undo: true };
    expect(await origin(tx([cancelled(undone)]))).toEqual([[true, 1]]);
  });

  it('una cancelación que no volvió al inventario no cuenta', async () => {
    expect(await origin(tx([cancelled({ destination: 'waste' })]))).toEqual([[false, 1]]);
    expect(await origin(tx([cancelled({ delivered: undefined })]))).toEqual([[false, 1]]);
  });

  it('sin reposiciones, siempre es de la venta', async () => {
    expect(await origin(tx([cancelled({})], []))).toEqual([[true, 1]]);
  });
});
