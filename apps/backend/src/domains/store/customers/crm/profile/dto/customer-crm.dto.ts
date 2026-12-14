import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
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
import {
  CRM_NOTE_KINDS,
  CRM_TIMELINE_TYPES,
  CrmNoteKind,
  CrmTimelineType,
} from '../../../history/customer-history.service';
import { CRM_TAG_GROUPS } from '../../tags/crm-tags.constants';

/** `store_users.crm_source` values (PLAN-CRM §2.2). */
export const CRM_CUSTOMER_SOURCES = [
  'pos',
  'ecommerce',
  'whatsapp',
  'landing',
  'import',
  'manual',
  'referral',
  // QUI-1216: arrived through a Meta «Click to WhatsApp» ad.
  'meta_ad',
] as const;
export type CrmCustomerSource = (typeof CRM_CUSTOMER_SOURCES)[number];

export const CRM_CONSENT_VALUES = ['unknown', 'opted_in', 'opted_out'] as const;
export type CrmConsentValue = (typeof CRM_CONSENT_VALUES)[number];

const toInt = ({ value }: { value: unknown }) =>
  value === undefined || value === null || value === ''
    ? undefined
    : Number(value);

export class CrmConsentsDto {
  @IsOptional()
  @IsIn(CRM_CONSENT_VALUES)
  whatsapp?: CrmConsentValue;

  @IsOptional()
  @IsIn(CRM_CONSENT_VALUES)
  sms?: CrmConsentValue;

  @IsOptional()
  @IsIn(CRM_CONSENT_VALUES)
  email?: CrmConsentValue;

  /** QUI-1217: «Publicidad inteligente a tu medida». */
  @IsOptional()
  @IsIn(CRM_CONSENT_VALUES)
  ai_ads?: CrmConsentValue;
}

/** `null` clears the field; an absent key leaves it unchanged. */
export class UpdateCustomerCrmProfileDto {
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  owner_user_id?: number | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsIn(CRM_CUSTOMER_SOURCES)
  source?: CrmCustomerSource | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  stage_id?: number | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => CrmConsentsDto)
  consents?: CrmConsentsDto;
}

export class CustomerCrmTimelineQueryDto {
  /** Comma-separated subset of the timeline sources. */
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((type) => type.trim())
          .filter(Boolean)
      : value,
  )
  @IsArray()
  @IsIn(CRM_TIMELINE_TYPES, { each: true })
  types?: CrmTimelineType[];

  /** ISO instant; returns items strictly older (from `meta.next_before`). */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/, {
    message: 'before must be an ISO 8601 instant',
  })
  before?: string;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class SetCustomerTagsDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  @Min(1, { each: true })
  tag_ids!: number[];
}

export class CreateCrmCustomerNoteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  body!: string;

  @IsOptional()
  @IsBoolean()
  is_pinned?: boolean;

  /** QUI-1219 · `note` (default) or a logged activity: call, meeting, visit, other. */
  @IsOptional()
  @IsIn(CRM_NOTE_KINDS)
  kind?: CrmNoteKind;
}

export class UpdateCrmCustomerNoteDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  body?: string;

  @IsOptional()
  @IsBoolean()
  is_pinned?: boolean;
}

export class CrmNotesQueryDto {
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

export class CreateCrmTagDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name!: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(20)
  color?: string | null;

  /** Grupo del catálogo; `null` lo deja sin grupo. Lista cerrada (ver constante). */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(30)
  @IsIn(CRM_TAG_GROUPS)
  group_name?: string | null;

  /** «Cuándo se pone»: la regla humana para usar la etiqueta. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(200)
  description?: string | null;
}

export class UpdateCrmTagDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(20)
  color?: string | null;

  /** Grupo del catálogo; `null` lo saca del grupo. Lista cerrada (ver constante). */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(30)
  @IsIn(CRM_TAG_GROUPS)
  group_name?: string | null;

  /** «Cuándo se pone»; `null` o vacío borra la nota. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(200)
  description?: string | null;
}

/** QUI-1219 · Channel of the conversation opened from the customer profile. */
export class OpenCustomerConversationDto {
  @IsIn(['whatsapp'])
  channel!: 'whatsapp';
}

/** QUI-1219 · Library email template sent from the customer profile. */
export class SendCustomerTemplateEmailDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  email_template_id!: number;
}
