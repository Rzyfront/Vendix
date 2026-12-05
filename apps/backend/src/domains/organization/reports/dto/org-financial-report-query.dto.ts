import {
  IsDateString,
  IsInt,
  IsNumber,
  IsOptional,
  Min,
  ValidateIf,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

/**
 * F9-R2: establishment filter of the organization's accounting views.
 *  - a store id → that store;
 *  - `'none'` → «Sin establecimiento (organización)»;
 *  - absent → «Todos (consolidado)».
 */
export type OrgEstablishmentFilter = number | 'none';

/** Query value → establishment filter; anything else stays as is for the validator. */
export function toEstablishmentFilter(value: unknown): unknown {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'none') return 'none';
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return value;
}

/**
 * Query DTO of `/organization/reports/financial/*`.
 *
 * `fiscal_period_id` is required (as in the store reports). `store_id`
 * narrows to one establishment (validated against the organization) or to
 * `'none'`; without it the report is the consolidated one.
 *
 * `account_id` is only required by `general-ledger` (validated there).
 */
export class OrgFinancialReportQueryDto {
  @Type(() => Number)
  @IsNumber()
  fiscal_period_id!: number;

  @IsOptional()
  @Transform(({ value }) => toEstablishmentFilter(value))
  @ValidateIf((_, value) => value !== 'none')
  @IsInt({ message: 'store_id debe ser una tienda o "none".' })
  @Min(1)
  store_id?: OrgEstablishmentFilter;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  accounting_entity_id?: number;

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  account_id?: number;
}
