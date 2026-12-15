import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';

/** Letters, digits, `-` and `_`; an optional leading `/` is dropped. */
const SHORTCUT_PATTERN = /^\/?[A-Za-z0-9_-]{1,40}$/;
const SHORTCUT_MESSAGE =
  'El atajo solo admite letras, números, guion y guion bajo (máximo 40).';

export class CreateCrmQuickReplyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  title!: string;

  @IsString()
  @Matches(SHORTCUT_PATTERN, { message: SHORTCUT_MESSAGE })
  shortcut!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  body!: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(60)
  category?: string | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class UpdateCrmQuickReplyDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  title?: string;

  @IsOptional()
  @IsString()
  @Matches(SHORTCUT_PATTERN, { message: SHORTCUT_MESSAGE })
  shortcut?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  body?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(60)
  category?: string | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class RenderCrmQuickReplyDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  conversation_id!: number;
}
