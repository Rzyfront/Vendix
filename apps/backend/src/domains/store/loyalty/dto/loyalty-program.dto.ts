import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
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
  ValidateNested,
} from 'class-validator';
import { LOYALTY_PRODUCT_USES, type LoyaltyProductUse } from '../programs/loyalty-catalog.service';
import type { LoyaltyProgramRules, LoyaltyRewardType } from '../programs/program-rules';
import type { LoyaltyEarnMode } from '../rules/loyalty-rules.types';
import { Raw } from './loyalty-admin.dto';

const MAX_MONEY = 9_999_999_999;
const HEX = /^#[0-9A-Fa-f]{6}$/;
const Trim = () =>
  Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value));

/** Dibujos que puede llevar el sello. */
export const LOYALTY_ICONS = ['star', 'heart', 'coffee', 'utensils', 'gift', 'scissors', 'shopping-bag'] as const;

export class LoyaltyRulesDto implements LoyaltyProgramRules {
  @IsIn(['purchase', 'amount', 'product'])
  earn_mode!: LoyaltyEarnMode;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_MONEY)
  min_purchase!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(MAX_MONEY)
  amount_per_stamp: number | null = null;

  @IsInt()
  @Min(1)
  @Max(20)
  max_stamps_per_sale!: number;

  @IsInt()
  @Min(3)
  @Max(20)
  stamps_required!: number;

  @IsInt()
  @Min(0)
  @Max(3)
  welcome_stamps!: number;

  /** Hasta 30 días. */
  @IsInt()
  @Min(0)
  @Max(43_200)
  cooldown_minutes!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  inactivity_months: number | null = null;

  @IsIn(['product', 'percent', 'fixed', 'store_credit'])
  reward_type!: LoyaltyRewardType;

  @IsOptional()
  @IsInt()
  @Min(1)
  reward_product_id: number | null = null;

  @IsOptional()
  @IsInt()
  @Min(1)
  reward_variant_id: number | null = null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(MAX_MONEY)
  reward_value: number | null = null;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(MAX_MONEY)
  reward_max_discount: number | null = null;

  @IsInt()
  @Min(1)
  @Max(365)
  claim_days!: number;

  @IsIn(['restart', 'stop'])
  on_complete!: 'restart' | 'stop';

  @IsOptional()
  @IsString()
  @MaxLength(1500)
  terms_text: string | null = null;

  @IsArray()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  earn_product_ids: number[] = [];

  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  earn_category_ids: number[] = [];
}

/** Los productos con que otra sede cumple el mismo programa. */
export class LoyaltyEquivalentsDto {
  @IsInt()
  @Min(1)
  store_id!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  reward_product_id: number | null = null;

  @IsOptional()
  @IsInt()
  @Min(1)
  reward_variant_id: number | null = null;

  @IsArray()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  earn_product_ids: number[] = [];
}

export class LoyaltyDesignDto {
  @Trim()
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;

  /** Título de la tarjeta. Vacío: «Tarjeta de fidelidad». */
  @Trim()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  card_title: string | null = null;

  @Matches(HEX)
  bg_color!: string;

  @Matches(HEX)
  fg_color!: string;

  @Matches(HEX)
  accent_color!: string;

  @IsIn(LOYALTY_ICONS)
  icon!: string;
}

export class SaveLoyaltyProgramDto {
  @ValidateNested()
  @Type(() => LoyaltyDesignDto)
  @IsNotEmpty()
  design!: LoyaltyDesignDto;

  @ValidateNested()
  @Type(() => LoyaltyRulesDto)
  @IsNotEmpty()
  rules!: LoyaltyRulesDto;
}

export class UpdateLoyaltyProgramDto {
  @ValidateIf((dto: UpdateLoyaltyProgramDto) => dto.design !== undefined)
  @IsNotEmpty()
  @ValidateNested()
  @Type(() => LoyaltyDesignDto)
  design?: LoyaltyDesignDto;

  @ValidateIf((dto: UpdateLoyaltyProgramDto) => dto.rules !== undefined)
  @IsNotEmpty()
  @ValidateNested()
  @Type(() => LoyaltyRulesDto)
  rules?: LoyaltyRulesDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => LoyaltyEquivalentsDto)
  equivalents?: LoyaltyEquivalentsDto[];
}

export class ActivateLoyaltyProgramDto {
  /** La marca y el logo son suyos o tiene permiso para usarlos. */
  @Raw('accept_brand')
  @IsBoolean()
  accept_brand!: boolean;
}

export class EndLoyaltyProgramDto {
  /** Último día para sumar sellos, en la hora de la tienda. */
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  ends_at!: string;
}

export class EstimateLoyaltyProgramDto {
  @ValidateNested()
  @Type(() => LoyaltyRulesDto)
  @IsNotEmpty()
  rules!: LoyaltyRulesDto;
}

export class LoyaltyProductsQueryDto {
  /** Otra sede de la organización. Vacío: la propia. */
  @IsOptional()
  @IsInt()
  @Min(1)
  store_id?: number;

  /** Solo ese producto. */
  @IsOptional()
  @IsInt()
  @Min(1)
  product_id?: number;

  /** `earn`: también los que se venden por peso. Vacío: solo los que sirven de premio. */
  @IsOptional()
  @IsIn(LOYALTY_PRODUCT_USES)
  use?: LoyaltyProductUse;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}

export class UpdateLoyaltySettingsDto {
  @Raw('enabled')
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @Raw('offer_on_store_qr')
  @IsOptional()
  @IsBoolean()
  offer_on_store_qr?: boolean;

  @Raw('offer_after_checkout')
  @IsOptional()
  @IsBoolean()
  offer_after_checkout?: boolean;

  @Raw('offer_own_qr')
  @IsOptional()
  @IsBoolean()
  offer_own_qr?: boolean;

  @Raw('redeem_requires_card')
  @IsOptional()
  @IsBoolean()
  redeem_requires_card?: boolean;
}

export const LOYALTY_CARD_FILTERS = ['all', 'in_progress', 'with_reward', 'owes', 'past'] as const;

export class LoyaltyCardsQueryDto {
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsIn(LOYALTY_CARD_FILTERS)
  filter: (typeof LOYALTY_CARD_FILTERS)[number] = 'all';
}

export class AdjustLoyaltyCardDto {
  @IsInt()
  @Min(-3)
  @Max(3)
  stamps!: number;

  @Trim()
  @IsString()
  @MaxLength(200)
  reason!: string;

  @IsString()
  @Matches(/^[\w-]{8,64}$/)
  idempotency_key!: string;
}
