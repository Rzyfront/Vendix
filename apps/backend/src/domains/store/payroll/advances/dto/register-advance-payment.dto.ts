import {
  IsNumber,
  IsString,
  IsOptional,
  Min,
  MaxLength,
  IsDateString,
} from 'class-validator';
import { Type } from 'class-transformer';
import { AdvanceMoneyOriginDto } from './advance-money-origin.dto';

export class RegisterAdvancePaymentDto extends AdvanceMoneyOriginDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount: number;

  /** Lo pendiente que mostraba la pantalla; si ya no coincide, no se cobra. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  expected_pending?: number;

  @IsDateString()
  payment_date: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  installment_id?: number;
}
