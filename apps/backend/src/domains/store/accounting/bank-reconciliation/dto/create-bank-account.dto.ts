import {
  IsArray,
  IsBoolean,
  IsInt,
  IsString,
  IsOptional,
  IsNumber,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateBankAccountDto {
  @IsString()
  @MaxLength(100)
  name: string;

  @IsString()
  @MaxLength(50)
  account_number: string;

  @IsString()
  @MaxLength(100)
  @Matches(/\S/, { message: 'Elige el banco de la cuenta' })
  bank_name: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  bank_code?: string;

  /** Llave Bre-B, aparte del número (QUI-1461). Vacía = sin llave. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  bre_b_key?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currency?: string;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  opening_balance?: number;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  chart_account_id?: number;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  store_id?: number;

  @IsOptional()
  @IsBoolean()
  available_in_all_stores?: boolean;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Type(() => Number)
  store_ids?: number[];
}
