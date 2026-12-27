import { IsIn, IsInt, IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** QUI-1360 — lo que la persona vio y confirmó en pantalla. */
class SurplusAmountDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;
}

export class ReturnSurplusDto extends SurplusAmountDto {
  @IsIn(['cash', 'bank_transfer'])
  method: 'cash' | 'bank_transfer';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}

export class ApplySurplusDto extends SurplusAmountDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  accounts_receivable_id: number;
}
