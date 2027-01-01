import {
  BulkFileHashField,
  BulkFileNameField,
} from '../../bulk-uploads/dto/bulk-upload-log.dto';
import {
  IsString,
  IsEmail,
  IsOptional,
  IsEnum,
  IsUrl,
  MaxLength,
  MinLength,
  IsInt,
  IsBoolean,
  IsObject,
  IsIn,
  IsDecimal,
  IsArray,
  ArrayMaxSize,
  IsJSON,
  IsNumber,
  Min,
  Max,
  ValidateNested,
  IsNotEmpty,
  Matches,
  ArrayMinSize,
  IsUUID,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';
import {
  CATALOG_CHANNELS,
  CATALOG_KDS_DELIVERY,
  CATALOG_PRODUCT_TYPES,
  CATALOG_STATES,
  CATALOG_USES,
  type CatalogChannel,
  type CatalogKdsDelivery,
  type CatalogUse,
} from '../services/product-catalog-filters.util';
import { PRODUCT_SORTS, type ProductSort } from '../services/product-sort.util';

// Los 6 enums espejo del catálogo se declaran en `./product-enums` (módulo hoja).
// Se importan aquí para que las clases de este archivo los usen en `@IsEnum(...)`,
// y se re-exportan para no romper a los consumidores que ya hacen
// `import { ProductType } from '../dto'`. El módulo hoja existe porque `export *`
// de un DTO hermano se iza al inicio del módulo compilado (swc): si el hermano
// importara los enums desde este index, recibiría `undefined`.
import {
  BookingMode,
  PricingType,
  ProductState,
  ProductType,
  ProductUsageNature,
  ServiceModality,
  ServicePricingType,
} from './product-enums';

export * from './product-enums';

// Módulo hoja: también lo usa el DTO de edición masiva (mismo ciclo de swc).
import { SaleUomDto } from './sale-uom.dto';
export * from './sale-uom.dto';

// El normalizador del mapa vive en el módulo hoja de bulk-edit (NO importar
// valores desde este barrel: ver la cabecera de `product-enums.ts` y de
// `bulk-edit-products.dto.ts` para el porqué del ciclo con swc).
import {
  normalizeTaxInclusiveMapKeys,
  PUC_ACCOUNT_CODE_MESSAGE,
  PUC_ACCOUNT_CODE_REGEX,
} from './bulk-edit-products.dto';

/**
 * Forma sintáctica de una subcuenta PUC colombiana (`products.account_code`,
 * `product_variants.account_code`).
 *
 * Solo dígitos: el PUC del Decreto 2650/1993 es estrictamente numérico y así lo
 * siembra `colombia-puc.data.ts` — ni puntos, ni guiones, ni espacios. Aceptar
 * "4135.50" o "4135 " haría que el código NUNCA case contra
 * `chart_of_accounts.code` y el producto caería en silencio al ingreso por
 * defecto: un fallo mudo, que es peor que un 400.
 *
 * Mínimo 4 dígitos porque la jerarquía es Clase(1) → Grupo(2) → Cuenta(4) →
 * Subcuenta(6+): apuntar un producto a una Clase ('4') o a un Grupo ('41') no
 * significa nada contablemente. Máximo 20 = el ancho real de la columna
 * (`VarChar(20)`, mismo que el precedente `withholding_concepts.account_code`).
 *
 * OJO — esto valida la FORMA, no la EXISTENCIA. Que el código exista en el
 * `chart_of_accounts` de la organización, que esté activo y que acepte
 * movimientos (`accepts_entries = true`) es una validación contra la base que no
 * cabe en un DTO: vive en `AutoEntryService.validateProductAccountCodes()`.
 *
 * Esa validación SÍ está cableada (no siempre lo estuvo): la invocan
 * `ProductsService.create()` / `.update()` para el producto y todas sus
 * variantes en una sola consulta, y `ProductVariantService.createVariant()` /
 * `.updateVariant()` para el endpoint suelto de variante. Falla con
 * `PROD_ACCOUNT_CODE_NOT_FOUND_001`, `PROD_ACCOUNT_CODE_INACTIVE_001` o
 * `PROD_ACCOUNT_CODE_NOT_POSTABLE_001`.
 */
// `PUC_ACCOUNT_CODE_REGEX` y `PUC_ACCOUNT_CODE_MESSAGE` se DEFINEN en
// `./bulk-edit-products.dto` (módulo hoja, para evitar el ciclo con el barrel)
// y salen por el `export *` del final de este archivo.

// DTO para especificar stock por ubicación
export class StockByLocationDto {
  @IsInt()
  @Min(1)
  location_id: number;

  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'La cantidad en stock no puede ser negativa' })
  quantity: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;
}

export class CreateVariantWithStockDto {
  /**
   * Subcuenta PUC de ingreso propia de la variante. Gana sobre la del producto
   * padre. Ausente ⇒ hereda del padre; si el padre tampoco la define, cae al
   * ingreso por defecto. Ver `PUC_ACCOUNT_CODE_REGEX`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(PUC_ACCOUNT_CODE_REGEX, { message: PUC_ACCOUNT_CODE_MESSAGE })
  account_code?: string | null;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  id?: number;

  @IsString()
  @MaxLength(100)
  sku: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  barcode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price_override?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price?: number;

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

  /**
   * Cantidad OBJETIVO de la variante. Sin inicializador a propósito.
   *
   * Este DTO también viaja dentro de `UpdateProductDto.variants`, y quien lo
   * consume trata el valor como cantidad absoluta: escribe un ajuste por la
   * diferencia contra lo que hay. Con `= 0`, class-transformer rellenaba el
   * campo cuando el cliente NO lo mandaba, así que "no toques el inventario"
   * llegaba al servicio como "déjalo en cero" y guardar un cambio de precio
   * emitía una baja de stock. `@IsOptional()` no protegía: el inicializador
   * corre antes que la validación y el campo ya no está ausente.
   *
   * Quien crea una variante aplica su propio `|| 0`, así que la ausencia sigue
   * significando cero donde cero es lo correcto.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'La cantidad en stock no puede ser negativa' })
  stock_quantity?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StockByLocationDto)
  stock_by_location?: StockByLocationDto[];

  @IsOptional()
  @IsObject()
  attributes?: Record<string, any>;

  @IsOptional()
  @IsInt()
  image_id?: number;

  @IsOptional()
  @IsString()
  variant_image_url?: string;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  track_inventory_override?: boolean | null;
}

export class ProductImageDto {
  @IsString()
  image_url: string;

  @IsOptional()
  @IsBoolean()
  is_main?: boolean = false;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  alt_text?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0)
  sort_order?: number;
}

/** Clave de una foto ya subida (`POST /upload`) para una variante. */
export class SetVariantImageDto {
  @IsString()
  @MaxLength(500)
  image_url!: string;
}

/**
 * QUI-432 — one product included in a combo, edited from the product form.
 * Saved as an item of the product's base recipe (see ComboComponentsService).
 */
export class ComboItemDto {
  @ApiPropertyOptional({ description: 'Producto incluido en el combo.', example: 45 })
  @IsInt()
  @Min(1)
  @Type(() => Number)
  product_id: number;

  @ApiPropertyOptional({ description: 'Cantidad de ese producto por cada combo.', example: 2 })
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Type(() => Number)
  quantity: number;
}

export class CreateProductDto {
  /**
   * Subcuenta PUC de ingreso propia del producto. `null`/ausente ⇒ el asiento
   * de la venta usa el mapping por defecto (`invoice.validated.revenue`), que
   * es el comportamiento histórico. Ver `PUC_ACCOUNT_CODE_REGEX`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(PUC_ACCOUNT_CODE_REGEX, { message: PUC_ACCOUNT_CODE_MESSAGE })
  account_code?: string;

  @IsOptional()
  @IsInt()
  store_id?: number;

  @IsOptional()
  @IsInt()
  brand_id?: number;

  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({
    description:
      'Precio de venta de UNA unidad de inventario, sin impuestos. Es el precio del que parten las tarifas: un descuento por tipo de cliente y el precio de una presentación se calculan sobre este número.',
  })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio base no puede ser negativo' })
  base_price: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @ApiPropertyOptional({
    description:
      'Código de barras del producto suelto. El de cada presentación se fija aparte, en el override de esa tarifa.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  barcode?: string;

  @ApiPropertyOptional({
    description:
      'Código de balanza (PLU) de la etiqueta de peso variable. Entero 1..999999, único por tienda entre productos no archivados. null lo limpia.',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(999999)
  @Type(() => Number)
  scale_code?: number | null;

  @ApiPropertyOptional({
    description:
      'Existencias totales. Solo para la creación inicial; después el stock se mueve por entradas, ventas y ajustes, no editando este campo.',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'La cantidad en stock no puede ser negativa' })
  stock_quantity?: number = 0;

  @ApiPropertyOptional({
    description:
      'Alias histórico de base_price. Si mandas los dos, manda el mismo valor; para editar el precio usa base_price.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price?: number;

  @ApiPropertyOptional({
    description:
      'Costo unitario del producto. No se toca al vender: lo recalcula el sistema cuando entra mercancía por una orden de compra.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio de costo no puede ser negativo' })
  cost_price?: number;

  @ApiPropertyOptional({
    description:
      'Margen de ganancia del producto en porcentaje sobre el costo. Si mandas base_price y profit_margin a la vez, gana el precio y el margen se recalcula solo.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El margen de ganancia no puede ser negativo' })
  profit_margin?: number;

  @ApiPropertyOptional({
    description:
      'Enciende el precio promocional (sale_price). Apagado, el producto se vende a base_price.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_on_sale?: boolean;

  @ApiPropertyOptional({
    description:
      'Si aparece publicado en la tienda en línea.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  available_for_ecommerce?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_featured?: boolean;

  @ApiPropertyOptional({
    description:
      'Si el cajero puede cambiarle el precio a mano en el Punto de Venta.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  allow_pos_price_override?: boolean;

  @ApiPropertyOptional({
    description:
      'Enciende multi-tarifa en el producto: habilita venderlo en varias presentaciones o con varios niveles de precio. Sin esto encendido, enabled_price_tier_ids no tiene efecto.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  has_multiple_price_tiers?: boolean;

  @ApiPropertyOptional({
    description:
      'Si la tienda en línea ofrece TAMBIÉN la unidad suelta del producto, además de sus presentaciones (bulto, caja, six-pack). Encendido por defecto. Apágalo cuando el producto solo se venda por presentación: la vitrina deja de mostrar el chip de la unidad y la presentación por defecto pasa a regir el precio publicado.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  offer_loose_unit?: boolean;

  @ApiPropertyOptional({
    description:
      'Si se le puede vender directamente a un cliente. Un insumo de cocina normalmente va apagado.',
  })
  // ===== Restaurant Suite toggles (Fase A additive, exposed in Fase B) =====
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_sellable?: boolean;

  @ApiPropertyOptional({
    enum: ProductUsageNature,
    description:
      'Naturaleza de uso: sale (venta), supply (insumo) o internal_use (uso interno). Insumo y uso interno nunca se venden.',
  })
  @IsOptional()
  @IsEnum(ProductUsageNature)
  usage_nature?: ProductUsageNature;


  @ApiPropertyOptional({
    description:
      'Si se usa como insumo en la receta de otro producto.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_ingredient?: boolean;

  @ApiPropertyOptional({
    description:
      'Si es un combo armado con otros productos.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_combo?: boolean;

  @ApiPropertyOptional({
    description:
      'QUI-432: productos que incluye el combo (con cantidades). Solo aplica con is_combo=true; reemplaza los productos incluidos actuales.',
    type: [ComboItemDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ComboItemDto)
  combo_items?: ComboItemDto[];

  @ApiPropertyOptional({
    description:
      'Si se produce por lotes en vez de prepararse por pedido.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_batch_produced?: boolean;

  /**
   * Dónde se produce (producible): `kitchen` = Cocina (Producción), `plant` =
   * Planta. `null` = lo decide la industria de la tienda. Obligatorio en
   * tiendas restaurante + manufactura para productos producidos por lote.
   */
  @ApiPropertyOptional({ enum: ['kitchen', 'plant'], nullable: true })
  @IsOptional()
  @IsIn(['kitchen', 'plant'])
  production_site?: 'kitchen' | 'plant' | null;

  /** Planta concreta cuando `production_site = plant`; `null` = planta principal. */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  production_plant_id?: number | null;

  /**
   * Appointment redesign phase 2 — whether this product/service is
   * eligible for the customer's home (when
   * `bookings.service_location_type = 'home'`). When false, the ecommerce
   * booking flow forces `shop` and hides the "A domicilio" selector
   * for this product only. Default false (legacy: "En el local del
   * técnico" only). The frontend hides the toggle when
   * `service_modality !== 'in_person'` (no tiene sentido para virtual).
   */
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_eligible_for_home_service?: boolean;

  @ApiPropertyOptional({
    description:
      'Unidad en la que se lleva el inventario y en la que está expresado base_price (gramo, mililitro, unidad).',
  })
  // ===== Control exacto de UoM (Fase UoM) =====
  // FKs al catálogo global units_of_measure. El factor de conversión
  // purchase→stock NO se confía del cliente: el backend lo deriva de
  // factor_to_base del catálogo (ver products.service.ts).
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  stock_uom_id?: number;

  @ApiPropertyOptional({
    description:
      'Unidad en la que se le compra al proveedor (bulto, caja, kilo), cuando es distinta de la de inventario.',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  purchase_uom_id?: number;

  @ApiPropertyOptional({
    description:
      'Cuántas unidades de inventario entran por cada unidad comprada. Una bolsa de 1000 g que se inventaría en gramos lleva 1000: comprar 5 bolsas suma 5000 al stock.',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  purchase_to_stock_factor?: number;

  @ApiPropertyOptional({
    description:
      'Sobre cuántas unidades de inventario está expresado el precio mostrado. Sirve para productos que se cotizan por 100 g o por metro.',
  })
  /**
   * A cuántas unidades de stock corresponde `base_price` (price unit de SAP).
   * Un cable medido en milímetros guarda `base_price = 5000` y
   * `price_unit_quantity = 1000`: "$5.000 por metro". El total de una línea es
   * `unit_price * quantity / price_unit_quantity`; con el default `1` la
   * aritmética queda idéntica a la histórica.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El precio debe cubrir al menos una unidad de stock' })
  price_unit_quantity?: number;
  @ApiPropertyOptional({
    description:
      'Unidades en las que se puede VENDER el producto (principal + adicionales, misma dimensión que el stock). La lista reemplaza a la anterior. Exactamente una debe llevar is_principal.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SaleUomDto)
  sale_uoms?: SaleUomDto[];


  @ApiPropertyOptional({
    description:
      'Manda \'convert\' para que el stock existente se recalcule al cambiar la unidad de inventario. Sin esto, cambiar la unidad deja las cantidades como estaban.',
  })
  /**
   * Autorización explícita para convertir existencias, reservas, capas de
   * costo, lotes y recetas al cambiar `stock_uom_id` en un producto que ya
   * opera. Sin este flag el cambio se rechaza: convertir en silencio
   * multiplicaría el inventario sin que nadie lo pidiera.
   */
  @IsOptional()
  @IsIn(['convert'])
  stock_uom_conversion?: 'convert';

  @ApiPropertyOptional({
    description:
      'Las tarifas habilitadas para ESTE producto, por id. Es un allowlist duro: vender con una tarifa que no esté en la lista se rechaza. La lista reemplaza a la anterior, no se suma — para agregar una presentación manda todas las que quieres dejar. El precio y el empaque de cada una se fijan aparte, en el override del producto para esa tarifa. Un producto tiene presentaciones O variantes, nunca ambas.',
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  enabled_price_tier_ids?: number[];

  @ApiPropertyOptional({
    description:
      'Precio promocional mientras is_on_sale esté activo. Deja base_price intacto como precio normal.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio de oferta no puede ser negativo' })
  sale_price?: number;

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

  @ApiPropertyOptional({
    description:
      'Si el producto descuenta stock al venderse. Apagado, se puede vender sin existencias.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  track_inventory?: boolean;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'El stock mínimo no puede ser negativo' })
  min_stock_level?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'El stock máximo no puede ser negativo' })
  max_stock_level?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'El punto de reorden no puede ser negativo' })
  reorder_point?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'La cantidad de reorden no puede ser negativa' })
  reorder_quantity?: number;

  @ApiPropertyOptional({
    description:
      'Si cada unidad se identifica con un serial al entrar y al salir.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_serial_numbers?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_batch_tracking?: boolean;

  @IsOptional()
  @IsEnum(ProductState)
  state?: ProductState = ProductState.ACTIVE;

  @ApiPropertyOptional({
    description:
      'Cómo se mide lo que se vende: por unidad, por peso o por volumen.',
  })
  @IsOptional()
  @IsEnum(PricingType)
  pricing_type?: PricingType = PricingType.UNIT;

  @ApiPropertyOptional({
    description:
      'Qué clase de producto es: físico, servicio, digital o preparado en cocina.',
  })
  @IsOptional()
  @IsEnum(ProductType)
  product_type?: ProductType = ProductType.PHYSICAL;

  // Service-specific fields
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'La duración del servicio debe ser al menos 1 minuto' })
  service_duration_minutes?: number;

  @ApiPropertyOptional({
    enum: ['minute', 'hour', 'day'],
    nullable: true,
    description: 'Unidad en que se muestra la duración del servicio. Solo presentación: la duración se guarda en minutos.',
  })
  @IsOptional()
  @IsIn(['minute', 'hour', 'day'], { message: 'La unidad de duración debe ser minuto, hora o día' })
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;


  @ApiPropertyOptional({
    enum: ['fixed_price', 'station_rate'],
    nullable: true,
    description: 'Cómo se cobra un alquiler de estación: precio fijo del producto o tarifa por tiempo de la estación.',
  })
  @IsOptional()
  @IsIn(['fixed_price', 'station_rate'], { message: 'El modo de precio del alquiler debe ser precio fijo o tarifa de la estación' })
  rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;


  @IsOptional()
  @IsEnum(ServiceModality)
  service_modality?: ServiceModality;

  @IsOptional()
  @IsEnum(ServicePricingType)
  service_pricing_type?: ServicePricingType;

  // QUI-1060 modo Plan (solo con service_pricing_type = package). null limpia el valor.
  @ApiPropertyOptional({ nullable: true, description: 'Duración del plan en días (modo Plan).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Los días del plan deben ser un número entero' })
  @Min(1, { message: 'El plan dura mínimo 1 día' })
  @Max(365)
  plan_duration_days?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Noches del plan (informativo, no supera los días).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Las noches del plan deben ser un número entero' })
  @Min(0, { message: 'Las noches del plan no pueden ser negativas' })
  @Max(365)
  plan_duration_nights?: number | null;

  // QUI-1090 (B1): hora que se le informa al cliente en servicios de varios días.
  @ApiPropertyOptional({ nullable: true, example: '08:00', description: 'Hora de llegada (HH:mm) informada al cliente en servicios de varios días.' })
  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'La hora de llegada debe tener el formato HH:mm' })
  service_arrival_time?: string | null;

  @ApiPropertyOptional({ enum: ['fixed', 'on_demand', 'both'], nullable: true })
  @IsOptional()
  @IsIn(['fixed', 'on_demand', 'both'], { message: 'El modo de eventos del plan debe ser fijos, a fecha libre o ambos' })
  plan_departure_mode?: 'fixed' | 'on_demand' | 'both' | null;

  @ApiPropertyOptional({ enum: ['per_group', 'per_person'], description: 'Cómo se cobra el plan: precio único del paquete o por persona. Sin valor, un paquete nuevo se cobra por persona (QUI-1163).' })
  @IsOptional()
  @IsIn(['per_group', 'per_person'], { message: 'El modo de cobro del plan debe ser por paquete o por persona' })
  plan_price_mode?: 'per_group' | 'per_person';

  @ApiPropertyOptional({ nullable: true, description: 'Mínimo de personas del grupo.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El mínimo de personas debe ser un número entero' })
  @Min(1, { message: 'El mínimo de personas es 1' })
  @Max(999)
  plan_min_pax?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Máximo de personas del grupo.' })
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

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_booking?: boolean;

  @ApiPropertyOptional({
    description: 'Indica que el servicio requiere asignación de estación física para reservar o iniciar atención.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_station?: boolean;

  @IsOptional()
  @IsEnum(BookingMode)
  booking_mode?: BookingMode;

  @ApiPropertyOptional({
    description:
      'Reservas simultáneas que acepta el servicio sin profesional (modo libre o híbrido). null = sin límite.',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'Los cupos por horario deben ser al menos 1' })
  @Max(1000, { message: 'Los cupos por horario no pueden superar 1000' })
  booking_slot_capacity?: number | null;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_recurring?: boolean;

  @ApiPropertyOptional({
    description: 'Intervalo de días en que se repite el servicio recurrente (1-365)',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El intervalo de recurrencia debe ser al menos 1 día' })
  @Max(365, { message: 'El intervalo de recurrencia no puede superar los 365 días' })
  recurrence_interval_days?: number | null;

  @IsOptional()
  @IsString()
  service_instructions?: string;

  @ApiPropertyOptional({
    description:
      'Minutos que tarda la cocina en prepararlo. Manda la urgencia de la ficha en la pantalla de cocina.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10080)
  @Type(() => Number)
  preparation_time_minutes?: number;

  /**
   * QUI-651 — estacion de preparacion del plato. Solo significativo para
   * `product_type = 'prepared'`.
   *
   * NULL significa "cae en el KDS por defecto de la tienda", que es lo que hace
   * funcionar el caso de una sola estacion sin configurar nada. Se acepta null
   * explicito para poder LIMPIAR la estacion en una edicion: sin eso, un plato
   * asignado a barra no podria volver a "la que sea".
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  kds_id?: number | null;

  /**
   * QUI-1278 — «Entrega por KDS» de un producto que no se prepara. null =
   * según la tienda (por defecto), true = Sí, false = No. Regla en
   * `kitchen-fire/kds-delivery.util.ts`.
   */
  @IsOptional()
  @IsBoolean()
  kds_delivery?: boolean | null;

  /**
   * QUI-1518 — «Incluir en la comanda» (papel) de un producto que no se prepara.
   * null = según la tienda (por defecto), true = Sí, false = No.
   */
  @IsOptional()
  @IsBoolean()
  paper_delivery?: boolean | null;

  // Consultation-specific fields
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

  @ApiPropertyOptional({
    description:
      'Categorías a las que pertenece. La lista reemplaza a la anterior.',
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  category_ids?: number[];

  @ApiPropertyOptional({
    description:
      'Impuestos que se le aplican al venderlo. La lista reemplaza a la anterior.',
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  tax_category_ids?: number[];

  @ApiPropertyOptional({
    description:
      'Código de la categoría fiscal oficial. Solo informa: propone el impuesto, no lo cambia. null la quita.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  fiscal_category_code?: string | null;

  @ApiPropertyOptional({
    description:
      'Excluido de IVA: no causa IVA. Distinto de exento, que es IVA al 0 %.',
  })
  // La columna no admite nulos: `null` es «no lo cambies».
  @Transform(({ value }) => value ?? undefined)
  @IsOptional()
  @IsBoolean()
  iva_excluded?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  image_urls?: string[];

  @ApiPropertyOptional({
    description:
      'Existencias iniciales repartidas por bodega o tienda.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StockByLocationDto)
  stock_by_location?: StockByLocationDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateVariantWithStockDto)
  variants?: CreateVariantWithStockDto[];

  @ApiPropertyOptional({
    description:
      'Por categoría, si el impuesto va INCLUIDO en el precio (true) o se suma encima (false). Las claves son ids de tax_category_ids del mismo payload; sin entrada rige el default del catálogo. Sin tax_category_ids se ignora.',
  })
  @IsOptional()
  @Transform(({ value }) => normalizeTaxInclusiveMapKeys(value))
  tax_inclusive_map?: Record<string, boolean>;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductImageDto)
  images?: ProductImageDto[];
}

export class UpdateProductDto {
  /**
   * Subcuenta PUC de ingreso propia del producto. Enviar `null` la limpia y
   * devuelve el producto al ingreso por defecto. Cambiarla NO reescribe
   * asientos ya posteados: esos quedaron congelados en el snapshot
   * `invoice_items.account_code`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(PUC_ACCOUNT_CODE_REGEX, { message: PUC_ACCOUNT_CODE_MESSAGE })
  account_code?: string | null;

  /** `null` quita la marca (edición masiva, QUI-753). `@IsOptional` ya admite null. */
  @IsOptional()
  @IsInt()
  brand_id?: number | null;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({
    description:
      'Precio de venta de UNA unidad de inventario, sin impuestos. Es el precio del que parten las tarifas: un descuento por tipo de cliente y el precio de una presentación se calculan sobre este número.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio base no puede ser negativo' })
  base_price?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @ApiPropertyOptional({
    description:
      'Código de barras del producto suelto. El de cada presentación se fija aparte, en el override de esa tarifa.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  barcode?: string;

  @ApiPropertyOptional({
    description:
      'Código de balanza (PLU) de la etiqueta de peso variable. Entero 1..999999, único por tienda entre productos no archivados. null lo limpia.',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(999999)
  @Type(() => Number)
  scale_code?: number | null;

  @ApiPropertyOptional({
    description:
      'Existencias totales. Solo para la creación inicial; después el stock se mueve por entradas, ventas y ajustes, no editando este campo.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'La cantidad en stock no puede ser negativa' })
  stock_quantity?: number;

  @ApiPropertyOptional({
    description:
      'Si el producto descuenta stock al venderse. Apagado, se puede vender sin existencias.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  track_inventory?: boolean;

  @ApiPropertyOptional({
    description:
      'Si cada unidad se identifica con un serial al entrar y al salir.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_serial_numbers?: boolean;

  @ApiPropertyOptional({
    description:
      'Umbral de stock bajo por producto. null o 0 activa el fallback a la configuración de la tienda.',
  })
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

  @ApiPropertyOptional({
    description:
      'Alias histórico de base_price. Si mandas los dos, manda el mismo valor; para editar el precio usa base_price.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price?: number;

  @ApiPropertyOptional({
    description:
      'Costo unitario del producto. No se toca al vender: lo recalcula el sistema cuando entra mercancía por una orden de compra.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio de costo no puede ser negativo' })
  cost_price?: number;

  @ApiPropertyOptional({
    description:
      'Margen de ganancia del producto en porcentaje sobre el costo. Si mandas base_price y profit_margin a la vez, gana el precio y el margen se recalcula solo.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El margen de ganancia no puede ser negativo' })
  profit_margin?: number;

  @ApiPropertyOptional({
    description:
      'Enciende el precio promocional (sale_price). Apagado, el producto se vende a base_price.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_on_sale?: boolean;

  @ApiPropertyOptional({
    description:
      'Si aparece publicado en la tienda en línea.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  available_for_ecommerce?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_featured?: boolean;

  @ApiPropertyOptional({
    description:
      'Si el cajero puede cambiarle el precio a mano en el Punto de Venta.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  allow_pos_price_override?: boolean;

  @ApiPropertyOptional({
    description:
      'Enciende multi-tarifa en el producto: habilita venderlo en varias presentaciones o con varios niveles de precio. Sin esto encendido, enabled_price_tier_ids no tiene efecto.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  has_multiple_price_tiers?: boolean;

  @ApiPropertyOptional({
    description:
      'Si la tienda en línea ofrece TAMBIÉN la unidad suelta del producto, además de sus presentaciones (bulto, caja, six-pack). Encendido por defecto. Apágalo cuando el producto solo se venda por presentación: la vitrina deja de mostrar el chip de la unidad y la presentación por defecto pasa a regir el precio publicado.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  offer_loose_unit?: boolean;

  @ApiPropertyOptional({
    description:
      'Si se le puede vender directamente a un cliente. Un insumo de cocina normalmente va apagado.',
  })
  // ===== Restaurant Suite toggles (Fase A additive, exposed in Fase B) =====
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_sellable?: boolean;

  @ApiPropertyOptional({
    enum: ProductUsageNature,
    description:
      'Naturaleza de uso: sale (venta), supply (insumo) o internal_use (uso interno). Insumo y uso interno nunca se venden.',
  })
  @IsOptional()
  @IsEnum(ProductUsageNature)
  usage_nature?: ProductUsageNature;


  @ApiPropertyOptional({
    description:
      'Si se usa como insumo en la receta de otro producto.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_ingredient?: boolean;

  @ApiPropertyOptional({
    description:
      'Si es un combo armado con otros productos.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_combo?: boolean;

  @ApiPropertyOptional({
    description:
      'QUI-432: productos que incluye el combo (con cantidades). Solo aplica con is_combo=true; reemplaza los productos incluidos actuales.',
    type: [ComboItemDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ComboItemDto)
  combo_items?: ComboItemDto[];

  @ApiPropertyOptional({
    description:
      'Si se produce por lotes en vez de prepararse por pedido.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_batch_produced?: boolean;

  /**
   * Dónde se produce (producible): `kitchen` = Cocina (Producción), `plant` =
   * Planta. `null` = lo decide la industria de la tienda. Obligatorio en
   * tiendas restaurante + manufactura para productos producidos por lote.
   */
  @ApiPropertyOptional({ enum: ['kitchen', 'plant'], nullable: true })
  @IsOptional()
  @IsIn(['kitchen', 'plant'])
  production_site?: 'kitchen' | 'plant' | null;

  /** Planta concreta cuando `production_site = plant`; `null` = planta principal. */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  production_plant_id?: number | null;

  /**
   * Appointment redesign phase 2 — whether this product/service is
   * eligible for the customer's home (when
   * `bookings.service_location_type = 'home'`). When false, the ecommerce
   * booking flow forces `shop` and hides the "A domicilio" selector
   * for this product only. Default false (legacy: "En el local del
   * técnico" only). The frontend hides the toggle when
   * `service_modality !== 'in_person'` (no tiene sentido para virtual).
   */
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_eligible_for_home_service?: boolean;

  @ApiPropertyOptional({
    description:
      'Unidad en la que se lleva el inventario y en la que está expresado base_price (gramo, mililitro, unidad).',
  })
  // ===== Control exacto de UoM (Fase UoM) =====
  // FKs al catálogo global units_of_measure. El factor de conversión
  // purchase→stock NO se confía del cliente: el backend lo deriva de
  // factor_to_base del catálogo (ver products.service.ts).
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  stock_uom_id?: number;

  @ApiPropertyOptional({
    description:
      'Unidad en la que se le compra al proveedor (bulto, caja, kilo), cuando es distinta de la de inventario.',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  purchase_uom_id?: number;

  @ApiPropertyOptional({
    description:
      'Cuántas unidades de inventario entran por cada unidad comprada. Una bolsa de 1000 g que se inventaría en gramos lleva 1000: comprar 5 bolsas suma 5000 al stock.',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  purchase_to_stock_factor?: number;

  @ApiPropertyOptional({
    description:
      'Sobre cuántas unidades de inventario está expresado el precio mostrado. Sirve para productos que se cotizan por 100 g o por metro.',
  })
  /**
   * A cuántas unidades de stock corresponde `base_price` (price unit de SAP).
   * Un cable medido en milímetros guarda `base_price = 5000` y
   * `price_unit_quantity = 1000`: "$5.000 por metro". El total de una línea es
   * `unit_price * quantity / price_unit_quantity`; con el default `1` la
   * aritmética queda idéntica a la histórica.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El precio debe cubrir al menos una unidad de stock' })
  price_unit_quantity?: number;
  @ApiPropertyOptional({
    description:
      'Unidades en las que se puede VENDER el producto (principal + adicionales, misma dimensión que el stock). La lista reemplaza a la anterior. Exactamente una debe llevar is_principal.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SaleUomDto)
  sale_uoms?: SaleUomDto[];


  @ApiPropertyOptional({
    description:
      'Manda \'convert\' para que el stock existente se recalcule al cambiar la unidad de inventario. Sin esto, cambiar la unidad deja las cantidades como estaban.',
  })
  /**
   * Autorización explícita para convertir existencias, reservas, capas de
   * costo, lotes y recetas al cambiar `stock_uom_id` en un producto que ya
   * opera. Sin este flag el cambio se rechaza: convertir en silencio
   * multiplicaría el inventario sin que nadie lo pidiera.
   */
  @IsOptional()
  @IsIn(['convert'])
  stock_uom_conversion?: 'convert';

  @ApiPropertyOptional({
    description:
      'Las tarifas habilitadas para ESTE producto, por id. Es un allowlist duro: vender con una tarifa que no esté en la lista se rechaza. La lista reemplaza a la anterior, no se suma — para agregar una presentación manda todas las que quieres dejar. El precio y el empaque de cada una se fijan aparte, en el override del producto para esa tarifa. Un producto tiene presentaciones O variantes, nunca ambas.',
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  enabled_price_tier_ids?: number[];

  @ApiPropertyOptional({
    description:
      'Precio promocional mientras is_on_sale esté activo. Deja base_price intacto como precio normal.',
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio de oferta no puede ser negativo' })
  sale_price?: number;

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

  @IsOptional()
  @IsEnum(ProductState)
  state?: ProductState;

  @ApiPropertyOptional({
    description:
      'Cómo se mide lo que se vende: por unidad, por peso o por volumen.',
  })
  @IsOptional()
  @IsEnum(PricingType)
  pricing_type?: PricingType;

  @ApiPropertyOptional({
    description:
      'Qué clase de producto es: físico, servicio, digital o preparado en cocina.',
  })
  @IsOptional()
  @IsEnum(ProductType)
  product_type?: ProductType;

  // Service-specific fields
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'La duración del servicio debe ser al menos 1 minuto' })
  service_duration_minutes?: number;

  @ApiPropertyOptional({
    enum: ['minute', 'hour', 'day'],
    nullable: true,
    description: 'Unidad en que se muestra la duración del servicio. Solo presentación: la duración se guarda en minutos.',
  })
  @IsOptional()
  @IsIn(['minute', 'hour', 'day'], { message: 'La unidad de duración debe ser minuto, hora o día' })
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;


  @ApiPropertyOptional({
    enum: ['fixed_price', 'station_rate'],
    nullable: true,
    description: 'Cómo se cobra un alquiler de estación: precio fijo del producto o tarifa por tiempo de la estación.',
  })
  @IsOptional()
  @IsIn(['fixed_price', 'station_rate'], { message: 'El modo de precio del alquiler debe ser precio fijo o tarifa de la estación' })
  rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;


  @IsOptional()
  @IsEnum(ServiceModality)
  service_modality?: ServiceModality;

  @IsOptional()
  @IsEnum(ServicePricingType)
  service_pricing_type?: ServicePricingType;

  // QUI-1060 modo Plan (solo con service_pricing_type = package). null limpia el valor.
  @ApiPropertyOptional({ nullable: true, description: 'Duración del plan en días (modo Plan).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Los días del plan deben ser un número entero' })
  @Min(1, { message: 'El plan dura mínimo 1 día' })
  @Max(365)
  plan_duration_days?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Noches del plan (informativo, no supera los días).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Las noches del plan deben ser un número entero' })
  @Min(0, { message: 'Las noches del plan no pueden ser negativas' })
  @Max(365)
  plan_duration_nights?: number | null;

  // QUI-1090 (B1): hora que se le informa al cliente en servicios de varios días.
  @ApiPropertyOptional({ nullable: true, example: '08:00', description: 'Hora de llegada (HH:mm) informada al cliente en servicios de varios días.' })
  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'La hora de llegada debe tener el formato HH:mm' })
  service_arrival_time?: string | null;

  @ApiPropertyOptional({ enum: ['fixed', 'on_demand', 'both'], nullable: true })
  @IsOptional()
  @IsIn(['fixed', 'on_demand', 'both'], { message: 'El modo de eventos del plan debe ser fijos, a fecha libre o ambos' })
  plan_departure_mode?: 'fixed' | 'on_demand' | 'both' | null;

  @ApiPropertyOptional({ enum: ['per_group', 'per_person'], description: 'Cómo se cobra el plan: precio único del paquete o por persona.' })
  @IsOptional()
  @IsIn(['per_group', 'per_person'], { message: 'El modo de cobro del plan debe ser por paquete o por persona' })
  plan_price_mode?: 'per_group' | 'per_person';

  @ApiPropertyOptional({ nullable: true, description: 'Mínimo de personas del grupo.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El mínimo de personas debe ser un número entero' })
  @Min(1, { message: 'El mínimo de personas es 1' })
  @Max(999)
  plan_min_pax?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Máximo de personas del grupo.' })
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

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_booking?: boolean;

  @ApiPropertyOptional({
    description: 'Indica que el servicio requiere asignación de estación física para reservar o iniciar atención.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_station?: boolean;

  @IsOptional()
  @IsEnum(BookingMode)
  booking_mode?: BookingMode;

  @ApiPropertyOptional({
    description:
      'Reservas simultáneas que acepta el servicio sin profesional (modo libre o híbrido). null = sin límite.',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'Los cupos por horario deben ser al menos 1' })
  @Max(1000, { message: 'Los cupos por horario no pueden superar 1000' })
  booking_slot_capacity?: number | null;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_recurring?: boolean;

  @ApiPropertyOptional({
    description: 'Intervalo de días en que se repite el servicio recurrente (1-365)',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El intervalo de recurrencia debe ser al menos 1 día' })
  @Max(365, { message: 'El intervalo de recurrencia no puede superar los 365 días' })
  recurrence_interval_days?: number | null;

  @IsOptional()
  @IsString()
  service_instructions?: string;

  @ApiPropertyOptional({
    description:
      'Minutos que tarda la cocina en prepararlo. Manda la urgencia de la ficha en la pantalla de cocina.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10080)
  @Type(() => Number)
  preparation_time_minutes?: number;

  /**
   * QUI-651 — estacion de preparacion del plato. Solo significativo para
   * `product_type = 'prepared'`.
   *
   * NULL significa "cae en el KDS por defecto de la tienda", que es lo que hace
   * funcionar el caso de una sola estacion sin configurar nada. Se acepta null
   * explicito para poder LIMPIAR la estacion en una edicion: sin eso, un plato
   * asignado a barra no podria volver a "la que sea".
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  kds_id?: number | null;

  /**
   * QUI-1278 — «Entrega por KDS» de un producto que no se prepara. null =
   * según la tienda (por defecto), true = Sí, false = No. Regla en
   * `kitchen-fire/kds-delivery.util.ts`.
   */
  @IsOptional()
  @IsBoolean()
  kds_delivery?: boolean | null;

  /**
   * QUI-1518 — «Incluir en la comanda» (papel) de un producto que no se prepara.
   * null = según la tienda (por defecto), true = Sí, false = No.
   */
  @IsOptional()
  @IsBoolean()
  paper_delivery?: boolean | null;

  // Consultation-specific fields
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

  @ApiPropertyOptional({
    description:
      'Categorías a las que pertenece. La lista reemplaza a la anterior.',
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  category_ids?: number[];

  @ApiPropertyOptional({
    description:
      'Impuestos que se le aplican al venderlo. La lista reemplaza a la anterior.',
  })
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  tax_category_ids?: number[];

  @ApiPropertyOptional({
    description:
      'Código de la categoría fiscal oficial. Solo informa: propone el impuesto, no lo cambia. null la quita.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  fiscal_category_code?: string | null;

  @ApiPropertyOptional({
    description:
      'Excluido de IVA: no causa IVA. Distinto de exento, que es IVA al 0 %.',
  })
  // La columna no admite nulos: `null` es «no lo cambies».
  @Transform(({ value }) => value ?? undefined)
  @IsOptional()
  @IsBoolean()
  iva_excluded?: boolean;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  image_urls?: string[];

  @ApiPropertyOptional({
    description:
      'Existencias iniciales repartidas por bodega o tienda.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StockByLocationDto)
  stock_by_location?: StockByLocationDto[];

  @ApiPropertyOptional({
    description:
      'Qué hacer con el stock existente cuando cambia la estructura del producto: \'first\' lo deja todo en la primera ubicación, \'distribute\' lo reparte, \'reset\' lo pone en cero.',
  })
  @IsOptional()
  @IsString()
  @IsIn(['first', 'distribute', 'reset'])
  stock_transfer_mode?: 'first' | 'distribute' | 'reset';

  @ApiPropertyOptional({
    description:
      'Qué hacer con el stock de una variante que se elimina: \'first\' pasa al producto base, \'distribute\' se reparte entre las que quedan, \'reset\' se descarta.',
  })
  @IsOptional()
  @IsString()
  @IsIn(['first', 'distribute', 'reset'])
  variant_removal_stock_mode?: 'first' | 'distribute' | 'reset';

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateVariantWithStockDto)
  variants?: CreateVariantWithStockDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ProductImageDto)
  images?: ProductImageDto[];

  @ApiPropertyOptional({
    description:
      'Por categoría, si el impuesto va INCLUIDO en el precio (true) o se suma encima (false). Las claves son ids de tax_category_ids del mismo payload; sin entrada se preserva el flag guardado (o se hereda el catálogo si la asignación es nueva). Sin tax_category_ids se ignora.',
  })
  @IsOptional()
  @Transform(({ value }) => normalizeTaxInclusiveMapKeys(value))
  tax_inclusive_map?: Record<string, boolean>;
}

/**
 * Lista en la query (`?x=1,2` o `x` repetido). Vacío → `undefined` (sin
 * filtro). Lee `obj`, no `value`: la conversión implícita del pipe global ya
 * habría tocado el valor.
 */
const QueryList = (kind: 'number' | 'string') =>
  Transform(({ obj, key }) => {
    const raw = obj?.[key];
    if (raw === undefined || raw === null) return undefined;
    const parsed = (Array.isArray(raw) ? raw : String(raw).split(','))
      .map((item: unknown) => String(item).trim())
      .filter((item: string) => item !== '')
      .map((item: string) => (kind === 'number' ? Number(item) : item));
    return parsed.length === 0 ? undefined : parsed;
  });

/**
 * Query de `GET /store/products` y `GET /store/products/ids`. Todo booleano de
 * este DTO usa `@QueryBoolean()`, nunca `@Type(() => Boolean)`: con la
 * conversión implícita del pipe global, `?campo=false` llegaba como `true`
 * (QUI-742).
 */
export class ProductQueryDto {
  // B.1 (F-039, ADR-09): `@Min(1)` paridad catálogo — `?page=0` era skip
  // negativo (5xx). Sin `@Max`: bulk pagina con limit grande vía `/ids`.
  // B.1 (F-043): empty→undefined — `?page=` era `Number('')=0`.
  // `@Type` NO corre cuando hay `@Transform` (ver campo `ids`): la
  // conversión a Number vive DENTRO del transform, misma función que antes.
  @IsOptional()
  @Transform(({ obj, key }) => {
    const raw = obj?.[key];
    if (raw === '' || raw === null || raw === undefined) return undefined;
    return typeof raw === 'number' ? raw : Number(raw);
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  // B.1 (F-039, ADR-09): `?limit=0` era `data:[]` con `total:N`
  // (envoltorio contradictorio); `?limit=-5` era take negativo (last-N).
  // B.1 (F-043): empty→undefined — `?limit=` era `take:0`.
  // Conversión dentro del transform (`@Type` no corre con `@Transform`).
  @IsOptional()
  @Transform(({ obj, key }) => {
    const raw = obj?.[key];
    if (raw === '' || raw === null || raw === undefined) return undefined;
    return typeof raw === 'number' ? raw : Number(raw);
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number = 10;

  // B.1 (F-033/F-041, ADR-09): `@MaxLength(200)`+trim+empty→undefined.
  // Overlong→400 SYS_VALIDATION_001; query larga ya no explota el AND×OR.
  // `value` es seguro aquí (string→string es identidad bajo implicit
  // conversion); no-string se entrega intacto para que `@IsString` lo 400.
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() || undefined : value,
  )
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsEnum(ProductState)
  state?: ProductState;

  // B.1 (F-043, ADR-09): empty→undefined + `@Min(1)` paridad catálogo.
  // Conversión dentro del transform (`@Type` no corre con `@Transform`).
  @IsOptional()
  @Transform(({ obj, key }) => {
    const raw = obj?.[key];
    if (raw === '' || raw === null || raw === undefined) return undefined;
    return typeof raw === 'number' ? raw : Number(raw);
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;

  // B.1 (F-043, ADR-09): `?category_id=` era `Number('')=0` → filtraba por
  // categoría inexistente 0 (listado vacío en vez de sin filtro).
  // Conversión dentro del transform (`@Type` no corre con `@Transform`).
  @IsOptional()
  @Transform(({ obj, key }) => {
    const raw = obj?.[key];
    if (raw === '' || raw === null || raw === undefined) return undefined;
    return typeof raw === 'number' ? raw : Number(raw);
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  category_id?: number;

  /**
   * QUI-1364 — varias categorías a la vez (`?category_ids=1,2` o repetido):
   * productos que estén en CUALQUIERA de ellas. Con `without_category=true`
   * suma además los que no tienen categoría (unión, no intersección).
   * Vacío → sin filtro, igual que `ids`.
   */
  @IsOptional()
  @Transform(({ obj }) => {
    if (obj?.category_ids === undefined || obj?.category_ids === null) {
      return undefined;
    }
    const parsed = (
      Array.isArray(obj.category_ids)
        ? obj.category_ids
        : String(obj.category_ids).split(',')
    )
      .map((raw: unknown) => String(raw).trim())
      .filter((raw: string) => raw !== '')
      .map((raw: string) => Number(raw));
    return parsed.length === 0 ? undefined : parsed;
  })
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Type(() => Number)
  category_ids?: number[];

  // B.1 (F-043, ADR-09): empty→undefined + `@Min(1)` paridad catálogo.
  // Conversión dentro del transform (`@Type` no corre con `@Transform`).
  @IsOptional()
  @Transform(({ obj, key }) => {
    const raw = obj?.[key];
    if (raw === '' || raw === null || raw === undefined) return undefined;
    return typeof raw === 'number' ? raw : Number(raw);
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  brand_id?: number;

  /**
   * Filtra a productos sin ninguna categoría asignada (`product_categories`
   * vacío). Solo `true` activa el filtro; `'false'`/ausente no lo aplican.
   * Junto a `category_ids` se unen (esas categorías O sin categoría).
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  without_category?: boolean;

  /** Filtra a productos sin marca (`brand_id` nulo). Mismo contrato que `without_category`. */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  without_brand?: boolean;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  include_inactive?: boolean = false;

  // B.1 (F-040, ADR-09): `?pos_optimized=false` activaba la rama POS y
  // forzaba `state=active` — lo opuesto a lo pedido.
  // Ausente → default `false` intacto; `''` → undefined (falsy ≡ false en
  // todos los usos: `pos_optimized ?` en findAll/buildProductWhere).
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  pos_optimized?: boolean = false;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  scale_code?: number;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  include_stock?: boolean = true;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  include_variants?: boolean = false;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  track_inventory?: boolean;

  @IsOptional()
  @IsEnum(ProductType)
  product_type?: ProductType;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  requires_booking?: boolean;

  /**
   * Restaurant Suite (Fase H) — when supplied, the listing is filtered to
   * products whose `is_sellable` flag matches this value. The POS always
   * sends `is_sellable=true` to hide pure ingredients (Phase A). Defaults
   * to undefined to keep retail catalog reads byte-identical to today
   * (existing products all have `is_sellable=true` by default anyway).
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_sellable?: boolean;

  /**
   * POS order editor: `true` hides service plans, which cannot be added to an
   * existing order (SERVICE_PLAN_030). Absent or `false` → no filter.
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  exclude_plans?: boolean;

  /**
   * Restaurant Suite — filtra el listado a productos producibles por lote
   * (insumos con stock propio). El form de Producción envía `is_batch_produced=true`.
   * Por defecto undefined para no alterar las lecturas del catálogo.
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_batch_produced?: boolean;

  /**
   * Pestañas del listado (Venta · Insumos · Uso interno): filtra por
   * naturaleza de uso. Ausente → sin filtro. Con `pos_optimized` el servidor
   * fuerza `sale` sin importar lo que mande el cliente.
   */
  @IsOptional()
  @IsEnum(ProductUsageNature)
  usage_nature?: ProductUsageNature;

  /**
   * Restaurant Suite — filtra el listado por la bandera `is_ingredient`
   * (insumos de receta). El CLIENTE manda el default explícito (ADR-6):
   *   - `is_ingredient=false` → solo productos (el default del listado admin)
   *   - `is_ingredient=true`  → solo insumos
   *   - ausente               → productos E insumos (tercer estado "Todos")
   *
   * ADR-6 — `@QueryBoolean()` lee `obj[key]`, NO `value`: con la conversión
   * implícita del pipe global, `?is_ingredient=false` devolvería insumos.
   *
   * No admite default server-side: lo que "todos" significa se decide en el
   * cliente (omitir el parámetro), no al silenciar un valor por defecto.
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_ingredient?: boolean;

  /**
   * Hotelería (R5) — filtra por los productos "Noche – {tipo}" que pertenecen
   * a un tipo de habitación (`lodging_unit_types.product_id`):
   *   - `is_lodging=true`  → solo noches de hotel (filtro "Hotelería")
   *   - `is_lodging=false` → todo menos las noches de hotel
   *   - ausente            → sin filtro, salvo con `pos_optimized`: el POS
   *     nunca lista noches (se cobran desde la cuenta del huésped).
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_lodging?: boolean;

  /**
   * Antepone los productos con `is_featured=true` en el orden del listado
   * (desempatando por `created_at desc`). Ausente → el orden actual del
   * catálogo se mantiene intacto (`created_at desc`).
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  featured_first?: boolean;

  /**
   * Segundo criterio de orden del listado: dentro de cada bloque de
   * `featured_first` (y en todo el listado cuando no hay ningún destacado),
   * antepone los productos MÁS VENDIDOS de la tienda en los últimos 30 días.
   *
   * "Vendido" no se inventa aquí: el ranking sólo cuenta líneas de órdenes en
   * `COMPLETED_SALE_STATES` (contrato `analytics-metrics.contract.ts`), así que
   * un borrador o una orden cancelada nunca empuja un producto al frente.
   *
   * Ausente → el orden no cambia. Combinado con `featured_first=true` produce
   * la prioridad que pide el POS: destacados → más vendidos → resto (newest).
   */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  best_selling_first?: boolean;

  /**
   * QUI-1527 — orden del listado, sobre todo el conjunto filtrado. Solo, manda
   * también con búsqueda, categoría o marca. Con `best_selling_first`
   * («Destacados y más vendidos» del POS) ordena el RESTO, detrás de los que
   * se anteponen. El precio es el que muestra la fila del producto (con
   * variantes, el menor de ellas); sin precio, al final (QUI-1535).
   * Ausente → el orden no cambia. Con `barcode` no aplica.
   */
  @IsOptional()
  @IsIn(PRODUCT_SORTS)
  sort_by?: ProductSort;

  // Hidrata una selección concreta de productos (los que el usuario marcó en el
  // stack de edición masiva), aceptando `?ids=1&ids=2` o `?ids=1,2`.
  // B.1 (F-086, ADR-09): `?ids=` → `undefined` (sin filtro), NO `[]` con
  // semántica libre — DB-17 exige `/ids` ≡ listado. `@ArrayMaxSize(1000)`
  // = `MAX_PRODUCT_IDS` (literal: importar el servicio desde el DTO sería
  // ciclo dto↔service bajo swc).
  @IsOptional()
  @Transform(({ obj }) => {
    if (obj?.ids === undefined || obj?.ids === null) return undefined;
    const parsed = (
      Array.isArray(obj.ids) ? obj.ids : String(obj.ids).split(',')
    )
      .map((raw: unknown) => String(raw).trim())
      .filter((raw: string) => raw !== '')
      .map((raw: string) => Number(raw));
    return parsed.length === 0 ? undefined : parsed;
  })
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Type(() => Number)
  ids?: number[];

  // QUI-1410 — filtros de varios valores de la edición masiva. Dentro de un
  // filtro los valores se unen; entre filtros se combinan. Cómo se traducen:
  // `services/product-catalog-filters.util.ts`.
  /** Con `without_brand=true` suma además los productos sin marca. */
  @IsOptional()
  @QueryList('number')
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Min(1, { each: true })
  brand_ids?: number[];

  @IsOptional()
  @QueryList('string')
  @IsArray()
  @IsIn(CATALOG_PRODUCT_TYPES, { each: true })
  product_types?: string[];

  /** Solo activo/inactivo: «Archivado» = eliminado (QUI-1097). */
  @IsOptional()
  @QueryList('string')
  @IsArray()
  @IsIn(CATALOG_STATES, { each: true })
  states?: string[];

  @IsOptional()
  @QueryList('string')
  @IsArray()
  @IsIn(CATALOG_CHANNELS, { each: true })
  channels?: CatalogChannel[];

  @IsOptional()
  @QueryList('number')
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Min(1, { each: true })
  tax_category_ids?: number[];

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  without_tax?: boolean;

  @IsOptional()
  @QueryList('number')
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Min(1, { each: true })
  price_tier_ids?: number[];

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  without_price_tier?: boolean;

  @IsOptional()
  @QueryList('number')
  @IsArray()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Min(1, { each: true })
  kds_ids?: number[];

  /** Sin estación propia: usa la estación por defecto de la tienda. */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  without_kds?: boolean;

  @IsOptional()
  @QueryList('string')
  @IsArray()
  @IsIn(CATALOG_KDS_DELIVERY, { each: true })
  kds_delivery_modes?: CatalogKdsDelivery[];

  @IsOptional()
  @QueryList('string')
  @IsArray()
  @IsIn(CATALOG_USES, { each: true })
  uses?: CatalogUse[];

  /** `false` = agotado: lleva inventario y no tiene unidades disponibles. */
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  has_stock?: boolean;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_on_sale?: boolean;

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  has_image?: boolean;

  /**
   * «Ver lo importado»: `public_id` de una importación. Deja los productos que
   * creó o actualizó, sin los deshechos; una de otra tienda no deja ninguno.
   */
  @IsOptional()
  @IsUUID()
  import_run?: string;
}

// Product Variants DTOs
export class CreateProductVariantDto {
  /**
   * Subcuenta PUC de ingreso propia de la variante. Gana sobre la del producto
   * padre. Ver `PUC_ACCOUNT_CODE_REGEX`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(PUC_ACCOUNT_CODE_REGEX, { message: PUC_ACCOUNT_CODE_MESSAGE })
  account_code?: string | null;

  @IsString()
  @MaxLength(100)
  sku: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  barcode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price_override?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price?: number;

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
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'La cantidad en stock no puede ser negativa' })
  stock_quantity?: number = 0;

  @IsOptional()
  @IsObject()
  attributes?: Record<string, any>;

  @IsOptional()
  @IsInt()
  image_id?: number;
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  track_inventory_override?: boolean | null;
  @ApiPropertyOptional({
    description: 'Override of service duration in minutes',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  service_duration_minutes?: number;

  @ApiPropertyOptional({
    enum: ['minute', 'hour', 'day'],
    nullable: true,
    description: 'Unidad en que se muestra la duración del servicio. Solo presentación: la duración se guarda en minutos.',
  })
  @IsOptional()
  @IsIn(['minute', 'hour', 'day'], { message: 'La unidad de duración debe ser minuto, hora o día' })
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;


  @ApiPropertyOptional({ enum: ['per_session', 'package', 'subscription'] })
  @IsOptional()
  @IsIn(['per_session', 'package', 'subscription'])
  service_pricing_type?: 'per_session' | 'package' | 'subscription';

  @ApiPropertyOptional({
    description: 'Override of buffer minutes between bookings',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  buffer_minutes?: number;

  @ApiPropertyOptional({
    description: 'Override of preparation time before service',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  preparation_time_minutes?: number;
}

export class UpdateProductVariantDto {
  /**
   * Subcuenta PUC de ingreso propia de la variante. `null` la limpia y devuelve
   * la variante a heredar del producto padre. Ver `PUC_ACCOUNT_CODE_REGEX`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(PUC_ACCOUNT_CODE_REGEX, { message: PUC_ACCOUNT_CODE_MESSAGE })
  account_code?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  barcode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsObject()
  attributes?: Record<string, any>;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price_override?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price?: number;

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
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'La cantidad en stock no puede ser negativa' })
  stock_quantity?: number;

  @IsOptional()
  @IsInt()
  image_id?: number;
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  track_inventory_override?: boolean | null;
  @ApiPropertyOptional({
    description: 'Override of service duration in minutes',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  service_duration_minutes?: number;

  @ApiPropertyOptional({
    enum: ['minute', 'hour', 'day'],
    nullable: true,
    description: 'Unidad en que se muestra la duración del servicio. Solo presentación: la duración se guarda en minutos.',
  })
  @IsOptional()
  @IsIn(['minute', 'hour', 'day'], { message: 'La unidad de duración debe ser minuto, hora o día' })
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;


  @ApiPropertyOptional({ enum: ['per_session', 'package', 'subscription'] })
  @IsOptional()
  @IsIn(['per_session', 'package', 'subscription'])
  service_pricing_type?: 'per_session' | 'package' | 'subscription';

  @ApiPropertyOptional({
    description: 'Override of buffer minutes between bookings',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  buffer_minutes?: number;

  @ApiPropertyOptional({
    description: 'Override of preparation time before service',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  preparation_time_minutes?: number;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  available_for_ecommerce?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_featured?: boolean;

  @IsOptional()
  @IsString()
  @IsIn(['first', 'distribute', 'reset'])
  variant_removal_stock_mode?: 'first' | 'distribute' | 'reset';
}

export class UpdateProductWithVariantsDto {
  /**
   * Subcuenta PUC de ingreso propia del producto. `null` la limpia. Ver
   * `PUC_ACCOUNT_CODE_REGEX`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(PUC_ACCOUNT_CODE_REGEX, { message: PUC_ACCOUNT_CODE_MESSAGE })
  account_code?: string | null;

  @IsOptional()
  @IsInt()
  brand_id?: number;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  slug?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio base no puede ser negativo' })
  base_price?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @ApiPropertyOptional({
    description:
      'Código de balanza (PLU) de la etiqueta de peso variable. Entero 1..999999, único por tienda entre productos no archivados. null lo limpia.',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(999999)
  @Type(() => Number)
  scale_code?: number | null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price?: number;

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
  @IsBoolean()
  @Type(() => Boolean)
  available_for_ecommerce?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_featured?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio de oferta no puede ser negativo' })
  sale_price?: number;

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

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  track_inventory?: boolean;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'El stock mínimo no puede ser negativo' })
  min_stock_level?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'El stock máximo no puede ser negativo' })
  max_stock_level?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'El punto de reorden no puede ser negativo' })
  reorder_point?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'La cantidad de reorden no puede ser negativa' })
  reorder_quantity?: number;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_serial_numbers?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_batch_tracking?: boolean;

  @IsOptional()
  @IsEnum(ProductState)
  state?: ProductState;

  @IsOptional()
  @IsEnum(PricingType)
  pricing_type?: PricingType;

  @IsOptional()
  @IsEnum(ProductType)
  product_type?: ProductType;

  // Service-specific fields
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'La duración del servicio debe ser al menos 1 minuto' })
  service_duration_minutes?: number;

  @ApiPropertyOptional({
    enum: ['minute', 'hour', 'day'],
    nullable: true,
    description: 'Unidad en que se muestra la duración del servicio. Solo presentación: la duración se guarda en minutos.',
  })
  @IsOptional()
  @IsIn(['minute', 'hour', 'day'], { message: 'La unidad de duración debe ser minuto, hora o día' })
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;


  @ApiPropertyOptional({
    enum: ['fixed_price', 'station_rate'],
    nullable: true,
    description: 'Cómo se cobra un alquiler de estación: precio fijo del producto o tarifa por tiempo de la estación.',
  })
  @IsOptional()
  @IsIn(['fixed_price', 'station_rate'], { message: 'El modo de precio del alquiler debe ser precio fijo o tarifa de la estación' })
  rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;


  @IsOptional()
  @IsEnum(ServiceModality)
  service_modality?: ServiceModality;

  @IsOptional()
  @IsEnum(ServicePricingType)
  service_pricing_type?: ServicePricingType;

  // QUI-1060 modo Plan (solo con service_pricing_type = package). null limpia el valor.
  @ApiPropertyOptional({ nullable: true, description: 'Duración del plan en días (modo Plan).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Los días del plan deben ser un número entero' })
  @Min(1, { message: 'El plan dura mínimo 1 día' })
  @Max(365)
  plan_duration_days?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Noches del plan (informativo, no supera los días).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Las noches del plan deben ser un número entero' })
  @Min(0, { message: 'Las noches del plan no pueden ser negativas' })
  @Max(365)
  plan_duration_nights?: number | null;

  // QUI-1090 (B1): hora que se le informa al cliente en servicios de varios días.
  @ApiPropertyOptional({ nullable: true, example: '08:00', description: 'Hora de llegada (HH:mm) informada al cliente en servicios de varios días.' })
  @IsOptional()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'La hora de llegada debe tener el formato HH:mm' })
  service_arrival_time?: string | null;

  @ApiPropertyOptional({ enum: ['fixed', 'on_demand', 'both'], nullable: true })
  @IsOptional()
  @IsIn(['fixed', 'on_demand', 'both'], { message: 'El modo de eventos del plan debe ser fijos, a fecha libre o ambos' })
  plan_departure_mode?: 'fixed' | 'on_demand' | 'both' | null;

  @ApiPropertyOptional({ enum: ['per_group', 'per_person'], description: 'Cómo se cobra el plan: precio único del paquete o por persona.' })
  @IsOptional()
  @IsIn(['per_group', 'per_person'], { message: 'El modo de cobro del plan debe ser por paquete o por persona' })
  plan_price_mode?: 'per_group' | 'per_person';

  @ApiPropertyOptional({ nullable: true, description: 'Mínimo de personas del grupo.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El mínimo de personas debe ser un número entero' })
  @Min(1, { message: 'El mínimo de personas es 1' })
  @Max(999)
  plan_min_pax?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'Máximo de personas del grupo.' })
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

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_booking?: boolean;

  @ApiPropertyOptional({
    description: 'Indica que el servicio requiere asignación de estación física para reservar o iniciar atención.',
  })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_station?: boolean;

  @IsOptional()
  @IsEnum(BookingMode)
  booking_mode?: BookingMode;

  @ApiPropertyOptional({
    description:
      'Reservas simultáneas que acepta el servicio sin profesional (modo libre o híbrido). null = sin límite.',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'Los cupos por horario deben ser al menos 1' })
  @Max(1000, { message: 'Los cupos por horario no pueden superar 1000' })
  booking_slot_capacity?: number | null;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_recurring?: boolean;

  @ApiPropertyOptional({
    description: 'Intervalo de días en que se repite el servicio recurrente (1-365)',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El intervalo de recurrencia debe ser al menos 1 día' })
  @Max(365, { message: 'El intervalo de recurrencia no puede superar los 365 días' })
  recurrence_interval_days?: number | null;

  @IsOptional()
  @IsString()
  service_instructions?: string;

  // Consultation-specific fields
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

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  category_ids?: number[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  tax_category_ids?: number[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  image_urls?: string[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StockByLocationDto)
  stock_by_location?: StockByLocationDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => UpdateVariantWithStockDto)
  variants_to_update?: UpdateVariantWithStockDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateVariantWithStockDto)
  variants_to_add?: CreateVariantWithStockDto[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  variant_ids_to_remove?: number[];
}

export class UpdateVariantWithStockDto {
  /**
   * Subcuenta PUC de ingreso propia de la variante. `null` la limpia y vuelve a
   * heredar del producto padre. Ver `PUC_ACCOUNT_CODE_REGEX`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(PUC_ACCOUNT_CODE_REGEX, { message: PUC_ACCOUNT_CODE_MESSAGE })
  account_code?: string | null;

  @IsInt()
  id: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  barcode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsObject()
  attributes?: Record<string, any>;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price_override?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio no puede ser negativo' })
  price?: number;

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
  @IsBoolean()
  @Type(() => Boolean)
  available_for_ecommerce?: boolean;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_featured?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0, { message: 'El precio de oferta no puede ser negativo' })
  sale_price?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0, { message: 'La cantidad en stock no puede ser negativa' })
  stock_quantity?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StockByLocationDto)
  stock_by_location?: StockByLocationDto[];

  @IsOptional()
  @IsInt()
  image_id?: number | null;

  @IsOptional()
  @IsString()
  variant_image_url?: string | null;
}

// Bulk Upload DTOs
export class BulkProductItemDto {
  @IsNotEmpty({ message: 'Product name is required' })
  @IsString()
  name: string;

  @IsNotEmpty({ message: 'Base price is required' })
  @IsNumber({}, { message: 'Base price must be a number' })
  @Min(0, { message: 'Base price must be positive' })
  base_price: number;

  @IsNotEmpty({ message: 'SKU is required' })
  @IsString()
  sku: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  barcode?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(999999)
  @Type(() => Number)
  scale_code?: number;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  slug?: string;

  @IsOptional()
  brand_id?: number | string;

  @IsOptional()
  category_ids?: (number | string)[] | string;

  @IsOptional()
  tax_category_ids?: (number | string)[] | string;

  @IsOptional()
  @IsNumber({}, { message: 'Stock quantity must be a number' })
  @Min(0, { message: 'Stock quantity must be positive' })
  stock_quantity?: number;

  @IsOptional()
  @IsNumber({}, { message: 'Cost price must be a number' })
  @Min(0, { message: 'Cost price must be positive' })
  cost_price?: number;

  @IsOptional()
  @IsNumber({}, { message: 'Weight must be a number' })
  @Min(0, { message: 'Weight must be positive' })
  weight?: number;

  @IsOptional()
  @IsNumber({}, { message: 'Profit margin must be a number' })
  @Min(0, { message: 'Profit margin must be positive' })
  profit_margin?: number;

  @IsOptional()
  @IsString()
  state?: string;

  @IsOptional()
  @IsBoolean()
  available_for_ecommerce?: boolean;

  @IsOptional()
  @IsBoolean()
  is_featured?: boolean;

  @IsOptional()
  @IsBoolean()
  allow_pos_price_override?: boolean;

  @IsOptional()
  @IsBoolean()
  has_multiple_price_tiers?: boolean;

  @IsOptional()
  @IsBoolean()
  offer_loose_unit?: boolean;

  // ===== Restaurant Suite toggles (Fase A additive, exposed in Fase B) =====
  @IsOptional()
  @IsBoolean()
  is_sellable?: boolean;

  @IsOptional()
  @IsBoolean()
  is_ingredient?: boolean;

  @IsOptional()
  @IsBoolean()
  is_combo?: boolean;

  @IsOptional()
  @IsBoolean()
  is_batch_produced?: boolean;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateProductVariantDto)
  variants?: CreateProductVariantDto[];

  @IsOptional()
  @IsString()
  warehouse_code?: string;

  @IsOptional()
  @IsString()
  warehouse_name?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StockByLocationDto)
  stock_by_location?: StockByLocationDto[];

  @IsOptional()
  @IsString()
  product_type?: string;

  @IsOptional()
  @IsBoolean()
  track_inventory?: boolean;

  @IsOptional()
  @IsNumber()
  service_duration_minutes?: number;

  @IsOptional()
  @IsString()
  service_modality?: string;

  @IsOptional()
  @IsString()
  service_pricing_type?: string;

  @IsOptional()
  @IsBoolean()
  requires_booking?: boolean;

  @IsOptional()
  @IsString()
  booking_mode?: string;

  @IsOptional()
  @IsNumber()
  buffer_minutes?: number;

  @IsOptional()
  @IsBoolean()
  is_recurring?: boolean;

  @ApiPropertyOptional({
    description: 'Intervalo de días en que se repite el servicio recurrente (1-365)',
  })
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1, { message: 'El intervalo de recurrencia debe ser al menos 1 día' })
  @Max(365, { message: 'El intervalo de recurrencia no puede superar los 365 días' })
  recurrence_interval_days?: number | null;

  @IsOptional()
  @IsString()
  service_instructions?: string;

  @IsOptional()
  @IsBoolean()
  is_consultation?: boolean;

  @IsOptional()
  @IsBoolean()
  send_preconsultation?: boolean;

  @IsOptional()
  @IsNumber()
  consultation_template_id?: number;

  @IsOptional()
  @IsNumber()
  preconsultation_template_id?: number;

  @IsOptional()
  @IsNumber()
  preparation_time_minutes?: number;

  @IsOptional()
  @IsNumber()
  min_stock_level?: number;

  @IsOptional()
  @IsNumber()
  max_stock_level?: number;

  @IsOptional()
  @IsNumber()
  reorder_point?: number;

  @IsOptional()
  @IsNumber()
  reorder_quantity?: number;

  @IsOptional()
  @IsBoolean()
  requires_serial_numbers?: boolean;

  @IsOptional()
  @IsBoolean()
  requires_batch_tracking?: boolean;

  @IsOptional()
  @IsString()
  pricing_type?: string;
}

export class BulkProductUploadDto {
  @IsNotEmpty({ message: 'Products array is required' })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BulkProductItemDto)
  products: BulkProductItemDto[];
}

/** Tope de filas por página al confirmar una sesión de carga masiva. */
export const MAX_BULK_UPLOAD_PAGE = 100;

/**
 * Body de `POST store/products/bulk/upload-session`. Sin `offset`/`limit` se
 * confirma el archivo completo (comportamiento legacy); con ellos se procesa
 * solo la página `[offset, offset + limit)`.
 */
export class BulkUploadSessionDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_BULK_UPLOAD_PAGE)
  limit?: number;

  /**
   * Consentimiento explícito de carga inicial de inventario. Obligatorio
   * (`true`) cuando el archivo trae filas con "Cantidad Inicial"; sin él el
   * commit se rechaza (PROD_BULK_INITIAL_LOAD_ACK_001) sin escribir nada.
   */
  @IsOptional()
  @IsBoolean()
  initial_load_ack?: boolean;

  /** QUI-1004 — nombre y huella del archivo (vienen del analyze). */
  @BulkFileNameField()
  file_name?: string;

  @BulkFileHashField()
  file_hash?: string;
}

/** Why a variant's declared stock was not loaded by the bulk import. */
export type BulkVariantStockSkipCode =
  | 'VARIANT_STOCK_NO_ACK'
  | 'VARIANT_STOCK_NOT_OVERWRITTEN'
  | 'VARIANT_STOCK_NOT_TRACKED'
  | 'VARIANT_STOCK_VARIANT_NOT_FOUND';

/**
 * Stock per variant of one bulk-import row (only with `allowVariantStock`):
 * the variants that received their initial load and the ones that did not,
 * each with its reason.
 */
export class BulkVariantStockResultDto {
  loaded: { sku: string; variant_id: number; quantity: number }[];
  not_loaded: {
    sku: string;
    quantity: number;
    code: BulkVariantStockSkipCode;
    message: string;
    quantity_on_hand?: number;
  }[];
}

export class BulkUploadItemResultDto {
  row_number?: number;
  product_name?: string;
  sku?: string;
  action?: 'create' | 'update';
  product: any;
  status: 'success' | 'error' | 'skipped';
  message: string;
  error?: string;
  error_code?: string;
  variant_stock?: BulkVariantStockResultDto;
}

export class BulkUploadResultDto {
  success: boolean;
  total_processed: number;
  successful: number;
  failed: number;
  skipped: number;
  results: BulkUploadItemResultDto[];
}

/** Resultado de confirmar una página de la sesión (campos legacy + paginación). */
export class BulkUploadSessionResultDto extends BulkUploadResultDto {
  total: number;
  offset: number;
  limit: number;
  done: boolean;
}

export class BulkValidationResultDto {
  isValid: boolean;
  errors: string[];
  validProducts: BulkProductItemDto[];
}

export class BulkUploadTemplateDto {
  headers: string[];
  sample_data: any[];
  instructions: string;
}

export class GenerateProductDescriptionDto {
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  brand?: string;

  @IsOptional()
  @IsString()
  category?: string;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  base_price?: number;

  @IsOptional()
  @IsString()
  sku?: string;

  @IsOptional()
  @IsObject()
  extra_context?: Record<string, any>;
}

export class GenerateProductImageEnhancementDto {
  @IsString()
  @IsNotEmpty()
  image_url: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1200)
  prompt: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  product_name?: string;

  @IsOptional()
  @IsString()
  @IsIn(['physical', 'service'])
  product_type?: 'physical' | 'service';

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsObject()
  extra_context?: Record<string, any>;
}

export class GenerateProductImageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1200)
  prompt: string;

  @IsOptional()
  @IsString()
  @IsIn(['1:1', '4:3', '3:2', '16:9', '4:5', '9:16'])
  aspect_ratio?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  product_name?: string;

  @IsOptional()
  @IsString()
  @IsIn(['physical', 'service'])
  product_type?: 'physical' | 'service';

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsObject()
  extra_context?: Record<string, any>;
}

export * from './bulk-image-upload.dto';
export * from './bulk-image-analysis.dto';
export * from './update-product-promotions.dto';
export * from './bulk-product-analysis.dto';
export * from './bulk-edit-products.dto';
export * from './log-search-selection.dto';
