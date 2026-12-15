import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { MAX_AD_WINDOW_DAYS } from '../crm-ads.metrics';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** Fits `DECIMAL(14,2)`. */
const MAX_INVESTMENT = 999_999_999_999.99;

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export const CRM_AD_REPORT_GROUPS = ['ad', 'campaign'] as const;
export type CrmAdReportGroup = (typeof CRM_AD_REPORT_GROUPS)[number];

export class CrmAdsReportQueryDto {
  @IsOptional()
  @IsIn(CRM_AD_REPORT_GROUPS)
  group_by?: CrmAdReportGroup;

  @IsOptional()
  @Matches(DATE_PATTERN, { message: 'date_from debe ser AAAA-MM-DD' })
  date_from?: string;

  @IsOptional()
  @Matches(DATE_PATTERN, { message: 'date_to debe ser AAAA-MM-DD' })
  date_to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_AD_WINDOW_DAYS)
  window_days?: number;
}

const toNullableNumber = ({ value }: { value: unknown }) =>
  value === null || value === '' ? null : value;

export class UpdateCrmAdDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  campaign_id?: number | null;

  @IsOptional()
  @Transform(toNullableNumber)
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_INVESTMENT)
  investment_amount?: number | null;
}

export class CreateCrmAdCampaignDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @Transform(toNullableNumber)
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_INVESTMENT)
  investment_amount?: number | null;
}

export class UpdateCrmAdCampaignDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @Transform(toNullableNumber)
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_INVESTMENT)
  investment_amount?: number | null;
}
