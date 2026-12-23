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

/**
 * Normalized form for the nature markers below (no accents, lowercase).
 * Local copy on purpose: DTO files stay free of service imports.
 */
function normalized(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * S13 + r2 H1 — PUC nature of an account created without an explicit one (CSV
 * import of a custom plan). The class default (assets and expenses/costs are
 * debit, the rest credit) is wrong for contra accounts, so, in order:
 * 1. an explicit PUC marker in the name: «(CR)» / «(DB)»;
 * 2. the contra concepts of the PUC by name: depreciación/amortización/
 *    agotamiento acumulado(a), provisiones and deterioro of assets (credit);
 *    IVA descontable inside liabilities (debit); devoluciones, rebajas y
 *    descuentos in revenue (debit) and in costs (credit); pérdidas and capital
 *    por suscribir in equity (debit);
 * 3. the nature of the parent when it has the same type (1592 → 159210);
 * 4. the class default.
 * Pinned against every account of the Vendix PUC by its spec.
 */
export function natureForAccount(params: {
  name: string;
  account_type: AccountTypeEnum | string;
  parent?: { account_type?: string | null; nature?: string | null } | null;
}): AccountNatureEnum {
  const name = normalized(params.name);
  if (/\(\s*cr\s*\)/.test(name)) return AccountNatureEnum.CREDIT;
  if (/\(\s*db\s*\)/.test(name)) return AccountNatureEnum.DEBIT;
  switch (params.account_type) {
    case AccountTypeEnum.ASSET:
      if (
        /(depreciacion|amortizacion|agotamiento) acumulad/.test(name) ||
        /^(provision|deterioro)/.test(name)
      ) {
        return AccountNatureEnum.CREDIT;
      }
      break;
    case AccountTypeEnum.LIABILITY:
      if (/descontable/.test(name)) return AccountNatureEnum.DEBIT;
      break;
    case AccountTypeEnum.REVENUE:
      if (/^(devoluciones|rebajas)/.test(name)) return AccountNatureEnum.DEBIT;
      break;
    case AccountTypeEnum.EXPENSE:
      if (/^(devoluciones|rebajas)/.test(name)) return AccountNatureEnum.CREDIT;
      break;
    case AccountTypeEnum.EQUITY:
      if (/^perdida|por suscribir/.test(name)) return AccountNatureEnum.DEBIT;
      break;
  }
  const parent = params.parent;
  if (
    parent?.nature &&
    parent.account_type === params.account_type &&
    (parent.nature === AccountNatureEnum.DEBIT || parent.nature === AccountNatureEnum.CREDIT)
  ) {
    return parent.nature as AccountNatureEnum;
  }
  return params.account_type === AccountTypeEnum.ASSET ||
    params.account_type === AccountTypeEnum.EXPENSE
    ? AccountNatureEnum.DEBIT
    : AccountNatureEnum.CREDIT;
}
