import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { ProductState } from '../dto';

/**
 * Store-scoped reader: the scoped Prisma service or a transaction opened from
 * it. Store scoping comes from the client, never from these helpers.
 */
export type BarcodeReader = Prisma.TransactionClient | StorePrismaService;

export interface BarcodeUniqueOptions {
  excludeProductId?: number;
  excludeVariantId?: number;
}

/**
 * Enforce store-level uniqueness of a barcode across products, product
 * variants and sale presentations (one namespace: the POS scanner resolves
 * all three). Source of truth in application logic because variants carry no
 * DB unique constraint; for products it also yields a clean conflict error
 * instead of a raw DB constraint violation.
 *
 * `excludeProductId` / `excludeVariantId` let create/update skip the row
 * being mutated.
 */
export async function assertBarcodeUnique(
  prisma: BarcodeReader,
  barcode: string | null | undefined,
  options: BarcodeUniqueOptions = {},
): Promise<void> {
  const normalized = barcode?.trim();
  if (!normalized) return; // empty/undefined barcodes are not constrained

  // Un producto archivado ya no ocupa su código de barras: solo bloquean
  // los no archivados (el índice único parcial lo respalda en la base).
  const productConflict = await prisma.products.findFirst({
    where: {
      barcode: { equals: normalized },
      state: { not: ProductState.ARCHIVED },
      ...(options.excludeProductId && { NOT: { id: options.excludeProductId } }),
    },
    select: { id: true, name: true },
  });
  if (productConflict) {
    throw new VendixHttpException(
      ErrorCodes.PROD_BARCODE_DUP_001,
      `El código de barras ya está en uso por el producto "${productConflict.name}"`,
      {
        barcode: normalized,
        conflict_type: 'product',
        product_id: productConflict.id,
        product_name: productConflict.name,
      },
    );
  }

  const variantConflict = await prisma.product_variants.findFirst({
    where: {
      barcode: { equals: normalized },
      products: { state: { not: ProductState.ARCHIVED } },
      ...(options.excludeVariantId && { NOT: { id: options.excludeVariantId } }),
    },
    select: {
      id: true,
      products: { select: { id: true, name: true } },
    },
  });
  if (variantConflict) {
    throw new VendixHttpException(
      ErrorCodes.PROD_BARCODE_DUP_001,
      `El código de barras ya está en uso por una variante del producto "${variantConflict.products.name}"`,
      {
        barcode: normalized,
        conflict_type: 'variant',
        product_id: variantConflict.products.id,
        product_name: variantConflict.products.name,
      },
    );
  }

  // Tercera tabla del mismo espacio de nombres (QUI-648): la presentación
  // "Caja x12" pistolea su propio código y no puede chocar con el del
  // producto ni con el de una variante. El índice único parcial lo respalda
  // en la base.
  const presentationConflict =
    await prisma.product_price_tier_assignments.findFirst({
      where: {
        barcode: { equals: normalized },
        ...(options.excludeProductId && {
          NOT: { product_id: options.excludeProductId },
        }),
      },
      select: {
        product_id: true,
        price_tier_id: true,
        product: { select: { id: true, name: true, state: true } },
      },
    });
  if (presentationConflict) {
    // Decisión del dueño: el bloqueo se mantiene aunque el producto dueño
    // esté archivado (el índice único de la presentación no puede filtrar
    // por el estado del producto), pero el mensaje debe nombrarlo.
    const owner = presentationConflict.product;
    const productArchived = owner?.state === ProductState.ARCHIVED;
    throw new VendixHttpException(
      ErrorCodes.PROD_BARCODE_DUP_001,
      productArchived
        ? `El código de barras lo usa una presentación del producto archivado "${owner.name}"`
        : 'El código de barras ya está en uso por una presentación de venta en esta tienda',
      {
        barcode: normalized,
        conflict_type: 'presentation',
        product_id: owner?.id ?? presentationConflict.product_id,
        product_name: owner?.name ?? null,
        product_archived: productArchived,
      },
    );
  }
}

export type DuplicateBarcodeEntryType = 'product' | 'variant' | 'presentation';

export interface DuplicateBarcodeEntry {
  type: DuplicateBarcodeEntryType;
  product_id: number;
  product_name: string;
  product_sku: string | null;
  variant_id?: number;
  variant_sku?: string | null;
  price_tier_id?: number;
}

export interface DuplicateBarcodeGroup {
  barcode: string;
  count: number;
  entries: DuplicateBarcodeEntry[];
}

export interface DuplicateBarcodesReport {
  total_duplicated_codes: number;
  duplicates: DuplicateBarcodeGroup[];
}

/**
 * Read-only audit (QUI-1118): barcodes the store uses on more than one
 * product, variant or sale presentation of a non-archived product. Those are
 * the codes the POS scanner cannot resolve unambiguously; cleanup is left to
 * the store.
 */
export async function findDuplicateBarcodes(
  prisma: BarcodeReader,
): Promise<DuplicateBarcodesReport> {
  const [products, variants, presentations] = await Promise.all([
    prisma.products.findMany({
      where: {
        state: { not: ProductState.ARCHIVED },
        barcode: { not: null, notIn: [''] },
      },
      select: { id: true, name: true, sku: true, barcode: true },
    }),
    prisma.product_variants.findMany({
      where: {
        products: { state: { not: ProductState.ARCHIVED } },
        barcode: { not: null, notIn: [''] },
      },
      select: {
        id: true,
        sku: true,
        barcode: true,
        products: { select: { id: true, name: true, sku: true } },
      },
    }),
    prisma.product_price_tier_assignments.findMany({
      where: {
        product: { state: { not: ProductState.ARCHIVED } },
        barcode: { not: null, notIn: [''] },
      },
      select: {
        price_tier_id: true,
        barcode: true,
        product: { select: { id: true, name: true, sku: true } },
      },
    }),
  ]);

  const groups = new Map<string, DuplicateBarcodeEntry[]>();
  const push = (code: string | null, entry: DuplicateBarcodeEntry) => {
    const key = code?.trim();
    if (!key) return;
    const list = groups.get(key) ?? [];
    list.push(entry);
    groups.set(key, list);
  };

  for (const p of products) {
    push(p.barcode, {
      type: 'product',
      product_id: p.id,
      product_name: p.name,
      product_sku: p.sku ?? null,
    });
  }
  for (const v of variants) {
    push(v.barcode, {
      type: 'variant',
      product_id: v.products.id,
      product_name: v.products.name,
      product_sku: v.products.sku ?? null,
      variant_id: v.id,
      variant_sku: v.sku ?? null,
    });
  }
  for (const a of presentations) {
    if (!a.product) continue;
    push(a.barcode, {
      type: 'presentation',
      product_id: a.product.id,
      product_name: a.product.name,
      product_sku: a.product.sku ?? null,
      price_tier_id: a.price_tier_id,
    });
  }

  const duplicates: DuplicateBarcodeGroup[] = [];
  for (const [barcode, entries] of groups) {
    if (entries.length > 1) {
      duplicates.push({ barcode, count: entries.length, entries });
    }
  }
  duplicates.sort((a, b) => a.barcode.localeCompare(b.barcode));

  return { total_duplicated_codes: duplicates.length, duplicates };
}
