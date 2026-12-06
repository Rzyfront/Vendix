import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

/** R9 · DT-76 — las tres salidas del contador para una compra ya pagada. */
export const LATE_WITHHOLDING_ACTIONS = [
  'defer',
  'absorb',
  'not_applicable',
] as const;

export class ResolveLateWithholdingDto {
  @IsIn(LATE_WITHHOLDING_ACTIONS)
  action: (typeof LATE_WITHHOLDING_ACTIONS)[number];

  /** Obligatoria para «no aplica»: queda como rastro de la decisión. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class LateWithholdingsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  purchase_order_id?: number;

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  include_resolved?: boolean;
}
