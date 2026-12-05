import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { WEBHOOK_URL_MAX_LENGTH } from '../../store/workflows/webhooks/webhook-url-policy';
import {
  API_V1_WEBHOOK_DELIVERIES_MAX,
  API_V1_WEBHOOK_EVENTS,
} from './api-v1-webhook.constants';

const EVENTS_MESSAGE = `Eventos permitidos: ${API_V1_WEBHOOK_EVENTS.join(', ')}.`;

export class V1CreateWebhookDto {
  @IsString()
  @MaxLength(WEBHOOK_URL_MAX_LENGTH)
  url!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(API_V1_WEBHOOK_EVENTS.length)
  @ArrayUnique()
  @IsIn(API_V1_WEBHOOK_EVENTS as unknown as string[], { each: true, message: EVENTS_MESSAGE })
  events!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;
}

export class V1UpdateWebhookDto {
  @IsOptional()
  @IsString()
  @MaxLength(WEBHOOK_URL_MAX_LENGTH)
  url?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(API_V1_WEBHOOK_EVENTS.length)
  @ArrayUnique()
  @IsIn(API_V1_WEBHOOK_EVENTS as unknown as string[], { each: true, message: EVENTS_MESSAGE })
  events?: string[];

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;
}

export class V1WebhookDeliveriesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(API_V1_WEBHOOK_DELIVERIES_MAX)
  limit?: number;
}
