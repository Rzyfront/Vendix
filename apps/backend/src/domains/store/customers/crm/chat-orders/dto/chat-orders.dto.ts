import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';
import { CreatePosPaymentDto } from '../../../../payments/dto/create-pos-payment.dto';

export const MAX_SELECTED_MESSAGES = 50;

/** QUI-1312 · Messages the person selected. Nothing else of the chat is read. */
export class DraftChatOrderDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_SELECTED_MESSAGES)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  message_ids!: number[];
}

/** How the customer said they will pay. It never registers a payment. */
export class AgreedPaymentDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_payment_method_id!: number;

  /** Omitted = the whole total. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount?: number;
}

export class CreateChatOrderDto extends DraftChatOrderDto {
  /** Same id on a retry returns the order already created. */
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,64}$/, {
    message: 'client_request_id must be 8-64 letters, digits, - or _',
  })
  client_request_id!: string;

  /** The person saw that these messages already have an order. */
  @IsOptional()
  @IsBoolean()
  confirm_duplicate?: boolean;

  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => AgreedPaymentDto)
  agreed_payments!: AgreedPaymentDto[];

  /** The same body as «Crear orden» of the POS. */
  @ValidateNested()
  @Type(() => CreatePosPaymentDto)
  sale!: CreatePosPaymentDto;
}
