import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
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
import { CAMPAIGN_CHANNELS, CampaignChannel } from '../crm-campaign-audience';
import {
  LOYALTY_BENEFIT_KINDS,
  type LoyaltyBenefitKind,
} from '../../../../../../messaging/queue/loyalty-card-channel.registry';
import { CAMPAIGN_RESULTS, type CampaignResult } from '../campaign-recipients.sql';

const toInt = ({ value }: { value: unknown }) =>
  value === undefined || value === null || value === ''
    ? undefined
    : Number(value);

/** WhatsApp template approved in Meta; variables may use the closed placeholders. */
export class CrmCampaignTemplateDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  @Matches(/^[a-z0-9_]+$/)
  name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  language!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(200, { each: true })
  variables?: string[];
}

/** QUI-1492 · What a «Tarjeta de fidelidad» campaign gives. */
export class CrmCampaignLoyaltyBenefitDto {
  @IsIn(LOYALTY_BENEFIT_KINDS)
  kind!: LoyaltyBenefitKind;

  /** Double stamp only; without it, from the send. */
  @IsOptional()
  @IsDateString()
  starts_at?: string;

  /** Double stamp only. */
  @IsOptional()
  @IsDateString()
  ends_at?: string;

  /** Coupon only. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  coupon_id?: number;
}

/** «Tarjeta de fidelidad» only: the people and the cost of the rewards the person saw (QUI-1492). */
export class CrmCampaignConfirmedPrizesDto {
  @IsInt()
  @Min(0)
  recipients!: number;

  /** `null` when the estimate had not enough data to tell. */
  @ValidateIf((dto: CrmCampaignConfirmedPrizesDto) => dto.prize_cost !== null)
  @IsNumber()
  @Min(0)
  prize_cost!: number | null;
}

/** Most segments one send may combine (QUI-1133). */
export const MAX_CAMPAIGN_SEGMENTS = 10;

/**
 * What is sent and to whom; shared by the estimate and the campaign itself.
 * The audience is `segment_ids` (one or more, QUI-1133) or, as before, a
 * single `segment_id`. A prepared campaign has neither.
 */
export class CrmCampaignContentDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  segment_id?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_CAMPAIGN_SEGMENTS)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  segment_ids?: number[];

  @IsIn(CAMPAIGN_CHANNELS)
  channel!: CampaignChannel;

  @IsOptional()
  @ValidateNested()
  @Type(() => CrmCampaignTemplateDto)
  template?: CrmCampaignTemplateDto;

  /** SMS and email text. */
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  body?: string;

  /** Email only. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  subject?: string;

  /**
   * QUI-1132 · «Enviar este WhatsApp» switch of the campaign template (shared
   * `<app-template-assignment>`, contract of templates in flows). Off by
   * default: a WhatsApp campaign with it off is rejected (`CRM_CAMPAIGN_004`)
   * on create and on send.
   */
  @IsOptional()
  @IsBoolean()
  whatsapp_template_enabled?: boolean;

  /**
   * Email only (QUI-1131): library template to send. The subject defaults to
   * the template's and `body` becomes optional.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  email_template_id?: number;

  /**
   * QUI-1131 · «Enviar este correo» switch of the campaign template (shared
   * `<app-template-assignment>`). Off by default: with it off the campaign
   * sends its plain-text message, as before.
   */
  @IsOptional()
  @IsBoolean()
  email_template_enabled?: boolean;

  /** QUI-1131 · Store coupon that fills the `{{promotion.*}}` tokens. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  coupon_id?: number;

  /** «Tarjeta de fidelidad» only; its message is `body`. */
  @IsOptional()
  @ValidateNested()
  @Type(() => CrmCampaignLoyaltyBenefitDto)
  loyalty_benefit?: CrmCampaignLoyaltyBenefitDto;
}

/** Estimate before saving: the benefit of the card is checked against its date. */
export class EstimateCrmCampaignDto extends CrmCampaignContentDto {
  @IsOptional()
  @IsDateString()
  scheduled_at?: string;
}

/** Estimate of a saved campaign: without a date, for the one it has. */
export class EstimateSavedCrmCampaignDto {
  @IsOptional()
  @IsDateString()
  scheduled_at?: string;
}

export class CreateCrmCampaignDto extends CrmCampaignContentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsDateString()
  scheduled_at?: string;

  /**
   * Saves the content ready to launch later (QUI-1133). `segment_ids` are only
   * the suggested ones (QUI-1482); each launch chooses its segments and date.
   */
  @IsOptional()
  @IsBoolean()
  prepared?: boolean;
}

/**
 * New content of a draft or a prepared campaign (QUI-1482); it replaces the
 * saved one. `prepared: true` turns a draft into a prepared campaign.
 */
export class UpdateCrmCampaignDto extends CreateCrmCampaignDto {
  /** Prepared campaign: also apply it to its sends still scheduled. */
  @IsOptional()
  @IsBoolean()
  update_scheduled?: boolean;

  /** With `update_scheduled`: the total cost of those sends the person saw. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  confirm_scheduled_cost?: number;

  /** The same for the rewards of a loyalty card campaign, in total. */
  @IsOptional()
  @ValidateNested()
  @Type(() => CrmCampaignConfirmedPrizesDto)
  confirm_scheduled_prizes?: CrmCampaignConfirmedPrizesDto;
}

/** New date of a scheduled send, confirming its current cost (QUI-1482). */
export class RescheduleCrmCampaignDto {
  @IsDateString()
  scheduled_at!: string;

  /** Must equal the current estimate (USD, 4 decimals). */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  confirm_estimated_cost!: number;

  /** Required to send a loyalty card campaign. */
  @IsOptional()
  @ValidateNested()
  @Type(() => CrmCampaignConfirmedPrizesDto)
  confirm_prizes?: CrmCampaignConfirmedPrizesDto;
}

/** Segments of one launch of a prepared campaign (QUI-1133). */
export class CrmCampaignLaunchAudienceDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_CAMPAIGN_SEGMENTS)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  segment_ids!: number[];

  /** Without a date it goes out when confirmed. */
  @IsOptional()
  @IsDateString()
  scheduled_at?: string;
}

/** Launches a prepared campaign now or at `scheduled_at`, confirming its cost. */
export class LaunchCrmCampaignDto extends CrmCampaignLaunchAudienceDto {
  /** Must equal the current estimate (USD, 4 decimals). */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  confirm_estimated_cost!: number;

  /** Required to send a loyalty card campaign. */
  @IsOptional()
  @ValidateNested()
  @Type(() => CrmCampaignConfirmedPrizesDto)
  confirm_prizes?: CrmCampaignConfirmedPrizesDto;
}

export class SendCrmCampaignDto {
  /** Must equal the current estimate (USD, 4 decimals). */
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  confirm_estimated_cost!: number;

  /** Required to send a loyalty card campaign. */
  @IsOptional()
  @ValidateNested()
  @Type(() => CrmCampaignConfirmedPrizesDto)
  confirm_prizes?: CrmCampaignConfirmedPrizesDto;
}

export const CAMPAIGN_RECIPIENT_STATUSES = [
  'queued',
  'sent',
  'delivered',
  'read',
  'bounced',
  'failed',
] as const;

export type CampaignRecipientStatus = (typeof CAMPAIGN_RECIPIENT_STATUSES)[number];

export class CrmCampaignRecipientsQueryDto {
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsIn(CAMPAIGN_RECIPIENT_STATUSES)
  status?: CampaignRecipientStatus;

  /** One figure of the summary: the list has as many rows as it says (QUI-1482). */
  @IsOptional()
  @IsIn(CAMPAIGN_RESULTS)
  result?: CampaignResult;

  /** Name of the customer. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;
}

/**
 * `prepared`: only prepared campaigns; `sends`: everything else; `saved`:
 * prepared campaigns and drafts, what can still be edited (QUI-1482).
 */
export const CAMPAIGN_LIST_KINDS = ['all', 'prepared', 'sends', 'saved'] as const;

export class CrmCampaignsQueryDto {
  @IsOptional()
  @IsIn(CAMPAIGN_LIST_KINDS)
  kind?: (typeof CAMPAIGN_LIST_KINDS)[number];

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** Test email of a library template to the current user (QUI-1131). */
export class CrmCampaignTestEmailDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  email_template_id!: number;
}

export const CAMPAIGN_HISTORY_STATUSES = [
  'scheduled',
  'sending',
  'sent',
  'failed',
  'cancelled',
] as const;
export type CampaignHistoryStatus = (typeof CAMPAIGN_HISTORY_STATUSES)[number];
const CALENDAR_DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** Page of a list; at most 100 rows. */
export class CrmCampaignPageQueryDto {
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** History of sends (QUI-1482): search and filters. */
export class CrmCampaignHistoryQueryDto extends CrmCampaignPageQueryDto {
  /** Name of the campaign or of a customer who is in the send. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsIn(CAMPAIGN_CHANNELS)
  channel?: CampaignChannel;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  segment_id?: number;

  @IsOptional()
  @IsIn(CAMPAIGN_HISTORY_STATUSES)
  status?: CampaignHistoryStatus;

  /** Days of the store's time zone, `YYYY-MM-DD`. */
  @IsOptional()
  @Matches(CALENDAR_DAY, { message: 'date_from debe ser una fecha YYYY-MM-DD' })
  date_from?: string;

  @IsOptional()
  @Matches(CALENDAR_DAY, { message: 'date_to debe ser una fecha YYYY-MM-DD' })
  date_to?: string;
}

/** When a send would go out: now, or on the date the person is choosing (QUI-1495). */
export class CrmCampaignSendWindowQueryDto {
  @IsOptional()
  @IsDateString({ strict: true })
  at?: string;

  /** The card follows the hours of the store, not the ones of advertising (QUI-1492). */
  @IsOptional()
  @IsIn(CAMPAIGN_CHANNELS)
  channel?: CampaignChannel;
}

/** Groups of a send that can be followed up (QUI-1482). */
export const CAMPAIGN_FOLLOW_UP_GROUPS = [
  'unread',
  'read_no_reply',
  'no_reply',
  'replied',
] as const satisfies readonly CampaignResult[];
export const CAMPAIGN_FOLLOW_UP_ACTIONS = ['segment', 'task', 'opportunity'] as const;

/** Creates a segment, or one task or opportunity per customer, with a group of a send. */
export class CrmCampaignFollowUpDto {
  @IsIn(CAMPAIGN_FOLLOW_UP_GROUPS)
  group!: (typeof CAMPAIGN_FOLLOW_UP_GROUPS)[number];

  @IsIn(CAMPAIGN_FOLLOW_UP_ACTIONS)
  action!: (typeof CAMPAIGN_FOLLOW_UP_ACTIONS)[number];

  /** Name of the segment, or title of each task or opportunity. */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  /** Customers the person saw: answers keep arriving while they decide. */
  @IsInt()
  @Min(1)
  confirm_customers!: number;

  /** Task or opportunity: who takes it. Without it, whoever creates it. */
  @IsOptional()
  @IsInt()
  @Min(1)
  assigned_user_id?: number;

  /** Task only. */
  @IsOptional()
  @IsDateString({ strict: true })
  due_at?: string;
}
