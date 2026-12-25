import { toStockUnitsByFactor } from '@common/money-kernel/uom-conversion';
import { packagingStockUnits } from '../../products/services/weight-stock-units.util';

/**
 * QUI-978 — texto de la columna "Cant." del tiquete para una línea de orden.
 *
 * Una venta pesada se guarda en la unidad mínima de stock (`quantity` = 300
 * con stock en gramos); sin unidad el papel decía "300" y el cliente no sabía
 * si eran gramos, kilos o libras. Orden de preferencia:
 *
 * 1. Snapshot de la unidad ELEGIDA al vender (`sale_unit_code_snapshot` +
 *    `sale_quantity_snapshot`): "0,5 lb" si el cajero pesó en libras.
 * 2. Peso legado de balanza (`weight` + `weight_unit`).
 * 3. UoM de stock del producto, solo para líneas sin snapshot (órdenes
 *    anteriores al fix) que no sean de paquete: ahí `quantity` cuenta stock.
 *    Nunca para UoMs de conteo (`unit`, `par`, `doc`…): "2" ya dice todo y
 *    el código crudo ("2 unit") ensuciaría el tiquete.
 *
 * `undefined` = la línea se imprime como siempre (solo el número).
 *
 * DUPLICADA a propósito en el frontend
 * (`apps/frontend/src/app/private/modules/store/orders/utils/order-line-quantity.util.ts`):
 * cambiar la cascada aquí obliga a cambiarla allá, o el detalle de la orden
 * y el papel dirán cosas distintas. No vive en `libs/shared-types` porque
 * cada lado formatea con su locale y recibe tipos distintos (Prisma Decimal
 * `unknown` aquí, `number | string` allá); unificarla pide su propio cambio
 * con tests en ambos (PR #1062 ronda 3, H7).
 */
export interface TicketLineQuantitySource {
  quantity?: unknown;
  sale_unit_code_snapshot?: string | null;
  sale_quantity_snapshot?: unknown;
  weight?: unknown;
  weight_unit?: string | null;
  stock_units_consumed?: unknown;
  products?: {
    stock_uom?: { code?: string | null; dimension?: string | null } | null;
  } | null;
}

function formatAmount(value: number): string {
  return value.toLocaleString('es-CO', { maximumFractionDigits: 3 });
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function formatTicketLineQuantity(
  item: TicketLineQuantitySource,
): string | undefined {
  const saleUnit = item.sale_unit_code_snapshot?.trim();
  const saleQuantity = toFiniteNumber(item.sale_quantity_snapshot);
  if (saleUnit && saleQuantity !== null) {
    return `${formatAmount(saleQuantity)} ${saleUnit}`;
  }

  const weight = toFiniteNumber(item.weight);
  if (weight !== null && weight > 0) {
    return `${formatAmount(weight)} ${item.weight_unit?.trim() || 'kg'}`;
  }

  const stockUom = item.products?.stock_uom;
  const stockUnit =
    stockUom?.dimension === 'count' ? undefined : stockUom?.code?.trim();
  const quantity = toFiniteNumber(item.quantity);
  const isPackageLine = (toFiniteNumber(item.stock_units_consumed) ?? 0) > 0;
  if (stockUnit && quantity !== null && !isPackageLine) {
    return `${formatAmount(quantity)} ${stockUnit}`;
  }

  return undefined;
}

/** Catálogo `units_of_measure`, por código en minúsculas. */
export type UnitCatalog = ReadonlyMap<
  string,
  { factor: number; /** Docena, par, ciento… */ isCount: boolean }
>;

function catalogUnit(units: UnitCatalog, code?: string | null) {
  return units.get(code?.trim().toLowerCase() ?? '');
}

/**
 * Quita la unidad anotada al vender cuando ya no equivale a la línea. Cancelar
 * unidades o editar la orden baja `quantity` y deja la anotación vieja: «750 g»
 * en una línea que quedó en 500. Sin ella la cascada usa la cantidad actual.
 * Una unidad que no está en el catálogo no se puede comprobar y también se quita.
 */
export function withCurrentSaleUnit<T extends TicketLineQuantitySource>(
  item: T,
  units: UnitCatalog,
): T {
  const factorOf = (code?: string | null) =>
    catalogUnit(units, code)?.factor;
  const saleFactor = factorOf(item.sale_unit_code_snapshot);
  const saleQuantity = toFiniteNumber(item.sale_quantity_snapshot);
  const weight = toFiniteNumber(item.weight) ?? 0;

  let isCurrent = false;
  if (saleFactor !== undefined && saleQuantity !== null) {
    if (weight > 0) {
      const inWeightUnit =
        (saleQuantity * saleFactor) / (factorOf(item.weight_unit || 'kg') ?? NaN);
      // `weight` se guarda con 3 decimales.
      isCurrent = Math.abs(inWeightUnit - weight) < 0.001;
    } else {
      // Factor 1: la línea se vendió con stock en la unidad base y el producto
      // cambió de unidad después, o no tiene unidad de stock.
      const stockFactors = [factorOf(item.products?.stock_uom?.code) ?? 1, 1];
      const quantity = toFiniteNumber(item.quantity);
      isCurrent = stockFactors.some(
        (factor) => toStockUnitsByFactor(saleQuantity, saleFactor, factor) === quantity,
      );
    }
  }
  return isCurrent
    ? item
    : { ...item, sale_unit_code_snapshot: null, sale_quantity_snapshot: null };
}

/**
 * La misma cascada para una PORCIÓN de la línea (lo despachado): conserva la
 * unidad en que se vendió, «0,25 lb» si salió la mitad de «0,5 lb».
 * `undefined` = la porción se imprime como siempre (solo el número).
 */
export function formatTicketPortionQuantity(
  item: TicketLineQuantitySource,
  portion: number,
): string | undefined {
  const sold = toFiniteNumber(item.quantity) ?? 0;
  if (portion <= 0 || sold <= 0) return undefined;
  const scale = (value: unknown): number | null => {
    const n = toFiniteNumber(value);
    return n === null ? null : (n * portion) / sold;
  };
  return formatTicketLineQuantity({
    ...item,
    quantity: portion,
    sale_quantity_snapshot: scale(item.sale_quantity_snapshot),
    weight: scale(item.weight),
  });
}

/**
 * `true` si lo pedido o lo despachado no completa la unidad de conteo en que se
 * vendió: 20 piezas de 2 docenas serían «1,667 doc», que nadie puede contar.
 * Entonces las dos columnas van en piezas (24 y 20) para poder compararlas.
 */
export function hasPartialCountUnit(
  item: TicketLineQuantitySource,
  dispatched: number,
  units: UnitCatalog,
): boolean {
  if (!catalogUnit(units, item.sale_unit_code_snapshot)?.isCount) return false;
  const saleQuantity = toFiniteNumber(item.sale_quantity_snapshot);
  const sold = toFiniteNumber(item.quantity) ?? 0;
  if (saleQuantity === null || sold <= 0) return false;
  return (
    !Number.isInteger(saleQuantity) ||
    !Number.isInteger((saleQuantity * dispatched) / sold)
  );
}

/**
 * Línea vendida por caja: «2 cajas ×6 (12 unidades)». La cantidad guardada
 * cuenta cajas y `stock_units_consumed` las unidades que salen. Si el producto
 * se guarda por peso o medida, el total lleva esa unidad: «(500 g)».
 * `undefined` = no es una caja y la línea se imprime como siempre.
 */
export function formatTicketLinePackage(
  item: TicketLineQuantitySource,
): string | undefined {
  const quantity = toFiniteNumber(item.quantity) ?? 0;
  const units = packagingStockUnits({
    weight: item.weight,
    stock_units_consumed: toFiniteNumber(item.stock_units_consumed),
  });
  if (units === null || quantity <= 0 || units <= quantity) return undefined;

  const stockUom = item.products?.stock_uom;
  const measure =
    stockUom?.dimension === 'count' ? undefined : stockUom?.code?.trim();
  const isMeasure = !!measure && !['unit', 'und'].includes(measure.toLowerCase());
  const perBox = units / quantity;
  const content = Number.isInteger(perBox)
    ? ` ×${formatAmount(perBox)}${isMeasure ? ` ${measure}` : ''}`
    : '';
  return `${formatAmount(quantity)} ${quantity === 1 ? 'caja' : 'cajas'}${content} (${formatAmount(units)} ${isMeasure ? measure : 'unidades'})`;
}

/**
 * Las cajas del tiquete de despacho. Si solo salió una parte, dice también lo
 * que salió: «3 cajas ×6 (18 unidades). Despachado: 1 caja ×6 (6 unidades)».
 */
export function formatTicketDispatchPackage(
  item: TicketLineQuantitySource,
  dispatched: number,
): string | undefined {
  const ordered = formatTicketLinePackage(item);
  const quantity = toFiniteNumber(item.quantity) ?? 0;
  if (!ordered || dispatched <= 0 || dispatched >= quantity) return ordered;
  const units = toFiniteNumber(item.stock_units_consumed) ?? 0;
  const sent = formatTicketLinePackage({
    ...item,
    quantity: dispatched,
    stock_units_consumed: (units * dispatched) / quantity,
  });
  return sent ? `${ordered}. Despachado: ${sent}` : ordered;
}

/**
 * QUI-1096 — precio unitario del tiquete con la unidad del precio guardada al
 * vender: "$25.000/kg" para 300 g a $25.000 el kilo, igual que el tiquete
 * original del POS. Sin snapshot (órdenes viejas o líneas por pieza) el precio
 * sale como siempre, sin sufijo.
 */
export function formatTicketUnitPrice(
  unitPrice: number,
  item: { price_unit_code_snapshot?: string | null },
): string {
  const priceUnit = item.price_unit_code_snapshot?.trim();
  const amount = `$${unitPrice.toLocaleString('es-CO')}`;
  return priceUnit ? `${amount}/${priceUnit}` : amount;
}
