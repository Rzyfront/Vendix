import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

const FLOW_KEY = /^[a-z0-9_]{1,100}$/;

export class QueryNoticeRecipientsDto {
  @IsString()
  @Matches(FLOW_KEY)
  flow_key!: string;
}

export class CreateNoticeRecipientDto extends QueryNoticeRecipientsDto {
  /**
   * Persona de la tienda: por correo, o con `channel: 'whatsapp'` por el
   * WhatsApp de Vendix. Sin ella, `address` es un correo o un número.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  user_id?: number;

  @ValidateIf((dto: CreateNoticeRecipientDto) => dto.user_id === undefined || dto.user_id === null || dto.channel !== undefined)
  @IsIn(['email', 'whatsapp'])
  channel?: 'email' | 'whatsapp';

  @ValidateIf((dto: CreateNoticeRecipientDto) => dto.user_id === undefined || dto.user_id === null)
  @IsString()
  @IsNotEmpty()
  @MaxLength(191)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  /** Los valida el dueño del aviso. */
  @IsOptional()
  @IsObject()
  filters?: Record<string, unknown>;
}

export class UpdateNoticeRecipientDto {
  @IsObject()
  filters!: Record<string, unknown>;
}

export class ResendNoticeDto {
  /** Solo a este destinatario; sin él, a todos los que les corresponde. */
  @IsOptional()
  @IsInt()
  @Min(1)
  recipient_id?: number;
}
