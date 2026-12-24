import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/** QUI-1330 — un ajuste propuesto, con los movimientos que la persona dejó. */
export class AdjustmentChoiceDto {
  @IsString()
  @MaxLength(60)
  key: string;

  /** Vacío solo en el redondeo del periodo. */
  @IsArray()
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsInt({ each: true })
  @IsPositive({ each: true })
  bank_transaction_ids: number[];
}

export class ApproveAdjustmentDto extends AdjustmentChoiceDto {
  @IsInt()
  @IsPositive()
  account_id: number;

  /** El valor que la persona vio: si cambió, no se contabiliza. */
  @IsNumber({ maxDecimalPlaces: 2 })
  amount: number;
}

export class ApproveAdjustmentsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique((item: ApproveAdjustmentDto) => item?.key)
  @ValidateNested({ each: true })
  @Type(() => ApproveAdjustmentDto)
  items: ApproveAdjustmentDto[];
}

/** Ajuste que arma la persona para un movimiento que nadie reconoció. */
export class ManualAdjustmentDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsInt({ each: true })
  @IsPositive({ each: true })
  bank_transaction_ids: number[];

  @IsInt()
  @IsPositive()
  account_id: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;
}
