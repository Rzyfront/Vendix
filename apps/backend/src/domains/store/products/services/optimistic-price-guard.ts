import { Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';

/** Values the caller based its write on (field → value read before). */
export type OptimisticExpectedValues = Record<
  string,
  Prisma.Decimal | number | string | boolean | null
>;

/** Minimal transaction client the guard needs. */
interface GuardTx {
  products: {
    updateMany(args: {
      where: Prisma.productsWhereInput;
      data: Prisma.productsUpdateManyMutationInput;
    }): PromiseLike<{ count: number }>;
  };
}

const conflict = () =>
  new VendixHttpException(
    ErrorCodes.SYS_CONFLICT_001,
    'El precio de este producto cambió mientras se aplicaba el ajuste. Vuelve a previsualizar.',
  );

/**
 * Optimistic guard (bulk relative price adjustments, QUI-754):
 * `UPDATE products SET updated_at = now() WHERE id AND store_id AND
 * <expected values>` takes the row lock and compares in one step. 0 rows ⇒
 * someone changed a value since it was read: throws 409 and nothing is
 * written. `null` compares as `IS NULL`.
 */
export async function assertOptimisticPriceGuard(
  tx: GuardTx,
  id: number,
  storeId: number,
  expected: OptimisticExpectedValues,
): Promise<void> {
  const guard = await tx.products.updateMany({
    // The `tx` is the base client (no store scope): the store goes explicit.
    where: {
      ...expected,
      id,
      store_id: storeId,
    } as Prisma.productsWhereInput,
    data: { updated_at: new Date() },
  });
  if (guard.count === 0) {
    throw conflict();
  }
}

/** Same guard for a variant row; the caller already resolved it in its store. */
export async function assertOptimisticVariantPriceGuard(
  tx: {
    product_variants: {
      updateMany(args: {
        where: Prisma.product_variantsWhereInput;
        data: Prisma.product_variantsUpdateManyMutationInput;
      }): PromiseLike<{ count: number }>;
    };
  },
  variantId: number,
  expected: OptimisticExpectedValues,
): Promise<void> {
  const guard = await tx.product_variants.updateMany({
    where: { ...expected, id: variantId } as Prisma.product_variantsWhereInput,
    data: { updated_at: new Date() },
  });
  if (guard.count === 0) throw conflict();
}
