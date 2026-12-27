import { BadRequestException } from '@nestjs/common';
import { ProductState } from '../dto';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  asIntegerRatio,
  integerRatio,
  isBaseUnit,
  pricingTypeFor,
  roundUomMoney,
  uomRatio,
  validateProductUoms,
  type UomRef,
} from '@common/money-kernel/uom-conversion';
import { Prisma } from '@prisma/client';
import {
  applyPriceAdjustment,
  type PriceAdjustmentInstruction,
  type PriceAdjustmentResult,
} from './bulk-price-adjustment.util';
import type { SaleUomRow } from './sale-uoms-sync.util';
import { isNeverSellable } from './product-usage-nature.util';

/**
 * Reglas de unidades de medida de un producto, compartidas por el editor
 * (`ProductsService`) y las órdenes de compra (`PurchaseOrdersService`): una
 * sola implementación para que ambos rechacen y conviertan igual (S10, S11,
 * S13d de `product-sale-unit-consolidation`).
 *
 * Reciben el cliente Prisma (scoped o `tx`) para que cada llamador corra las
 * lecturas dentro de su propia transacción.
 */

/** «Pieza» (sin unidad de inventario) es la unidad de conteo. */
const PIECE_UNIT: UomRef = {
  code: 'unit',
  name: 'Pieza',
  dimension: 'count',
  factor_to_base: 1,
};

/** Un producto por peso se cobra siempre por kilo. */
const KILO_UNIT: UomRef = {
  code: 'kg',
  name: 'Kilogramo',
  dimension: 'mass',
  factor_to_base: 1000,
};

interface UomCatalogRow extends UomRef {
  id: number;
  code: string;
  name: string;
  is_active: boolean;
  is_stock_eligible: boolean;
}

/** Cliente mínimo para leer el catálogo de unidades. */
export interface UomCatalogReader {
  units_of_measure: {
    findMany: (args: any) => Promise<any[]>;
    findFirst: (args: any) => Promise<any>;
  };
}

/** Cliente mínimo para los conteos de datos que bloquean un cambio de unidad. */
export interface StockUomDataReader extends UomCatalogReader {
  stock_levels: { count: (args: any) => Promise<number> };
  inventory_cost_layers: { count: (args: any) => Promise<number> };
  inventory_batches: { count: (args: any) => Promise<number> };
  recipe_items: { count: (args: any) => Promise<number> };
}

/** Cliente mínimo para la unicidad del código de balanza. */
export interface ScaleCodeReader {
  products: { findFirst: (args: any) => Promise<any> };
}

/**
 * Deriva `products.purchase_to_stock_factor` desde el catálogo cuando vienen
 * AMBOS `stock_uom_id` y `purchase_uom_id`. El catálogo (no el cliente) es la
 * fuente de verdad del factor; solo el caso "contenido por envase" (compra
 * `count` → stock `mass`/`volume`) acepta el factor manual. Devuelve
 * `undefined` si falta alguno de los dos ids (el llamador no toca el factor).
 */
export async function derivePurchaseToStockFactor(
  prisma: UomCatalogReader,
  stock_uom_id: number | null | undefined,
  purchase_uom_id: number | null | undefined,
  manual_factor?: number | null,
): Promise<number | undefined> {
  if (
    stock_uom_id === undefined ||
    stock_uom_id === null ||
    purchase_uom_id === undefined ||
    purchase_uom_id === null
  ) {
    return undefined;
  }

  const uoms: UomCatalogRow[] = await prisma.units_of_measure.findMany({
    where: { id: { in: [stock_uom_id, purchase_uom_id] } },
  });

  const stockUom = uoms.find((u) => u.id === stock_uom_id);
  const purchaseUom = uoms.find((u) => u.id === purchase_uom_id);

  if (!stockUom || !purchaseUom) {
    throw new VendixHttpException(
      ErrorCodes.PROD_VALIDATE_001,
      'Unidad de medida no encontrada en el catálogo',
      { stock_uom_id, purchase_uom_id },
    );
  }

  // Cross-dimension "contenido por envase": el factor es manual y se respeta
  // sin validar misma-dimensión (no es derivable del catálogo).
  const isCrossDimensionPackaging =
    purchaseUom.dimension === 'count' &&
    (stockUom.dimension === 'mass' || stockUom.dimension === 'volume');
  if (
    manual_factor != null &&
    Number.isInteger(manual_factor) &&
    manual_factor >= 1 &&
    isCrossDimensionPackaging
  ) {
    return manual_factor;
  }

  // Núcleo único (`@common/money-kernel/uom-conversion`): misma dimensión y
  // compra ≥ stock. Una compra menor que el stock (g con stock en kg) daba
  // factor 0 y cada recepción entraba en cero.
  const [violation] = validateProductUoms({
    stock: stockUom,
    principal: null,
    purchase: purchaseUom,
  });
  if (violation?.code === 'PURCHASE_DIMENSION_MISMATCH') {
    throw new BadRequestException(violation.message);
  }
  if (violation) {
    throw new VendixHttpException(
      ErrorCodes.PROD_VALIDATE_001,
      violation.message,
      {
        violation_code: violation.code,
        stock_uom_id,
        purchase_uom_id,
      },
    );
  }

  // Compra de factor no entero (galón → ml) se redondea al recibir.
  return Math.round(uomRatio(purchaseUom, stockUom)!);
}

/**
 * La unidad de STOCK debe ser exacta: el inventario es `Int` en la unidad
 * base, así que una unidad con `factor_to_base` no entero (pulgada, galón)
 * pierde mercancía en cada conversión. El catálogo las marca con
 * `is_stock_eligible=false`.
 */
export async function assertStockUomEligible(
  prisma: UomCatalogReader,
  stock_uom_id: number | null | undefined,
): Promise<void> {
  if (stock_uom_id === undefined || stock_uom_id === null) return;

  const uom = await prisma.units_of_measure.findFirst({
    where: { id: stock_uom_id },
    select: { code: true, name: true, is_stock_eligible: true, is_active: true },
  });
  if (!uom || !uom.is_active) {
    throw new VendixHttpException(
      ErrorCodes.PROD_VALIDATE_001,
      'Unidad de medida no encontrada en el catálogo',
      { stock_uom_id },
    );
  }
  if (!uom.is_stock_eligible) {
    throw new VendixHttpException(
      ErrorCodes.PROD_UOM_NOT_STOCK_ELIGIBLE,
      `${uom.name} (${uom.code}) no puede ser la unidad de stock porque su factor de conversión no es entero. Úsala como unidad de compra o define el stock en una unidad exacta.`,
      { stock_uom_id, code: uom.code },
    );
  }
}

/**
 * QUI-978 — valida las UoMs de venta contra el catálogo y el stock (existen,
 * activas, una sola principal, sin duplicados) y aplica las reglas del núcleo
 * (misma dimensión, enteras sobre el stock, stock en la base si la principal
 * es medible, `pricing_type` acorde a la principal).
 *
 * Devuelve la escala de precio que impone la principal
 * (`principal.factor_to_base / stock.factor_to_base`) o `null` si no hay filas.
 */
export async function assertSaleUomsValid(
  prisma: UomCatalogReader,
  sale_uoms: SaleUomRow[] | null | undefined,
  stock_uom_id: number | null | undefined,
  pricing_type?: string | null,
): Promise<number | null> {
  if (!sale_uoms || sale_uoms.length === 0) return null;

  if (stock_uom_id === undefined || stock_uom_id === null) {
    throw new VendixHttpException(
      ErrorCodes.PROD_VALIDATE_001,
      'Para declarar unidades de venta el producto debe tener unidad de stock',
      { sale_uoms },
    );
  }

  const uomIds = sale_uoms.map((row) => row.uom_id);
  if (new Set(uomIds).size !== uomIds.length) {
    throw new VendixHttpException(
      ErrorCodes.PROD_VALIDATE_001,
      'Las unidades de venta no pueden repetirse',
      { uom_ids: uomIds },
    );
  }

  const principals = sale_uoms.filter((row) => row.is_principal === true);
  if (principals.length !== 1) {
    throw new VendixHttpException(
      ErrorCodes.PROD_VALIDATE_001,
      'Debe haber exactamente una unidad de venta principal',
      { principals: principals.length },
    );
  }

  const uoms: UomCatalogRow[] = await prisma.units_of_measure.findMany({
    where: { id: { in: [stock_uom_id, ...uomIds] } },
  });

  const stockUom = uoms.find((u) => u.id === stock_uom_id);
  if (!stockUom || !stockUom.is_active) {
    throw new VendixHttpException(
      ErrorCodes.PROD_VALIDATE_001,
      'Unidad de medida no encontrada en el catálogo',
      { stock_uom_id },
    );
  }

  for (const uom_id of uomIds) {
    const uom = uoms.find((u) => u.id === uom_id);
    if (!uom || !uom.is_active) {
      throw new VendixHttpException(
        ErrorCodes.PROD_VALIDATE_001,
        'Unidad de medida no encontrada en el catálogo',
        { uom_id },
      );
    }
  }

  const principalUom = uoms.find((u) => u.id === principals[0].uom_id)!;
  const additional = sale_uoms
    .filter((row) => row.is_principal !== true)
    .map((row) => uoms.find((u) => u.id === row.uom_id)!);
  const [violation] = validateProductUoms({
    stock: stockUom,
    principal: principalUom,
    additional,
    pricing_type: pricing_type ?? null,
  });
  if (violation) {
    throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001, violation.message, {
      violation_code: violation.code,
      uom_code: violation.uom_code,
      stock_uom_id,
    });
  }

  return integerRatio(principalUom, stockUom)!;
}

/**
 * Cambiar la unidad de stock de un producto que YA opera: existencias, capas
 * de costo, lotes y recetas están escritos en la unidad vieja. Sin datos no
 * hay nada que convertir (devuelve `null`). Con datos exige
 * `stock_uom_conversion: 'convert'` (si no, `PROD_UOM_CONVERSION_REQUIRED`
 * con el conteo de lo que bloquea) y devuelve la conversión pendiente para que
 * el llamador la ejecute con `StockLevelManager.convertStockUom` dentro de su
 * transacción.
 */
export async function resolveStockUomChange(
  prisma: StockUomDataReader,
  params: {
    product_id: number;
    existing_stock_uom_id: number | null | undefined;
    new_stock_uom_id: number | null | undefined;
    stock_uom_conversion?: string | null;
    /** QUI-1410 — en bloque, de «Unidad» a «Pieza» no hay nada que convertir. */
    bulk?: boolean;
  },
): Promise<{ from: number; to: number } | null> {
  const { product_id: id, existing_stock_uom_id, new_stock_uom_id } = params;
  const stockUomChanged =
    new_stock_uom_id !== undefined &&
    existing_stock_uom_id != null &&
    Number(new_stock_uom_id) !== Number(existing_stock_uom_id);
  if (!stockUomChanged) return null;
  if (params.bulk && new_stock_uom_id === null) {
    const from: UomCatalogRow | null = await prisma.units_of_measure.findFirst({
      where: { id: Number(existing_stock_uom_id) },
    });
    if (from && isPieceUnit(from)) return null;
  }

  const [levels, layers, batches, recipeLines] = await Promise.all([
    prisma.stock_levels.count({
      where: { product_id: id, NOT: { quantity_on_hand: 0 } },
    }),
    prisma.inventory_cost_layers.count({
      where: { product_id: id, NOT: { quantity_remaining: 0 } },
    }),
    prisma.inventory_batches.count({
      where: { product_id: id, NOT: { quantity: 0 } },
    }),
    prisma.recipe_items.count({
      where: { component_product_id: id },
    }),
  ]);
  const hasData = levels + layers + batches + recipeLines > 0;
  if (!hasData) return null;

  if (params.stock_uom_conversion !== 'convert') {
    // S9 — el editor arma la confirmación "Convertir existencias" con estos
    // datos; el mensaje no expone el contrato JSON.
    const units: UomCatalogRow[] = await prisma.units_of_measure.findMany({
      where: {
        id: {
          in: [Number(existing_stock_uom_id), Number(new_stock_uom_id)],
        },
      },
    });
    const fromUom = units.find((u) => u.id === Number(existing_stock_uom_id));
    const toUom = units.find((u) => u.id === Number(new_stock_uom_id));
    const factor = fromUom && toUom ? uomRatio(fromUom, toUom) : null;
    throw new VendixHttpException(
      ErrorCodes.PROD_UOM_CONVERSION_REQUIRED,
      `El producto ya tiene inventario contado en ${fromUom?.code ?? 'su unidad actual'}. Confirma la conversión a ${toUom?.code ?? 'la nueva unidad'} para guardar, o deja la unidad como está.`,
      {
        from_uom_code: fromUom?.code ?? null,
        from_uom_name: fromUom?.name ?? null,
        to_uom_code: toUom?.code ?? null,
        to_uom_name: toUom?.name ?? null,
        factor: factor != null ? Number(factor.toFixed(9)) : null,
        stock_levels: levels,
        cost_layers: layers,
        batches,
        recipe_items: recipeLines,
      },
    );
  }
  return {
    from: Number(existing_stock_uom_id),
    to: Number(new_stock_uom_id),
  };
}

/** Cliente mínimo para leer lo que un producto por pieza ya tiene contado. */
export interface PieceStockReader extends StockUomDataReader {
  stock_levels: StockUomDataReader['stock_levels'] & {
    findMany: (args: any) => Promise<Array<{ quantity_on_hand: number }>>;
  };
}

/**
 * QUI-1410 — un producto por pieza no tiene unidad de inventario, así que
 * `resolveStockUomChange` no ve nada que convertir y sus 50 piezas pasarían a
 * leerse como 50 g. En la edición masiva nadie revisa producto por producto:
 * la fila se rechaza con las cantidades. Pasar a la unidad de conteo base
 * (`unit`) sí vale: 50 piezas son 50 unidades.
 *
 * Lo mismo si pasa a venderse por peso y se sigue contando por pieza, unidad o
 * docena: el precio sería por kilo y las 50 piezas se venderían como 50 kg.
 */
export async function assertPieceStockNotReinterpreted(
  prisma: PieceStockReader,
  params: {
    product_id: number;
    existing_stock_uom_id: number | null | undefined;
    new_stock_uom_id: number | null | undefined;
    /** El cambio lo pasa a «Tipo de Venta: por peso» y antes no lo era. */
    becomes_weight?: boolean;
  },
): Promise<void> {
  const unitOf = async (id: number | null | undefined): Promise<UomRef | null> =>
    id == null
      ? PIECE_UNIT
      : prisma.units_of_measure.findFirst({ where: { id: Number(id) } });
  const [from, stock] = await Promise.all([
    unitOf(params.existing_stock_uom_id),
    unitOf(params.new_stock_uom_id),
  ]);
  if (!from || !stock) return;
  const readsAsKilos =
    !!params.becomes_weight &&
    from.dimension === 'count' &&
    stock.dimension === 'count';
  if (
    !readsAsKilos &&
    (params.existing_stock_uom_id != null || isPieceUnit(stock))
  ) {
    return;
  }
  const to = readsAsKilos ? KILO_UNIT : stock;
  const counted = isPieceUnit(from) ? 'piezas' : from.code;
  const before = readsAsKilos
    ? 'antes de venderlo por peso'
    : 'antes de cambiar la unidad';

  const product_id = params.product_id;
  const [levels, layers, batches, recipes] = await Promise.all([
    prisma.stock_levels.findMany({
      where: { product_id, NOT: { quantity_on_hand: 0 } },
      select: { quantity_on_hand: true },
    }),
    prisma.inventory_cost_layers.count({
      where: { product_id, NOT: { quantity_remaining: 0 } },
    }),
    prisma.inventory_batches.count({
      where: { product_id, NOT: { quantity: 0 } },
    }),
    prisma.recipe_items.count({ where: { component_product_id: product_id } }),
  ]);
  if (levels.length + layers + batches + recipes === 0) return;

  const pieces = levels.reduce(
    (sum, level) => sum + Number(level.quantity_on_hand),
    0,
  );
  const reason =
    pieces !== 0
      ? `Tiene ${pieces} ${counted} en inventario y quedarían leídas como ${pieces} ${to.code}. Deja sus existencias en cero ${before}.`
      : recipes > 0
        ? `Hay recetas que lo piden por pieza y quedarían pidiéndolo en ${to.code}. Quítalo de esas recetas ${before}.`
        : `Tiene inventario contado por pieza y quedaría leído en ${to.code}. Deja sus existencias en cero ${before}.`;
  throw new VendixHttpException(ErrorCodes.PROD_VALIDATE_001, reason);
}

/**
 * QUI-1410 — en bloque se puede cambiar solo «Tipo de Venta»; en la ficha sale
 * de la misma elección que la unidad de venta. La unidad principal guardada
 * sigue mandando, así que el tipo nuevo no la puede contradecir.
 */
export async function assertPricingTypeFitsSaleUnit(
  prisma: UomCatalogReader,
  pricing_type: string,
  principal_uom_id: number | null,
): Promise<void> {
  if (principal_uom_id == null) return;
  const principal: UomCatalogRow | null = await prisma.units_of_measure.findFirst(
    { where: { id: principal_uom_id } },
  );
  if (!principal || pricingTypeFor(principal) === pricing_type) return;
  const kind = pricing_type === 'weight' ? 'no se vende por peso' : 'se vende por peso';
  throw new VendixHttpException(
    ErrorCodes.PROD_VALIDATE_001,
    `Su unidad de venta es ${principal.name} y ${kind}. Para cambiarlo, elige otra «Unidad de venta» en vez de solo el «Tipo de Venta».`,
  );
}

/** Qué pasa con el precio y los mínimos al cambiar la unidad de inventario. */
export interface StockUomCarry {
  /**
   * `price_unit_quantity` que deja el precio valiendo por lo mismo que antes;
   * `null` si no da un entero (precio por gramo con el inventario en kilos).
   */
  price_scale: number | null;
  /** Cuántas unidades nuevas hay en una vieja; `null` entre dimensiones. */
  stock_ratio: number | null;
  to: UomRef;
}

/**
 * QUI-1410 — el precio cubre `price_unit_quantity` unidades de INVENTARIO. Si
 * el inventario pasa de kg a g y la escala se queda en 1, los $12.000 por kilo
 * se cobrarían por gramo. Sin una unidad de venta principal que la fije, la
 * escala se lleva a la unidad nueva. Los productos por peso se cobran siempre
 * por kg, diga lo que diga su escala guardada; cuenta el tipo de venta que
 * QUEDA, que puede venir en el mismo cambio (pieza → peso + gramo = 1.000).
 */
export async function resolveStockUomCarry(
  prisma: UomCatalogReader,
  params: {
    existing_stock_uom_id: number | null | undefined;
    new_stock_uom_id: number | null | undefined;
    existing_scale: number | null | undefined;
    existing_pricing_type: string | null | undefined;
    new_pricing_type: string | null | undefined;
  },
): Promise<StockUomCarry | null> {
  const fromId = params.existing_stock_uom_id ?? null;
  const toId = params.new_stock_uom_id ?? null;
  if (Number(fromId) === Number(toId)) return null;
  const units: UomCatalogRow[] = await prisma.units_of_measure.findMany({
    where: { id: { in: [fromId, toId].filter((id) => id != null).map(Number) } },
  });
  const refOf = (id: number | null): UomRef | undefined =>
    id == null ? PIECE_UNIT : units.find((u) => u.id === Number(id));
  const from = refOf(fromId);
  const to = refOf(toId);
  if (!from || !to) return null;

  const price_unit: UomRef =
    params.existing_pricing_type === 'weight'
      ? KILO_UNIT
      : {
          code: from.code,
          dimension: from.dimension,
          factor_to_base:
            Number(from.factor_to_base) * (Number(params.existing_scale) || 1),
        };
  const keptRatio = uomRatio(price_unit, to);
  const next_price_unit: UomRef =
    params.new_pricing_type === 'weight' && to.dimension === 'mass'
      ? KILO_UNIT
      : keptRatio != null
        ? price_unit
        : to;
  // Un precio por gramo no cabe en un inventario por kilos, tampoco si pasa a
  // venderse por peso: quedaría mil veces más barato.
  const fits = keptRatio == null || asIntegerRatio(keptRatio) != null;
  return {
    price_scale: fits ? asIntegerRatio(uomRatio(next_price_unit, to)!) : null,
    stock_ratio: uomRatio(from, to),
    to,
  };
}

/** Unidades de un producto que deciden por cuál se escribe su costo. */
export interface CostUnitState {
  stock_uom_id?: number | null;
  price_unit_quantity?: number | null;
  pricing_type?: string | null;
}

/** La unidad en que se vende el producto y cuánto inventario cubre. */
export interface CostUnit {
  unit: UomRef;
  name: string;
  /** Unidades de inventario en una de venta: `costo guardado = escrito / factor`. */
  factor: number;
}

export interface CostUnits {
  /** Como está guardado el producto. */
  current: CostUnit;
  /** Como queda con lo que trae el cambio. */
  next: CostUnit;
  /** `costo nuevo = costo actual × multiplier` (producto, variantes, existencias). */
  multiplier: number;
}

/** La unidad de venta principal; sin marca, la primera (como el editor). */
export function principalSaleUomId(
  rows: ReadonlyArray<{ uom_id: number; is_principal?: boolean | null }>,
): number | null {
  return (rows.find((row) => row.is_principal) ?? rows[0])?.uom_id ?? null;
}

function costUnitOf(
  units: readonly UomRef[],
  stock: UomRef,
  scale: number,
  pricing_type: string | null | undefined,
  principal: UomRef | undefined,
): CostUnit {
  const as = (unit: UomRef, factor: number, name = unit.name ?? unit.code) => ({
    unit,
    name,
    factor,
  });
  const principalFactor = principal ? uomRatio(principal, stock) : null;
  if (principal && principalFactor != null) return as(principal, principalFactor);
  // Por peso se vende por kilo, diga lo que diga la escala guardada: los
  // antiguos contados en gramos la tienen en 1.
  if (pricing_type === 'weight') {
    return as(KILO_UNIT, uomRatio(KILO_UNIT, stock) ?? scale);
  }
  if (scale === 1) return as(stock, 1);
  const factor_to_base = Number(stock.factor_to_base) * scale;
  const named = units.find(
    (u) =>
      u.dimension === stock.dimension &&
      Number(u.factor_to_base) === factor_to_base,
  );
  return as(
    { code: stock.code, dimension: stock.dimension, factor_to_base },
    scale,
    named?.name ?? `${scale} ${stock.code}`,
  );
}

/**
 * QUI-1410 — LA regla del costo en la edición masiva; no hay otra. La usan la
 * vista previa y el guardado, traiga lo que traiga el lote.
 *
 * `cost_price` se guarda por unidad de INVENTARIO, pero se escribe por la
 * unidad en que se VENDE el producto, como en la ficha. Esa unidad sale del
 * estado FINAL (lo guardado más lo que trae el cambio): su unidad de venta
 * principal; si no tiene, el kilo cuando se vende por peso; si no, la que cubre
 * su precio.
 *
 * El costo que ya tenía se lleva a la nueva unidad de inventario:
 *  - misma dimensión (g ↔ kg; «Pieza» es la unidad de conteo): por la razón
 *    entre las unidades, sin cambiar el valor del inventario;
 *  - otra dimensión (pieza → kg): conserva el costo por unidad de venta.
 *    $8.000 por pieza pasa a $8.000 por kg = $8 por g.
 */
export function resolveCostUnits(
  units: ReadonlyArray<UomRef & { id: number }>,
  saved: CostUnitState & { principal_uom_id: number | null },
  changes: CostUnitState & { sale_uoms?: SaleUomRow[] | null },
): CostUnits {
  const refOf = (id: number | null | undefined): UomRef =>
    (id == null ? undefined : units.find((u) => u.id === Number(id))) ??
    PIECE_UNIT;
  const principalOf = (id: number | null): UomRef | undefined =>
    id == null ? undefined : refOf(id);

  const savedScale = Number(saved.price_unit_quantity) || 1;
  const fromStock = refOf(saved.stock_uom_id);
  const current = costUnitOf(
    units,
    fromStock,
    savedScale,
    saved.pricing_type,
    principalOf(saved.principal_uom_id),
  );

  const nextStockId =
    changes.stock_uom_id !== undefined
      ? changes.stock_uom_id
      : saved.stock_uom_id;
  const stockChanges = Number(nextStockId ?? 0) !== Number(saved.stock_uom_id ?? 0);
  const toStock = refOf(nextStockId);
  // Si solo cambia la unidad de inventario, el precio sigue por lo mismo.
  const carriedScale = stockChanges
    ? (asIntegerRatio(uomRatio(current.unit, toStock) ?? 1) ?? 1)
    : savedScale;
  const next = costUnitOf(
    units,
    toStock,
    Number(changes.price_unit_quantity) || carriedScale,
    changes.pricing_type ?? saved.pricing_type,
    principalOf(
      changes.sale_uoms != null
        ? principalSaleUomId(changes.sale_uoms)
        : saved.principal_uom_id,
    ),
  );
  return {
    current,
    next,
    multiplier: stockChanges
      ? (uomRatio(toStock, fromStock) ?? current.factor / next.factor)
      : 1,
  };
}

/** ¿Se cuenta por pieza? «Pieza» y la unidad de conteo base son lo mismo. */
export function isPieceUnit(unit: UomRef): boolean {
  return unit.dimension === 'count' && isBaseUnit(unit);
}

/** ¿El precio vale por lo mismo en las dos unidades? */
export function isSameUnit(a: UomRef, b: UomRef): boolean {
  return uomRatio(a, b) === 1;
}

/** Lo que un cambio en bloque puede decidir de las unidades de un producto. */
export interface BulkUnitChanges extends CostUnitState {
  usage_nature?: string | null;
  is_sellable?: boolean | null;
  is_ingredient?: boolean | null;
  product_type?: string | null;
  purchase_uom_id?: number | null;
  purchase_to_stock_factor?: number | null;
  sale_uoms?: SaleUomRow[] | null;
}

type UnitCatalog = ReadonlyArray<UomRef & { id: number }>;

function catalogUnit(units: UnitCatalog, id: number | null | undefined): UomRef {
  return (
    (id == null ? undefined : units.find((u) => u.id === Number(id))) ??
    PIECE_UNIT
  );
}

/**
 * QUI-1410 — un producto que no se vendía (Insumo o Uso interno) y vuelve a
 * venderse sin que el lote elija su unidad de venta. Hace lo mismo que la ficha
 * (`resetUomControls`): queda por «Pieza», sin unidad de inventario, de compra
 * ni de venta. Si no, el precio escrito para una pieza se cobraría por gramo.
 *
 * «Por peso» también es elegir: se vende por kilo y conserva su inventario en
 * gramos. `null` si el producto no vuelve a venderse o el lote ya trae la unidad.
 *
 * La usan la vista previa, el guardado y los ajustes relativos del costo.
 */
export function returnToSaleUnits(
  units: UnitCatalog,
  product: Parameters<typeof isNeverSellable>[0] & BulkUnitChanges,
  changes: BulkUnitChanges,
): {
  changes: BulkUnitChanges;
  /** Unidad de inventario que se quita: con algo contado en ella no se puede. */
  drops: UomRef | null;
  /** El lote no deja claro por qué unidad se vende. */
  reason: string | null;
} | null {
  const after = {
    ...product,
    usage_nature: changes.usage_nature ?? product.usage_nature,
    is_sellable: changes.is_sellable ?? product.is_sellable,
    is_ingredient: changes.is_ingredient ?? product.is_ingredient,
  };
  if (!isNeverSellable(product) || isNeverSellable(after)) return null;
  if ((changes.product_type ?? product.product_type) === 'service') return null;
  // `[]` con la unidad de inventario vacía es «Pieza», elegida en el lote.
  if (
    changes.sale_uoms &&
    (changes.sale_uoms.length > 0 || changes.stock_uom_id === null)
  ) {
    return null;
  }

  const saved = catalogUnit(units, product.stock_uom_id);
  const stock =
    changes.stock_uom_id !== undefined
      ? catalogUnit(units, changes.stock_uom_id)
      : saved;
  const result = (
    next: BulkUnitChanges,
    reason: string | null = null,
    drops: UomRef | null = null,
  ) => ({ changes: next, drops, reason });

  if (changes.pricing_type === 'weight' && !isPieceUnit(stock)) {
    const scale = uomRatio(KILO_UNIT, stock);
    const price_unit_quantity = scale == null ? null : asIntegerRatio(scale);
    return price_unit_quantity == null
      ? result(
          {},
          `Se cuenta en ${unitPlural(stock)} y no se puede vender por kilo: elige también la unidad de venta.`,
        )
      : result({ sale_uoms: [], price_unit_quantity });
  }
  if (changes.stock_uom_id != null && !isPieceUnit(stock)) {
    return result(
      {},
      `El lote solo dice que se cuenta en ${unitPlural(stock)}: elige también la unidad de venta.`,
    );
  }

  const byPiece: BulkUnitChanges = {
    pricing_type: changes.pricing_type ?? 'unit',
    price_unit_quantity: 1,
    sale_uoms: [],
  };
  // Contado en «Unidad» ya es por pieza: no hay nada que quitar.
  if (isPieceUnit(stock) && (changes.stock_uom_id ?? product.stock_uom_id) != null) {
    return result(byPiece);
  }
  return result(
    {
      ...byPiece,
      ...(product.stock_uom_id != null && { stock_uom_id: null }),
      ...(product.purchase_uom_id != null && { purchase_uom_id: null }),
      ...(product.purchase_to_stock_factor != null && {
        purchase_to_stock_factor: null,
      }),
    },
    null,
    isPieceUnit(saved) ? null : saved,
  );
}

/** «gramos», para los motivos; si el nombre no es una palabra simple, el código. */
export function unitPlural(unit: UomRef): string {
  const name = unit.name ?? unit.code;
  return /^[^\s]+[aeiou]$/i.test(name) ? `${name.toLowerCase()}s` : unit.code;
}

/**
 * QUI-1410 — la unidad de compra de cada producto cuando el lote cambia la de
 * venta o la de inventario y nadie tocó «Compra»: la guardada se queda si sirve
 * con el inventario que queda. Si no sirve, o no tenía, pasa a la de venta, como
 * propone la ficha; la vista previa lo muestra como cambio.
 *
 * «Bulto» con su contenido escrito a mano (25.000 g) también sirve: su contenido
 * se lleva a la unidad de inventario nueva.
 */
export function purchaseUnitToKeep(
  units: UnitCatalog,
  product: BulkUnitChanges,
  changes: BulkUnitChanges,
): Pick<BulkUnitChanges, 'purchase_uom_id' | 'purchase_to_stock_factor'> {
  if (
    changes.purchase_uom_id !== undefined ||
    changes.purchase_to_stock_factor !== undefined ||
    (!changes.sale_uoms?.length && changes.stock_uom_id === undefined)
  ) {
    return {};
  }
  const nextStockId =
    changes.stock_uom_id !== undefined
      ? changes.stock_uom_id
      : (product.stock_uom_id ?? null);
  const principal = changes.sale_uoms?.length
    ? principalSaleUomId(changes.sale_uoms)
    : null;
  if (product.purchase_uom_id == null) {
    return principal != null ? { purchase_uom_id: principal } : {};
  }
  // «Pieza»: la ficha no guarda unidad de compra.
  if (nextStockId == null) {
    return product.stock_uom_id != null ? { purchase_uom_id: null } : {};
  }

  const purchase = catalogUnit(units, product.purchase_uom_id);
  const stock = catalogUnit(units, nextStockId);
  const ratio = uomRatio(purchase, stock);
  if (ratio != null && ratio >= 1) return {};
  if (ratio == null && purchase.dimension === 'count') {
    const moved = uomRatio(catalogUnit(units, product.stock_uom_id), stock);
    if (moved === 1) return {};
    const content = asIntegerRatio(
      Number(product.purchase_to_stock_factor ?? 0) * (moved ?? 0),
    );
    if (content != null) return { purchase_to_stock_factor: content };
  }
  return principal != null ? { purchase_uom_id: principal } : {};
}

/** Un costo escrito por la unidad de venta, como se guarda. */
export function writtenCostToStock(cost: number, units: CostUnits): number {
  return roundUomMoney(cost / units.next.factor);
}

/** Un costo guardado, por la unidad de venta (lo que la persona lee). */
export function stockCostToSale(cost: number, unit: CostUnit): number {
  return roundUomMoney(cost * unit.factor);
}

/**
 * Ajuste relativo del costo, por la misma unidad que el costo escrito: +$500 en
 * un producto por kilo son $500 más por kilo. Un porcentaje da igual en
 * cualquier unidad. Devuelve el costo como se guarda y el que tendría sin
 * ajuste (llevado a la nueva unidad de inventario).
 */
export function adjustStockCost(
  current: Prisma.Decimal | number | string,
  instruction: PriceAdjustmentInstruction,
  units: CostUnits,
): PriceAdjustmentResult & { unadjusted: Prisma.Decimal } {
  const carried = new Prisma.Decimal(current).times(units.multiplier);
  const result = applyPriceAdjustment(
    carried.times(units.next.factor).toDecimalPlaces(6),
    instruction,
  );
  const next = result.next
    .dividedBy(units.next.factor)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return {
    ...result,
    next,
    roundedToZero:
      result.roundedToZero || (next.isZero() && !result.next.isZero()),
    unadjusted: carried.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
  };
}

/**
 * Unicidad por tienda del código de balanza (PLU) entre productos NO
 * archivados. `null` / `undefined` no se restringen.
 */
export async function assertScaleCodeUnique(
  prisma: ScaleCodeReader,
  scaleCode: number | null | undefined,
  options: { excludeProductId?: number } = {},
): Promise<void> {
  if (scaleCode === null || scaleCode === undefined) return;

  const conflict = await prisma.products.findFirst({
    where: {
      scale_code: scaleCode,
      state: { not: ProductState.ARCHIVED },
      ...(options.excludeProductId && {
        NOT: { id: options.excludeProductId },
      }),
    },
    select: { id: true, name: true },
  });
  if (conflict) {
    throw new VendixHttpException(
      ErrorCodes.PROD_SCALE_CODE_DUP_001,
      `El código de balanza ${scaleCode} ya está en uso por el producto "${conflict.name}"`,
      {
        scale_code: scaleCode,
        product_id: conflict.id,
        product_name: conflict.name,
      },
    );
  }
}
