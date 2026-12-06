import {
  IsInt,
  IsNumber,
  IsDateString,
  IsString,
  IsOptional,
  Matches,
  MaxLength,
  ValidateNested,
  ValidateIf,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';

/** Max length of the customer note of an online booking (hold and checkout). */
export const BOOKING_CUSTOMER_NOTES_MAX = 500;
import { GuestBookingDto } from './guest-booking.dto';

export class HoldBookingDto {
  @IsInt()
  product_id: number;

  @IsOptional()
  @IsInt()
  product_variant_id?: number;

  @IsOptional()
  @IsInt()
  station_id?: number;

  @IsOptional()
  @IsInt()
  provider_id?: number;

  @IsDateString({ strict: true }, { message: 'date debe ser una fecha real (AAAA-MM-DD)' })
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

  @ValidateIf((o: HoldBookingDto) => !!o.start_time || o.end_time != null)
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, {
    message: 'end_time debe tener formato HH:mm',
  })
  end_time: string;

  @IsOptional()
  @IsString()
  @MaxLength(BOOKING_CUSTOMER_NOTES_MAX)
  notes?: string;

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

  /**
   * QUI-1166: what the customer chose to pay for a station with a rental price, between the
   * station's minimum (the deposit) and the whole rental. Omitted = the minimum.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  prepay_amount?: number;

  /** Contact data when the visitor books without a session (switch `allow_guest_booking`). */
  @IsOptional()
  @ValidateNested()
  @Type(() => GuestBookingDto)
  guest?: GuestBookingDto;
}
