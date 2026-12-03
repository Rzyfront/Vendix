import { IsEnum, IsInt, IsOptional, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { BaseReportQueryDto } from '@common/reports/base-report-query.dto';
import { DatePreset } from '../../analytics/dto/analytics-query.dto';

/** Period (`date_from`/`date_to`, store TZ) plus an optional plant filter. */
export class ManufacturingReportQueryDto extends BaseReportQueryDto {
  /** Preset sent by the analytics views; resolved by `parseDateRange` in store TZ. */
  @IsOptional()
  @IsEnum(DatePreset)
  date_preset?: DatePreset;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  plant_id?: number;
}
