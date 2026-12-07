import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** Borrador que el diseñador tiene en pantalla. */
export class EmailDraftDto {
  @IsString()
  @MaxLength(300)
  subject!: string;

  @IsString()
  @MaxLength(250_000)
  mjml!: string;
}

/** Handshake del chat «Diseñar con Vex» del diseñador de correos. */
export class EmailDesignStreamIntentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  content!: string;

  @ValidateNested()
  @Type(() => EmailDraftDto)
  draft!: EmailDraftDto;

  @IsOptional()
  @IsInt()
  @Min(1)
  conversationId?: number;
}

/** Deshacer / reiniciar: `draft` es lo que el diseñador muestra ahora. */
export class EmailDesignSessionDto {
  @IsInt()
  @Min(1)
  conversationId!: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => EmailDraftDto)
  draft?: EmailDraftDto;
}
