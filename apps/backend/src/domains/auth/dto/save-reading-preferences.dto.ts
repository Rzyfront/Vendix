import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, ValidateIf } from 'class-validator';
import {
  READING_DENSITIES,
  READING_PAGE_SIZES,
  READING_TIME_FORMATS,
  type ReadingPreferences,
} from '../utils/reading-preferences.util';

/** Un campo ausente no cambia; `null` solo vale donde significa «de fábrica». */
const WhenSent = () => ValidateIf((_, value) => value !== undefined);

/** QUI-1395 · Cuerpo de `PATCH /auth/reading-preferences`: solo lo que cambia. */
export class SaveReadingPreferencesDto implements Partial<ReadingPreferences> {
  @ApiPropertyOptional({ enum: READING_PAGE_SIZES, nullable: true })
  @WhenSent()
  @IsIn([null, ...READING_PAGE_SIZES])
  page_size?: ReadingPreferences['page_size'];

  @ApiPropertyOptional({ enum: READING_DENSITIES })
  @WhenSent()
  @IsIn(READING_DENSITIES)
  density?: ReadingPreferences['density'];

  @ApiPropertyOptional({ enum: READING_TIME_FORMATS, nullable: true })
  @WhenSent()
  @IsIn([null, ...READING_TIME_FORMATS])
  time_format?: ReadingPreferences['time_format'];

  @ApiPropertyOptional()
  @WhenSent()
  @IsBoolean()
  high_contrast?: boolean;

  @ApiPropertyOptional()
  @WhenSent()
  @IsBoolean()
  reduced_motion?: boolean;
}
