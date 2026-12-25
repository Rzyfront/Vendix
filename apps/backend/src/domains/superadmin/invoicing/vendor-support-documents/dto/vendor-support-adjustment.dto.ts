import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { PARTIAL_ADJUSTMENT_CONCEPTS } from '../vendor-support-adjustment.rules';

export class VendorSupportAdjustmentLineDto {
  /** Posición del ítem en el documento original. */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  index: number;

  /** Cuánto se baja del ítem, sin IVA. */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount: number;
}

/** El IVA y las retenciones no se reciben: los calcula el servidor. */
export class PreviewVendorSupportAdjustmentDto {
  @IsIn(['void', 'partial'])
  type: 'void' | 'partial';

  @IsOptional()
  @IsIn(PARTIAL_ADJUSTMENT_CONCEPTS as unknown as string[])
  concept_code?: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => VendorSupportAdjustmentLineDto)
  lines?: VendorSupportAdjustmentLineDto[];
}

export class SendVendorSupportAdjustmentDto extends PreviewVendorSupportAdjustmentDto {
  /** La que devolvió la vista previa: si algo cambió, no se envía. */
  @IsString()
  @MaxLength(80)
  version: string;
}
