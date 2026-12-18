import { Prisma } from '@prisma/client';
import {
  resolveLineUnits,
  roundMoney2,
  TypedTaxRate,
} from '../../taxes/utils/final-price.util';
import { resolveLineTotals } from '../../taxes/utils/tax-inclusive-math.util';
import { TaxFiscalType } from '../../taxes/dto';
import { resolvePriceUnitScale } from '../../products/services/price-unit.util';
import { applyServicePriceFactor } from '@common/utils/service-rules.util';

/**
 * Extraído de `TableSessionsService.addItems` (QUI-650) para que la cuenta
 * abierta y el editor de líneas de orden (`OrderItemChangesService`) calculen
 * precio y tax de catálogo con UNA sola definición.
 *
 * Fila de impuesto COMPLETA de una línea: lo que se persiste tal cual en
 * `order_item_taxes`. `tax_type` e `is_inclusive` son obligatorios a
 * propósito (ver historia QUI-INC: un resolver que no los traiga no compila).
 */
export type FullTaxRow = TypedTaxRate & {
  tax_rate_id: number;
  name: string;
  tax_type: TaxFiscalType;
};

/** Cliente mínimo (prisma scoped o tx) para leer asignaciones de impuesto. */
export interface TaxAssignmentsReader {
  product_tax_assignments: { findMany: (args: any) => Promise<any[]> };
}

/**
 * UN batch (no N+1) de `product_tax_assignments`; conserva
 * `tax_rate_id`/`name`/`tax_type` para crear filas `order_item_taxes`.
 * Precedencia de `is_inclusive`: asignación → tasa → false.
 */
export async function resolveFullTaxRowsByProductId(
  client: TaxAssignmentsReader,
  productIds: number[],
): Promise<Map<number, FullTaxRow[]>> {
  const out = new Map<number, FullTaxRow[]>();
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return out;
  const assignments = await client.product_tax_assignments.findMany({
    where: { product_id: { in: ids } },
    include: {
      tax_categories: { include: { tax_rates: true } },
    },
  });
  for (const assignment of assignments as Array<{
    product_id: number;
    is_inclusive?: boolean | null;
    tax_categories?: {
      tax_type?: string | null;
      tax_rates?: Array<{
        id: number;
        name: string;
        rate: Prisma.Decimal | number;
        is_inclusive?: boolean | null;
      } | null> | null;
    } | null;
  }>) {
    const rates = assignment.tax_categories?.tax_rates ?? [];
    if (rates.length === 0) continue;
    // `tax_categories` es la dueña única de `tax_type`: acá «sin tipar»
    // significa IVA (igual que `TaxesService.calculateProductTaxes`).
    const taxType =
      (assignment.tax_categories?.tax_type as TaxFiscalType | null) ??
      TaxFiscalType.IVA;
    const assignmentInclusive = assignment.is_inclusive ?? undefined;
    const list = out.get(assignment.product_id) ?? [];
    for (const rate of rates) {
      if (rate == null) continue;
      list.push({
        tax_rate_id: rate.id,
        name: rate.name,
        rate: Number(rate.rate),
        tax_type: taxType,
        is_inclusive: assignmentInclusive ?? rate.is_inclusive ?? false,
      });
    }
    out.set(assignment.product_id, list);
  }
  return out;
}

export interface CatalogPriceVariant {
  price_override?: Prisma.Decimal | number | null;
  is_on_sale?: boolean | null;
  sale_price?: Prisma.Decimal | number | null;
  /** QUI-1090: override de servicio por variante (no nulo gana). */
  service_pricing_type?: string | null;
  service_duration_minutes?: number | null;
}

export interface CatalogPriceProduct {
  base_price?: Prisma.Decimal | number | null;
  is_on_sale?: boolean | null;
  sale_price?: Prisma.Decimal | number | null;
  /** QUI-1090: sin estos campos el factor es 1 (producto normal). */
  product_type?: string | null;
  service_pricing_type?: string | null;
  service_duration_minutes?: number | null;
}

/**
 * Escalera de precio de catálogo (misma que el cobro POS):
 * oferta de variante → override de variante → oferta del producto → base.
 *
 * QUI-1090 (r3 P1-A): un servicio `per_hour` guarda la tarifa POR HORA; el
 * precio de la línea es tarifa × horas, igual que el POS
 * (`resolveVariantEffectivePrice`) y el resolver. Productos normales: factor 1.
 */
export function resolveCatalogUnitPrice(
  product: CatalogPriceProduct,
  variant?: CatalogPriceVariant | null,
): number {
  return applyServicePriceFactor(
    resolveCatalogLadderPrice(product, variant),
    product,
    variant ?? null,
  );
}

function resolveCatalogLadderPrice(
  product: CatalogPriceProduct,
  variant?: CatalogPriceVariant | null,
): number {
  const salePrice =
    variant?.is_on_sale === true ? Number(variant.sale_price ?? 0) : 0;
  const overridePrice = Number(
    (variant?.price_override as number | null | undefined) ?? NaN,
  );
  const productSalePrice =
    product.is_on_sale === true ? Number(product.sale_price ?? 0) : 0;
  return salePrice > 0
    ? salePrice
    : Number.isFinite(overridePrice) && overridePrice > 0
      ? (overridePrice as number)
      : productSalePrice > 0
        ? productSalePrice
        : Number(product.base_price ?? 0);
}

export interface CatalogLineResolution {
  catalogUnitPrice: number;
  priceUnitQuantity: number;
  lineUnits: number;
  unitBase: number;
  totalPrice: number;
  /** POR UNIDAD de precio (nunca por línea). */
  taxAmountItem: number;
  taxRate: number;
  finalUnitPrice: number;
  /** Filas de `order_item_taxes` ya multiplicadas por `lineUnits`. */
  taxRows: Array<{
    row: FullTaxRow;
    tax_amount: number;
    index: number;
  }>;
}

/** Despeje de una línea de catálogo: base, impuesto, bruto y filas de tax. */
export function resolveCatalogLine(input: {
  catalogUnitPrice: number;
  quantity: number;
  priceUnitQuantityRaw: unknown;
  rows: FullTaxRow[];
  /**
   * QUI-1277 — adiciones: suma FINAL (con impuesto) por unidad de precio. El
   * nuevo precio final contiene todas las tasas, así que se despeja como bruto
   * (mismo criterio que el cobro POS, `invertDeclaredGross`). Con 0 nada cambia.
   */
  finalUnitDelta?: number;
}): CatalogLineResolution {
  const priceUnitQuantity = resolvePriceUnitScale(input.priceUnitQuantityRaw);
  const lineUnits = resolveLineUnits({
    quantity: input.quantity,
    price_unit_quantity: priceUnitQuantity,
  });
  const catalog = resolveLineTotals(input.catalogUnitPrice, input.rows);
  const delta = input.finalUnitDelta ?? 0;
  const resolved =
    delta === 0
      ? catalog
      : resolveLineTotals(
          roundMoney2(roundMoney2(catalog.total) + delta),
          input.rows.map((row) => ({ ...row, is_inclusive: true })),
        );
  const unitBase = resolved.base;
  return {
    catalogUnitPrice: input.catalogUnitPrice,
    priceUnitQuantity,
    lineUnits,
    unitBase,
    totalPrice: roundMoney2(unitBase * lineUnits),
    taxAmountItem: roundMoney2(resolved.total_tax_amount),
    taxRate: Math.round((resolved.total_rate + Number.EPSILON) * 100000) / 100000,
    finalUnitPrice: roundMoney2(resolved.total),
    taxRows: input.rows.map((row, index) => ({
      row,
      index,
      tax_amount: roundMoney2(resolved.taxes[index].amount * lineUnits),
    })),
  };
}
