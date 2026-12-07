import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

/** QUI-1113 — canales por los que se gestiona un cobro. */
export const COLLECTION_CHANNELS = [
  'phone_call',
  'whatsapp',
  'sms',
  'email',
  'visit',
  'other',
] as const;
export type CollectionChannel = (typeof COLLECTION_CHANNELS)[number];

/** `outbound`: la tienda contactó al cliente. `inbound`: el cliente se comunicó. */
export const COLLECTION_DIRECTIONS = ['outbound', 'inbound'] as const;
export type CollectionDirection = (typeof COLLECTION_DIRECTIONS)[number];

export const COLLECTION_RESULTS = [
  'contacted',
  'promise_to_pay',
  'no_answer',
  'message_sent',
  'wrong_contact',
  'refused',
  'other',
] as const;
export type CollectionResult = (typeof COLLECTION_RESULTS)[number];

export class CreateCollectionActivityDto {
  @IsIn(COLLECTION_CHANNELS as unknown as string[], {
    message: 'Elige un canal válido: llamada, WhatsApp, SMS, correo, visita u otro.',
  })
  channel: CollectionChannel;

  @IsOptional()
  @IsIn(COLLECTION_DIRECTIONS as unknown as string[], {
    message: 'El sentido debe ser «la tienda contactó» o «el cliente se comunicó».',
  })
  direction?: CollectionDirection;

  @IsIn(COLLECTION_RESULTS as unknown as string[], {
    message: 'Elige un resultado válido para la gestión.',
  })
  result: CollectionResult;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'La nota admite máximo 2000 caracteres.' })
  notes?: string;

  /** Cuándo ocurrió el contacto. Por defecto, ahora. */
  @IsOptional()
  @IsDateString({}, { message: 'La fecha del contacto no es válida.' })
  contacted_at?: string;

  @IsOptional()
  @IsDateString({}, { message: 'La fecha del compromiso de pago no es válida.' })
  promise_date?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El valor prometido debe ser un número.' })
  @Min(0.01, { message: 'El valor prometido debe ser mayor que cero.' })
  promise_amount?: number;
}
