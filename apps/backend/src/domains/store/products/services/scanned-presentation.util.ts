/**
 * Presentación (caja, six-pack) que resolvió un código de barras.
 *
 * Leer el código propio de una caja no es elegir una lista de precios: quien
 * puede ver el producto recibe el precio de ESA caja, y de ninguna otra lista,
 * sin `store:price-tiers:read`.
 */
import {
  PriceResolverService,
  servicePricingFieldsOf,
  type ServicePricingFields,
} from './price-resolver.service';
import type { TierSnapshot } from './tier-snapshot.util';

export interface ScannedPresentation {
  barcode: string;
  tier: {
    id: number;
    name: string;
    kind: string;
    discount_percentage: number;
    adjustment_type: string;
    adjustment_value: number | null;
    amount_scope: string;
    is_active: boolean;
    is_package_unit: boolean;
    units_per_package: number | null;
  };
  overrides: Array<{
    price_tier_id: number;
    variant_id: number | null;
    override_price: number | null;
    override_units_per_package: number | null;
  }>;
}

type PresentationClient = {
  price_tiers: { findMany: (args: any) => Promise<any[]> };
  product_price_tier_overrides: { findMany: (args: any) => Promise<any[]> };
};

type ScannedProduct = {
  id: number;
  product_price_tier_assignments?: Array<{
    price_tier_id: number;
    barcode?: string | null;
  }> | null;
};

/** `product_id` → presentación leída. Sin entrada: ninguna, o está inactiva. */
export async function resolveScannedPresentations(
  client: PresentationClient,
  products: ScannedProduct[],
  barcode: string,
): Promise<Map<number, ScannedPresentation>> {
  const result = new Map<number, ScannedPresentation>();
  const matches = products.flatMap((product) => {
    const assignment = product.product_price_tier_assignments?.find(
      (row) => row.barcode === barcode,
    );
    return assignment
      ? [{ productId: product.id, tierId: assignment.price_tier_id }]
      : [];
  });
  if (matches.length === 0) return result;

  const tierIds = [...new Set(matches.map(({ tierId }) => tierId))];
  const [tiers, overrides] = await Promise.all([
    client.price_tiers.findMany({
      where: { id: { in: tierIds }, is_active: true },
      select: {
        id: true,
        name: true,
        kind: true,
        discount_percentage: true,
        adjustment_type: true,
        adjustment_value: true,
        amount_scope: true,
        is_active: true,
        is_package_unit: true,
        units_per_package: true,
      },
    }),
    client.product_price_tier_overrides.findMany({
      where: {
        product_id: { in: matches.map(({ productId }) => productId) },
        price_tier_id: { in: tierIds },
      },
      select: {
        product_id: true,
        price_tier_id: true,
        variant_id: true,
        override_price: true,
        override_units_per_package: true,
      },
    }),
  ]);

  for (const { productId, tierId } of matches) {
    const tier = tiers.find((row) => row.id === tierId);
    if (!tier) continue;
    result.set(productId, {
      barcode,
      tier: {
        ...tier,
        discount_percentage: Number(tier.discount_percentage ?? 0),
        adjustment_value:
          tier.adjustment_value == null ? null : Number(tier.adjustment_value),
      },
      overrides: overrides
        .filter(
          (row) => row.product_id === productId && row.price_tier_id === tierId,
        )
        .map((row) => ({
          price_tier_id: tierId,
          variant_id: row.variant_id ?? null,
          override_price:
            row.override_price == null ? null : Number(row.override_price),
          override_units_per_package: row.override_units_per_package ?? null,
        })),
    });
  }
  return result;
}

const priceResolver = new PriceResolverService();

/** Precio de catálogo de la presentación, igual que lo resuelve el cobro POS. */
export function resolvePresentationPrice(
  product: { base_price: unknown } & Partial<Record<keyof ServicePricingFields, unknown>>,
  variant:
    | ({ id: number; price_override: unknown } & {
        service_pricing_type?: string | null;
        service_duration_minutes?: number | null;
      })
    | null
    | undefined,
  tier: TierSnapshot,
): number {
  return priceResolver.resolveWithTier({
    product: {
      base_price: Number(product.base_price ?? 0),
      is_on_sale: false,
      sale_price: null,
      track_inventory: true,
      has_multiple_price_tiers: true,
      ...servicePricingFieldsOf(product),
    },
    variant: variant
      ? {
          id: variant.id,
          price_override:
            variant.price_override == null ? null : Number(variant.price_override),
          is_on_sale: false,
          sale_price: null,
          track_inventory_override: null,
          service_pricing_type: variant.service_pricing_type ?? null,
          service_duration_minutes: variant.service_duration_minutes ?? null,
        }
      : undefined,
    priceTier: {
      id: tier.tier_id,
      name: tier.tier_name,
      discount_percentage: tier.discount_percentage,
      adjustment_type: tier.adjustment_type as never,
      adjustment_value: tier.adjustment_value,
      amount_scope: tier.amount_scope as never,
      is_package_unit: tier.is_package_unit,
      units_per_package: tier.units_per_package,
    },
    tierOverrides: [
      {
        variant_id: variant?.id ?? null,
        override_price: tier.override_price,
        override_units_per_package: tier.override_units_per_package,
      },
    ],
    taxRate: 0,
  }).unitPrice;
}
