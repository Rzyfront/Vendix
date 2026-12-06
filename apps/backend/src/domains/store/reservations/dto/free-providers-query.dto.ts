import { Type } from 'class-transformer';
import { IsDateString, IsInt, IsOptional, Matches, Min } from 'class-validator';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * QUI-1157 — exact time of a booking about to be made from the calendar
 * (`GET /store/reservations/availability/:productId/free-providers`).
 */
export class FreeProvidersQueryDto {
  @IsDateString()
  date: string;

  @Matches(TIME, { message: 'La hora debe tener formato HH:MM' })
  start_time: string;

  @Matches(TIME, { message: 'La hora debe tener formato HH:MM' })
  end_time: string;

  /** QUI-1123 pulido: the variant's duration decides the end of a service of N days. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  product_variant_id?: number;
}

/**
 * QUI-1123 pulido — the booking about to be saved without checking the agenda
 * (`GET /store/reservations/availability/:productId/provider-conflicts`): which
 * appointments of this professional it overlaps, so the screen warns first.
 */
export class ProviderConflictsQueryDto extends FreeProvidersQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  provider_id: number;
}
