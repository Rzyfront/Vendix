import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { payment_methods_type_enum } from '@prisma/client';

/**
 * QUI-1193 — consumable deposit of the station of a scheduled POS line, collected in person at the sale
 * (`items[].booking.deposit` of `POST /store/payments/pos`). The booking receives it in the same transaction.
 */
export class PosBookingDepositDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'El anticipo debe tener máximo 2 decimales' })
  @Min(0.01, { message: 'El anticipo debe ser mayor a cero' })
  @Max(9_999_999_999.99)
  amount: number;

  /** Canonical method type: cash, bank_transfer, card... Gateway methods do not settle a deposit in person. */
  @IsIn(Object.values(payment_methods_type_enum), { message: 'El método de pago no es válido' })
  method: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_payment_method_id?: number;

  /** QUI-1195: destination account of a transfer; required when the store has accounts for it. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  bank_account_id?: number;

  /** Idempotency key of this deposit: a replay of the sale never receives it twice. */
  @IsString()
  @MinLength(8)
  @MaxLength(100)
  request_id: string;
}

/**
 * QUI-1089 — schedule of a service line, configured in the POS cart and sent
 * WITH the order. The backend creates the booking inside the transaction that
 * persists the line (`POST /store/payments/pos`, `PUT /store/orders/:id/items`
 * and the editor), so a failed order never leaves an orphan booking.
 *
 * `station_id` is required for services with a station; `provider_id` omitted
 * means "Sin personal".
 */
export class OrderLineBookingDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  station_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  provider_id?: number | null;

  /** ISO date YYYY-MM-DD. Required for new bookings. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'date debe tener formato YYYY-MM-DD',
  })
  date?: string;

  /** "HH:mm". Required for new bookings. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, {
    message: 'start_time debe tener formato HH:mm',
  })
  start_time?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{2}:\d{2}$/, {
    message: 'end_time debe tener formato HH:mm',
  })
  end_time?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsIn(['shop', 'home'])
  service_location_type?: 'shop' | 'home';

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

  /** QUI-1193: station deposit collected with the sale (only the POS sale route receives it). */
  @IsOptional()
  @ValidateNested()
  @Type(() => PosBookingDepositDto)
  deposit?: PosBookingDepositDto;
}
