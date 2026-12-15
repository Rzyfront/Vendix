import {
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

const CLIENT_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const CLIENT_REQUEST_ID_MESSAGE =
  'client_request_id must be 8-64 letters, digits, - or _';

/**
 * QUI-1218 · Payment link from the chat: a free amount, or the pending
 * balance of an order of the conversation's customer.
 */
export class CreateCrmChatPaymentLinkDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  order_id?: number;

  /** What the customer pays for; shown on the payment page and in the message. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  description?: string;

  @IsString()
  @Matches(CLIENT_REQUEST_ID, { message: CLIENT_REQUEST_ID_MESSAGE })
  client_request_id!: string;
}

/** QUI-1218 · Sends an existing quotation of the customer to the chat. */
export class ShareCrmChatQuotationDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  quotation_id!: number;

  @IsString()
  @Matches(CLIENT_REQUEST_ID, { message: CLIENT_REQUEST_ID_MESSAGE })
  client_request_id!: string;
}
