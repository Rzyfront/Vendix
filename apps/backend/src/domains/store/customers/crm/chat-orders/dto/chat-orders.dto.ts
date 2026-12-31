import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { CreatePosPaymentDto } from '../../../../payments/dto/create-pos-payment.dto';

export const MAX_SELECTED_MESSAGES = 50;

/** QUI-1312 · Messages the person selected. Nothing else of the chat is read. */
class SelectedMessagesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_SELECTED_MESSAGES)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  message_ids!: number[];
}

export class DraftChatOrderDto extends SelectedMessagesDto {
  /**
   * QUI-1529 · Internal notes of the same conversation, only to understand the
   * messages. Not in the other requests: the order does not come from them.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SELECTED_MESSAGES)
  @ArrayUnique()
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  note_ids?: number[];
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

export class CreateChatOrderDto extends SelectedMessagesDto {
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

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * QUI-1516 · The reservation as the person left it. The agenda applies its own
 * rules (hours, free places, professional): nothing here skips them.
 */
export class CreateChatBookingDto extends SelectedMessagesDto {
  /** Same id on a retry returns the reservation already created. */
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{8,50}$/, {
    message: 'client_request_id must be 8-50 letters, digits, - or _',
  })
  client_request_id!: string;

  /** The person already saw the similar reservations and wants another one. */
  @IsOptional()
  @IsBoolean()
  confirm_duplicate?: boolean;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  customer_id!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  product_id!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  product_variant_id?: number;

  @IsDateString({ strict: true }, { message: 'La fecha debe ser real (AAAA-MM-DD)' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha debe ser real (AAAA-MM-DD)' })
  date!: string;

  /** Omitted for a service booked by day. */
  @IsOptional()
  @Matches(HHMM, { message: 'start_time debe tener formato HH:mm' })
  start_time?: string;

  /** Omitted: the start plus the duration of the service. */
  @IsOptional()
  @Matches(HHMM, { message: 'end_time debe tener formato HH:mm' })
  end_time?: string;

  /** Written in the notes: only group packages have people of their own. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(999)
  people?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  table_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  provider_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  station_id?: number;

  @IsOptional()
  @IsIn(['home', 'shop'])
  service_location_type?: 'home' | 'shop';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  departure_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(999)
  pax_adults?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(999)
  pax_children?: number;

  /** What the person wrote plus what the window adds: phone, address, payment and order note. */
  @IsOptional()
  @IsString()
  @MaxLength(3000)
  notes?: string;
}
