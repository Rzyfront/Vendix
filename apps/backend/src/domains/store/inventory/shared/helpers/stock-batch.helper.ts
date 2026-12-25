import { Prisma } from '@prisma/client';
import { syncDenormalizedProductStock } from './sync-product-stock.helper';

/**
 * QUI-1396 — tanda de movimientos de inventario de UNA operación, dentro de UNA
 * transacción (cobrar, entregar).
 *
 * Mover una línea repetía por cada producto las mismas lecturas de referencia
 * (producto, bodega, ajustes, método de costeo, entidad contable), recalculaba
 * tres veces el espejo `stock_quantity` y volvía a bloquear filas que la misma
 * transacción ya tenía tomadas. Mientras la tanda está abierta:
 *
 *   - cada dato de referencia se lee UNA vez y con el mismo cliente filtrado por
 *     tienda; la tanda muere con la operación, no hay memoria entre peticiones;
 *   - los SALDOS nunca se guardan: `stock_levels`, reservas y capas de costo se
 *     leen de la base en cada paso;
 *   - el espejo del producto y las filas de historial (movimientos y
 *     valoraciones) se escriben juntos al cerrar, ANTES de confirmar: si algo
 *     falla, se deshace todo como siempre.
 *
 * Sin tanda abierta nada cambia: los demás flujos siguen consulta por consulta.
 */

export interface StockBatchProduct {
  id: number;
  store_id: number | null;
  name: string;
  track_inventory: boolean;
  cost_price: Prisma.Decimal | null;
  min_stock_level: number | null;
  reorder_point: number | null;
  requires_serial_numbers: boolean;
  stores: { organization_id: number } | null;
}

export interface StockBatchVariant {
  id: number;
  track_inventory_override: boolean | null;
  cost_price: Prisma.Decimal | null;
}

export interface StockBatchLocation {
  id: number;
  organization_id: number;
  store_id: number | null;
}

const batches = new WeakMap<object, StockBatch>();

/** Tanda abierta sobre este cliente transaccional, si la hay. */
export function stockBatchOf(client: unknown): StockBatch | undefined {
  return client !== null && typeof client === 'object'
    ? batches.get(client)
    : undefined;
}

/**
 * Corre `work` con una tanda abierta sobre `tx`. Anidada, reutiliza la de
 * afuera, que es la que cierra. Un error no escribe nada pendiente: el llamador
 * debe dejar que la transacción se deshaga.
 */
export async function runStockBatch<T>(
  tx: any,
  work: () => Promise<T>,
): Promise<T> {
  if (batches.has(tx)) return work();
  const batch = new StockBatch(tx);
  batches.set(tx, batch);
  try {
    const result = await work();
    await batch.flush();
    return result;
  } finally {
    batches.delete(tx);
  }
}

export class StockBatch {
  private readonly reads = new Map<string, Promise<any>>();
  private readonly held = new Set<string>();
  private readonly hintedProducts = new Set<number>();
  private readonly hintedVariants = new Set<number>();
  private readonly pendingSync = new Map<number, Set<number | null>>();
  private readonly movements: any[] = [];
  private readonly snapshots: any[] = [];

  constructor(private readonly tx: any) {}

  /** Lectura de referencia: la primera va a la base, las demás la comparten. */
  once<T>(key: string, load: () => Promise<T>): Promise<T> {
    let pending = this.reads.get(key);
    if (!pending) {
      pending = load();
      this.reads.set(key, pending);
      // Un fallo no se recuerda.
      pending.catch(() => this.reads.delete(key));
    }
    return pending;
  }

  /** Productos y variantes que la operación va a tocar: se leen juntos. */
  hint(
    lines: Array<{
      product_id?: number | null;
      product_variant_id?: number | null;
    }>,
  ): void {
    for (const line of lines) {
      if (line.product_id) this.hintedProducts.add(line.product_id);
      if (line.product_variant_id) {
        this.hintedVariants.add(line.product_variant_id);
      }
    }
  }

  product(id: number): Promise<StockBatchProduct | null> {
    return this.row(`product:`, id, this.hintedProducts, (ids) =>
      this.tx.products.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          store_id: true,
          name: true,
          track_inventory: true,
          cost_price: true,
          min_stock_level: true,
          reorder_point: true,
          requires_serial_numbers: true,
          stores: { select: { organization_id: true } },
        },
      }),
    );
  }

  variant(id: number): Promise<StockBatchVariant | null> {
    return this.row(`variant:`, id, this.hintedVariants, (ids) =>
      this.tx.product_variants.findMany({
        where: { id: { in: ids } },
        select: { id: true, track_inventory_override: true, cost_price: true },
      }),
    );
  }

  location(id: number): Promise<StockBatchLocation | null> {
    return this.once(`location:${id}`, () =>
      this.tx.inventory_locations.findUnique({
        where: { id },
        select: { id: true, organization_id: true, store_id: true },
      }),
    );
  }

  /** El costo del producto cambió dentro de la operación: se vuelve a leer. */
  forget(productId: number, variantId?: number | null): void {
    this.reads.delete(`product:${productId}`);
    if (variantId) this.reads.delete(`variant:${variantId}`);
  }

  private async row<T extends { id: number }>(
    prefix: string,
    id: number,
    hinted: Set<number>,
    load: (ids: number[]) => Promise<T[]>,
  ): Promise<T | null> {
    const known = this.reads.get(prefix + id);
    if (known) return known;
    const ids = [...new Set([id, ...hinted])].filter(
      (candidate) => !this.reads.has(prefix + candidate),
    );
    const rows = load(ids).then(
      (found) => new Map(found.map((entry) => [entry.id, entry])),
    );
    for (const candidate of ids) {
      this.once(prefix + candidate, async () => (await rows).get(candidate) ?? null);
    }
    return this.reads.get(prefix + id)!;
  }

  /**
   * Candados que esta transacción ya tomó. Se conservan hasta confirmar o
   * deshacer, así que volver a pedirlos solo cuesta un viaje a la base.
   */
  holds(key: string): boolean {
    return this.held.has(key);
  }

  hold(key: string): void {
    this.held.add(key);
  }

  /** Anota que el espejo de este producto (o variante) debe recalcularse. */
  markSync(productId: number, variantId?: number | null): void {
    const variants = this.pendingSync.get(productId) ?? new Set<number | null>();
    variants.add(variantId || null);
    this.pendingSync.set(productId, variants);
  }

  addMovement(data: any): void {
    this.movements.push(data);
  }

  addSnapshot(data: any): void {
    this.snapshots.push(data);
  }

  async flush(): Promise<void> {
    if (this.movements.length > 0) {
      await this.tx.inventory_movements.createMany({
        data: this.movements.splice(0),
      });
    }
    if (this.snapshots.length > 0) {
      await this.tx.inventory_valuation_snapshots.createMany({
        data: this.snapshots.splice(0),
      });
    }
    await this.flushSync();
  }

  /**
   * Misma fórmula que {@link syncDenormalizedProductStock}, para todos los
   * productos a la vez. Primero toma las filas de `products` (en orden de id) y
   * SOLO después suma: así, dos ventas del mismo producto en bodegas distintas
   * no se pisan el total, porque la segunda suma cuando la primera ya confirmó.
   */
  private async flushSync(): Promise<void> {
    if (this.pendingSync.size === 0) return;
    const pending = new Map(this.pendingSync);
    this.pendingSync.clear();
    const ids = [...pending.keys()].sort((a, b) => a - b);

    if (ids.length === 1) {
      const [productId] = ids;
      const variants = pending.get(productId)!;
      if (variants.size === 1) {
        await this.lockProducts(ids);
        await syncDenormalizedProductStock(this.tx, productId, [...variants][0]);
        return;
      }
    }

    await this.lockProducts(ids);
    // Lectura filtrada por tienda: lo que no sea de esta tienda no se escribe.
    const products: Array<{
      id: number;
      product_variants: Array<{ id: number; stock_quantity: number | null }>;
    }> = await this.tx.products.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        product_variants: { select: { id: true, stock_quantity: true } },
      },
    });
    const byId = new Map(products.map((product) => [product.id, product]));
    for (const id of ids) {
      if (byId.has(id)) continue;
      // Producto fuera del alcance: falla igual que siempre.
      await syncDenormalizedProductStock(this.tx, id, [...pending.get(id)!][0]);
    }

    const rows: Array<{
      product_id: number;
      product_variant_id: number | null;
      total: bigint | number | null;
    }> = await this.tx.$queryRaw`
      SELECT product_id, product_variant_id,
             COALESCE(SUM(quantity_available), 0)::bigint AS total
      FROM stock_levels
      WHERE product_id IN (${Prisma.join(ids)})
      GROUP BY product_id, product_variant_id
    `;
    const totals = new Map<number, Map<number | null, number>>();
    for (const row of rows) {
      const own = totals.get(row.product_id) ?? new Map<number | null, number>();
      own.set(row.product_variant_id, Number(row.total ?? 0));
      totals.set(row.product_id, own);
    }

    const now = new Date();
    const productRows: Prisma.Sql[] = [];
    for (const product of products) {
      const own = totals.get(product.id) ?? new Map<number | null, number>();
      const requested = pending.get(product.id)!;
      for (const variant of product.product_variants) {
        if (!requested.has(null) && !requested.has(variant.id)) continue;
        const real = own.get(variant.id) ?? 0;
        if (variant.stock_quantity === real) continue;
        await this.tx.product_variants.update({
          where: { id: variant.id },
          data: { stock_quantity: real, updated_at: now },
        });
      }
      let total = 0;
      for (const [variantId, value] of own) {
        // Con variantes, la fila base es stock fantasma y no suma.
        if (variantId === null && product.product_variants.length > 0) continue;
        total += value;
      }
      productRows.push(Prisma.sql`(${product.id}::int, ${total}::int)`);
    }
    if (productRows.length === 0) return;
    await this.tx.$executeRaw`
      UPDATE products AS p
      SET stock_quantity = v.total, updated_at = ${now}::timestamp
      FROM (VALUES ${Prisma.join(productRows)}) AS v(id, total)
      WHERE p.id = v.id
    `;
  }

  private async lockProducts(ids: number[]): Promise<void> {
    await this.tx.$queryRaw`
      SELECT id FROM products WHERE id IN (${Prisma.join(ids)})
      ORDER BY id FOR NO KEY UPDATE
    `;
  }
}
