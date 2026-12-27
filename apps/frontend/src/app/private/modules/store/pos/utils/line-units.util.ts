
/**
 * Cuántas "unidades de precio" cobra una línea del carrito — QUI-648.
 *
 * El POS guarda `quantity` SIEMPRE en la unidad mínima del producto (mm, g, ml,
 * unidad), igual que `order_items.quantity`. Lo que cambia es cuántas de esas
 * unidades cubre el precio publicado:
 *
 *   total = finalPrice × quantity / price_unit_quantity
 *
 * que es exactamente la fórmula del servidor
 * (`apps/backend/src/domains/store/products/services/price-unit.util.ts`).
 * Con `price_unit_quantity = 1` —la inmensa mayoría del catálogo— la fórmula
 * colapsa a `finalPrice × quantity`, que es la aritmética histórica: ninguna
 * línea existente cambia de total.
 *
 * Dos exclusiones, ambas espejo del backend:
 *  - Línea de PESO legado (`is_weight_product`): `quantity` es 1 y el peso
 *    capturado es el multiplicador. Se conserva para no reescribir las ventas
 *    que ya viven así.
 *  - Línea con PRESENTACIÓN aplicada: ahí el precio es el del paquete completo
 *    y `quantity` cuenta paquetes; volver a dividir cobraría de menos.
 *
 * EL CRITERIO DE EXCLUSIÓN ES EL EMPAQUE, NO "LA LÍNEA TRAE TARIFA".
 *
 * `price_tiers` cumple dos papeles y solo uno saca la escala de la ecuación:
 *  - PRESENTACIÓN (`kind='sale_unit'`, "Rollo 20 m", empaque > 1): cambia la
 *    MAGNITUD de `quantity` —pasa a contar paquetes— y el precio publicado ya
 *    es el del paquete entero.
 *  - TARIFA DE CLIENTE (`kind='customer_tier'`, "Mayorista"): cambia solo el
 *    NÚMERO del precio, que sigue expresado por unidad de precio. La escala del
 *    producto aplica igual que sin tarifa.
 *
 * Preguntar por `applied_price_tier_id` confundía las dos y dejaba sin dividir
 * a las líneas con tarifa de cliente: 2 m de un cable a $4.500 el metro
 * (`quantity = 2000`, escala 1000) mostraban **$9.000.000** en el carrito, y el
 * backend rechazaba la venta con "El producto no permite editar el precio en
 * POS" porque el precio unitario derivado no cuadraba con el catálogo. Con eso,
 * ningún producto con escala se podía vender con tarifa de cliente aplicada.
 *
 * Por eso el criterio es `packSize > 1`, espejo exacto de
 * `isPresentationAtIndex` en
 * `apps/backend/src/domains/store/products/services/price-unit.util.ts`.
 */

/** Vista mínima de una línea para resolver su multiplicador. */
export interface LineUnitsInput {
  quantity: number;
  weight?: number;
  weight_unit?: string;
  is_weight_product?: boolean;
  /**
   * Tarifa aplicada. NO decide si la escala aplica —ver el encabezado—: se lee
   * solo para identificar la línea. El criterio es el empaque.
   */
  applied_price_tier_id?: number | null;
  /** Bandera que el resolver mantiene en sincronía con `units_per_package`. */
  is_package_unit?: boolean;
  /**
   * Empaque resuelto de la tarifa aplicada (cascada
   * `override_units_per_package ?? tier.units_per_package`). Con > 1 la línea
   * es una PRESENTACIÓN y `quantity` cuenta paquetes.
   */
  units_per_package?: number | null;
  price_unit_quantity?: number | null;
  sale_unit_code?: string | null;
  /**
   * QUI-1096 — unidad en la que está expresado el precio ("kg" aunque la línea
   * se pese en "g"). Viaja en el snapshot para que la reimpresión diga
   * "$25.000/kg" igual que el tiquete original.
   */
  price_unit_code?: string | null;
  stock_units_per_sale_unit?: number | null;
  /**
   * QUI-1080 ronda 2 — dimensión (`units_of_measure.dimension`) de la unidad
   * anotada en `sale_unit_code`: `mass`, `length`, `volume` o `count`. Decide
   * si la línea es MEDIBLE (ver `isMeasurableLine`).
   */
  sale_unit_dimension?: string | null;
  /**
   * PR #1062 ronda 4 (punto 2) — línea de peso legado: unidad y cantidad que
   * ELIGIÓ el cajero ("300 g"). Solo para el tiquete; el cobro sigue con
   * `weight` en la principal.
   */
  weighed_as?: WeighedAs | null;
  /**
   * Línea de peso legado: unidades de STOCK por cada unidad de `weight_unit`
   * (kg con stock en g ⇒ 1000). Solo se anota cuando el producto declara su
   * unidad de stock (`stock_uom`); `null` = sin unidad de stock conocida.
   */
  stock_units_per_weight_unit?: number | null;
}

/** Unidad y cantidad elegidas al pesar (puede diferir de la principal). */
export interface WeighedAs {
  code: string;
  amount: number;
}

/** Escala de precio saneada: entero > 1, o 1 (sin escala). */
export function resolvePriceUnitQuantity(value: unknown): number {
  const n = Number(value ?? 1);
  return Number.isFinite(n) && n > 1 ? Math.trunc(n) : 1;
}

/**
 * Empaque efectivo de la línea: entero > 1, o 1 (sin empaque). `units_per_package`
 * es la autoridad —es el número por el que se multiplica el stock consumido— y
 * `is_package_unit` es la bandera que el resolver mantiene en sincronía con él
 * (`isPackageUnit: packSize > 1`). Una bandera en `true` con empaque 1 o nulo NO
 * es una presentación: no hay paquete que contar.
 */
export function resolveLinePackSize(item: LineUnitsInput): number {
  const n = Number(item.units_per_package ?? 1);
  return Number.isFinite(n) && n > 1 ? n : 1;
}

/**
 * `true` cuando la tarifa aplicada es una PRESENTACIÓN: `quantity` cuenta
 * paquetes y el precio es el del paquete entero, así que la escala del producto
 * ya no aplica. Una tarifa de CLIENTE devuelve `false` — cambia el precio, no la
 * magnitud.
 */
export function isPresentationLine(item: LineUnitsInput): boolean {
  return resolveLinePackSize(item) > 1;
}

export const PRESENTATION_ON_TABLE_MESSAGE =
  'Las cajas y paquetes no se pueden agregar a una mesa. Agrega las unidades sueltas o cóbralos en una venta aparte.';

/**
 * El código leído de la presentación, para enviarlo con la línea. Solo viaja
 * mientras la presentación siga puesta.
 */
export function scannedBarcodeOf(item: {
  applied_price_tier_id?: number | null;
  scanned_barcode?: string;
}): { scanned_barcode?: string } {
  return item.applied_price_tier_id != null && item.scanned_barcode
    ? { scanned_barcode: item.scanned_barcode }
    : {};
}

/**
 * Multiplicador monetario de la línea. Multiplicá `finalPrice` (o `unitPrice`)
 * por este valor para obtener el total (o la base gravable) de la línea.
 */
export function resolveLineUnits(item: LineUnitsInput): number {
  const quantity = Number(item.quantity ?? 0) || 0;
  const weight = Number(item.weight ?? 0) || 0;
  if (item.is_weight_product && weight > 0) return weight;
  if (isPresentationLine(item)) return quantity;
  const scale = resolvePriceUnitQuantity(item.price_unit_quantity);
  return scale > 1 ? quantity / scale : quantity;
}

/**
 * Cantidad en la unidad que el cajero ve ("3" de "3 m"). El cajero nunca ve la
 * unidad mínima: la conversión a milímetros o gramos es interna.
 */
export function resolveSaleQuantity(item: LineUnitsInput): number {
  const quantity = Number(item.quantity ?? 0) || 0;
  const weight = Number(item.weight ?? 0) || 0;
  if (item.is_weight_product && weight > 0) return weight;
  const factor = Number(item.stock_units_per_sale_unit ?? 1) || 1;
  return factor > 1 ? quantity / factor : quantity;
}

/**
 * `true` cuando la línea anota una unidad de venta y debe MOSTRARSE en ella
 * ("3 m", "300 g", "2 docena") en vez de como un número suelto. Solo decide el
 * texto (cobro, pre-cuenta); el control de cantidad y el conteo de «Cantidad»
 * los decide `isMeasurableLine`.
 *
 * QUI-1080 — basta con que la línea anote su unidad (`sale_unit_code`); el
 * `> 0` solo descarta factores inválidos (0, NaN, negativos). Exigir factor > 1
 * dejaba fuera pesar en gramos con stock en gramos y precio por kilo
 * (factor 1): el carrito, el cobro y el tiquete decían "300" sin unidad.
 */
export function isSaleUnitLine(item: LineUnitsInput): boolean {
  return (
    !item.is_weight_product &&
    !!item.sale_unit_code &&
    Number(item.stock_units_per_sale_unit ?? 1) > 0
  );
}

/**
 * QUI-1096 — línea de balanza legada (`is_weight_product`) con peso: su
 * cantidad real es `weight` en `weight_unit`, no `quantity` (que vale 1).
 */
export function isLegacyWeightLine(item: LineUnitsInput): boolean {
  return !!item.is_weight_product && (Number(item.weight ?? 0) || 0) > 0;
}

/** Peso de la línea para guardarla en una orden; `{}` si no es de balanza. */
export function weightPayload(item: LineUnitsInput): { weight?: number; weight_unit?: string } {
  if (!isLegacyWeightLine(item)) return {};
  // El servidor admite 3 decimales.
  return {
    weight: Number(Number(item.weight).toFixed(3)),
    weight_unit: item.weight_unit?.trim() || 'kg',
  };
}

/** Dimensiones de unidad que se MIDEN (peso, longitud, volumen); `count` no. */
const MEASURABLE_DIMENSIONS: ReadonlySet<string> = new Set([
  'mass',
  'length',
  'volume',
]);

/** `true` cuando la dimensión de la unidad es peso, longitud o volumen. */
export function isMeasurableDimension(
  dimension: string | null | undefined,
): boolean {
  return !!dimension && MEASURABLE_DIMENSIONS.has(dimension);
}

/**
 * QUI-1080 ronda 2 (decisiones 15A/16A) — `true` cuando la línea se vendió en
 * una unidad MEDIBLE: peso legado (balanza antigua) o una unidad de venta cuya
 * dimensión es peso, longitud o volumen. Decide por la DIMENSIÓN del catálogo
 * de unidades, nunca por el código en texto.
 *
 *  - Medible ("300 g", "3 m"): el carrito muestra el botón con la unidad (la
 *    cantidad se edita en el modal) y la fila «Cantidad» cuenta 1.
 *  - Por unidad (`count`: caja, docena, par, und): botones +/- y la fila
 *    «Cantidad» suma sus unidades reales (2 docenas = 24). Cubre el producto
 *    con unidad adicional reeditado a "und", que perdía los +/-. Caja y
 *    docena (factor > 1) van en su unidad de venta: ver
 *    `resolveCountSaleUnitFactor` (decisión 28A).
 */
export function isMeasurableLine(item: LineUnitsInput): boolean {
  if (item.is_weight_product) return true;
  if (!isSaleUnitLine(item)) return false;
  const dimension = resolveSaleUnitDimension(item);
  if (dimension) return isMeasurableDimension(dimension);
  // QUI-1080 ronda 4 (P3.1) — línea sin dimensión y con un código que el
  // catálogo no conoce: la regla de develop (factor > 1 → botón de unidad).
  return Number(item.stock_units_per_sale_unit ?? 1) > 1;
}

/**
 * QUI-1080 ronda 4 (P3.1) — dimensión de los códigos del catálogo
 * `units_of_measure` (migración 20260811100100). Solo sirve para inferir la
 * dimensión de las líneas guardadas en localStorage ANTES de que el carrito
 * anotara `sale_unit_dimension`: un carrito viejo con "3 m" o "300 g" no debe
 * caer en la rama de caja/docena ni en el stepper de piezas.
 */
const LEGACY_DIMENSION_BY_CODE: Readonly<Record<string, string>> = {
  mg: 'mass',
  g: 'mass',
  kg: 'mass',
  lb: 'mass',
  arroba: 'mass',
  qq: 'mass',
  ton: 'mass',
  ml: 'volume',
  l: 'volume',
  m3: 'volume',
  gal: 'volume',
  mm: 'length',
  cm: 'length',
  m: 'length',
  km: 'length',
  in: 'length',
  ft: 'length',
  yd: 'length',
  unit: 'count',
  und: 'count',
  par: 'count',
  med_doc: 'count',
  doc: 'count',
  docena: 'count',
  caja: 'count',
  ciento: 'count',
  millar: 'count',
};

/**
 * Dimensión de la unidad de venta de la línea: la anotada al agregarla o, en
 * un carrito restaurado sin ella, la inferida por el código. `null` cuando no
 * se puede saber.
 */
export function resolveSaleUnitDimension(
  item: LineUnitsInput,
): string | null {
  if (item.sale_unit_dimension) return item.sale_unit_dimension;
  const code = (item.sale_unit_code ?? '').trim().toLowerCase();
  return LEGACY_DIMENSION_BY_CODE[code] ?? null;
}

/**
 * QUI-1080 ronda 3 (decisión 28A) — factor de la unidad de venta "por unidad"
 * (caja, docena): la línea anota una unidad de venta con factor > 1 que NO es
 * medible. Esas líneas se muestran y se editan SIEMPRE en su unidad de venta:
 * el +/- del carrito suma o resta UNA (12 piezas por docena) y todo el flujo
 * dice "2 docena". Devuelve 1 en el resto —medibles, unidad simple, "und"
 * reeditada con factor 1, presentaciones—, donde el +/- sigue de a 1.
 */
export function resolveCountSaleUnitFactor(item: LineUnitsInput): number {
  if (!isSaleUnitLine(item) || isMeasurableLine(item)) return 1;
  const factor = Number(item.stock_units_per_sale_unit ?? 1);
  return Number.isFinite(factor) && factor > 1 ? factor : 1;
}

/** `true` cuando la línea es caja/docena (ver `resolveCountSaleUnitFactor`). */
export function isCountSaleUnitLine(item: LineUnitsInput): boolean {
  return resolveCountSaleUnitFactor(item) > 1;
}

/**
 * QUI-1080 ronda 4 (P2.1) — `true` cuando la caja/docena lleva un número
 * ENTERO de unidades de venta (24 piezas = 2 docenas). Una línea que quedó en
 * 30 piezas (recorte al stock, cambio de tarifa, fracción capturada en el
 * modal) devuelve `false`: el carrito la edita en piezas, de a 1, para no
 * mostrar «2,5» en el stepper ni arrastrar la fracción con el +/- (3,5 → 42).
 * Así no se pierde ni se inventa ninguna pieza y el total no cambia.
 */
export function isWholeSaleUnitCount(item: LineUnitsInput): boolean {
  const factor = resolveCountSaleUnitFactor(item);
  const quantity = Number(item.quantity ?? 0) || 0;
  return factor > 1 && quantity > 0 && quantity % factor === 0;
}

/**
 * QUI-1080 ronda 3 (28A) — lo que marca el stepper (docenas) a la unidad
 * mínima que guarda `quantity` (piezas): 3 docenas = 36. Es lo único que
 * cambia; el carrito recalcula totales e inventario con `quantity`, igual que
 * siempre. Con factor 1 devuelve el mismo número.
 */
export function countSaleUnitsToStock(
  item: LineUnitsInput,
  saleUnits: number,
): number {
  const factor = resolveCountSaleUnitFactor(item);
  return Math.round(Number((saleUnits * factor).toFixed(6)));
}

/**
 * QUI-978 — snapshot de la unidad de venta que viaja al backend al cobrar o al
 * guardar la orden, y queda en `order_items.sale_unit_code_snapshot` /
 * `sale_quantity_snapshot`. Con eso el detalle de la orden y el ticket
 * reimpreso dicen "300 g" en vez de "300".
 *
 * QUI-1096 — también anota `price_unit_code` (la unidad del PRECIO, "kg") para
 * que la reimpresión diga "$25.000/kg" igual que el tiquete original. Misma
 * regla del tiquete: en la balanza legada es `weight_unit` (o "kg"); en las
 * demás, solo la explícita de la línea, nunca la de venta ("$25.000/g").
 *
 * Devuelve `{}` cuando la línea no tiene unidad que anotar: el spread en el
 * payload no agrega llaves y las líneas de pieza siguen idénticas.
 */
export function resolveSaleUnitSnapshot(item: LineUnitsInput): {
  sale_unit_code?: string;
  sale_quantity?: number;
  price_unit_code?: string;
} {
  // Balanza legada: el cobro viaja con `weight` + `weight_unit` (principal);
  // el snapshot solo anota la unidad ELEGIDA para que el tiquete diga
  // "300 g" y no "0,3 kg" (PR #1062 ronda 4, punto 2).
  const weight = Number(item.weight ?? 0) || 0;
  if (item.is_weight_product && weight > 0) {
    const priceUnit = { price_unit_code: item.weight_unit?.trim() || 'kg' };
    const chosen = item.weighed_as;
    const code = chosen?.code?.trim();
    const amount = Number(chosen?.amount);
    if (!code || !(amount > 0)) return priceUnit;
    return {
      sale_unit_code: code,
      sale_quantity: Number(amount.toFixed(6)),
      ...priceUnit,
    };
  }
  const code = item.sale_unit_code?.trim();
  if (!code) return {};
  // Sin `isSaleUnitLine`: vender en gramos con stock en gramos tiene factor 1
  // y también debe quedar anotado ("300 g"). El DTO admite 6 decimales.
  const saleQuantity = Number(resolveSaleQuantity(item).toFixed(6));
  const priceUnitCode = item.price_unit_code?.trim();
  return {
    sale_unit_code: code,
    sale_quantity: saleQuantity,
    ...(priceUnitCode ? { price_unit_code: priceUnitCode } : {}),
  };
}

/** "300", "2,35": separadores es-CO, hasta 3 decimales, sin ceros de relleno. */
export function formatSaleAmount(value: number | null | undefined): string {
  const n = Number(value ?? 0) || 0;
  return Number.isInteger(n)
    ? n.toLocaleString('es-CO')
    : n.toLocaleString('es-CO', { maximumFractionDigits: 3 });
}

/** "3 m", "2,35 kg", "4". Hasta 3 decimales, sin ceros de relleno. */
export function formatSaleQuantity(item: LineUnitsInput): string {
  const text = formatSaleAmount(resolveSaleQuantity(item));
  const unit = item.is_weight_product
    ? item.weight_unit || 'kg'
    : item.sale_unit_code;
  return unit ? `${text} ${unit}` : text;
}

/**
 * Unidades de STOCK que consume la línea, o `null` cuando son las mismas que
 * `quantity` (el backend cae a `stock_units_consumed ?? quantity`). Viaja en
 * `stock_units_consumed` del cobro, pero en una línea de PESO el servidor lo
 * recalcula con la unidad de stock del producto y solo lo usa para contrastar:
 * aquí sirve para mostrar y para contar seriales, con la misma regla.
 *
 *  - PESO legado: `quantity` es 1 y el peso es solo el multiplicador
 *    monetario. Se convierte `weight` a la unidad de stock declarada
 *    (0,180 kg con stock en g ⇒ 180). Nunca 0 con peso > 0: si redondea a 0
 *    (stock en kg y pesada < 0,5 kg) se cuenta 1. Sin factor conocido
 *    devuelve `null` y la línea conserva el histórico (1 por pesada; qué
 *    unidad de stock tiene un producto de peso SIN `stock_uom` es una
 *    decisión de producto pendiente).
 *  - PRESENTACIÓN (empaque > 1): `quantity` cuenta paquetes ⇒ paquetes × empaque.
 *  - Unidad de VENTA (`stock_units_per_sale_unit > 1`, "3 m"): `quantity` YA
 *    está en la unidad mínima (3000 mm, ver el encabezado). Multiplicarla otra
 *    vez por el factor inflaba el número ×1000 (180 g ⇒ 180 000) y el motor de
 *    promociones lo leía como 180 000 paquetes. No hay nada que convertir.
 */
export function resolveStockUnitsConsumed(item: LineUnitsInput): number | null {
  const weight = Number(item.weight ?? 0) || 0;
  if (item.is_weight_product && weight > 0) {
    const factor = Number(item.stock_units_per_weight_unit ?? 0);
    if (!Number.isFinite(factor) || factor <= 0) return null;
    // Mismo cálculo que el servidor (`weight-stock-units.util.ts`): el
    // `toFixed(6)` evita que 0,9995 × 1000 = 999,4999… redondee a 999.
    const converted = Math.round(Number((weight * factor).toFixed(6)));
    return Number.isFinite(converted) ? Math.max(1, converted) : null;
  }
  const packSize = resolveLinePackSize(item);
  if (packSize > 1) return (Number(item.quantity ?? 0) || 0) * packSize;
  return null;
}

/**
 * Cantidad con la que la línea acumula tramos de promoción, la misma que cuenta
 * el servidor (`promotion-engine.service.ts`, `toSaleUnits`): paquetes × empaque
 * en una caja; 1 en una pesada; y en el resto, unidades de PRECIO enteras: 3.000
 * mm de un cable por metro son 3 y 2,5 metros son 2. Menos de una se cuenta tal
 * cual. Una lista de precios de cliente no cambia nada.
 */
export function resolvePromotionTierQuantity(item: LineUnitsInput): number {
  const quantity = Number(item.quantity ?? 0) || 0;
  if (isLegacyWeightLine(item)) return quantity;
  const packSize = resolveLinePackSize(item);
  if (packSize > 1) return quantity * packSize;
  const units = quantity / resolvePriceUnitQuantity(item.price_unit_quantity);
  return units >= 1 ? Math.floor(units) : units;
}

/**
 * QUI-1080 — número de la fila «Cantidad» del resumen de cobro. SOLO
 * presentación: `summary.totalItems` (suma de `quantity`) no cambia.
 *
 * Sumar `quantity` mezcla gramos con piezas (300 g de carne + 2 gaseosas =
 * "302"). Decisión 16A: cada línea MEDIBLE (`isMeasurableLine`) cuenta 1
 * artículo; las demás suman sus unidades reales — `quantity`, o paquetes ×
 * empaque en una presentación (2 docenas = 24). Carne + 2 gaseosas = 3.
 */
export function countSummaryQuantity(
  items: readonly LineUnitsInput[] | null | undefined,
): number {
  return (items ?? []).reduce(
    (sum, item) =>
      sum +
      (isMeasurableLine(item)
        ? 1
        : (Number(item.quantity ?? 0) || 0) * resolveLinePackSize(item)),
    0,
  );
}
