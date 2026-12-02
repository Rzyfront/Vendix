import { Injectable } from '@angular/core';
import {
  ProductLike,
  VariantLike,
  PriceResolution,
  PriceTierLike,
  ProductPriceTierOverrideLike,
} from './types';
import { resolveServicePriceFactor } from '../../utils/service-rules.util';
import { resolvePackSize } from './packaging.util';
import { applyTierAdjustment, describeTierAdjustment } from './tier-adjustment.util';

/**
 * PriceResolverService
 *
 * Replica las reglas de resolución de precios del backend:
 *
 * `resolve(...)` — Cascada legacy:
 *   1. variant.is_on_sale && variant.sale_price > 0 → net = variant.sale_price
 *   2. variant.price_override != null && > 0 → net = variant.price_override
 *   3. product.is_on_sale && sale_price < base_price → net = sale_price
 *   4. fallback → net = base_price
 *
 * `resolveWithTier(...)` — Multi-tarifa (Phase 5):
 *   a. Si la tarifa no aplica (producto sin `has_multiple_price_tiers` o sin
 *      tier seleccionado), retorna la cascada legacy.
 *   b. Si hay override per-producto (o per-variante) para la tarifa →
 *      `unit_price = override_price`.
 *   c. En caso contrario, aplica `discount_percentage` sobre la base
 *      (variant.price_override si existe, sino product.base_price).
 *
 * Esta lógica replica `PriceResolverService.resolveWithTier` del backend
 * (apps/backend/src/domains/store/products/services/price-resolver.service.ts)
 * para que UIs como POS, orders create y quotations puedan mostrar el
 * precio resuelto antes de enviar al backend. El backend re-resuelve el
 * precio canónico y persiste el snapshot — el frontend solo presenta.
 */
function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** QUI-1090: factor de servicio por hora aplicado al neto (mismo redondeo que el backend). */
function applyFactor(value: number, factor: number): number {
  return factor === 1 ? value : round2(value * factor);
}

@Injectable({
  providedIn: 'root',
})
export class PriceResolverService {

  /**
   * Resuelve el precio para un producto, considerando opcionalmente una variante.
   * Cascada legacy, sin lógica de multi-tarifa.
   */
  resolve(product: ProductLike, variant?: VariantLike | undefined): PriceResolution {
    const factor = resolveServicePriceFactor(product, variant);
    const base = this.resolveLegacy(product, variant);
    if (factor === 1) return base;
    return {
      ...base,
      unitBasePrice: applyFactor(base.unitBasePrice, factor),
      unitPrice: applyFactor(base.unitPrice, factor),
      unitPriceWithTax: applyFactor(base.unitPriceWithTax, factor),
      compareAtPrice:
        base.compareAtPrice != null ? applyFactor(base.compareAtPrice, factor) : null,
    };
  }

  private resolveLegacy(product: ProductLike, variant?: VariantLike | undefined): PriceResolution {
    const basePrice = Number(product.base_price) || 0;
    const salePrice = Number(product.sale_price) || 0;
    const totalTaxRate = 0; // Se calculará con tax_assignments si está disponible

    // Regla 1: Variante en oferta
    if (variant?.is_on_sale && variant.sale_price && variant.sale_price > 0) {
      const netPrice = Number(variant.sale_price);
      const compareAtPrice = variant.price_override != null && variant.price_override > 0
        ? Number(variant.price_override)
        : basePrice;

      return {
        unitBasePrice: basePrice,
        unitPrice: netPrice,
        unitPriceWithTax: netPrice,
        compareAtPrice,
        isOnSale: true,
        totalTaxRate,
        currency: 'USD',
        source: 'variant',
        reason: 'Variant on sale',
        appliedPriceTierId: null,
        appliedPriceTierName: null,
        isPackageUnit: false,
        unitsPerPackage: null,
      };
    }

    // Regla 2: Variante con price_override
    if (variant?.price_override != null && variant.price_override > 0) {
      return {
        unitBasePrice: basePrice,
        unitPrice: Number(variant.price_override),
        unitPriceWithTax: Number(variant.price_override),
        compareAtPrice: null,
        isOnSale: false,
        totalTaxRate,
        currency: 'USD',
        source: 'variant',
        reason: 'Variant price override',
        appliedPriceTierId: null,
        appliedPriceTierName: null,
        isPackageUnit: false,
        unitsPerPackage: null,
      };
    }

    // Regla 3: Producto en oferta
    if (product.is_on_sale && salePrice > 0 && salePrice < basePrice) {
      return {
        unitBasePrice: basePrice,
        unitPrice: salePrice,
        unitPriceWithTax: salePrice,
        compareAtPrice: basePrice,
        isOnSale: true,
        totalTaxRate,
        currency: 'USD',
        source: 'product',
        reason: 'Product on sale',
        appliedPriceTierId: null,
        appliedPriceTierName: null,
        isPackageUnit: false,
        unitsPerPackage: null,
      };
    }

    // Regla 4: Fallback - precio base
    return {
      unitBasePrice: basePrice,
      unitPrice: basePrice,
      unitPriceWithTax: basePrice,
      compareAtPrice: null,
      isOnSale: false,
      totalTaxRate,
      currency: 'USD',
      source: 'base',
      reason: 'Base price',
      appliedPriceTierId: null,
      appliedPriceTierName: null,
      isPackageUnit: false,
      unitsPerPackage: null,
    };
  }

  /**
   * Resuelve el precio con impuestos aplicados (cascada legacy).
   */
  resolveWithTax(
    product: ProductLike,
    variant: VariantLike | undefined,
    taxRate: number
  ): PriceResolution {
    const resolution = this.resolve(product, variant);

    return {
      ...resolution,
      unitPriceWithTax: resolution.unitPrice * (1 + taxRate),
      totalTaxRate: taxRate,
    };
  }

  /**
   * Resuelve el precio aplicando una tarifa (multi-tarifa) — Phase 5.
   *
   * @param product Producto base con flag `has_multiple_price_tiers`.
   * @param variant Variante opcional.
   * @param priceTier Tarifa seleccionada (null/undefined = legacy cascade).
   * @param tierOverrides Overrides per-producto YA filtrados por
   *   `price_tier_id === priceTier.id`. El caller debe pre-cargar y filtrar.
   * @param taxRate Tasa de impuesto efectiva (0 = sin tax).
   */
  resolveWithTier(
    product: ProductLike,
    variant: VariantLike | undefined,
    priceTier: PriceTierLike | null | undefined,
    tierOverrides: ProductPriceTierOverrideLike[] | undefined,
    taxRate: number = 0,
  ): PriceResolution {
    // (a) Tier not applicable → legacy cascade.
    if (!priceTier || !product.has_multiple_price_tiers) {
      const legacy = this.resolveWithTax(product, variant, taxRate);
      return {
        ...legacy,
        source: priceTier ? 'legacy_cascade' : legacy.source,
        appliedPriceTierId: null,
        appliedPriceTierName: null,
        isPackageUnit: false,
        unitsPerPackage: null,
      };
    }

    const basePrice = Number(product.base_price) || 0;
    const variantHasOverride =
      variant?.price_override != null && Number(variant.price_override) > 0;
    // QUI-1090: la tarifa se aplica sobre el neto ya multiplicado por horas; el
    // override del tramo es el precio del paquete completo y no se multiplica.
    const ruleBasePrice = applyFactor(
      variantHasOverride ? Number(variant!.price_override) : basePrice,
      resolveServicePriceFactor(product, variant),
    );

    // (b) Override lookup — variant-specific first, then product base.
    const overrides = tierOverrides ?? [];
    const variantIdNum = variant ? Number(variant.id) : null;
    let overrideRow: ProductPriceTierOverrideLike | undefined;
    if (variant && Number.isFinite(variantIdNum)) {
      overrideRow = overrides.find(
        (o) => o.variant_id !== null && o.variant_id !== undefined &&
               Number(o.variant_id) === variantIdNum,
      );
    }
    if (!overrideRow) {
      overrideRow = overrides.find(
        (o) => o.variant_id === null || o.variant_id === undefined,
      );
    }

    // packSize cascade: override ?? tier ?? 1. When packSize === 1 every
    // calculation below collapses to the legacy single-unit behavior
    // (zero regression for non-package tiers).
    const packSize = resolvePackSize(
      priceTier.units_per_package,
      overrideRow?.override_units_per_package,
    );

    // packageBase is the full-package list price used both for the rule path
    // and as compareAt. With packSize === 1 it equals ruleBasePrice.
    const packageBase = ruleBasePrice * packSize;

    let unitPrice: number;
    let source: PriceResolution['source'];
    let reason: string;
    if (
      overrideRow &&
      overrideRow.override_price != null &&
      Number(overrideRow.override_price) > 0
    ) {
      // Explicit override price is the price of the WHOLE PACKAGE.
      unitPrice = Number(overrideRow.override_price);
      source = 'tier_override';
      reason = `Explicit package price for tier "${priceTier.name}"`;
    } else {
      // Tier rule on the full package: same kernel as the backend
      // (`resolveWithTier`), so the POS quotes what the server charges.
      unitPrice = applyTierAdjustment(ruleBasePrice, packSize, priceTier);
      source = 'tier_rule';
      reason = `Tier "${priceTier.name}" rule (${describeTierAdjustment(priceTier)}, x${packSize})`;
    }

    const compareAtPrice = packageBase > unitPrice ? packageBase : null;

    return {
      unitBasePrice: ruleBasePrice,
      unitPrice,
      unitPriceWithTax: unitPrice * (1 + taxRate),
      compareAtPrice,
      isOnSale: false,
      totalTaxRate: taxRate,
      currency: 'USD',
      source,
      reason,
      appliedPriceTierId: priceTier.id,
      appliedPriceTierName: priceTier.name,
      isPackageUnit: packSize > 1,
      unitsPerPackage: packSize > 1 ? packSize : null,
    };
  }
}
