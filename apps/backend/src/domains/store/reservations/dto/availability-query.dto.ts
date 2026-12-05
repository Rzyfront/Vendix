import { IsDateString, IsInt, IsOptional, IsBoolean } from 'class-validator';
import { Type, Transform } from 'class-transformer';

export class AvailabilityQueryDto {
  @IsDateString()
  date_from: string;

  @IsDateString()
  date_to: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  provider_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  product_variant_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  station_id?: number;

  /**
   * QUI-1100: read the RAW query value. The global ValidationPipe runs with
   * `enableImplicitConversion`, which turns the string `'false'` into `true`
   * (`Boolean('false')`) before this transform sees `value`; reading `value`
   * inverted the filter and the reschedule modal received the booked slots.
   */
  @IsOptional()
  @Transform(({ obj, key }) => {
    const raw = obj[key];
    if (raw === 'true' || raw === true) return true;
    if (raw === 'false' || raw === false) return false;
    return raw;
  })
  @IsBoolean()
  include_booked?: boolean;

  /** QUI-1100: the booking being rescheduled; its own time is not occupied. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  exclude_booking_id?: number;
}
