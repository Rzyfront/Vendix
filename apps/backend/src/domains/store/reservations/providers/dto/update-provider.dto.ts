import { Transform } from 'class-transformer';
import { IsBoolean, IsInt, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateProviderDto {
  // The visible name is what the agenda shows: it can change, never be blank.
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  display_name?: string;

  @IsOptional()
  @IsString()
  avatar_url?: string;

  @IsOptional()
  @IsString()
  bio?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsInt()
  sort_order?: number;

  /**
   * true = the provider works the store hours (read live from the store
   * settings); false = its own weekly schedule. Switching never deletes the
   * own schedule rows (Parte 1).
   */
  @IsOptional()
  @IsBoolean()
  uses_store_hours?: boolean;

  /**
   * QUI-1168: true = the provider may be booked at the same time in several
   * services (no overlap check); its schedule and the station capacity still
   * apply. false (default) = no overlapping bookings.
   */
  @IsOptional()
  @IsBoolean()
  allows_concurrent_services?: boolean;

  /** Preferred station (S10): must be linked to the provider; `null` clears it. */
  @IsOptional()
  @IsInt()
  default_station_id?: number | null;
}
