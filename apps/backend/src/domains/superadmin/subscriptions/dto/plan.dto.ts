import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsObject,
  IsNotEmpty,
  IsArray,
  ArrayMaxSize,
  ValidateNested,
  MaxLength,
  Min,
  Max,
  IsIn,
  IsInt,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  ValidationArguments,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PlanFeatureItemDto } from './plan-feature-item.dto';
import {
  AI_AGENT_KEYS,
  AI_CAPABILITIES,
  AI_ON_LIMIT_MODES,
} from '../../../store/subscriptions/types/ai-capabilities';
import {
  AI_POOL_MAX_VALUE,
  AI_POOL_TIERS,
} from '../../../store/subscriptions/types/ai-pool';
import {
  API_PLAN_AI_MESSAGE,
  ApiPlanAIInput,
  activeAIInputs,
} from '../utils/api-plan-ai.util';

/** PR A planes — `is_api_plan: true` with any AI input in the same payload ⇒ 400. */
@ValidatorConstraint({ name: 'apiPlanWithoutAI', async: false })
export class ApiPlanWithoutAIConstraint implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    if (value !== true) return true;
    return activeAIInputs(args.object as ApiPlanAIInput).length === 0;
  }

  defaultMessage(): string {
    return API_PLAN_AI_MESSAGE;
  }
}

/**
 * T12 — one AI capability of the plan (`plan_ai_entitlements` row). The pair
 * agent_key + capability_key must exist in the catalog
 * (`libs/shared-types/ai-capabilities.ts`); PlansService rejects unknown or
 * repeated pairs with SUBSCRIPTION_VALIDATION. `cap_value`: NULL or omitted =
 * unlimited, 0 = nothing; only capabilities with a cap accept a number.
 */
export class PlanAIEntitlementDto {
  @IsIn(AI_AGENT_KEYS as unknown as string[])
  agent_key: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  capability_key: string;

  @IsBoolean()
  enabled: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  cap_value?: number | null;

  @IsIn(AI_ON_LIMIT_MODES as unknown as string[])
  on_limit: string;
}

export class PlanPricingDto {
  @IsIn(['monthly', 'quarterly', 'semiannual', 'annual'])
  billing_cycle: string;

  @IsNumber()
  @Min(0)
  price: number;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency?: string;

  @IsBoolean()
  is_default: boolean;
}

export class CreatePlanDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  code: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsIn(['base', 'partner_custom', 'promotional'])
  plan_type?: string;

  @IsOptional()
  @IsIn(['draft', 'active', 'archived'])
  state?: string;

  @IsOptional()
  @IsIn(['monthly', 'quarterly', 'semiannual', 'annual', 'lifetime'])
  billing_cycle?: string;

  @IsNumber()
  @Min(0)
  base_price: number;

  @IsOptional()
  @IsString()
  @MaxLength(3)
  currency?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  setup_fee?: number;

  @IsOptional()
  @IsBoolean()
  is_free?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  grace_period_soft_days?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  grace_period_hard_days?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  suspension_day?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  cancellation_day?: number;

  // Canonical shape: an ARRAY of "what the plan includes" items, same nested-DTO
  // pattern as `pricings` below. The legacy OBJECT shape
  // (`{ pos: true, users: { max: 3 } }`) is only READ for backwards
  // compatibility (see PublicPlansService.parseFeatureMatrix); it is never
  // written any more, so a payload sending an object is rejected with 400.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40)
  @ValidateNested({ each: true })
  @Type(() => PlanFeatureItemDto)
  feature_matrix?: PlanFeatureItemDto[];

  @IsOptional()
  @IsObject()
  ai_feature_flags?: Record<string, any>;

  /**
   * T12 — AI capabilities per agent (new model). Omitted = untouched. Rows not
   * sent keep their stored value (update) or the legacy/catalog default
   * (create). Saving them also rewrites the fields of `ai_feature_flags` they
   * own, so the gate (still on the old model, shadow mode) agrees with them.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(AI_CAPABILITIES.length)
  @ValidateNested({ each: true })
  @Type(() => PlanAIEntitlementDto)
  ai_entitlements?: PlanAIEntitlementDto[];

  /**
   * P7.1: Flows limits of the plan. Omitted = untouched, `null` = platform
   * defaults, object = keys `monthly_instances`, `monthly_http_calls`,
   * `storage_bytes` (non-negative integer, or `null` for unlimited). Shape and
   * values are validated by `parseWorkflowLimits` (WORKFLOW_LIMITS_INVALID).
   */
  @IsOptional()
  workflow_limits?: Record<string, number | null> | null;

  @IsOptional()
  @IsBoolean()
  resellable?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  max_partner_margin_pct?: number;

  @IsOptional()
  @IsBoolean()
  is_promotional?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  redemption_code?: string | null;

  @IsOptional()
  @IsObject()
  promo_rules?: Record<string, any>;

  @IsOptional()
  @IsNumber()
  promo_priority?: number;

  @IsOptional()
  @IsBoolean()
  is_popular?: boolean;

  @IsOptional()
  @IsBoolean()
  is_ai_plan?: boolean;

  /**
   * QUI-680b: emission of electronic documents and electronic payroll.
   * `true` emits, `false` blocks the emission (403 with reason 'emission'),
   * `null` = not defined, never restricts. Omitted on create = `null`; omitted
   * on update keeps the stored value, `null` clears it. `@IsOptional` already
   * lets `null` through without running `@IsBoolean`.
   */
  @IsOptional()
  @IsBoolean()
  electronic_emission_enabled?: boolean | null;

  /**
   * QUI-1092: Vex integrated in the design editors (apps, pages and the
   * workflow editor). `false` keeps the button visible but answers 403
   * (reason 'vex_editor'). Omitted on create = column default (`true`);
   * omitted on update keeps the value. The AI nodes of workflows follow the
   * `feature_matrix` key `flujos-automatizados-impulsados-con-ia`; «Diseñar
   * con Vex» in workflows needs both (QUI-1094).
   */
  @IsOptional()
  @IsBoolean()
  vex_editor_enabled?: boolean;

  /**
   * QUI-1092: automatic journal entries of the business flows. `false` = no
   * automatic entry is created (manual accounting stays available). Omitted
   * on create = column default (`false`); omitted on update keeps the value.
   */
  @IsOptional()
  @IsBoolean()
  auto_accounting_enabled?: boolean;

  /**
   * QUI-1522: automatic validation of payments with AI. `false` = the stores
   * of the plan only get the score and recommendation. Omitted on create =
   * column default (`false`); omitted on update keeps the value.
   */
  @IsOptional()
  @IsBoolean()
  auto_payment_validation_enabled?: boolean;

  /**
   * QUI-1093: how many store-administration sessions (one per device) of a
   * store may be open at the same time. `null` = unlimited. Omitted on create
   * = `null`; omitted on update keeps the stored value, `null` clears it.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  max_concurrent_sessions?: number | null;

  /**
   * AI pool (cuotas-ia-planes): badge of the plan. Omitted on create = the
   * column default ('esencial'); omitted on update keeps the stored value.
   */
  @IsOptional()
  @IsIn(AI_POOL_TIERS as unknown as string[])
  ai_tier?: string;

  /**
   * AI pool: tokens per billing month. 0 = no AI. Week (35 %) and 5 h (10 %)
   * are derived, rounded down. Omitted = column default / kept.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(AI_POOL_MAX_VALUE)
  ai_monthly_tokens?: number;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;

  @IsOptional()
  @IsNumber()
  sort_order?: number;

  @IsOptional()
  @IsNumber()
  parent_plan_id?: number;

  // --- Multi-cycle support (additive) ---
  // When provided with >= 1 item, create() produces one subscription_plans row
  // per pricing, all sharing the same plan_group_code.
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PlanPricingDto)
  pricings?: PlanPricingDto[];

  @IsOptional()
  @IsString()
  @MaxLength(64)
  plan_group_code?: string;

  @IsOptional()
  @IsString()
  details_md?: string;

  // --- Tax, terms and API plan (PR A planes) ---

  /**
   * Tax percentage on the plan price, 0-100 with up to 2 decimals. Omitted on
   * create = 0 (exempt); omitted on update keeps the stored value.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  tax_rate_pct?: number;

  /**
   * Terms and conditions the buyer accepts at checkout. `null` or blank = no
   * terms. Every change of the text bumps `terms_version` server-side.
   */
  @IsOptional()
  @IsString()
  @MaxLength(50000)
  terms_text?: string | null;

  /**
   * API plan: no AI. The AI token pool gives it zero tokens, but the
   * capability gate does not read this flag, so the plan cannot be saved with
   * any AI input on (`is_ai_plan`, enabled `ai_entitlements` switches or
   * enabled `ai_feature_flags`). PlansService checks the plan as it will be
   * saved, stored capability rows included.
   */
  @IsOptional()
  @IsBoolean()
  @Validate(ApiPlanWithoutAIConstraint)
  is_api_plan?: boolean;
}
