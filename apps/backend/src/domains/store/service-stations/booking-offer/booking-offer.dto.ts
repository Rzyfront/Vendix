import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

/** QUI-1413: how the station is offered to the customer. The station keeps its own service up to date with it. */
export class StationBookingOfferDto {
  /** true = the station is booked with its automatic service; false = the service is hidden (never deleted). */
  @IsBoolean()
  enabled: boolean;

  /** Name the customer sees. Empty or null = the station name (a group keeps the name it has). */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  /** New photo as an image data URL; null removes it; absent keeps the current one. */
  @IsOptional()
  @IsString()
  @Matches(/^data:image\//, { message: 'La foto debe ser una imagen.' })
  image_url?: string | null;

  /** Usual length of the booking. A charged station rounds it up to a whole block. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(44640)
  duration_minutes?: number | null;

  /** false = only the store books it (point of sale and calendar). */
  @IsOptional()
  @IsBoolean()
  online?: boolean;

  /** Another station that is the same: both sell one service. null = this station gets its own. Absent = no change. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  join_station_id?: number | null;
}
