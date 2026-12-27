import { IsNumber, IsOptional, IsString } from 'class-validator';
import { Type } from 'class-transformer';

export class ManualMatchDto {
  @IsNumber()
  @Type(() => Number)
  bank_transaction_id: number;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  accounting_entry_id?: number;

  /** QUI-1330: soporte cuando la tienda no lleva contabilidad. */
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  payment_id?: number;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  expense_id?: number;

  @IsOptional()
  @IsString()
  notes?: string;
}
