import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { NOTIFICATION_FLOW_MODULES } from '../notification-flow-catalog';
import type {
  NotificationFlowAudience,
  NotificationFlowModule,
} from '../notification-flow.types';

export const NOTIFICATION_FLOW_AUDIENCES: readonly NotificationFlowAudience[] = ['admin', 'customer'];
const MODULE_KEYS = NOTIFICATION_FLOW_MODULES.map((module) => module.key);

/** `default` (store sound), `none` (silent) or the id of a catalog sound. */
export const NOTIFICATION_FLOW_SOUND_PATTERN =
  /^(default|none|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * Optional, but never `null`: on these fields `null` means nothing (unlike
 * the templates or the recipients), so it is rejected instead of reaching the
 * service or the store settings.
 */
const OptionalNotNull = () => ValidateIf((_object: object, value: unknown) => value !== undefined);

/** Most roles and people a store can pick for one flow. */
export const NOTIFICATION_FLOW_MAX_RECIPIENT_ROLES = 50;
export const NOTIFICATION_FLOW_MAX_RECIPIENT_USERS = 200;

export class QueryNotificationFlowsDto {
  @IsIn([...NOTIFICATION_FLOW_AUDIENCES])
  audience!: NotificationFlowAudience;
}

/** Who receives a flow that today goes to the whole staff. Both empty = today's recipients. */
export class NotificationFlowRecipientsDto {
  @IsArray()
  @ArrayMaxSize(NOTIFICATION_FLOW_MAX_RECIPIENT_ROLES)
  @IsInt({ each: true })
  @Min(1, { each: true })
  role_ids!: number[];

  @IsArray()
  @ArrayMaxSize(NOTIFICATION_FLOW_MAX_RECIPIENT_USERS)
  @IsInt({ each: true })
  @Min(1, { each: true })
  user_ids!: number[];
}

/**
 * Change of one flow (S7.1). Every field is optional and only what comes is
 * changed. Rules that depend on the flow (lock, channels, params range,
 * templates and WhatsApp requirements, recipients of the store) are checked by
 * `NotificationFlowsService`.
 */
export class UpdateNotificationFlowDto {
  @OptionalNotNull()
  @IsBoolean()
  enabled?: boolean;

  @OptionalNotNull()
  @IsBoolean()
  in_app?: boolean;

  @OptionalNotNull()
  @Matches(NOTIFICATION_FLOW_SOUND_PATTERN)
  sound?: string;

  @OptionalNotNull()
  @IsBoolean()
  email_enabled?: boolean;

  /** Library template of the store; `null` = the default email. */
  @IsOptional()
  @IsInt()
  @Min(1)
  email_template_id?: number | null;

  @OptionalNotNull()
  @IsBoolean()
  whatsapp_enabled?: boolean;

  /** WhatsApp template of the store; `null` removes it (and WhatsApp goes off). */
  @IsOptional()
  @IsInt()
  @Min(1)
  whatsapp_template_id?: number | null;

  /** `null` = back to today's recipients (everyone who receives it today). */
  @IsOptional()
  @ValidateNested()
  @Type(() => NotificationFlowRecipientsDto)
  recipients?: NotificationFlowRecipientsDto | null;

  /** `{ <param key>: <number> }`, checked against the type and range of the flow catalog. */
  @OptionalNotNull()
  @IsObject()
  params?: Record<string, number>;
}

/** What a group action may change (S1.12). */
export class BulkNotificationFlowPatchDto {
  @OptionalNotNull()
  @IsBoolean()
  enabled?: boolean;

  @OptionalNotNull()
  @IsBoolean()
  in_app?: boolean;

  @OptionalNotNull()
  @Matches(NOTIFICATION_FLOW_SOUND_PATTERN)
  sound?: string;

  @OptionalNotNull()
  @IsBoolean()
  email_enabled?: boolean;

  /**
   * Only switches WhatsApp off: turning it on needs a ready template in each
   * flow, so it is done one flow at a time (S1.8).
   */
  @OptionalNotNull()
  @IsIn([false])
  whatsapp_enabled?: false;
}

export class BulkUpdateNotificationFlowsDto {
  @IsIn([...NOTIFICATION_FLOW_AUDIENCES])
  audience!: NotificationFlowAudience;

  @IsIn(MODULE_KEYS)
  module!: NotificationFlowModule;

  @ValidateNested()
  @Type(() => BulkNotificationFlowPatchDto)
  patch!: BulkNotificationFlowPatchDto;

  /**
   * The flows of the group the action changes, required: the server only
   * touches these (of this audience and module). Which modules are active is
   * decided by the screen (`panel_ui` and industry), which never sends the
   * flows of a module not active in the store nor the ones the search or the
   * filters hide; the server does not check module activity.
   */
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  flow_keys!: string[];
}

export const NOTIFICATION_FLOW_TEST_CHANNELS = ['email', 'whatsapp'] as const;
export type NotificationFlowTestChannel = (typeof NOTIFICATION_FLOW_TEST_CHANNELS)[number];

/**
 * "Enviar prueba" (S6.6). `template_id` tests a choice not saved yet:
 * a template of the store, or `null` for the default email of a staff notice.
 * Absent = what the flow has saved.
 */
export class TestNotificationFlowDto {
  @IsIn([...NOTIFICATION_FLOW_TEST_CHANNELS])
  channel!: NotificationFlowTestChannel;

  @IsOptional()
  @IsInt()
  @Min(1)
  template_id?: number | null;
}

/**
 * Data of the notice that goes in each variable of its WhatsApp template
 *`variables` maps the variable (`header`, `body.0`, `button.1`,
 * `card.0.body.0`) to a token of the flow, or `''` for Meta's example as
 * fixed text. The service checks every key against the variables of the
 * template and every token against the data of the flow.
 */
/** Most variables a WhatsApp template can carry, with room to spare. */
export const WHATSAPP_VARIABLES_MAX_KEYS = 100;
const WHATSAPP_VARIABLE_MAX_LENGTH = 100;

/**
 * Bounds the `variables` map before the service walks it: at most
 * {@link WHATSAPP_VARIABLES_MAX_KEYS} keys, short string keys and values.
 */
@ValidatorConstraint({ name: 'whatsappVariablesShape', async: false })
class WhatsappVariablesShape implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const entries = Object.entries(value as Record<string, unknown>);
    return (
      entries.length <= WHATSAPP_VARIABLES_MAX_KEYS &&
      entries.every(
        ([key, token]) =>
          key.length <= WHATSAPP_VARIABLE_MAX_LENGTH &&
          typeof token === 'string' &&
          token.length <= WHATSAPP_VARIABLE_MAX_LENGTH,
      )
    );
  }

  defaultMessage(): string {
    return `variables must map at most ${WHATSAPP_VARIABLES_MAX_KEYS} keys to strings of up to ${WHATSAPP_VARIABLE_MAX_LENGTH} characters`;
  }
}

export class AssignNotificationFlowWhatsappVariablesDto {
  @IsInt()
  @Min(1)
  template_id!: number;

  @IsObject()
  @Validate(WhatsappVariablesShape)
  variables!: Record<string, string>;
}
