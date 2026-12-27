import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import type { SupportKind } from '../statement-matching.util';

export class MatchSupportDto {
  @IsIn(['entry', 'payment', 'expense'])
  kind: SupportKind;

  @IsInt()
  @IsPositive()
  id: number;
}

/**
 * QUI-1330 — un movimiento del banco con uno o varios registros, o varios
 * movimientos con un solo registro. Los valores deben sumar exacto.
 */
export class GroupMatchDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsInt({ each: true })
  @IsPositive({ each: true })
  bank_transaction_ids: number[];

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique((support: MatchSupportDto) => `${support?.kind}:${support?.id}`)
  @ValidateNested({ each: true })
  @Type(() => MatchSupportDto)
  supports: MatchSupportDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
