import {
  IsInt,
  IsString,
  IsOptional,
  IsNumber,
  IsArray,
  ArrayMinSize,
  IsBoolean,
  IsIn,
  ValidateNested,
  IsEnum,
  Max,
  Min,
  MaxLength,
  IsDateString,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import {
  order_channel_enum,
  order_delivery_type_enum,
  order_state_enum,
} from '@prisma/client';

export class CreateOrderItemDto {
  /** Existing scheduled reservation that authorizes a station-required service line. */
  @IsOptional()
  @IsInt()
  @Min(1)
  booking_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  product_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  product_variant_id?: number;

  @IsOptional()
  @IsString()
  @IsIn(['product', 'custom', 'physical', 'service'])
  item_type?: 'product' | 'custom' | 'physical' | 'service';

  @IsString()
  @MaxLength(255)
  product_name: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsString()
  variant_sku?: string;

  @IsOptional()
  @IsString()
  variant_attributes?: string;

  @IsInt()
  @Min(1)
  quantity: number;

  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  unit_price: number;

  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  total_price: number;

  /**
   * Tasa del impuesto de la línea como FRACCIÓN: `0.19` es 19%. La columna es
   * `Decimal(6,5)`, así que mandar `19` desbordaba el numérico de Postgres y
   * salía un `500 SYS_INTERNAL_001` en lugar de un 400 accionable.
   */
  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 5 })
  @Min(0)
  @Max(1, {
    message:
      'tax_rate se expresa como fracción: usa 0.19 para 19% (máximo 1 = 100%)',
  })
  tax_rate?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  tax_amount_item?: number;

  /**
   * QUI-INC — categoría fiscal DECLARADA para esta línea (`tax_categories.id`).
   *
   * El DTO sólo trae el snapshot agregado del impuesto (`tax_rate`,
   * `tax_amount_item`): números, sin clasificación. La clasificación
   * (`tax_type`: IVA / INC / ICA …) vive ÚNICAMENTE en `tax_categories`, y
   * `OrdersService.create` la resuelve normalmente desde
   * `product_tax_assignments` del producto. Cuando el producto no tiene
   * asignaciones —línea sin `product_id`, producto sin configurar— ese camino
   * no devuelve nada y antes se fabricaba un `tax_type: 'iva'` junto al
   * `prisma.create`. Este campo es la alternativa honesta: el cliente declara
   * DE QUÉ FILA del catálogo sale el impuesto y el servidor lee ahí
   * `tax_type` / `tax_name` / `tax_rate` / `is_inclusive`.
   *
   * Opcional y no autoritativo: si el producto SÍ tiene asignaciones, éstas
   * mandan (cero regresión). Si el id no existe en el alcance de la tienda ni
   * de su organización, la creación se rechaza con
   * `ORD_ITEM_TAX_CATEGORY_UNRESOLVABLE_001` (422) — nunca se inventa el tipo.
   *
   * Mismo campo y misma semántica que `PosItemDto.tax_category_id` del carril
   * de cobro (`POST /store/payments/pos`), que el POS web ya emite hoy desde
   * `pos-order.service.ts:mapCartItemForPos`.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  tax_category_id?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  catalog_unit_price?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  catalog_final_price?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  final_unit_price?: number;

  @IsOptional()
  @IsBoolean()
  is_price_overridden?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  price_override_reason?: string;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 3 })
  weight?: number;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  weight_unit?: string;

  // Bug 12: UoM de venta snapshot. Frontend envía 'kg'/'und'/'L' + factor
  // (ej. 250g por bolsa). Backend persiste en order_items para que el
  // ticket y los reportes históricos no dependan de products.
  @IsOptional()
  @IsString()
  @MaxLength(20)
  sale_unit_code?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 6 })
  @Transform(({ value }) => (value == null ? undefined : parseFloat(value)))
  sale_quantity?: number;

  // QUI-1096 — unidad en la que está expresado el precio ("kg" aunque la
  // línea se pesara en "g"). Se guarda como snapshot para que la reimpresión
  // diga "$25.000/kg" igual que el tiquete original.
  @IsOptional()
  @IsString()
  @MaxLength(20)
  price_unit_code?: string;

  /**
   * Multi-tarifa: id de la tarifa de precios aplicada a esta línea (opcional).
   * Si está presente y la tarifa no es la default, el caller debe tener
   * el permission `store:products:apply_pricing_tier`.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  applied_price_tier_id?: number;

  /**
   * Código de barras leído, cuando es el propio de la presentación aplicada.
   * Prueba que la caja se leyó y no se eligió de una lista: sin el permiso de
   * listas, el servidor solo acepta la presentación si este código es el suyo.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  scanned_barcode?: string;

  /**
   * Bug 7 — Tipo de producto de la línea (opcional). El frontend POS lo envía
   * para que `resolveInitialOrderState` detecte si la orden lleva un plato
   * (`product_type='prepared'`) y active el flujo `pending_delivery`.
   * Si ausente, se trata como no-prepared (orden normal).
   */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsIn(['physical', 'prepared', 'service', 'custom', 'combo', 'ingredient'])
  product_type?: 'physical' | 'prepared' | 'service' | 'custom' | 'combo' | 'ingredient';
}

export class CreateOrderDto {
  /**
   * Optional customer bound to the order. POS counter (consumidor final)
   * and table-less flows may omit it; the resulting order is persisted as
   * anonymous and `orders.customer_id` is `null`. When a valid id is
   * provided, the row is linked to the corresponding `users` row.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  customer_id?: number;

  /**
   * QUI-737 (B.4) — Alias de venta rápida ("Mesa 5", "Juan del taller").
   * Mutuamente excluyente con `customer_id` (CHECK `orders_customer_xor_alias`).
   * El `@Transform` colapsa un string en blanco a `undefined`; sin él `"   "`
   * pasaría `@IsOptional()` (que solo salta null/undefined) y se persistiría
   * un alias en blanco que imprime una línea vacía en el ticket.
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  )
  customer_alias?: string;

  /**
   * Optional. If provided, must match the store_id derived from RequestContext.
   * If omitted, the value is taken from the authenticated context.
   * Kept optional for backward compatibility with clients that still send it in the body.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  store_id?: number;

  @IsOptional()
  @IsString()
  order_number?: string;

  @IsOptional()
  @IsEnum(order_state_enum)
  state?: order_state_enum;

  /**
   * Bug 7 — Tipo de entrega de la orden. Necesario para que
   * `resolveInitialOrderState` decida si la orden va a `pending_delivery`
   * cuando además incluye un item `product_type='prepared'`. Si se omite,
   * `orders.create` persiste `direct_delivery`, igual que el default del schema.
   */
  @IsOptional()
  @IsEnum(order_delivery_type_enum)
  delivery_type?: order_delivery_type_enum;

  /** Canal de origen; si se omite, `orders.create` persiste `pos`. */
  @IsOptional()
  @IsEnum(order_channel_enum)
  channel?: order_channel_enum;

  // QUI-577: no `payment_status` here. `orders` has no such column (payment is
  // reflected by the `payments` table); declaring it let the field reach Prisma
  // through `UpdateOrderDto` and leak the model schema. Not declaring it makes
  // the global pipe (`forbidNonWhitelisted`) answer a clean 400.

  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  subtotal: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  tax_amount?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  shipping_cost?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  discount_amount?: number;

  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  total_amount: number;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  billing_address_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  shipping_address_id?: number;

  @IsOptional()
  @IsString()
  internal_notes?: string;

  /**
   * Staff-only note (optional, max 500 chars).
   * Set at creation only, never exposed to the customer.
   * Not editable after the order is created.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsDateString()
  estimated_delivery_date?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateOrderItemDto)
  items: CreateOrderItemDto[];

  @IsOptional()
  skip_schedule_validation?: boolean;
}
