import {
  ArrayMaxSize,
  ArrayMinSize,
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
import { Transform, Type } from 'class-transformer';

export const CRM_STAGE_KINDS = ['open', 'won', 'lost'] as const;
export type CrmStageKind = (typeof CRM_STAGE_KINDS)[number];

export const CRM_OPPORTUNITY_STATUSES = ['open', 'won', 'lost'] as const;
export type CrmOpportunityStatus = (typeof CRM_OPPORTUNITY_STATUSES)[number];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** QUI-1220: where an opportunity came from (same vocabulary as `store_users.crm_source`). */
export const CRM_OPPORTUNITY_SOURCES = [
  'whatsapp',
  'meta_ad',
  'ecommerce',
  'landing',
  'referral',
  'manual',
  'pos',
  'import',
] as const;
export type CrmOpportunitySource = (typeof CRM_OPPORTUNITY_SOURCES)[number];

/** QUI-1220: natural or legal person. */
export const CRM_PERSON_TYPES = ['natural', 'juridica'] as const;
export type CrmPersonType = (typeof CRM_PERSON_TYPES)[number];

/** Auxiliary owners and products of interest per opportunity. */
export const CRM_OPPORTUNITY_MAX_ASSIGNEES = 10;
export const CRM_OPPORTUNITY_MAX_PRODUCTS = 20;

const toIntArray = ({ value }: { value: unknown }) =>
  Array.isArray(value) ? value.map((item) => Number(item)) : value;

const toInt = ({ value }: { value: unknown }) =>
  value === undefined || value === null || value === ''
    ? undefined
    : Number(value);

export class CreateCrmStageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;

  @IsOptional()
  @IsIn(CRM_STAGE_KINDS)
  kind?: CrmStageKind;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  probability?: number;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  color?: string;

  /** Defaults to the end of the pipeline. */
  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  /** QUI-1220: days in the stage before the card shows as stalled. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(365)
  stale_after_days?: number | null;
}

/** No delete: a stage is deactivated (PLAN-CRM §4.6). */
export class UpdateCrmStageDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(100)
  probability?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(20)
  color?: string | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  /**
   * QUI-1135: on entering this stage, add the customer to this segment.
   * `null` (default) turns the rule off.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  on_enter_add_segment_id?: number | null;

  /** QUI-1135: on entering this stage, remove the customer from this segment. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  on_enter_remove_segment_id?: number | null;

  /** QUI-1220: days in the stage before the card shows as stalled (null = off). */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(365)
  stale_after_days?: number | null;
}

export class CrmOpportunitiesQueryDto {
  /** Defaults to the store's default pipeline. */
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  pipeline_id?: number;

  /** `me` or a user id. */
  @IsOptional()
  @Matches(/^(me|\d+)$/, { message: 'owner must be me or a user id' })
  owner?: string;

  @IsOptional()
  @IsIn(CRM_OPPORTUNITY_STATUSES)
  status?: CrmOpportunityStatus;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  customer_id?: number;

  /** Title or customer name. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  /** QUI-1220: customers carrying this CRM tag. */
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  tag_id?: number;

  @IsOptional()
  @IsIn(CRM_OPPORTUNITY_SOURCES)
  source?: CrmOpportunitySource;

  /** Expected close date range, inclusive (YYYY-MM-DD). */
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'close_from must be YYYY-MM-DD' })
  close_from?: string;

  @IsOptional()
  @Matches(DATE_ONLY, { message: 'close_to must be YYYY-MM-DD' })
  close_to?: string;

  /** `true`: only open opportunities past their stage's stale threshold. */
  @IsOptional()
  @IsIn(['true', 'false'])
  stale?: 'true' | 'false';
}

/** Open opportunities of one customer, for the task form. */
export class OpenCrmOpportunitiesQueryDto {
  @Transform(toInt)
  @IsInt()
  @Min(1)
  customer_id!: number;

  /**
   * Opportunity linked to the task being edited: it is always returned while
   * it is open and visible, even past the first page.
   */
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  include_id?: number;
}

export class CreateCrmOpportunityDto {
  @IsInt()
  @Min(1)
  customer_id!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title!: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9_999_999_999.99)
  amount?: number;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currency?: string;

  /** Defaults to the first open stage of the pipeline. */
  @IsOptional()
  @IsInt()
  @Min(1)
  stage_id?: number;

  /** Defaults to the store's default pipeline (or the stage's). */
  @IsOptional()
  @IsInt()
  @Min(1)
  pipeline_id?: number;

  /** Defaults to the creator. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  owner_user_id?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  quotation_id?: number;

  @IsOptional()
  @Matches(DATE_ONLY, { message: 'expected_close_date must be YYYY-MM-DD' })
  expected_close_date?: string;

  /** QUI-1220 */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(CRM_PERSON_TYPES)
  person_type?: CrmPersonType | null;

  /** QUI-1220: own probability; null = the stage's. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(100)
  probability?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(CRM_OPPORTUNITY_SOURCES)
  source?: CrmOpportunitySource | null;

  /** Auxiliary owners (the main one is `owner_user_id`). Replaces the list. */
  @IsOptional()
  @Transform(toIntArray)
  @IsArray()
  @ArrayMaxSize(CRM_OPPORTUNITY_MAX_ASSIGNEES)
  @IsInt({ each: true })
  @Min(1, { each: true })
  assignee_ids?: number[];

  /** Products of interest. Replaces the list. */
  @IsOptional()
  @Transform(toIntArray)
  @IsArray()
  @ArrayMaxSize(CRM_OPPORTUNITY_MAX_PRODUCTS)
  @IsInt({ each: true })
  @Min(1, { each: true })
  product_ids?: number[];
}

/** `null` clears the field. Stage changes go through `/move`, `/win`, `/lose`. */
export class UpdateCrmOpportunityDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  title?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9_999_999_999.99)
  amount?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currency?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  owner_user_id?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  quotation_id?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(DATE_ONLY, { message: 'expected_close_date must be YYYY-MM-DD' })
  expected_close_date?: string | null;

  /** QUI-1220 */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(CRM_PERSON_TYPES)
  person_type?: CrmPersonType | null;

  /** QUI-1220: own probability; null = the stage's. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(100)
  probability?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(CRM_OPPORTUNITY_SOURCES)
  source?: CrmOpportunitySource | null;

  /** Auxiliary owners (the main one is `owner_user_id`). Replaces the list. */
  @IsOptional()
  @Transform(toIntArray)
  @IsArray()
  @ArrayMaxSize(CRM_OPPORTUNITY_MAX_ASSIGNEES)
  @IsInt({ each: true })
  @Min(1, { each: true })
  assignee_ids?: number[];

  /** Products of interest. Replaces the list. */
  @IsOptional()
  @Transform(toIntArray)
  @IsArray()
  @ArrayMaxSize(CRM_OPPORTUNITY_MAX_PRODUCTS)
  @IsInt({ each: true })
  @Min(1, { each: true })
  product_ids?: number[];

  /** Only for an already lost opportunity. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  lost_reason?: string;
}

export class MoveCrmOpportunityDto {
  @IsInt()
  @Min(1)
  stage_id!: number;

  /** Position inside the column; defaults to the end. */
  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;

  /** Required when the target stage is a `lost` stage. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  lost_reason?: string;
}

export class LoseCrmOpportunityDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  lost_reason!: string;
}

/** One stage of a stage template (QUI-1043): the order is the array's. */
export class CrmStageTemplateStageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;

  @IsIn(CRM_STAGE_KINDS)
  kind!: CrmStageKind;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(20)
  color?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(0)
  @Max(100)
  probability?: number | null;
}

export class CreateCrmStageTemplateDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => CrmStageTemplateStageDto)
  stages!: CrmStageTemplateStageDto[];
}

export class UpdateCrmStageTemplateDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => CrmStageTemplateStageDto)
  stages?: CrmStageTemplateStageDto[];
}

/** A new pipeline always starts from a stage template. */
export class CreateCrmPipelineDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;

  @IsInt()
  @Min(1)
  template_id!: number;
}

export class ApplyCrmStageTemplateDto {
  @IsInt()
  @Min(1)
  template_id!: number;
}

/** QUI-1220: pipeline settings from the manager. */
export class UpdateCrmPipelineDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name?: string;

  /** Suggested lost reasons, in order; empty = the built-in ones. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(160, { each: true })
  lost_reasons?: string[];

  @IsOptional()
  @IsBoolean()
  is_archived?: boolean;

  /** Only `true`: another pipeline becoming the default unsets this one. */
  @IsOptional()
  @IsIn([true])
  is_default?: true;
}

/** QUI-1220: copy of a pipeline with its active stages and rules. */
export class DuplicateCrmPipelineDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;
}

/** QUI-1220: full new order of pipelines or of a pipeline's stages. */
export class ReorderCrmDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(1, { each: true })
  ids!: number[];
}

/** QUI-1220: the viewer's pinned pipeline (null unpins). */
export class PinCrmPipelineDto {
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  pipeline_id!: number | null;
}
