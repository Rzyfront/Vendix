import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/**
 * Query of the panels' `GET .../slug-availability` (QUI-1003). The format
 * itself is NOT rejected with a 400: a malformed slug answers
 * `{ available: false, reason: 'invalid' }` so the form can show it inline.
 */
export class StoreSlugAvailabilityQueryDto {
  @IsString()
  @MaxLength(255)
  slug: string;

  /** Store being edited: its own slug counts as available. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  exclude_store_id?: number;
}
