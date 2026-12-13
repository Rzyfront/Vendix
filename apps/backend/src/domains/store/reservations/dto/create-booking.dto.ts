import {
  IsInt,
  IsDateString,
  IsString,
  IsOptional,
  IsEnum,
  IsIn,
  IsBoolean,
  Matches,
  MaxLength,
  ValidateIf,
  ValidateNested,
  IsNumber,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import { order_channel_enum, payment_methods_type_enum } from '@prisma/client';

/**
 * Deposit taken with an admin booking of a station (S15). `desk` = the money is
 * received now; `link` = a payment page is opened and the slot is held (D11).
 */
export class BookingDepositDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'El anticipo debe tener máximo 2 decimales' })
  @Min(0.01, { message: 'El anticipo debe ser mayor a cero' })
  @Max(9_999_999_999.99)
  amount: number;

  @IsIn(['desk', 'link'], { message: 'El anticipo se recibe en caja o por enlace de pago' })
  mode: 'desk' | 'link';

  /** Canonical method of a desk deposit: cash, bank_transfer, card... Defaults to cash. */
  @IsOptional()
  @IsIn(Object.values(payment_methods_type_enum), { message: 'El método de pago no es válido' })
  method?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  store_payment_method_id?: number;

  /** QUI-1195: destination account of a transfer; required when the store has accounts for it. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  bank_account_id?: number;

  /** Idempotency key of this deposit. */
  @IsString()
  @MaxLength(100)
  request_id: string;
}

export class CreateBookingDto {
  /**
   * Optional customer FK. CP-POS-SVC-PERF-001 / HU-B + HU-C: a
   * "Venta Anónima" (anonymous sale) can still carry a booking
   * alongside the order — the cashier picks staff + day + time even
   * when there's no linked customer. Application-level guards still
   * validate provider / date / start / end before persisting.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  customer_id?: number;

  /**
   * QUI-1167: omitted only to book a station marked «Usar sin servicio» for its space alone;
   * then `station_id` is required (validated in `ReservationsService.create`).
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_id?: number;

  @IsDateString({ strict: true }, { message: 'La fecha debe ser real (AAAA-MM-DD)' })
  date: string;

  /**
   * QUI-1090 (B6): opcional en servicios de uno o más días; el backend usa la
   * hora de llegada del servicio. Obligatoria en el resto (lo valida el servicio).
   */
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'start_time debe tener formato HH:mm',
  })
  // Tipo `string`: `ReservationsService.create` la completa antes de usarla.
  start_time: string;

  /** Required unless `is_open_ended`. `end_time <= start_time` ends the next day (S21). */
  // QUI-1090 (B6): sin `start_time` el backend calcula el fin.
  @ValidateIf((o: CreateBookingDto) => !o.is_open_ended && (!!o.start_time || o.end_time != null))
  @IsString()
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/, {
    message: 'end_time debe tener formato HH:mm',
  })
  end_time: string;

  /** Day the booking ends (`YYYY-MM-DD`). Defaults to D+1 when it crosses midnight. */
  @IsOptional()
  @IsDateString({ strict: true }, { message: 'La fecha de fin debe ser real (AAAA-MM-DD)' })
  end_date?: string;

  /** Booking without an end (D9): station services only. */
  @IsOptional()
  @IsBoolean()
  is_open_ended?: boolean;

  @IsOptional()
  @IsEnum(order_channel_enum)
  channel?: order_channel_enum;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_variant_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  order_id?: number;

  /**
   * Optional table assignment. When set, the table is marked as
   * 'reserved' on creation and is surfaced on the floor map.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  table_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  provider_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  station_id?: number;

  @IsOptional()
  @IsBoolean()
  skip_availability_check?: boolean;

  @IsOptional()
  @IsBoolean()
  skip_order_creation?: boolean;

  /**
   * Where the service will be performed. `home` = technician goes to the
   * customer's address (service_address_id is the customer's address);
   * `shop` = customer goes to the technician's local. Defaults to
   * `shop` for backwards compatibility with existing POS/ecommerce flows.
   */
  @IsOptional()
  @IsIn(['home', 'shop'])
  service_location_type?: 'home' | 'shop';

  /**
   * FK to `addresses.id`. REQUIRED when service_location_type = 'home'
   * (validated in the service). Ignored when service_location_type = 'shop'.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  service_address_id?: number;

  /**
   * CP-POS-SVC-PERF-001 — cart-line anchor used by the POS scheduler to
   * bind this booking to a specific cart row. Optional because ecommerce
   * and admin bookings don't carry one. Persisted on `bookings.cart_item_id`
   * so future re-orders can reattach the same line.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  cart_item_id?: string;

  /** Deposit to take with the booking (stations that charge one, S15). */
  @IsOptional()
  @ValidateNested()
  @Type(() => BookingDepositDto)
  deposit?: BookingDepositDto;

  /** QUI-1060 modo Plan: salida fija elegida (planes con salidas `fixed`/`both`). */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  departure_id?: number;

  /** QUI-1060 modo Plan: adultos del grupo (por defecto 1 en planes; ignorado en servicios normales). */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Los adultos deben ser un número entero' })
  @Min(0, { message: 'Los adultos no pueden ser negativos' })
  @Max(999)
  pax_adults?: number;

  /** QUI-1060 modo Plan: niños del grupo (cuentan para cupo y tramo). */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Los niños deben ser un número entero' })
  @Min(0, { message: 'Los niños no pueden ser negativos' })
  @Max(999)
  pax_children?: number;

  /**
   * QUI-1158: precio final editado autorizado para la orden creada con la reserva.
   * Exige `products.allow_pos_price_override = true` y permiso `store:pos:price_override`.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  final_unit_price?: number;

  /** Motivo opcional de auditoría cuando se edita el precio de la reserva. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  price_override_reason?: string;
}
