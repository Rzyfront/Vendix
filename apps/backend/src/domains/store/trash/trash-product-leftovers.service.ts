import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { isStoreProductImageKey } from '@common/helpers/s3-path.helper';
import { S3Service } from '@common/services/s3.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { OptionPricingService } from '../product-options/option-pricing.service';
import type { TrashDb } from './trash-engine';

/** What a product leaves outside its own rows; read before they are deleted. */
export interface ProductLeftovers {
  readonly imageKeys: readonly string[];
  readonly cartIds: readonly number[];
}

/**
 * What the database cannot delete with a product: its photo files and the
 * subtotal of the carts it was in. It runs after the commit and never fails:
 * the product is already gone.
 */
@Injectable()
export class TrashProductLeftoversService {
  private readonly logger = new Logger(TrashProductLeftoversService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly s3: S3Service,
    private readonly optionPricing: OptionPricingService,
  ) {}

  async read(db: TrashDb, productId: number): Promise<ProductLeftovers> {
    const images = await db.$queryRaw<{ key: string }[]>(Prisma.sql`
      SELECT DISTINCT image_url AS key FROM product_images WHERE product_id = ${productId}`);
    const carts = await db.$queryRaw<{ id: number }[]>(Prisma.sql`
      SELECT DISTINCT cart_id AS id FROM cart_items WHERE product_id = ${productId}`);
    return { imageKeys: images.map((row) => row.key), cartIds: carts.map((row) => row.id) };
  }

  async clean(storeId: number, { imageKeys, cartIds }: ProductLeftovers): Promise<void> {
    const organizationId = RequestContextService.getOrganizationId();
    for (const key of imageKeys) {
      // Only files of this store's product folder: anything else is not ours to delete.
      if (!isStoreProductImageKey(key, storeId, organizationId)) continue;
      await this.attempt(`file ${key}`, () => this.deleteFile(key, storeId));
    }
    for (const id of cartIds) await this.attempt(`cart ${id}`, () => this.refreshSubtotal(id, storeId));
  }

  /** In doubt the file stays: an orphan is cheaper than a broken photo. */
  private async deleteFile(key: string, storeId: number): Promise<void> {
    const [{ used }] = await this.prisma.$queryRaw<{ used: boolean }[]>(Prisma.sql`
      SELECT EXISTS (SELECT 1 FROM product_images WHERE image_url = ${key})
        OR EXISTS (SELECT 1 FROM categories WHERE store_id = ${storeId} AND image_url = ${key})
        OR EXISTS (SELECT 1 FROM brands WHERE store_id = ${storeId} AND logo_url = ${key})
        OR EXISTS (SELECT 1 FROM payment_links WHERE store_id = ${storeId} AND image_url = ${key})
        OR EXISTS (SELECT 1 FROM marketing_ad_creatives WHERE store_id = ${storeId} AND image_url = ${key})
        OR EXISTS (SELECT 1 FROM marketing_ad_creative_images WHERE image_url = ${key})
        OR EXISTS (SELECT 1 FROM order_items i JOIN orders o ON o.id = i.order_id
                   WHERE o.store_id = ${storeId} AND i.variant_image_url = ${key})
        OR EXISTS (SELECT 1 FROM sales_order_items WHERE variant_image_url = ${key}) AS used`);
    if (used) return;
    const slash = key.lastIndexOf('/') + 1;
    await this.s3.deleteFile(key);
    await this.s3.deleteFile(`${key.slice(0, slash)}thumb_${key.slice(slash)}`);
  }

  /**
   * Same sum as `CartService.updateCartSubtotal`, without its activity dates:
   * the buyer did nothing. It is written only over the value that was read, so
   * a change the buyer makes meanwhile wins.
   */
  private async refreshSubtotal(cartId: number, storeId: number): Promise<void> {
    const [cart] = await this.prisma.$queryRaw<{ subtotal: Prisma.Decimal }[]>(Prisma.sql`
      SELECT subtotal FROM carts WHERE id = ${cartId}`);
    if (!cart) return;
    const lines = await this.prisma.$queryRaw<
      { product_id: number; quantity: number; unit_price: Prisma.Decimal; option_ids: number[] | null }[]
    >(Prisma.sql`SELECT product_id, quantity, unit_price, option_ids FROM cart_items WHERE cart_id = ${cartId}`);
    let subtotal = 0;
    for (const line of lines) {
      subtotal += (Number(line.unit_price) + (await this.addonsOf(line, storeId))) * line.quantity;
    }
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE carts SET subtotal = ${subtotal.toFixed(2)}::numeric
      WHERE id = ${cartId} AND subtotal = ${String(cart.subtotal)}::numeric`);
  }

  private async addonsOf(
    line: { product_id: number; quantity: number; option_ids: number[] | null },
    storeId: number,
  ): Promise<number> {
    if (!line.option_ids?.length) return 0;
    try {
      const { unit_price_delta } = await this.optionPricing.resolve(
        storeId, line.product_id, line.option_ids, line.quantity, { channel: 'ecommerce' },
      );
      return Number(unit_price_delta);
    } catch (error) {
      // Addons the store turned off add nothing, as in the cart itself.
      if (!(error instanceof VendixHttpException)) throw error;
      return 0;
    }
  }

  private async attempt(what: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.logger.warn(`Trash: ${what} was not cleaned up: ${(error as Error)?.message}`);
    }
  }
}
