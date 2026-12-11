import {
  IsString,
  IsNumber,
  IsOptional,
  IsBoolean,
  IsEnum,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';

export enum AccountTypeEnum {
  ASSET = 'asset',
  LIABILITY = 'liability',
  EQUITY = 'equity',
  REVENUE = 'revenue',
  EXPENSE = 'expense',
}

export enum AccountNatureEnum {
  DEBIT = 'debit',
  CREDIT = 'credit',
}

export class CreateAccountDto {
  @IsString()
  @MaxLength(20)
  code: string;

  @IsString()
  @MaxLength(255)
  name: string;

  @IsEnum(AccountTypeEnum)
  account_type: AccountTypeEnum;

  /** S13: optional; derived from `account_type` when omitted (CSV import). */
  @IsOptional()
  @IsEnum(AccountNatureEnum)
  nature?: AccountNatureEnum;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  parent_id?: number;

  /**
   * S13: parent by PUC code (CSV import). Must exist in the same plan, be a
   * grouping account and be a prefix of `code`. Ignored when `parent_id` is set.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  parent_code?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean = true;

  @IsOptional()
  @IsBoolean()
  accepts_entries?: boolean = false;
}

/** S13: PUC nature by account type (assets and expenses/costs are debit). */
export function natureForAccountType(type: AccountTypeEnum): AccountNatureEnum {
  return type === AccountTypeEnum.ASSET || type === AccountTypeEnum.EXPENSE
    ? AccountNatureEnum.DEBIT
    : AccountNatureEnum.CREDIT;
}
