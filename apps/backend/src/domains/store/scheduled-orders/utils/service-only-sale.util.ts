/**
 * A service reservation is not a scheduled order (Rafael's rule): a scheduled
 * order schedules the delivery of purchased goods, a reservation books a
 * service. A sale whose lines are all services has nothing to deliver, so it
 * never goes through scheduled orders (no slot, no `scheduled_orders` setting)
 * even when a client sends a stale `schedule`.
 *
 * Only reads `product_type` through the caller's (tenant-scoped) client; it
 * never reads reservation settings.
 */
export interface ServiceOnlySaleProductsClient {
  products: {
    findMany(args: {
      where: { id: { in: number[] } };
      select: { id: true; product_type: true };
    }): Promise<Array<{ id: number; product_type: string | null }>>;
  };
}

export async function isServiceOnlySale(
  client: ServiceOnlySaleProductsClient,
  lines: ReadonlyArray<{ product_id?: number | null }> | null | undefined,
): Promise<boolean> {
  if (!lines?.length) return false;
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
