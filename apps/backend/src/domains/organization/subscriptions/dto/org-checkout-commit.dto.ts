import {
  IsBoolean,
  IsISO8601,
  IsInt,
  Min,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { BillingProfileDto } from '../../../store/subscriptions/dto/billing-profile.dto';

/**
 * Org-level checkout commit DTO. Mirrors `CheckoutCommitDto` but requires
 * `storeId` because ORG_ADMIN tokens have no implicit store binding.
 */
export class OrgCheckoutCommitDto {
  @Type(() => Number)
  @IsNumber()
  storeId: number;

  @Type(() => Number)
  @IsNumber()
  planId: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  paymentMethodId?: number;

  @IsOptional()
  @IsString()
  @IsUrl({ require_tld: false })
  returnUrl?: string;

  @IsBoolean()
  no_refund_acknowledged: boolean;

  @IsOptional()
  @IsISO8601()
  no_refund_acknowledged_at?: string;

  @IsOptional()
  @IsString()
  coupon_code?: string;

  /** See `CheckoutCommitDto.billing_profile` — same contract, same enforcement. */
  @IsOptional()
  @ValidateNested()
  @Type(() => BillingProfileDto)
  billing_profile?: BillingProfileDto;

  /**
   * PR A planes — plan terms acceptance. Required (true + the plan's current
   * `terms_version`) only when the target plan has terms; the commit records
   * who accepted which version and when.
   */
  @IsOptional()
  @IsBoolean()
  terms_accepted?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  terms_version?: number;
}
