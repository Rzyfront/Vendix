import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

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
}
