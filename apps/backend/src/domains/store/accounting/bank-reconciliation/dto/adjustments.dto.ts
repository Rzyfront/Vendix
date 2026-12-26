import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CARD_FEE_PARTS, CardFeePart } from '../statement-causes.util';

/** Un 4×1000 por operación junta miles de movimientos en un mes. */
const MAX_ADJUSTMENT_LINES = 5_000;

/** QUI-1330 — un ajuste propuesto, con los movimientos que la persona dejó. */
export class AdjustmentChoiceDto {
  @IsString()
  @MaxLength(60)
  key: string;

  /** Vacío solo en el redondeo del periodo. */
  @IsArray()
  @ArrayMaxSize(MAX_ADJUSTMENT_LINES)
  @ArrayUnique()
  @IsInt({ each: true })
  @IsPositive({ each: true })
  bank_transaction_ids: number[];
}

/** Una parte de lo que descontó el datáfono, según el soporte. */
export class AdjustmentPartDto {
  @IsIn(CARD_FEE_PARTS)
  concept: CardFeePart;

  @IsInt()
  @IsPositive()
  account_id: number;

  /** Sin signo: todas van en el sentido del ajuste. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  amount: number;
}

/** Quien practicó las retenciones: el banco o la pasarela. */
export class WithheldByDto {
  /** Con o sin puntos y dígito de verificación. */
  @IsString()
  @MaxLength(20)
  tax_id: string;

  @IsString()
  @MaxLength(255)
  name: string;
}

export class ApproveAdjustmentDto extends AdjustmentChoiceDto {
  /** Sin ella solo si el valor viene repartido. */
  @ValidateIf((item: ApproveAdjustmentDto) => !item.parts)
  @IsInt()
  @IsPositive()
  account_id?: number;

  /** Obligatorio en los descuentos de tarjetas; en los demás no existe. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(CARD_FEE_PARTS.length)
  @ArrayUnique((item: AdjustmentPartDto) => item?.concept)
  @ValidateNested({ each: true })
  @Type(() => AdjustmentPartDto)
  parts?: AdjustmentPartDto[];

  /** Obligatorio si alguna parte es una retención. */
  @IsOptional()
  @ValidateNested()
  @Type(() => WithheldByDto)
  withheld_by?: WithheldByDto;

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
