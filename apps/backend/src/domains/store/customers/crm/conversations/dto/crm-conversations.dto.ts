import {
  ArrayMaxSize,
  IsArray,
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
  CRM_EMAIL_ORIGINS,
  CRM_EMAIL_STATUS_FILTERS,
  CrmEmailOrigin,
  CrmEmailStatusFilter,
} from '../crm-email-filters';
import { IsSafeS3Key } from '@common/decorators/is-safe-s3-key.decorator';
import { CRM_ATTACHMENT_TYPES, CrmAttachmentType } from '../crm-message-attachments';
import { CALENDAR_DAY } from './crm-emails.dto';

export const CRM_CONVERSATION_STATUSES = [
  'open',
  'pending',
  'snoozed',
  'closed',
] as const;
export type CrmConversationStatus = (typeof CRM_CONVERSATION_STATUSES)[number];

export const CRM_CONVERSATION_CHANNELS = ['whatsapp', 'sms', 'email'] as const;

const toInt = ({ value }: { value: unknown }) =>
  value === undefined || value === null || value === ''
    ? undefined
    : Number(value);

/** QUI-1215 · Filter «Atendidos por IA» of the inbox list. */
export const CRM_CONVERSATION_AI_FILTERS = ['attended', 'active', 'paused', 'handed_off'] as const;

export class CrmConversationsQueryDto {
  @IsOptional()
  @IsIn(CRM_CONVERSATION_STATUSES)
  status?: CrmConversationStatus;

  @IsOptional()
  @IsIn(CRM_CONVERSATION_CHANNELS)
  channel?: (typeof CRM_CONVERSATION_CHANNELS)[number];

  /** `me`, `unassigned` or a user id. */
  @IsOptional()
  @Matches(/^(me|unassigned|\d+)$/, {
    message: 'assigned must be me, unassigned or a user id',
  })
  assigned?: string;

  /**
   * Contact address, customer name, or the subject or recipient of an email
   * of the conversation.
   */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  /**
   * QUI-1215 · Chats of the AI of the flows: `attended` (a flow answered),
   * or the AI state `active`, `paused` or `handed_off`.
   */
  @IsOptional()
  @IsIn(CRM_CONVERSATION_AI_FILTERS)
  ai?: (typeof CRM_CONVERSATION_AI_FILTERS)[number];

  /** QUI-1537 · «No leídas»: only the chats with unread messages. */
  @IsOptional()
  @IsIn(['true'])
  unread?: 'true';

  /*
   * QUI-1198 · Email filters (plan S1.6). Each one keeps the conversations
   * with at least one outbound email that matches all of them together.
   */
  @IsOptional()
  @IsIn(CRM_EMAIL_ORIGINS)
  origin?: CrmEmailOrigin;

  @IsOptional()
  @IsIn(CRM_EMAIL_STATUS_FILTERS)
  message_status?: CrmEmailStatusFilter;

  /** Day of the store's timezone, `YYYY-MM-DD`. */
  @IsOptional()
  @Matches(CALENDAR_DAY, { message: 'date_from must be a date in YYYY-MM-DD or YYYY-MM-DDTHH:mm format' })
  date_from?: string;

  @IsOptional()
  @Matches(CALENDAR_DAY, { message: 'date_to must be a date in YYYY-MM-DD or YYYY-MM-DDTHH:mm format' })
  date_to?: string;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class CrmMessagesQueryDto {
  /** Cursor: returns messages older than this id. */
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  before_id?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** QUI-1337 · Value of a variable outside the body (header, button, carousel card). */
export class CrmTemplateParameterDto {
  @Matches(/^(header|button\.\d{1,2}|card\.\d{1,2}\.(body|button)\.\d{1,2})$/, {
    message: 'key must name a variable of the template',
  })
  key!: string;

  @IsString()
  @MaxLength(1024)
  value!: string;
}

export class CrmTemplateDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  language!: string;

  /** Positional body variables (`{{1}}`, `{{2}}`…), in order. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(1024, { each: true })
  variables?: string[];

  /** Variables outside the body, as `GET :id/templates` names them. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(130)
  @ValidateNested({ each: true })
  @Type(() => CrmTemplateParameterDto)
  parameters?: CrmTemplateParameterDto[];
}

/** QUI-1524 · Kind of the file uploaded with `POST :id/attachments`. */
export class UploadCrmAttachmentDto {
  @IsIn(CRM_ATTACHMENT_TYPES)
  type!: CrmAttachmentType;
}

/** QUI-1524 · File already uploaded with `POST :id/attachments`. */
export class CrmMessageAttachmentDto {
  @IsIn(CRM_ATTACHMENT_TYPES)
  type!: CrmAttachmentType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1024)
  @IsSafeS3Key()
  key!: string;

  /** Name the customer sees on a document. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  filename?: string;

  /** Informative: the type that counts is the one of the stored file. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  mime?: string;
}

export class SendCrmMessageDto {
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  body?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CrmTemplateDto)
  template?: CrmTemplateDto;

  /**
   * QUI-1524 · One photo, video, audio, document or sticker; `body`
   * becomes its caption (an audio or a sticker takes none).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1)
  @ValidateNested({ each: true })
  @Type(() => CrmMessageAttachmentDto)
  attachments?: CrmMessageAttachmentDto[];

  /**
   * Client-generated id of this send. Repeating it (double click, network
   * retry) returns the first message instead of sending twice.
   */
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,64}$/, {
    message: 'client_request_id must be 8-64 letters, digits, - or _',
  })
  client_request_id!: string;
}

export class CreateCrmNoteDto {
  /** Trimmed before validating: a note of only spaces is rejected (QUI-1254). */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  body!: string;

  /**
   * QUI-1254 · Client-generated id of this note. Repeating it (network retry)
   * returns the first note instead of saving it twice, in the chat and in the
   * customer profile. Optional so older clients keep working.
   */
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,64}$/, {
    message: 'client_request_id must be 8-64 letters, digits, - or _',
  })
  client_request_id?: string;
}

export class AssignCrmConversationDto {
  /** Staff user id, or null to unassign. Required either way. */
  @ValidateIf((dto: AssignCrmConversationDto) => dto.assigned_user_id !== null)
  @IsInt()
  @Min(1)
  assigned_user_id!: number | null;
}
