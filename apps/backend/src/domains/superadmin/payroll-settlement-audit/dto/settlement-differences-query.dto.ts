import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsDateString, IsInt, IsOptional, Min } from 'class-validator';

export class SettlementDifferencesQueryDto {
  /** Only this organization; omit for every organization. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  organization_id?: number;

  /** Termination date from (YYYY-MM-DD, inclusive). */
  @IsOptional()
  @IsDateString()
  date_from?: string;

  /** Termination date to (YYYY-MM-DD, inclusive). */
  @IsOptional()
  @IsDateString()
  date_to?: string;

  /**
   * Also include settlements not yet approved (draft / calculated). By default
   * only approved and paid settlements count: those are what was paid.
   */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  include_pending?: boolean;
}
