import {
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { AccessScheduleWindowDto } from './access-schedule-window.dto';

/**
 * DTO to partially update a membership plan. All fields are optional.
 *
 * `code` is updatable but still unique per store — the service re-checks the
 * uniqueness constraint when the code changes.
 *
 * `access_limit_per_period` / `class_limit_per_period` are merged into the
 * `features` Json blob by the service (no dedicated columns).
 */
export class UpdateMembershipPlanDto {
  @IsOptional()
  @IsString()
  @Length(1, 60)
  code?: string;

  @IsOptional()
  @IsString()
  @Length(1, 160)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Type(() => Number)
  @Min(0)
  price?: number;

  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  duration_days?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0)
  access_limit_per_period?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0)
  class_limit_per_period?: number;

  /**
   * Optional per-plan access schedule. Merged into `features.access_schedule`
   * by the service. Pass an empty array to clear the restriction.
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AccessScheduleWindowDto)
  access_schedule?: AccessScheduleWindowDto[];

  @IsOptional()
  @IsObject()
  features?: Record<string, any>;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_id?: number;

  /** Impuesto del plan (IVA/INC de la tienda). `null` = sin impuesto. */
  @IsOptional()
  @IsInt()
  tax_category_id?: number | null;

  /** `true` = `price` ya trae el impuesto. Sin él, manda la regla del impuesto. */
  @IsOptional()
  @IsBoolean()
  tax_is_inclusive?: boolean;

  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) =>
    typeof value === 'string' ? value === 'true' : value,
  )
  is_active?: boolean;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(0)
  sort_order?: number;
}
