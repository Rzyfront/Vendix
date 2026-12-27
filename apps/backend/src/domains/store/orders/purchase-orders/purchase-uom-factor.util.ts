/**
 * QUI-1017 — Factor de conversión COMPRA → STOCK de un producto, y si la
 * recepción puede avanzar.
 *
 * Una carnicería con stock en gramos y sin unidad de compra recibía "10" (kg)
 * como 10 g, y el costo por kilo quedaba como costo por gramo (×1000): el P&L
 * mostró $6.080.000 de costo contra $167.500 de ingresos. Tratar 1:1 en
 * silencio un producto de masa/volumen es justo el error que no se ve, así que
 * para esos productos la regla es estricta:
 *
 *  - Stock en masa/volumen SIN unidad de compra ⇒ bloqueado: hay que elegirla.
 *  - Misma dimensión (kg → g): el factor sale del catálogo
 *    (`factor_to_base`), que es la fuente de verdad; uno guardado distinto se
 *    ignora. Si da < 1 (compra en g, stock en kg) no hay conversión entera
 *    posible ⇒ bloqueado.
 *  - Envase → contenido (count → mass/volume, "bolsa de 250 g"): el factor
 *    lo declara el operador en `purchase_to_stock_factor`; sin él ⇒ bloqueado.
 *  - Cualquier otro cruce (masa ↔ volumen) ⇒ bloqueado.
 *
 * Los productos cuyo stock NO es masa/volumen (o sin unidad de stock
 * declarada) quedan fuera (`not_applicable`) y conservan el comportamiento
 * histórico exacto.
 */

import { uomRatio } from '@common/money-kernel/uom-conversion';

export interface PurchaseUomLite {
  code: string;
  dimension: string;
  factor_to_base: number | string | { toString(): string };
}

export interface PurchaseUomProductLite {
  name?: string | null;
  purchase_to_stock_factor?: unknown;
  stock_uom?: PurchaseUomLite | null;
  purchase_uom?: PurchaseUomLite | null;
}

export type PurchaseUomResolution =
  | { kind: 'not_applicable' }
  | { kind: 'ok'; factor: number }
  | {
      kind: 'blocked';
      reason: 'missing_purchase_uom' | 'unresolvable_factor';
      message: string;
    };

const CONTINUOUS_DIMENSIONS = new Set(['mass', 'volume']);

function toNumber(value: unknown): number {
  if (value == null) return NaN;
  const n = Number(typeof value === 'object' ? String(value) : value);
  return Number.isFinite(n) ? n : NaN;
}

/** Stock en masa o volumen: los productos a los que aplica la regla. */
export function isContinuousStockUom(
  stockUom: PurchaseUomLite | null | undefined,
): boolean {
  return stockUom != null && CONTINUOUS_DIMENSIONS.has(String(stockUom.dimension));
}

export function resolvePurchaseUomFactor(
  product: PurchaseUomProductLite | null | undefined,
): PurchaseUomResolution {
  const stockUom = product?.stock_uom ?? null;
  if (!stockUom || !isContinuousStockUom(stockUom)) {
    return { kind: 'not_applicable' };
  }
  const name = product?.name?.trim() || 'sin nombre';
  const stockCode = stockUom.code;
  const purchaseUom = product?.purchase_uom ?? null;

  if (!purchaseUom) {
    return {
      kind: 'blocked',
      reason: 'missing_purchase_uom',
      message: `El producto "${name}" se maneja en ${stockCode} y no tiene unidad de compra. Elige la unidad de compra del producto (por ejemplo kg o ${stockCode}) antes de recibir la mercancía.`,
    };
  }

  const purchaseCode = purchaseUom.code;
  const stockDim = String(stockUom.dimension);
  const purchaseDim = String(purchaseUom.dimension);

  if (purchaseDim === stockDim) {
    // Mismo redondeo que `syncIngredientConfigOnReceipt` y el alta desde OC.
    const ratio = uomRatio(purchaseUom, stockUom);
    const factor = ratio == null ? NaN : Math.round(ratio);
    if (Number.isFinite(factor) && factor >= 1) {
      return { kind: 'ok', factor };
    }
    return {
      kind: 'blocked',
      reason: 'unresolvable_factor',
      message: `El producto "${name}" se compra en ${purchaseCode} y se guarda en ${stockCode}: la unidad de compra es menor que la de stock y no se puede convertir. Cambia la unidad de compra del producto antes de recibir la mercancía.`,
    };
  }

  if (purchaseDim === 'count') {
    const manual = toNumber(product?.purchase_to_stock_factor);
    if (Number.isFinite(manual) && manual >= 1) {
      return { kind: 'ok', factor: manual };
    }
    return {
      kind: 'blocked',
      reason: 'unresolvable_factor',
      message: `El producto "${name}" se compra por ${purchaseCode} y se guarda en ${stockCode}, pero no tiene definido cuántos ${stockCode} trae cada ${purchaseCode}. Configura el factor de conversión del producto antes de recibir la mercancía.`,
    };
  }

  return {
    kind: 'blocked',
    reason: 'unresolvable_factor',
    message: `El producto "${name}" se compra en ${purchaseCode} y se guarda en ${stockCode}: esas unidades no se pueden convertir entre sí. Elige una unidad de compra compatible antes de recibir la mercancía.`,
  };
}

/** Producto con lo que decide su conversión de compra a existencias. */
export interface PurchaseFactorProduct extends PurchaseUomProductLite {
  is_ingredient?: boolean | null;
  stock_uom_id?: number | null;
  purchase_uom_id?: number | null;
}

/** Unidades capturadas en la línea de la orden. */
export interface LineUomIds {
  purchase_uom_id?: number | null;
  stock_uom_id?: number | null;
}

/**
 * Cuántas unidades de existencias trae cada unidad de compra; `null` si el
 * producto no convierte. Es el factor con el que la recepción mueve las existencias.
 */
export function purchaseFactor(
  product: PurchaseFactorProduct | null | undefined,
): number | null {
  // QUI-1017 — stock en masa/volumen con las dos unidades resueltas: el
  // factor sale del catálogo (o del contenido por envase), sea o no insumo.
  // Un `purchase_to_stock_factor` vacío ya no cae a 1 (kg recibido como g).
  // Solo aplica cuando la fila trae las relaciones de unidad; el resto del
  // catálogo sigue exactamente igual que antes.
  if (product && ('stock_uom' in product || 'purchase_uom' in product)) {
    const resolution = resolvePurchaseUomFactor(product);
    if (resolution.kind === 'ok') return resolution.factor;
  }

  const factor = Number(product?.purchase_to_stock_factor ?? 1);
  // QUI-648 — la conversión al recibir deja de ser exclusiva del insumo:
  // comprar 5 rollos y almacenar 100.000 mm es el mismo mecanismo que
  // comprar un saco y almacenar gramos. Lo que decide es tener las dos
  // unidades declaradas y un factor real; un producto sin factor sigue
  // recibiendo uno a uno, exactamente como hoy.
  const declaresBothUoms =
    product?.stock_uom_id != null && product?.purchase_uom_id != null;
  return (!!product?.is_ingredient || declaresBothUoms) &&
    factor > 0 &&
    Number.isFinite(factor)
    ? factor
    : null;
}

/** Cantidad comprada, en unidades de existencias (enteras). */
export function toStockUnits(quantity: number, factor: number | null): number {
  return factor == null ? quantity : Math.round(quantity * factor);
}

/**
 * QUI-978 — El producto con las unidades capturadas en la línea encima de las
 * guardadas, igual que `receiptUomBlockMessages` y que la recepción (que las
 * sella antes de convertir). Con las dos unidades de la misma dimensión el
 * factor sale del catálogo, como en `syncIngredientConfigOnReceipt`. Sin
 * unidades en la línea devuelve el mismo producto: el resto del catálogo no
 * cambia.
 */
export function withLineUoms<T extends object>(
  product: T | null | undefined,
  line: LineUomIds,
  uoms: ReadonlyMap<number, PurchaseUomLite>,
): T | null | undefined {
  if (!product) return product;
  const purchase =
    line.purchase_uom_id != null
      ? uoms.get(Number(line.purchase_uom_id))
      : undefined;
  const stock =
    line.stock_uom_id != null ? uoms.get(Number(line.stock_uom_id)) : undefined;
  if (!purchase && !stock) return product;
  const ratio =
    purchase && stock && purchase.dimension === stock.dimension
      ? Math.round(uomRatio(purchase, stock) ?? 0)
      : 0;
  return {
    ...product,
    ...(purchase
      ? { purchase_uom_id: Number(line.purchase_uom_id), purchase_uom: purchase }
      : {}),
    ...(stock
      ? { stock_uom_id: Number(line.stock_uom_id), stock_uom: stock }
      : {}),
    ...(ratio >= 1 ? { purchase_to_stock_factor: ratio } : {}),
  };
}

export interface UomReader {
  units_of_measure: { findMany: (args: any) => Promise<any[]> };
}

/** Unidades capturadas en las líneas, por id. Sin ninguna no consulta. */
export async function loadLineUoms(
  reader: UomReader,
  lines: ReadonlyArray<LineUomIds | null | undefined>,
): Promise<Map<number, PurchaseUomLite>> {
  const ids = Array.from(
    new Set(
      lines
        .flatMap((l) => [l?.purchase_uom_id, l?.stock_uom_id])
        .filter((v): v is number => v != null)
        .map(Number),
    ),
  );
  if (ids.length === 0) return new Map();
  const rows: Array<PurchaseUomLite & { id: number }> =
    await reader.units_of_measure.findMany({
      where: { id: { in: ids } },
      select: { id: true, code: true, dimension: true, factor_to_base: true },
    });
  return new Map(rows.map((row) => [Number(row.id), row]));
}

/** Select de Prisma con lo que necesita {@link resolvePurchaseUomFactor}. */
export const PURCHASE_UOM_RELATIONS_SELECT = {
  stock_uom: { select: { code: true, dimension: true, factor_to_base: true } },
  purchase_uom: {
    select: { code: true, dimension: true, factor_to_base: true },
  },
} as const;

/** Select de Prisma con lo que necesita {@link purchaseFactor}. */
export const PURCHASE_FACTOR_SELECT = {
  is_ingredient: true,
  purchase_to_stock_factor: true,
  stock_uom_id: true,
  purchase_uom_id: true,
  ...PURCHASE_UOM_RELATIONS_SELECT,
} as const;

interface ReceiptOrderLine extends LineUomIds {
  id: number;
  product_id: number | null;
  product_variant_id: number | null;
  products: PurchaseFactorProduct | null;
}

interface ReceiptNoteLine {
  id: number;
  product_id: number;
  product_variant_id?: number | null;
  purchase_order_item_id?: number | null;
  dispatched_quantity: number;
}

/**
 * QUI-1424 — Unidades de existencias que entran por cada línea de una remisión de
 * compra: son los números de serie que lleva. La remisión de una orden viaja en
 * unidades de compra (1 docena) y al recibirla entran 12; sin orden ya viaja en
 * unidades de existencias.
 */
export async function receiptStockUnits(
  db: UomReader & {
    purchase_orders: { findFirst: (args: any) => Promise<any> };
  },
  purchase_order_id: number | null | undefined,
  lines: ReadonlyArray<ReceiptNoteLine>,
): Promise<Map<number, number>> {
  const order: { purchase_order_items: ReceiptOrderLine[] } | null =
    purchase_order_id == null || lines.length === 0
      ? null
      : await db.purchase_orders.findFirst({
          where: { id: purchase_order_id },
          select: {
            purchase_order_items: {
              where: { product_id: { in: lines.map((line) => line.product_id) } },
              select: {
                id: true,
                product_id: true,
                product_variant_id: true,
                purchase_uom_id: true,
                stock_uom_id: true,
                products: { select: PURCHASE_FACTOR_SELECT },
              },
              orderBy: { id: 'asc' },
            },
          },
        });
  const orderLines = order?.purchase_order_items ?? [];
  const uoms = await loadLineUoms(db, orderLines);
  return new Map(
    lines.map((line) => {
      // Misma línea de la orden que recibe la remisión: la fijada, o en las
      // remisiones viejas la del mismo producto y variante.
      const orderLine = orderLines.find((o) =>
        line.purchase_order_item_id != null
          ? o.id === line.purchase_order_item_id
          : o.product_id === line.product_id &&
            (o.product_variant_id ?? null) === (line.product_variant_id ?? null),
      );
      const factor = orderLine
        ? purchaseFactor(withLineUoms(orderLine.products, orderLine, uoms))
        : null;
      return [line.id, toStockUnits(Number(line.dispatched_quantity), factor)];
    }),
  );
}
