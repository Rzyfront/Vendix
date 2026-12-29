import type { ChatOrderOrigin } from '../../orders/order-history/chat-order-origin.util';
import {
  IsSellerCode,
  normalizeSellerCodeInput,
} from '../../sellers/seller-code.util';
import {
  IsNumber,
  IsString,
  IsOptional,
  IsBoolean,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  IsDateString,
  IsIn,
  IsEnum,
  Min,
  Max,
  MaxLength,
  ValidateNested,
  IsInt,
  Matches,
  ValidateBy,
  ValidationArguments,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { table_status_enum } from '@prisma/client';
import type { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { PaymentLegDto } from './payment-leg.dto';
import { ScheduleInputDto } from '../../scheduled-orders/dto/scheduled-orders.dto';
import type { KitchenAutoFireOutcome } from '../../kitchen-fire/kitchen-auto-fire.util';
import { OrderLineBookingDto } from '../../orders/dto/order-line-booking.dto';

/** Nota libre de una adición elegida (QUI-994). Mismo límite que la nota de línea. */
export class PosOptionNoteDto {
  @IsInt()
  @Min(1)
  @Type(() => Number)
  option_id!: number;

  @IsString()
  @MaxLength(500)
  note!: string;
}

export class PosOrderItemDto {
  @IsOptional()
  @IsString()
  @IsIn(['product', 'custom'])
  item_type?: 'product' | 'custom';

  // Adiciones elegidas (ids de `product_options`). El servidor valida las
  // reglas del grupo y calcula el precio; el cliente nunca manda el delta.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  @Type(() => Number)
  option_ids?: number[];

  // Notas por adición, paralelas a `option_ids` (que sigue siendo un number[]
  // para no romper a los clientes viejos). Una nota de una opción que no se
  // eligió se ignora.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PosOptionNoteDto)
  option_notes?: PosOptionNoteDto[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  product_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  category_id?: number;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  category_ids?: number[];

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_variant_id?: number;

  @IsString()
  @MaxLength(255)
  product_name: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  product_sku?: string;

  @IsOptional()
  @IsString()
  variant_sku?: string;

  @IsOptional()
  variant_attributes?: Record<string, any>;

  @IsInt()
  @Min(1)
  @Type(() => Number)
  quantity: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  unit_price: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  total_price: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  final_unit_price?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  tax_category_id?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  price_override_reason?: string;

  /**
   * @deprecated F-010 (QUI-832) — el servidor NUNCA lee este campo en la
   * rama de producto ni en la rama custom de `PaymentsService.buildPosOrderItem`
   * (ambas recalculan la tasa desde `tax_category_id`/el catálogo). Se
   * conserva sólo porque `forbidNonWhitelisted` rompería a los clientes que
   * todavía lo mandan (POS web/móvil), y porque `orders.service.ts`
   * (`UpdateOrderItemsDto`/editor) SÍ lo lee para otra unidad: ahí es la
   * TASA DE LA LÍNEA (fracción), aquí NUNCA se persiste tal cual — el
   * servidor recalcula. Enviarlo desde POS no tiene efecto.
   *
   * Tasa del impuesto de la línea como FRACCIÓN: `0.19` es 19%. La columna es
   * `Decimal(6,5)`, así que mandar `19` desbordaba el numérico de Postgres y
   * salía un `500 SYS_INTERNAL_001` en lugar de un 400 accionable.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 5 })
  @Min(0)
  @Max(1, {
    message:
      'tax_rate se expresa como fracción: usa 0.19 para 19% (máximo 1 = 100%)',
  })
  @Type(() => Number)
  tax_rate?: number;

  /**
   * @deprecated F-010 (QUI-832) — mismo caso que `tax_rate`: el carril POS
   * (`PaymentsService.buildPosOrderItem`) ignora este valor y recalcula
   * `tax_amount_item` desde el catálogo/`tax_category_id` (unidad canónica:
   * impuesto POR UNIDAD DE PRECIO, ver `final-price.util.ts`). El editor de
   * órdenes (`orders.service.ts`, otra unidad/otro carril) sí lo lee. Enviarlo
   * desde POS no tiene efecto.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  tax_amount_item?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  cost?: number;

  // F-085/F-206: el contrato vuelve a 4 cifras. Estrecharlo a 3 convertía una
  // pesada legítima (p. ej. 1234,5 g ⇒ 1,2345 kg por conversión de unidad) en
  // un 400 DESPUÉS de pesar, sin cota en ningún cliente. La garantía vive en
  // el servidor (`getPosLineUnits` redondea a 3 antes de multiplicar, en
  // paridad con `numeric(10,3)`), no en rechazar la entrada: la 4ª cifra se
  // redondea, nunca se cobra de más ni deriva la relectura.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Type(() => Number)
  weight?: number;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  weight_unit?: string;

  // QUI-978 — unidad de venta ELEGIDA por el cajero ("g", "lb", "kg") y la
  // cantidad en esa unidad (300 de "300 g"). Se guardan como snapshot en
  // order_items para que el detalle y el ticket digan "300 g" y no "300".
  // Mismo contrato que CreateOrderItemDto (Bug 12).
  @IsOptional()
  @IsString()
  @MaxLength(20)
  sale_unit_code?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Type(() => Number)
  sale_quantity?: number;

  // QUI-1096 — unidad en la que está expresado el precio ("kg" aunque la
  // línea se pesara en "g"). Se guarda como snapshot para que la reimpresión
  // diga "$25.000/kg" igual que el tiquete original.
  @IsOptional()
  @IsString()
  @MaxLength(20)
  price_unit_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  // Multi-tarifa (Fase 5.5): id de la tarifa aplicada a esta línea. Si está
  // presente, el backend valida server-side el permission
  // `store:products:apply_pricing_tier` (super_admin / owner bypass) y
  // persiste el snapshot (id + name + stock_units_consumed) en order_items.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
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

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Type(() => Number)
  stock_units_consumed?: number;

  // Plan KDS fire-flows: marca de la intención del cajero en el POS
  // ("usar stock" en el modal de prepared-choice). Si true, el item NO
  // se enviará a cocina y su stock se descontará en el pago (sales
  // movement). Solo aplica a líneas `product_type='prepared'`; para
  // cualquier otro tipo el campo se ignora silenciosamente. Persistido
  // en `order_items.skip_kds` para que el backend lo recuerde hasta
  // el momento del pago.
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  skip_kds?: boolean;

  // QUI-999: the cashier's choice for a producible line with stock ("Cajero
  // elige" in the matrix): `stock` (default) or `production`. The server only
  // honors it where the matrix lets the cashier choose; anywhere else it is
  // ignored and the matrix decides. Persisted in
  // `order_items.fulfillment_destination`.
  @IsOptional()
  @IsIn(['stock', 'production'])
  fulfillment_destination?: 'stock' | 'production';

  // QUI-653 — "Para llevar" del POS (paso Consumo en 'entrega'). El frontend
  // estampa la decisión de la orden en cada línea (ver `isTakeawayOrder` del
  // checkout-shell); también acepta la marca per-línea del carrito
  // (`CartItem.isTakeaway`). Persistido en `order_items.is_takeaway` para que
  // el ticket de cocina lo muestre. Solo se envía cuando aplica: el default
  // del backend ya es false.
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_takeaway?: boolean;

  // QUI-431 — Seriales seleccionados por el cajero para esta línea.
  // Solo aplica a productos serializados (`requires_serial_numbers=true`);
  // para el resto se ignora silenciosamente (compatibilidad total).
  //
  // `serial_ids`: ids de filas existentes en `inventory_serial_numbers`
  // (selección desde el modal POS). El backend valida que sean del producto
  // y estén `in_stock`/`reserved` (SERIAL_REQUIRED_001) antes de marcarlos
  // `sold` y vincularlos al `order_item`.
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  serial_ids?: number[];

  // `serial_numbers`: seriales como texto libre. El backend los resuelve o
  // crea como filas reales del pool (`resolveOrCreateFromFreeText`) y luego
  // los trata igual que `serial_ids`. Mantiene la paridad pool↔stock.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  serial_numbers?: string[];

  // QUI-1089: schedule of a service line configured in the POS cart. The
  // booking is created inside the sale's transaction (station allocation
  // included): if anything fails, neither the order nor its bookings exist.
  // Only for a new sale; an adopted order schedules via PUT /orders/:id/items.
  @IsOptional()
  @ValidateNested()
  @Type(() => OrderLineBookingDto)
  booking?: OrderLineBookingDto;
}

export class PosInstallmentTermsDto {
  @IsInt()
  @Min(1)
  @Max(60)
  num_installments: number;

  @IsString()
  @IsIn(['weekly', 'biweekly', 'monthly'])
  frequency: string;

  @IsDateString()
  first_installment_date: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  interest_rate?: number;

  @IsOptional()
  @IsString()
  @IsIn(['simple', 'compound'])
  interest_type?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  initial_payment?: number;

  @IsOptional()
  @IsInt()
  initial_payment_method_id?: number;

  /**
   * QUI-1159 — cuenta bancaria (`bank_accounts.id`) a la que el cliente
   * transfirió el abono inicial. Obligatoria cuando el medio del abono es
   * transferencia; se ignora en los demás medios.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  initial_payment_bank_account_id?: number;

  /**
   * Optional reference of the initial payment (transfer receipt, card
   * approval). Stored like a leg reference, in `gateway_response.reference`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  initial_payment_reference?: string;
}

export class CreatePosPaymentDto {
  // Orden ya adoptada por el carrito POS: el cobro reutiliza esta fila.
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  order_id?: number;

  // Datos del cliente (opcionales para ventas anónimas)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  customer_id?: number;

  /**
   * QUI-737 (B.4) — Alias de venta rápida retail (POST /store/payments/pos, el
   * camino real que Pollo Árabe más usa). ADR-8: `customer_alias` explícito;
   * `customer_name` y `customer_phone` de abajo están obsoletos (QUI-743);
   * `customer_email` sigue vivo (metadata de Wompi). Mutuamente excluyente con
   * `customer_id` (CHECK orders_customer_xor_alias). `@Transform` colapsa
   * string en blanco a `undefined`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  )
  customer_alias?: string;

  /**
   * @deprecated QUI-743 (2026-12-06). Accepted and ignored: the sale takes the
   * customer from `customer_id` and the walk-in label from `customer_alias`;
   * nothing persists this value. Kept only so installed clients that still
   * send it (mobile POS) do not get a 400 from `forbidNonWhitelisted`.
   * Remove once no supported client sends it.
   */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  customer_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  customer_email?: string;

  /**
   * @deprecated QUI-743 (2026-12-06). Accepted and ignored; nothing persists
   * this value (see `customer_name`). Remove once no supported client sends it.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  @Matches(/^[\d+#*\s()-]*$/, {
    message:
      'El teléfono solo puede contener números y los símbolos + # * ( ) -',
  })
  customer_phone?: string;

  // Datos de la venta
  /**
   * Optional. If provided, must match the store_id derived from RequestContext.
   * If omitted, the value is taken from the authenticated context.
   * Kept optional for backward compatibility with clients that still send it in the body.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  store_id?: number;

  /**
   * ID de la sesión de caja abierta bajo la cual se procesa esta venta POS.
   * Informativo: el backend toma la sesión del operador (`opened_by` + `open`)
   * como `orders.origin_cash_session_id`. Con `inventory.pos_stock_scope =
   * register_location` ("Bodega de la caja"), el stock se valida, reserva y
   * descuenta SOLO de la bodega de esa caja (`SellableStockAllocator`).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  cash_register_session_id?: number;

  /**
   * Order items. Required for normal sales. When `table_session_id` is
   * provided the cashier is closing out an open table, so the items are
   * already on the draft order; in that case the body may omit them
   * (the backend re-derives totals from the table's existing order).
   * Either way, items sent are appended to the table's order so a
   * "final adjustments before pay" use case still works.
   */
  @IsOptional()
  @IsArray()
  // F-094 punto 3 — mismo carril que `AddItemsToTableSessionDto.items`
  // (`table-session.dto.ts`): cada línea resuelve sus impuestos dentro de
  // un `$transaction`, y este endpoint de cobro también es alcanzable sin
  // cota previa. Mismo tope que el resto del repo
  // (`bulk-orders.dto.ts`/`batch-create-adjustments.dto.ts`).
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PosOrderItemDto)
  items?: PosOrderItemDto[];

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  subtotal: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  tax_amount?: number = 0;

  /**
   * @deprecated for final-total purposes. Backend ignores this value when
   * computing `orders.discount_amount` and `orders.grand_total` — those are
   * recalculated server-side from `promotion_ids` (manual promotions) +
   * auto-applied promotions resolved by `PromotionEngineService.quoteDiscounts`
   * and the coupon (resolved via `CouponsService.validate` using `coupon_code`).
   *
   * Frontend may still send this field as a local estimate for UX purposes,
   * but the backend will overwrite the final values with its own
   * recalculation. See `PaymentsService.calculatePosPromotionQuote` and
   * `calculatePosCouponDiscount`.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  discount_amount?: number = 0;

  /**
   * IDs of manual promotions (non auto-applied) the cashier selected.
   * Backend uses these together with auto-applied promotions in
   * `PromotionEngineService.quoteDiscounts` to recalculate the final
   * promotional discount. The frontend MUST send IDs only — never a
   * precomputed `discount_amount` for these promotions.
   */
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  promotion_ids?: number[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  booking_ids?: number[];

  /**
   * @deprecated for resolution. Backend resolves the coupon via
   * `coupon_code` against `CouponsService.validate`. Any `coupon_id` sent
   * by the client is ignored; the resolved server-side id is what gets
   * persisted on `orders.coupon_id` and `coupon_uses.coupon_id`.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  coupon_id?: number;

  /**
   * Coupon code applied by the cashier. Backend recalculates the coupon
   * discount via `CouponsService.validate` using this code; any
   * frontend-sent `discount_amount` is ignored. If the code is missing,
   * invalid, or fails business rules, the sale proceeds with zero coupon
   * discount.
   *
   * With `order_id`, `null` states the order no longer has a code, so a
   * promotion it got from one is dropped. Omitted, the order keeps it.
   */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  coupon_code?: string | null;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  total_amount: number;

  /**
   * QUI-1343 — cobro de una mesa: lo que la pantalla mostraba por cobrar, sin
   * la propina nueva. Si la cuenta ya debe otra cosa, también por una promoción
   * que venció, se rechaza con 409 en vez de registrar un monto distinto al que
   * se le recibió al cliente.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  expected_amount_due?: number;

  /**
   * QUI-1435 — lo que valen los productos en la pantalla, con descuentos e
   * impuestos, sin envío ni propina; en una venta nueva y al cobrar una orden
   * guardada. Si el servidor va a registrar otro total, se rechaza con 409. Sin
   * el campo (app móvil) se registra como siempre.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  expected_total?: number;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency?: string;

  // Datos del pago (opcionales para ventas a crédito)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  store_payment_method_id?: number;

  /**
   * QUI-728 — cuenta bancaria de destino del pago por transferencia
   * (`bank_accounts.id`). Lo elige el cajero en el `payment-collector` al cobrar
   * por `bank_transfer`; el servicio valida que exista, esté `active` y
   * pertenezca a la organización/tienda del contexto (ADR-3) antes de persistir
   * `payments.bank_account_id`.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  bank_account_id?: number;

  /**
   * QUI-576 — el cliente declara que cobra el NETO a un cliente agente
   * retenedor (total − retención sufrida) en un cobro directo de contado. Lo
   * envía el POS web. Sin la bandera (POS móvil y demás clientes) el backend
   * cobra el bruto y la retención se emite como antes de QUI-576.
   */
  @IsOptional()
  @IsBoolean()
  collect_net_of_withholding?: boolean;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  amount_received?: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  payment_reference?: string;

  /**
   * Cobro multimétodo de contado: 2..5 tramos cuya suma debe ser igual al
   * total a cobrar. Si llega con elementos, gana sobre el contrato escalar
   * (`store_payment_method_id` + `amount_received` + …); si no llega, el cobro
   * sigue el camino escalar de siempre. Ver `normalizePaymentLegs`.
   *
   * Abono (`is_partial_payment: true`): 1..5 tramos — el POS envía el abono
   * con un solo método como un único tramo. Sin abono se siguen exigiendo 2.
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateBy({
    name: 'posPaymentsMinLegs',
    validator: {
      validate: (value: unknown, args?: ValidationArguments) =>
        !Array.isArray(value) ||
        value.length >= 2 ||
        (args?.object as CreatePosPaymentDto | undefined)?.is_partial_payment ===
          true,
      defaultMessage: () =>
        'payments must contain at least 2 elements unless is_partial_payment is true',
    },
  })
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => PaymentLegDto)
  payments?: PaymentLegDto[];

  // Control de flujo de pago
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_payment?: boolean = true;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_draft?: boolean = false;

  /**
   * S7 (abono general): charge LESS than the total. With `true`, a cash sale
   * whose paid amount (Σ `payments[].amount`, or `amount_received` for a single
   * method) is > 0 and < total is created OPEN (`pending_payment`) with
   * `total_paid` = paid and `remaining_balance` = total - paid. The balance is
   * settled later through `flow/pay`. Rejected on drafts and credit sales.
   */
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_partial_payment?: boolean = false;

  // Términos de crédito (plan de cuotas para ventas a crédito)
  @IsOptional()
  @ValidateNested()
  @Type(() => PosInstallmentTermsDto)
  installment_terms?: PosInstallmentTermsDto;

  // Direcciones (opcionales)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  billing_address_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  shipping_address_id?: number;

  // Datos de envío (para órdenes con delivery)
  @IsOptional()
  @IsString()
  @MaxLength(50)
  delivery_type?: string;

  // Pedido programado (venta por encargo). Solo con
  // `store_settings.scheduled_orders.enabled`; el servidor valida cupo.
  @IsOptional()
  @ValidateNested()
  @Type(() => ScheduleInputDto)
  schedule?: ScheduleInputDto;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  shipping_method_id?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  shipping_cost?: number;

  /**
   * With a selected rate: gross for inclusive rates / taxable base for
   * additive rates, and the server derives shipping_cost. Without a rate: an
   * explicit POS custom price (including 0), treated as gross with no tax.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  manual_shipping_price?: number;

  /**
   * Hotfix pos-direccion-cliente — motivo opcional del precio de envío a mano.
   * Solo se usa con `manual_shipping_price`; se guarda en el evento
   * `shipping_price_overridden` del historial de la orden.
   */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  manual_shipping_reason?: string;

  /**
   * Tarifa de envío de la que salió `shipping_cost`. El frontend la envía
   * Also accompanies manual_shipping_price so the backend can inherit its
   * fiscal mode and tax category without trusting a client tax calculation.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  shipping_rate_id?: number;

  /**
   * GAP-6 (QR mesa dine-in) — Propina opcional. Aditiva al grand_total igual
   * que shipping_cost, PERO sin IVA: NO entra a subtotal_amount ni tax_amount.
   * Se contabiliza como pasivo custodio (propinas por pagar), no como ingreso.
   *
   * El operador puede mandar `tip_amount` directo (monto fijo) o dejar que
   * el backend lo calcule a partir de `tip_type='percentage'` + `tip_value`
   * (porcentaje 0-100 sobre el subtotal). Si llega `tip_type='percentage'`
   * y NO llega `tip_amount` directo, el backend calcula y persiste.
   * Si llegan ambos, gana `tip_amount` directo (criterio del operador
   * siempre puede fijar el monto libremente, ignorando el % sugerido).
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  tip_amount?: number;

  /**
   * carril D / lina — D3: modo de la propina. 'percentage' → `tip_value`
   * es el % aplicado (0-100). 'fixed' → `tip_value` es el monto libre
   * (en ese caso coincide con `tip_amount`).
   *
   * Si no llega, el backend asume 'fixed' y persiste `tip_value` igual
   * a `tip_amount` para que la auditoría vea cómo se calculó.
   */
  @IsOptional()
  @IsEnum(['percentage', 'fixed'])
  tip_type?: 'percentage' | 'fixed';

  /**
   * carril D / lina — D3: valor base de la propina. Si tip_type='percentage',
   * el % (0-100). Si tip_type='fixed', el monto (en ese caso coincide con
   * tip_amount). DECIMAL(14,2) en DB (no en este DTO: el cliente puede
   * mandar hasta 2 decimales; el casteo a Decimal(14,2) lo hace Prisma
   * al persistir). Si no llega, se persiste igual a tip_amount.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  tip_value?: number;

  /**
   * carril D / lina — D3: mesero que recibe la propina. Atribución para
   * informes y futura liquidación; esta iteración NO reparte ni liquida.
   * FK a users.id (ON DELETE SET NULL en DB, así si borran al mesero
   * la propina queda registrada pero sin atribución).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  tip_waiter_id?: number;

  @IsOptional()
  shipping_address_snapshot?: Record<string, any>;

  // Metadatos POS
  @IsOptional()
  @IsString()
  @MaxLength(100)
  register_id?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  seller_user_id?: string;

  /** QUI-1284 · Código de vendedor digitado en el cobro. Lo valida el servidor. */
  @Transform(normalizeSellerCodeInput)
  @IsOptional()
  @IsSellerCode()
  seller_code?: string | null;

  /**
   * QUI-1284 · Vendedor ya validado. SOLO servidor: sin decoradores, así que el
   * ValidationPipe rechaza el campo si llega en la petición.
   */
  resolved_seller_user_id?: number | null;

  /**
   * QUI-1312 · Conversación de la que salió la orden. SOLO servidor: sin
   * decoradores, así que el ValidationPipe rechaza el campo si llega en la petición.
   */
  chat_origin?: ChatOrderOrigin;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  internal_notes?: string;

  /**
   * Staff-only note (optional, max 500 chars).
   * Set at creation only, never exposed to the customer.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  metadata?: Record<string, any>;

  // Opciones de procesamiento
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  update_inventory?: boolean = true;

  /**
   * SIN LECTOR — se acepta y se valida, pero el servicio NO la consulta:
   * `payments.service.ts` fija `const allowOversell = false` como constante
   * («Oversell is intentionally not controlled by the public POS payload») y
   * bloquea con `POS_STOCK_INSUFFICIENT_001`. Mandarla en `true` no habilita
   * vender sin saldo.
   *
   * OJO — la app móvil la manda en `true` en seis sitios (pos/index.tsx,
   * pos-payment-modal, pos-order-create-modal, shipping-modal). Cree que
   * autorizó sobreventa; el backend la ignora y bloquea igual. Esa discrepancia
   * es real y está pendiente de decisión de producto.
   *
   * NO BORRAR ESTE CAMPO. El `ValidationPipe` global corre con
   * `forbidNonWhitelisted: true` (main.ts:199), así que quitarlo del DTO haría
   * que TODO cobro del POS móvil respondiera 400. Se conserva a propósito.
   */
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  allow_oversell?: boolean = false;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  send_email_confirmation?: boolean = false;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  print_receipt?: boolean = false;

  @IsOptional()
  @IsString()
  @IsIn(['free', 'installments'])
  credit_type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2)
  payment_form?: string; // '1' = contado, '2' = crédito (DIAN)

  // Digital payment gateway fields
  @IsOptional()
  wompi_payment_method?: any;

  @IsOptional()
  @IsNumber()
  wallet_id?: number;

  /** Stable checkout attempt key; required for Wallet in payments[]. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  idempotency_key?: string;

  @IsOptional()
  @IsString()
  return_url?: string;

  /**
   * Optional table session id. When provided, the POS payment must be
   * applied to the existing draft order of the table (table_sessions
   * binds the order via `order_id`). This is the bridge between
   * `pos-payment-interface` (which can open/select a table inline
   * before charging) and the table-backed "cuenta abierta" flow:
   * without it, the cashier would end up with a brand-new order for
   * the same table. Validated against the current store context.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  table_session_id?: number;

  /**
   * QUI-1341 — venta a crédito sin productos que esta venta reemplaza. Al
   * confirmarse, la anterior se cancela (deuda, cuotas y abonos) y las dos quedan
   * enlazadas. Solo para el mismo cliente y con una venta que queda en firme.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  replaces_order_id?: number;

  /**
   * QUI-535 — optional table id for the restaurant POS.
   *
   * Mutually exclusive with `table_session_id`, and they encode two
   * different origins of the same sale:
   *
   *  - `table_session_id`: the check ALREADY exists (opened from the
   *    tables module or by a diner scanning the mesa QR). The POS is
   *    closing out that specific session — unchanged behavior.
   *  - `table_id`: the POS is the one materializing the mesa. Choosing a
   *    table in the checkout wizard writes NOTHING; the session is opened
   *    inside the very same `$transaction` that charges the sale and then
   *    closes it. This is what removes the orphan `occupied` tables with
   *    $0 draft orders that the old "open on pick" flow left behind
   *    whenever the cashier went back, switched to takeaway, or closed
   *    the tab.
   *
   * If the table already has an open session, that session is REUSED
   * (never a second check for the same table). When both fields arrive,
   * `table_session_id` wins — it is the more specific reference.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  table_id?: number;
}

// DTO para actualizar una orden existente con pago
export class UpdateOrderWithPaymentDto {
  @IsInt()
  @Min(1)
  @Type(() => Number)
  order_id: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  store_payment_method_id?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  amount_received?: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  payment_reference?: string;

  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  requires_payment?: boolean = true;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  internal_notes?: string;

  /**
   * Staff-only note (optional, max 500 chars).
   * Set at creation only, never exposed to the customer.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/** QUI-576 — Retención sufrida aplicada a un cobro POS de contado. */
export interface PosPaymentWithholdingSummary {
  /** Σ de `lines[].amount`: lo que el cliente retuvo y no entró a caja. */
  total: number;
  lines: WithholdingLine[];
}

// DTO de respuesta para procesamiento POS
export class PosPaymentResponseDto {
  success: boolean;
  message: string;
  /** QUI-1341 — venta a crédito que esta reemplazó (`cancelled: false` = sigue por cancelar). */
  replaced_order?: { id: number; order_number: string; cancelled: boolean; warnings: string[]; reason_code?: string };
  /** Prior status only when POS opened a new table session during this charge. */
  previous_table_status?: table_status_enum;
  order?: {
    id: number;
    order_number: string;
    customer_alias?: string | null;
    status: string;
    payment_status: string;
    total_amount: number;
    grand_total?: number | string;
    total_paid?: number | string;
    remaining_balance?: number | string;
    /** Credit sale with interest: initial payment + financed balance + interest. */
    total_with_interest?: number;
    /** What makes up `total_amount`: subtotal − discount + tax + shipping + tip. */
    subtotal?: number;
    tax_amount?: number;
    discount_amount?: number;
    shipping_cost?: number;
    tip_amount?: number;
    /** S7: present only when the sale was created OPEN with an abono. */
    is_partial?: boolean;
    /** S7: amount paid now by the abono (`total_paid` after a single charge). */
    amount_paid?: number;
    /** QUI-1488: the sale stays pending until its transfer is verified in Pagos. */
    awaiting_transfer?: boolean;
  };
  payment?: {
    id: number;
    amount: number;
    payment_method: string;
    status: string;
    transaction_id?: string;
    change?: number;
    nextAction?: {
      type: 'redirect' | '3ds' | 'await' | 'none';
      url?: string;
      data?: any;
    };
  };
  /**
   * Cobro multimétodo de contado: un elemento por tramo, en orden de
   * creación, con la MISMA forma que `payment`. Sólo presente cuando el
   * cobro usó `payments[]` (2..5 tramos); el escalar no la trae (respuesta
   * histórica intacta) y `payment` sigue siendo el primero, por
   * compatibilidad con la app móvil.
   */
  payments?: NonNullable<PosPaymentResponseDto['payment']>[];
  /**
   * QUI-576 — Retención sufrida que el cliente agente retenedor practicó
   * sobre un cobro POS de contado. `payment.amount` (o la Σ de `payments`) es
   * lo cobrado (neto); `total` explica la diferencia contra el total de la
   * orden. Ausente sin retención.
   */
  withholding?: PosPaymentWithholdingSummary;
  nextAction?: {
    type: 'redirect' | '3ds' | 'await' | 'none';
    url?: string;
    data?: any;
  };
  errors?: string[];
  warnings?: string[];
  // Flag to indicate the response came from a draft save (no payment flow).
  _isDraft?: boolean;
  /**
   * QUI-1484 — presente si el servidor se encargó de enviar a cocina lo guardado:
   * la pantalla no lo envía otra vez.
   */
  kitchen_auto_fire?: KitchenAutoFireOutcome;
}
