/**
 * A service reservation is not a scheduled order (Rafael's rule): a scheduled
 * order schedules the delivery of purchased goods, a reservation books a
 * service. A sale that books at least one service and whose lines are all
 * services has nothing to deliver, so it never goes through scheduled orders
 * (no slot, no `scheduled_orders` setting) even when a client sends a stale
 * `schedule`. A sale with no reservation at all (e.g. a service sold without a
 * booking), or any sale with a product to deliver, keeps today's
 * scheduled-order flow. Services without a booking that travel in the same
 * sale as a reservation follow the reservation (nothing is delivered).
 *
 * Only reads `product_type` through the caller's (tenant-scoped) client; it
 * never reads reservation settings. Mirrors the POS `isServiceReservationSale`
 * (cart.model.ts).
 */
export interface ServiceReservationSaleProductsClient {
  products: {
    findMany(args: {
      where: { id: { in: number[] } };
      select: { id: true; product_type: true };
    }): Promise<Array<{ id: number; product_type: string | null }>>;
  };
}

export async function isServiceReservationSale(
  client: ServiceReservationSaleProductsClient,
  lines: ReadonlyArray<{ product_id?: number | null }> | null | undefined,
  carriesReservation: boolean,
): Promise<boolean> {
  if (!carriesReservation || !lines?.length) return false;
  const ids = new Set<number>();
  for (const line of lines) {
    const id = Number(line?.product_id);
    // A line without a product (custom line) is not a service: keep the sale as is.
    if (!Number.isInteger(id) || id <= 0) return false;
    ids.add(id);
  }
  const products = await client.products.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, product_type: true },
  });
  // Every product must be found in this store and be a service.
  return (
    products.length === ids.size &&
    products.every((product) => product.product_type === 'service')
  );
}
