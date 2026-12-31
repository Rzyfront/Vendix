import {
  IsInt,
  IsOptional,
  IsString,
  IsArray,
  IsIn,
  IsBoolean,
  ValidateIf,
  ValidateNested,
  Min,
  Max,
  IsNumber,
  IsDateString,
  Matches,
  IsEmail,
  IsPositive,
  ArrayMaxSize,
  MaxLength,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { ItemNotes } from '@common/decorators/item-notes.decorator';
import { BOOKING_CUSTOMER_NOTES_MAX } from '../../reservations/dto/hold-booking.dto';
import { ScheduleInputDto } from '../../../store/scheduled-orders/dto/scheduled-orders.dto';

class CheckoutCartItemDto {
  @IsInt()
  @Min(1)
  product_id: number;

  // Adiciones elegidas (ids de `product_options`); el precio lo calcula el servidor.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  option_ids?: number[];

  @IsOptional()
  @IsInt()
  @Min(1)
  product_variant_id?: number;

  @IsInt()
  @Min(1)
  quantity: number;

  @ApiPropertyOptional({
    description:
      'Presentacion de venta elegida por el comprador (price_tiers.kind=sale_unit): "Bulto 50kg", "Kilo", "Rollo 20 m". Omitirlo conserva la presentacion por defecto del producto. La tarifa se autoriza en el servidor contra la tienda y el producto, y exige el flag ecommerce.catalog.enable_sale_unit_selector. quantity siempre cuenta PAQUETES de esta presentacion, nunca unidades de stock.',
    example: 67,
  })
  @IsOptional()
  @IsInt()
  @IsPositive()
  price_tier_id?: number;

  @ApiPropertyOptional({
    description: 'Nota libre del comprador para la linea (max 200).',
    nullable: true,
  })
  @ItemNotes()
  notes?: string | null;
}

export class GuestCheckoutCustomerDto {
  @IsOptional()
  @IsString()
  first_name?: string;

  @IsOptional()
  @IsString()
  last_name?: string;

  @Transform(({ value }) =>
    typeof value === 'string' ? value.toLowerCase().trim() : value,
  )
  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsString()
  document_type?: string;

  @IsOptional()
  @IsString()
  document_number?: string;

  /**
   * Tipo de persona elegido en «Agregar datos de facturación». Ausente = cliente
   * anterior: el servidor lo deduce del documento, como antes.
   */
  @IsOptional()
  @IsIn(['NATURAL', 'JURIDICA'])
  person_type?: 'NATURAL' | 'JURIDICA';

  /**
   * QUI-1227: razón social para la factura electrónica de una empresa que
   * compra sin cuenta. Solo se guarda en un cliente NUEVO.
   */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  legal_name?: string;
}

export class CheckoutShippingAddressDto {
  @IsString()
  address_line1: string;

  @IsOptional()
  @IsString()
  address_line2?: string;

  @IsString()
  city: string;

  @IsOptional()
  @IsString()
  state_province?: string;

  @IsString()
  country_code: string;

  @IsOptional()
  @IsString()
  postal_code?: string;

  @IsOptional()
  @IsString()
  phone_number?: string;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;
}

/**
 * NOTA comprobante: el soporte de pago NO viaja en este DTO sino como
 * multipart `file` (`POST /ecommerce/checkout`, `FileInterceptor('file')`,
 * 5 MB). Con `ecommerce.checkout.require_payment_receipt` activo, el backend
 * rechaza bank_transfer sin archivo (ECOM_CHECKOUT_001); en voucher
 * (datáfono) el archivo se ignora. Con el flag apagado el archivo es opcional y
 * se ignora en métodos no elegibles.
 */
export class CheckoutDto {
  // Pedido programado: día y franja de entrega/recogida. Solo con
  // `store_settings.scheduled_orders.enabled`; el servidor valida cupo.
  @IsOptional()
  @ValidateNested()
  @Type(() => ScheduleInputDto)
  schedule?: ScheduleInputDto;

  // Booking selections for bookable services
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CheckoutBookingDto)
  bookings?: CheckoutBookingDto[];

  @IsOptional()
  @IsInt()
  @Min(1)
  shipping_method_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  shipping_rate_id?: number;

  /**
   * Envío que el comprador vio al confirmar. Solo sirve para comparar: si no es
   * el que se va a cobrar, se rechaza con `ECOM_CHECKOUT_003`. Nunca se cobra
   * este valor. Ausente = cliente anterior, sin comparación.
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  quoted_shipping_cost?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  shipping_address_id?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => CheckoutShippingAddressDto)
  shipping_address?: CheckoutShippingAddressDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => GuestCheckoutCustomerDto)
  guest_customer?: GuestCheckoutCustomerDto;

  /** QUI-1217 · «Permiso para comunicarnos contigo». Ausente = sin cambio. */
  @IsOptional()
  @IsBoolean()
  contact_consent?: boolean;

  /** QUI-1217 · «Publicidad inteligente a tu medida». Ausente = sin cambio. */
  @IsOptional()
  @IsBoolean()
  smart_ads_consent?: boolean;

  /**
   * pago opcional solo cuando `pending_shipping_assignment` es true: la
   * orden se crea sin fila de `payments`, la tienda cobra por fuera del
   * sistema tras contactar al comprador por WhatsApp para acordar envío.
   * Igual con `pending_payment_agreement`.
   */
  @ValidateIf((o) => !o.pending_shipping_assignment && !o.pending_payment_agreement)
  @IsInt()
  @Min(1)
  payment_method_id?: number;

  /**
   * ID de la cuenta bancaria destino para `bank_transfer` / `voucher`.
   * Validado en backend con `resolveAndValidateBankAccount` antes de
   * persistir el pago. Opcional: los métodos sin cuenta (cash, card, wompi,
   * wallet) lo ignoran. QUI-728.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  bank_account_id?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CheckoutCartItemDto)
  items?: CheckoutCartItemDto[];

  /**
   * Optional coupon code provided by the customer. When set, the backend
   * validates it against {@link CouponsService.validate}; the discount is
   * applied on top of automatic promotion discounts. Invalid codes raise an
   * error and abort the checkout — frontend must NOT send the code unless
   * the customer explicitly entered it.
   *
   * Trim + uppercase is done by the validator. Totals are never sent from
   * the client — backend recomputes every value.
   */
  @IsOptional()
  @IsString()
  coupon_code?: string;

  /**
   * Canal de la venta. El storefront envía `'whatsapp'` cuando la orden se
   * finaliza con "Finalizar por WhatsApp": recorre EXACTAMENTE el mismo
   * núcleo (validación, cálculo, persistencia) y solo cambia el post-éxito
   * en el frontend (resumen + deep-link a `wa.me` con automensaje).
   * Default `'ecommerce'`. Cualquier otro valor se rechaza por whitelist.
   */
  @ApiPropertyOptional({
    description:
      "Canal de la venta: 'ecommerce' (default) o 'whatsapp' (finalizada por WhatsApp).",
    example: 'whatsapp',
  })
  @IsOptional()
  @IsIn(['ecommerce', 'whatsapp'])
  channel?: string;

  /**
   * Fallback de checkout cuando no se pudo ubicar al comprador (sin
   * coordenadas ni geocode válido — ver `vendix-shipping-distance-pricing`
   * regla 6). El comprador confirma la orden por WhatsApp SIN método/tarifa
   * de envío elegidos; la tienda asigna el envío después (`assignShipping`)
   * al contactarlo. Requiere `channel='whatsapp'`, prohíbe
   * `shipping_method_id`/`shipping_rate_id`, y exige que la tienda tenga
   * `ecommerce.checkout.whatsapp_checkout=true` con `whatsapp_number`
   * configurado (`ECOM_CHECKOUT_PENDING_SHIPPING_001` en cualquier otro
   * caso). La orden se crea con `delivery_type='other'`, `shipping_cost=0`,
   * sin fila de `payments` y sin factura DIAN automática.
   */
  @ApiPropertyOptional({
    description:
      'Cuando es true, crea la orden por WhatsApp con envío por asignar (sin método/tarifa, la tienda lo resuelve después). Requiere channel=whatsapp y la tienda con checkout por WhatsApp habilitado.',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  pending_shipping_assignment?: boolean;

  /**
   * QUI-1543 — la tienda no tiene una forma de pago para la entrega elegida:
   * el pedido se crea con su envío real y el pago se acuerda por WhatsApp.
   * Requiere `channel='whatsapp'`, sin `payment_method_id`, la tienda con
   * WhatsApp activo y con número, y que de verdad no haya formas de pago
   * (`ECOM_CHECKOUT_002` en otro caso). Nace sin fila de `payments` y sin
   * factura automática.
   */
  @ApiPropertyOptional({
    description:
      'Cuando es true, crea la orden sin forma de pago para acordarla por WhatsApp. Solo si la tienda no tiene formas de pago para esa entrega.',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  pending_payment_agreement?: boolean;
}

export class CouponPreviewItemDto {
  @IsInt()
  @Min(1)
  product_id: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  product_variant_id?: number;

  @IsInt()
  @Min(1)
  quantity: number;
}

export class CouponPreviewDto {
  @IsString()
  @Transform(({ value }) => value?.toUpperCase().trim())
  coupon_code: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CouponPreviewItemDto)
  items: CouponPreviewItemDto[];
}

export class CheckoutBookingDto {
  @IsInt()
  @Min(1)
  product_id: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  product_variant_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  station_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  provider_id?: number;

  // QUI-966: a non-existent day (2026-02-30) used to overflow into the next month.
  @IsDateString({ strict: true }, { message: 'La fecha debe ser real (AAAA-MM-DD)' })
  date: string;

  /**
   * QUI-1090 (T1): opcional en servicios por días de reserva libre sin estación;
   * ahí el backend ignora la hora recibida y aplica la regla de B6 (hora de
   * llegada o día completo desde las 00:00). El resto la sigue exigiendo (lo
   * valida `ReservationsService`).
   */
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, {
    message: 'start_time debe tener formato HH:mm',
  })
  // Tipo `string`: `ReservationsService` la completa antes de usarla.
  start_time: string;

  @ValidateIf((o: CheckoutBookingDto) => !!o.start_time || o.end_time != null)
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, {
    message: 'end_time debe tener formato HH:mm',
  })
  end_time: string;

  /** Modo Plan: personas del grupo (adultos / niños) y salida elegida. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(999)
  pax_adults?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(999)
  pax_children?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  departure_id?: number;

  /** Customer note typed in the booking flow; stored as the booking's `notes`. */
  @IsOptional()
  @IsString()
  @MaxLength(BOOKING_CUSTOMER_NOTES_MAX)
  notes?: string;
}
