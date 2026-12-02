import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** QUI-1091 — el dueño confirma el logo de la tienda en línea que propuso Vex. */
export class ConfirmStoreLogoDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  proposal_id!: string;
}

/**
 * Apps F4 — DTO del handshake de chat de diseño en el constructor de apps.
 * El prompt y el borrador actual viajan en POST (nunca en la URL del SSE).
 */
export class DesignChatStreamIntentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  content!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  conversation_id?: number;

  @IsOptional()
  @IsObject()
  draft?: Record<string, unknown>;

  /** Fotos recién subidas a la galería de la tienda en este mensaje (máx 6). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @IsInt({ each: true })
  @Min(1, { each: true })
  media_ids?: number[];
}
