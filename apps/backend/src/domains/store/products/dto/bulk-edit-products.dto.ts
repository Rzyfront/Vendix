import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
  ValidationArguments,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  BookingMode,
  PriceAdjustmentOp,
  PricingType,
  ProductState,
  ProductType,
  ProductUsageNature,
  ServiceModality,
  ServicePricingType,
} from './product-enums';
import { SaleUomDto } from './sale-uom.dto';
import type { ErrorCodeEntry } from '@common/errors/error-codes';
import { VendixHttpException } from '@common/errors/vendix-http.exception';

// ===========================================================================
// Mapa impuesto incluido/agregado — CP-impuesto-incluido-agregado (A.2, ADR-01)
// ===========================================================================
//
// ESTE archivo (y NO el barrel `./index`) es la casa de los helpers del mapa.
// `index.ts` hace `export *` de este módulo, así que importar valores DESDE el
// barrel crearía el ciclo que `product-enums.ts` documenta (swc iza el
// `export *` y el importador recibiría `undefined`). La dirección aquí es
// hoja: este módulo solo importa de `./product-enums` y de `@common/errors`.
//
// El registro central de códigos (`src/common/errors/error-codes.ts`) lo owns
// otro agente del run paralelo: `PROD_TAXMAP_001` vive aquí temporalmente con
// el MISMO shape (`ErrorCodeEntry`: code + httpStatus 400 + devMessage) para
// no bloquear A.2. Cuando se promueva al registro, este const se elimina y los
// lanzamientos pasan a `ErrorCodes.PROD_TAXMAP_001` sin cambiar ni el `code`
// ni el `httpStatus` que ven clientes y specs.

/**
 * Entrada local de error para `tax_inclusive_map`. Ver el bloque de arriba
 * para por qué no está (todavía) en el registro central.
 */
export const PROD_TAXMAP_001: ErrorCodeEntry = {
  code: 'PROD_TAXMAP_001',
  httpStatus: 400,
  devMessage: 'El mapa de impuestos incluidos contiene valores inválidos',
};

/**
 * Normalizador de claves para `@Transform()` sobre `tax_inclusive_map`
 * (F-025). JSON solo tiene claves string: `{"19": true}` debe resolverse como
 * la categoría 19, no como una clave fantasma.
 *
 * - Clave con valor numérico entero (`"19"`, `"19.0"`) ⇒ forma canónica
 *   (`"19"`). Si dos claves colisionan al canonicalizar, gana la última.
 * - Clave no entera (`"abc"`, `"1.5"`) ⇒ SE CONSERVA TAL CUAL para que el
 *   validador la rechace con 400 PROD_TAXMAP_001 (NaN=400 sin perder la
 *   evidencia del error).
 * - Los VALORES no se tocan: el booleano es ESTRICTO y `"true"` / `1` deben
 *   llegar intactos al validador para ser rechazados.
 * - No-objeto (`null`, array, string) ⇒ se devuelve tal cual: lo rechaza el
 *   validador del servicio con el mismo código, en vez del 400 genérico del
 *   `ValidationPipe` (que no lleva `error_code`).
 */
export function normalizeTaxInclusiveMapKeys(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [rawKey, v] of Object.entries(value)) {
    const n = Number(rawKey);
    const key = Number.isInteger(n) ? String(n) : rawKey;
    // `defineProperty`: una asignación directa perdería la clave `"__proto__"`
    // (setea el prototipo en vez de crear la entrada) y el validador nunca la
    // vería para rechazarla con PROD_TAXMAP_001.
    Object.defineProperty(out, key, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Default canónico del catálogo (F-012): categoría ?? primera tasa ?? false.
 * El histórico es `false` (agregado, sin cambio de totales).
 */
export function resolveCatalogInclusiveDefault(cat: {
  is_inclusive?: boolean | null;
  tax_rates?: Array<{ is_inclusive?: boolean | null }>;
}): boolean {
  return cat.is_inclusive ?? cat.tax_rates?.[0]?.is_inclusive ?? false;
}

/**
 * Resolvedor compartido create/update/bulk (F-027): el mapa gana; sin entrada
 * rige el default del catálogo. NO implementa "preservar": eso lo decide el
 * llamador comparando contra la asignación existente (solo update y bulk-ADD
 * tienen con qué comparar; create siempre hereda).
 */
export function resolveIsInclusive(
  catId: number,
  map: Record<string, boolean> | Map<number, boolean> | undefined,
  catalogDefault: boolean,
): boolean {
  if (map instanceof Map) return map.get(catId) ?? catalogDefault;
  return map?.[String(catId)] ?? catalogDefault;
}

/**
 * Validador del mapa (F-026, F-035). Puro: no toca base. El scope tienda/org
 * se hereda de la validación de `tax_category_ids` porque el mapa es
 * SUBCONJUNTO de esos ids (toda clave fuera de ellos ⇒ 400 aquí mismo, antes
 * de pisar la base).
 *
 * Regla cerrada (F-026):
 * - mapa ausente (`undefined`/`null`) ⇒ `undefined` (sin efecto).
 * - `tax_category_ids` ausente ⇒ el mapa SE IGNORA (`undefined`): el mapa
 *   solo anota ids del mismo payload, nunca crea asignaciones por sí solo.
 * - no-objeto, clave no-entera-positiva, valor no-booleano-estricto, o clave
 *   fuera de `tax_category_ids` ⇒ 400 PROD_TAXMAP_001.
 * - entrada FALTANTE ⇒ no es error: quien resuelve hereda o preserva
 *   (matriz F-034).
 */
export function validateTaxInclusiveMap(
  map: unknown,
  taxCategoryIds: number[] | undefined,
): Map<number, boolean> | undefined {
  if (map === undefined || map === null) return undefined;
  if (taxCategoryIds === undefined) return undefined;
  if (typeof map !== 'object' || Array.isArray(map)) {
    throw new VendixHttpException(
      PROD_TAXMAP_001,
      'tax_inclusive_map debe ser un objeto { tax_category_id: boolean }',
    );
  }
  const out = new Map<number, boolean>();
  for (const [rawKey, v] of Object.entries(map)) {
    const n = Number(rawKey);
    if (!Number.isInteger(n) || n <= 0) {
      throw new VendixHttpException(
        PROD_TAXMAP_001,
        `Clave inválida en tax_inclusive_map: "${rawKey}". Usa el id entero positivo de la categoría.`,
        { key: rawKey },
      );
    }
    if (typeof v !== 'boolean') {
      throw new VendixHttpException(
        PROD_TAXMAP_001,
        `Valor inválido en tax_inclusive_map para la categoría ${n}: debe ser boolean estricto (true/false).`,
        { tax_category_id: n },
      );
    }
    if (!taxCategoryIds.includes(n)) {
      throw new VendixHttpException(
        PROD_TAXMAP_001,
        `La categoría ${n} del mapa no está en tax_category_ids de la petición.`,
        { tax_category_id: n },
      );
    }
    out.set(n, v);
  }
  return out;
}

/**
 * Forma sintáctica de una subcuenta PUC colombiana (`products.account_code`).
 * Solo dígitos, 4 a 20. Definida aquí (módulo hoja) y re-exportada por el barrel
 * `./index` (que hace `export *` de este archivo) para no romper imports ni
 * crear el ciclo del barrel. La documentación completa vive junto a su uso en
 * `UpdateProductDto`.
 */
export const PUC_ACCOUNT_CODE_REGEX = /^[0-9]{4,20}$/;

export const PUC_ACCOUNT_CODE_MESSAGE =
  'La cuenta contable debe ser un código PUC numérico de 4 a 20 dígitos (por ejemplo 413550). No admite puntos, guiones ni espacios.';

/**
 * Tope duro de productos por lote. El `ValidationPipe` global lo aplica vía
 * `@ArrayMaxSize`, y el endpoint de ids por filtro lo reutiliza para marcar
 * `capped` en vez de truncar la selección en silencio.
 */
export const MAX_BULK_EDIT_IDS = 100;

/** Estado de una fila dentro de un preview o de una aplicación de lote. */
export type BulkEditItemStatus = 'ok' | 'warning' | 'error';

/**
 * Subconjunto ESCALAR de `UpdateProductDto` habilitado para edición masiva.
 * Cada campo replica exactamente los decoradores que tiene en
 * `UpdateProductDto`, porque el servicio de bulk delega en
 * `ProductsService.update()` y no debe aceptar valores que ese `update()`
 * rechazaría fila por fila.
 *
 * El `ValidationPipe` global corre con `whitelist: true` y
 * `forbidNonWhitelisted: true` (`apps/backend/src/main.ts:57-65`), así que este
 * contrato es cerrado: cualquier propiedad no declarada aquí devuelve 400.
 *
 * EXCLUIDOS DELIBERADAMENTE (no añadir sin revisar el motivo):
 * - `sku`, `slug`, `barcode`: tienen `@@unique([store_id, …])`
 *   (`apps/backend/prisma/schema.prisma:1607-1609`); aplicar el mismo valor a N
 *   productos colisiona. `scale_code` (código de balanza) es único por tienda
 *   igual que sku/barcode, así que tampoco se edita en bloque.
 * - `stock_quantity`, `stock_by_location`, `stock_transfer_mode`,
 *   `variant_removal_stock_mode`: disparan `StockLevelManager.updateStock()`,
 *   que escribe `inventory_movements`.
 * - `image_urls`, `images`: el update borra objetos de S3 de forma irreversible.
 * - `variants`: reescribe la matriz de variantes del producto.
 * - `name`, `description`: no tiene sentido darle el mismo nombre o la misma
 *   descripción a N productos.
 * - `category_ids`, `brand_id`, `tax_category_ids`: NO viajan crudos. Se
 *   editan con acciones de modo EXPLÍCITO (`category_action`, `brand_action`,
 *   `tax_category_action`); el backend nunca asume un modo (QUI-753).
 * - `enabled_price_tier_ids`: NO viaja crudo; se edita con la acción
 *   relacional `price_tier_action` (añadir / quitar / reemplazar).
 */
export enum RelationalActionMode {
  ADD = 'add',
  REMOVE = 'remove',
  REPLACE = 'replace',
}

export class BulkRelationalTaxActionDto {
  @IsEnum(RelationalActionMode, {
    message: 'El modo de operación debe ser add, remove o replace',
  })
  mode: RelationalActionMode;

  @IsArray()
  @ArrayNotEmpty({
    message: 'Debes seleccionar al menos una categoría de impuesto',
  })
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];

  /**
   * Mapa opcional catId → is_inclusive, con semántica POR MODO (F-017, FB-03).
   * Sin decoradores de validación a propósito: TODA violación (forma, claves,
   * boolean no estricto, reglas por modo) la rechaza el servicio con 400
   * PROD_TAXMAP_001, que el `ValidationPipe` no puede emitir.
   *
   * - ADD: la entrada explícita gana también sobre categorías ya asignadas;
   *   sin entrada, la ya asignada conserva su flag y la nueva hereda el
   *   default del catálogo.
   * - REPLACE: cada id toma su entrada; la ausente hereda el catálogo.
   * - REMOVE: PROHIBIDO (cualquier mapa, incluso `{}`, ⇒ 400): quitar la
   *   categoría elimina su flag con ella.
   */
  @IsOptional()
  @Transform(({ value }) => normalizeTaxInclusiveMapKeys(value))
  tax_inclusive_map?: Record<string, boolean>;
}

/**
 * Acción relacional sobre las tarifas (`product_price_tier_assignments`).
 *
 * Mismo shape que la de impuestos, sin mapa. La resolución por producto es
 * compartida entre preview y apply (`resolveBulkPriceTierTarget`):
 * - ADD: unión con las tarifas actuales.
 * - REMOVE: diferencia; ids que el producto no tiene no son error.
 * - REPLACE: exactamente `ids`.
 *
 * Duplicados, tarifas inexistentes, de otra tienda o inactivas (en ADD y
 * REPLACE) ⇒ 400 PROD_VALIDATE_001 para TODO el lote (ver el servicio).
 */
export class BulkRelationalPriceTierActionDto {
  @IsEnum(RelationalActionMode, {
    message: 'El modo de operación debe ser add, remove o replace',
  })
  mode: RelationalActionMode;

  @IsArray()
  @ArrayNotEmpty({
    message: 'Debes seleccionar al menos una tarifa',
  })
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];
}

/**
 * Acción relacional sobre las categorías (`product_categories`, M-N) — QUI-753.
 *
 * - ADD: unión con las categorías actuales (no duplica filas).
 * - REMOVE: diferencia; ids que el producto no tiene no son error.
 * - REPLACE: exactamente `ids` (destructivo: la UI lo marca así).
 *
 * Duplicados, categorías inexistentes o de otra tienda ⇒ 400 PROD_VALIDATE_001
 * para TODO el lote; en ADD y REPLACE tampoco se admiten archivadas.
 */
export class BulkRelationalCategoryActionDto {
  @IsEnum(RelationalActionMode, {
    message: 'El modo de operación debe ser add, remove o replace',
  })
  mode: RelationalActionMode;

  @IsArray()
  @ArrayNotEmpty({ message: 'Debes seleccionar al menos una categoría' })
  @ArrayMaxSize(100, { message: 'Máximo 100 categorías por operación' })
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Type(() => Number)
  ids: number[];
}

/** Modos de la marca (FK escalar `products.brand_id`). */
export enum BrandActionMode {
  SET = 'set',
  CLEAR = 'clear',
}

/**
 * En SET falta elegir la marca; en CLEAR sobra el id (mismo texto que el
 * servicio), para que `{ mode: 'clear', id: 0 }` no pida elegir una marca.
 */
function brandIdMessage(args: ValidationArguments): string {
  return (args.object as BulkBrandActionDto).mode === BrandActionMode.CLEAR
    ? 'Para quitar la marca no se envía id'
    : 'Debes elegir la marca a asignar';
}

/**
 * Acción sobre la marca — QUI-753. `set` exige `id` (marca de la tienda, no
 * archivada); `clear` deja el producto sin marca y no admite `id` (lo rechaza
 * el servicio con 400 PROD_VALIDATE_001).
 */
export class BulkBrandActionDto {
  @IsEnum(BrandActionMode, {
    message: 'El modo de la marca debe ser set o clear',
  })
  mode: BrandActionMode;

  @ValidateIf(
    (o: BulkBrandActionDto) =>
      o.mode === BrandActionMode.SET ||
      (o.id !== undefined && o.id !== null),
  )
  @IsInt({ message: brandIdMessage })
  @Min(1, { message: brandIdMessage })
  @Type(() => Number)
  id?: number | null;
}

/**
 * Instrucción RELATIVA sobre un campo de precio — QUI-754. El cálculo lo hace
 * el backend (`applyPriceAdjustment`), nunca el navegador.
 */
export class BulkPriceAdjustmentDto {
  @IsEnum(PriceAdjustmentOp, {
    message:
      'La operación debe ser increase_pct, decrease_pct, increase_amount o decrease_amount',
  })
  op: PriceAdjustmentOp;

  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El valor del ajuste debe ser un número con máximo 2 decimales' },
  )
  @Type(() => Number)
  @Min(0.01, { message: 'El valor del ajuste debe ser mayor que cero' })
  value: number;

  /** Redondeo opcional al múltiplo más cercano: 1 = unidad, 100 = centena. */
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El redondeo debe ser un número con máximo 2 decimales' },
  )
  @Type(() => Number)
  @Min(0.01, { message: 'El redondeo debe ser mayor que cero' })
  round_to?: number;
}

/**
 * Ajustes relativos por campo — QUI-754. «Fijar» sigue siendo el campo escalar
 * de siempre (`base_price`, …); mandar el campo fijo y su ajuste a la vez es
 * 400 PROD_VALIDATE_001.
 */
export class BulkPriceAdjustmentsDto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkPriceAdjustmentDto)
  base_price?: BulkPriceAdjustmentDto;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkPriceAdjustmentDto)
  cost_price?: BulkPriceAdjustmentDto;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkPriceAdjustmentDto)
  sale_price?: BulkPriceAdjustmentDto;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkPriceAdjustmentDto)
  profit_margin?: BulkPriceAdjustmentDto;
}

export class BulkEditableChangesDto {
  // ===== Impuestos =====
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkRelationalTaxActionDto)
  tax_category_action?: BulkRelationalTaxActionDto;

  // ===== Tarifas (multi-tarifa) =====
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkRelationalPriceTierActionDto)
  price_tier_action?: BulkRelationalPriceTierActionDto;

  // ===== Categorías y marca (QUI-753) =====
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkRelationalCategoryActionDto)
  category_action?: BulkRelationalCategoryActionDto;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkBrandActionDto)
  brand_action?: BulkBrandActionDto;

  // ===== Ajustes relativos de precio (QUI-754) =====
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkPriceAdjustmentsDto)
  price_adjustments?: BulkPriceAdjustmentsDto;

  // ===== Tipo y estado =====
  @IsOptional()
  @IsEnum(ProductType)
  product_type?: ProductType;

  @IsOptional()
  @IsEnum(ProductState)
  state?: ProductState;

  @IsOptional()
  @IsEnum(PricingType)
  pricing_type?: PricingType;

  // ===== Flags de la suite restaurante =====
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_sellable?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_ingredient?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_combo?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_batch_produced?: boolean;

  // ===== Inventario (solo flags: las cantidades quedan fuera) =====
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  track_inventory?: boolean;

  // ===== Reposición (umbrales, no stock) =====
  // Son umbrales de alerta/compra: NO mueven existencias ni escriben
  // `inventory_movements`. Null o '' = limpiar el umbral.
  @IsOptional()
  @IsInt({ message: 'El stock mínimo debe ser un número entero' })
  @Transform(({ value }) => (value === null || value === '' || value === undefined ? null : Number(value)))
  @Min(0, { message: 'El stock mínimo no puede ser negativo' })
  min_stock_level?: number | null;

  @IsOptional()
  @IsInt({ message: 'El stock máximo debe ser un número entero' })
  @Transform(({ value }) => (value === null || value === '' || value === undefined ? null : Number(value)))
  @Min(0, { message: 'El stock máximo no puede ser negativo' })
  max_stock_level?: number | null;

  @IsOptional()
  @IsInt({ message: 'El punto de reorden debe ser un número entero' })
  @Transform(({ value }) => (value === null || value === '' || value === undefined ? null : Number(value)))
  @Min(0, { message: 'El punto de reorden no puede ser negativo' })
  reorder_point?: number | null;

  @IsOptional()
  @IsInt({ message: 'La cantidad de reorden debe ser un número entero' })
  @Transform(({ value }) => (value === null || value === '' || value === undefined ? null : Number(value)))
  @Min(0, { message: 'La cantidad de reorden no puede ser negativa' })
  reorder_quantity?: number | null;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_serial_numbers?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_batch_tracking?: boolean;

  /** Subcuenta PUC de ingreso. Null = limpiar (vuelve a la cuenta por defecto). */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(PUC_ACCOUNT_CODE_REGEX, { message: PUC_ACCOUNT_CODE_MESSAGE })
  account_code?: string | null;

  /** Estación de cocina (KDS). Null = KDS por defecto de la tienda. */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  kds_id?: number | null;

  /** QUI-1278 — «Entrega por KDS». Null = según la tienda; true = Sí; false = No. */
  @IsOptional()
  @IsBoolean()
  kds_delivery?: boolean | null;

  /** QUI-1518 — «Incluir en la comanda». Null = según la tienda; true = Sí; false = No. */
  @IsOptional()
  @IsBoolean()
  paper_delivery?: boolean | null;

  // ===== Precios =====
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio base no puede ser negativo' })
  base_price?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio de costo no puede ser negativo' })
  cost_price?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El margen de ganancia no puede ser negativo' })
  profit_margin?: number;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_on_sale?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio de oferta no puede ser negativo' })
  sale_price?: number;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  allow_pos_price_override?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  has_multiple_price_tiers?: boolean;

  // ===== Ecommerce =====
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  available_for_ecommerce?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_featured?: boolean;

  // ===== Físico =====
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  @Min(0, { message: 'El peso no puede ser negativo' })
  weight?: number;

  @IsOptional()
  @IsObject()
  dimensions?: {
    length: number;
    width: number;
    height: number;
  };

  // ===== UoM (FKs al catálogo global units_of_measure) =====
  // `purchase_to_stock_factor` SÍ entra, con una regla: el backend deriva el
  // factor de `factor_to_base` del catálogo cuando la pareja de unidades
  // efectiva es de la misma dimensión, así que en ese caso la fila se marca
  // error (se cambian las unidades, no el factor). Solo se aplica tal cual
  // cuando no hay pareja de UoM o es "contenido por envase" (count→mass/volume).
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  stock_uom_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El factor de compra debe ser un entero de al menos 1' })
  purchase_to_stock_factor?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  purchase_uom_id?: number;

  /**
   * Escala del precio: unidades de stock que cubre `base_price`. Editarla en
   * masa es lo que permite pasar un catálogo entero de "por unidad" a "por
   * metro" sin abrir producto por producto.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El precio debe cubrir al menos una unidad de stock' })
  price_unit_quantity?: number;

  // ===== Reservas / domicilio / venta suelta =====
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0)
  @Max(10080)
  buffer_minutes?: number;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_eligible_for_home_service?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  offer_loose_unit?: boolean;

  // ===== Servicio =====
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'La duración del servicio debe ser al menos 1 minuto' })
  service_duration_minutes?: number;

  /**
   * QUI-1122 — unidad en la que se escribió la duración (minute/hour/day).
   * Viaja junto a `service_duration_minutes` (= número entero × factor) para
   * que cada servicio reabra exactamente como se escribió.
   */
  @IsOptional()
  @IsIn(['minute', 'hour', 'day'], {
    message: 'La unidad de la duración debe ser minute, hour o day',
  })
  service_duration_unit?: 'minute' | 'hour' | 'day';

  @IsOptional()
  @IsEnum(ServiceModality)
  service_modality?: ServiceModality;

  @IsOptional()
  @IsEnum(ServicePricingType)
  service_pricing_type?: ServicePricingType;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_booking?: boolean;

  @IsOptional()
  @IsEnum(BookingMode)
  booking_mode?: BookingMode;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_recurring?: boolean;

  @IsOptional()
  @IsString()
  service_instructions?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10080)
  @Type(() => Number)
  preparation_time_minutes?: number;

  // ===== Consulta =====
  @IsOptional()
  @IsBoolean()
  is_consultation?: boolean;

  @IsOptional()
  @IsBoolean()
  send_preconsultation?: boolean;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  consultation_template_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  preconsultation_template_id?: number;

  // QUI-1410 — mismos decoradores que `UpdateProductDto`.

  // ===== Uso del producto =====
  @IsOptional()
  @IsEnum(ProductUsageNature)
  usage_nature?: ProductUsageNature;

  // ===== Impuestos: exclusión de IVA y categoría fiscal =====
  // La columna no admite nulos: `null` es «no lo cambies».
  @Transform(({ value }) => value ?? undefined)
  @IsOptional()
  @IsBoolean()
  iva_excluded?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  fiscal_category_code?: string | null;

  // ===== Dónde se produce =====
  /**
   * Dónde se produce (producible): `kitchen` = Cocina (Producción), `plant` =
   * Planta. `null` = lo decide la industria de la tienda. Obligatorio en
   * tiendas restaurante + manufactura para productos producidos por lote.
   */
  @IsOptional()
  @IsIn(['kitchen', 'plant'])
  production_site?: 'kitchen' | 'plant' | null;

  /** Planta concreta cuando `production_site = plant`; `null` = planta principal. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  production_plant_id?: number | null;

  // ===== Unidades de venta y conversión =====
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => SaleUomDto)
  sale_uoms?: SaleUomDto[];

  /**
   * Autorización explícita para convertir existencias, reservas, capas de
   * costo, lotes y recetas al cambiar `stock_uom_id` en un producto que ya
   * opera. Sin este flag el cambio se rechaza: convertir en silencio
   * multiplicaría el inventario sin que nadie lo pidiera.
   */
  @IsOptional()
  @IsIn(['convert'])
  stock_uom_conversion?: 'convert';

  // ===== Alquiler, estación y agenda =====
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_station?: boolean;

  @IsOptional()
  @IsIn(['fixed_price', 'station_rate'], { message: 'El modo de precio del alquiler debe ser precio fijo o tarifa de la estación' })
  rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'Los cupos por horario deben ser al menos 1' })
  @Max(1000, { message: 'Los cupos por horario no pueden superar 1000' })
  booking_slot_capacity?: number | null;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El intervalo de recurrencia debe ser al menos 1 día' })
  @Max(365, { message: 'El intervalo de recurrencia no puede superar los 365 días' })
  recurrence_interval_days?: number | null;

  // QUI-1090 (B1): hora que se le informa al cliente en servicios de varios días.
  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'La hora de llegada debe tener el formato HH:mm' })
  service_arrival_time?: string | null;

  // ===== Planes turísticos =====
  // QUI-1060 modo Plan (solo con service_pricing_type = package). null limpia el valor.
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Los días del plan deben ser un número entero' })
  @Min(1, { message: 'El plan dura mínimo 1 día' })
  @Max(365)
  plan_duration_days?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Las noches del plan deben ser un número entero' })
  @Min(0, { message: 'Las noches del plan no pueden ser negativas' })
  @Max(365)
  plan_duration_nights?: number | null;

  @IsOptional()
  @IsIn(['fixed', 'on_demand', 'both'], { message: 'El modo de eventos del plan debe ser fijos, a fecha libre o ambos' })
  plan_departure_mode?: 'fixed' | 'on_demand' | 'both' | null;

  @IsOptional()
  @IsIn(['per_group', 'per_person'], { message: 'El modo de cobro del plan debe ser por paquete o por persona' })
  plan_price_mode?: 'per_group' | 'per_person';

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El mínimo de personas debe ser un número entero' })
  @Min(1, { message: 'El mínimo de personas es 1' })
  @Max(999)
  plan_min_pax?: number | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El máximo de personas debe ser un número entero' })
  @Min(1, { message: 'El máximo de personas es 1' })
  @Max(999)
  plan_max_pax?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  plan_includes?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  plan_excludes?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  plan_recommendations?: string | null;
}

/** Cuerpo de `POST /store/products/bulk-edit` y de su `/preview`. */
export class BulkEditProductsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_BULK_EDIT_IDS)
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];

  @IsObject()
  @ValidateNested()
  @Type(() => BulkEditableChangesDto)
  changes: BulkEditableChangesDto;
}

/** Un campo que cambiaría de valor en una fila del preview. */
export class BulkEditFieldDiffDto {
  field: string;
  current: unknown;
  next: unknown;
  /**
   * QUI-1410 — costo o precio con la unidad en que se vende el producto. El
   * costo se guarda por unidad de inventario (`current` y `next`); aquí va por
   * la de venta. El precio solo la dice si el producto no es por pieza.
   */
  per_unit?: {
    current: { amount: number | null; unit: string };
    next: { amount: number | null; unit: string };
  };
}

/**
 * Resultado read-only por producto. `warning` significa que el cambio se
 * aplicará pero con una neutralización silenciosa (p. ej. un flag que la
 * industria de la tienda no soporta, o precios que el sanitizer de insumo
 * puro anulará).
 */
export class BulkEditPreviewItemDto {
  id: number;
  name: string;
  sku: string | null;
  status: BulkEditItemStatus;
  changes: BulkEditFieldDiffDto[];
  code?: string;
  message?: string;
}

export class BulkEditPreviewResultDto {
  total: number;
  ok: number;
  warnings: number;
  errors: number;
  /** Productos (no en error) cuyo conjunto de tarifas o flag multi-tarifa
   *  cambiaría. Solo viaja con `price_tier_action`. */
  price_tier_changes?: number;
  items: BulkEditPreviewItemDto[];
}

/** Resultado por producto tras la aplicación real (no hay `warning` aquí). */
export class BulkEditResultItemDto {
  id: number;
  name: string;
  status: Exclude<BulkEditItemStatus, 'warning'>;
  code?: string;
  message?: string;
}

export class BulkEditResultDto {
  total: number;
  successful: number;
  failed: number;
  /** Productos actualizados con éxito cuyo conjunto de tarifas o flag
   *  multi-tarifa cambió. Misma cifra que `preview.price_tier_changes`. */
  price_tier_changes?: number;
  results: BulkEditResultItemDto[];
}

// ===========================================================================
// Archivado masivo (soft-delete) — QUI-567
// ===========================================================================

/**
 * Cuerpo de `POST /store/products/bulk-edit/archive` y de su `/preview`.
 *
 * ACCIÓN DEDICADA, no un campo más de `BulkEditableChangesDto`. `state` sigue
 * siendo editable en masa (y `ARCHIVED` sigue entre sus valores válidos), pero
 * archivar por esa vía es un efecto colateral no anunciado: comparte el permiso
 * `store:products:bulk_update` con `is_featured`, no tiene preview de bloqueos y
 * no exige confirmación reforzada. Esta superficie separada existe para que
 * eliminar N productos tenga permiso propio (`store:products:admin_delete`, el
 * mismo que el borrado individual), preview propio y confirmación propia.
 *
 * Mismos decoradores y mismo tope de 100 ids que `BulkEditProductsDto`: el
 * `ValidationPipe` global es quien los aplica, el controller no re-valida.
 *
 * NO HAY RESTAURACIÓN, ni masiva ni individual: la API no expone ninguna ruta que
 * saque un producto de `archived` (`update()` y `deactivate()` lo excluyen por
 * `where`, y no existe `activate`/`restore`). Revertir exige acceso directo a la
 * base. Decisión asumida en QUI-567: el preview de bloqueos y la confirmación
 * reforzada son la única red antes de una operación irreversible.
 */
export class BulkArchiveProductsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_BULK_EDIT_IDS)
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];

  /**
   * CP-PURCHASE-TRANSPARENCY D.6 — la confirmación del castigo de inventario,
   * propagada a `ProductsService.remove(id, opts)`.
   *
   * EXISTE PARA QUE LA COMPUERTA INDIVIDUAL NO SE PUEDA BURLAR MANDANDO UN
   * LOTE. El archivado masivo llama a `remove()` producto por producto: sin
   * este campo, en cuanto D.4 aterrizó, o bien un lote de 40 identificadores
   * castigaba el inventario de 40 productos sin que nadie confirmara nada, o
   * bien todos devolvían 409 dentro del bucle y el archivado masivo quedaba
   * roto al 100 %. Con él, un lote de UN solo identificador se comporta
   * exactamente igual que la ruta individual.
   *
   * Ausente ⇒ `false`. La confirmación se declara, nunca se asume.
   */
  @IsOptional()
  @IsBoolean()
  confirm_stock_write_off?: boolean;
}

/**
 * Resultado read-only por producto del preview de archivado.
 *
 * No lleva array de diffs (a diferencia de `BulkEditPreviewItemDto`): no hay
 * campos que el usuario elija cambiar — se archiva y punto. Lo que el usuario
 * necesita ver es el MOTIVO, así que la fila lleva `code` + `message`.
 *
 * Semántica del `status` (decisión de producto, no derivable del código):
 * - `error`: el archivado se BLOQUEA. Reservas de stock activas, o el producto
 *   está en un pedido abierto (no finalizado/cancelado/reembolsado).
 * - `warning`: el archivado SÍ ocurre, pero con consecuencia que el usuario debe
 *   conocer. El producto es insumo de una receta activa, o está en una promoción
 *   vigente.
 * - `ok`: sin observaciones.
 *
 * `code` solo viaja en las filas `error`, igual que en el preview de edición:
 * los warnings no son errores y el contrato prohíbe inventar códigos nuevos
 * para reutilizarlos con otra semántica.
 */
export class BulkArchivePreviewItemDto {
  id: number;
  name: string;
  sku: string | null;
  status: BulkEditItemStatus;
  code?: string;
  message?: string;
  /**
   * D.6 / FB-10 — lo que este producto va a perder si el lote se confirma.
   * Aditivo: las filas `error` los traen igual (en 0 cuando no hay existencias),
   * para que la interfaz no tenga que distinguir formas.
   */
  on_hand_units: number;
  value_to_write_off: number;
  /** Unidades sin costo conocido: se destruyen, pero no generan asiento. */
  zero_cost_units: number;
  /**
   * Unidades en ubicaciones que esta tienda no puede tocar (bodega central de
   * la organización). Bloquean el archivado: se transfieren o ajustan primero.
   */
  out_of_scope_units: number;
}

export class BulkArchivePreviewResultDto {
  total: number;
  ok: number;
  warnings: number;
  errors: number;
  /** D.6 — el total que el operador está a punto de aprobar, en una cifra. */
  total_units_to_write_off: number;
  total_value_to_write_off: number;
  /** `true` si alguna fila tiene existencias: sin confirmar, el lote no castiga. */
  requires_confirmation: boolean;
  items: BulkArchivePreviewItemDto[];
}

/** Resultado por producto tras el archivado real (no hay `warning` aquí). */
export class BulkArchiveResultItemDto {
  id: number;
  name: string;
  status: Exclude<BulkEditItemStatus, 'warning'>;
  code?: string;
  message?: string;
  /** D.6 — lo que ESTA fila destruyó de verdad. 0 en las filas fallidas. */
  written_off_units?: number;
  written_off_value?: number;
  zero_cost_units?: number;
  adjustment_ids?: number[];
}

export class BulkArchiveResultDto {
  total: number;
  successful: number;
  failed: number;
  /** D.6 — el desglose agregado de lo que el lote destruyó. */
  written_off_units: number;
  written_off_value: number;
  results: BulkArchiveResultItemDto[];
}
