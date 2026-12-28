import { PartialType, OmitType } from '@nestjs/mapped-types';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Body of `POST superadmin/ai-engine/api-keys`. */
export class CreateAIApiKeyDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Escribe un nombre para la clave.' })
  @MaxLength(100)
  name: string;

  /** Code of `aiKeyProviders()`. It cannot change afterwards. */
  @IsString()
  @IsNotEmpty({ message: 'Escoge el proveedor de la clave.' })
  @MaxLength(100)
  provider: string;

  /**
   * The key itself. Named `api_key` because that name is redacted by the audit
   * log. Visible ASCII only: anything else cannot travel in a header.
   */
  @Transform(trim)
  @IsOptional()
  @IsString()
  @MinLength(16, { message: 'La clave está incompleta: es muy corta.' })
  @MaxLength(500, { message: 'La clave es demasiado larga.' })
  @Matches(/^[\x21-\x7e]+$/, {
    message: 'La clave tiene espacios o caracteres que no son válidos.',
  })
  @Matches(/^(?![*•])/, {
    message: 'Pega la clave completa, no la versión oculta.',
  })
  api_key?: string | null;

  /** Date-only, `YYYY-MM-DD`. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de vencimiento no es válida.',
  })
  @IsDateString({}, { message: 'La fecha de vencimiento no es válida.' })
  expires_at?: string | null;
}

/** Body of `PATCH superadmin/ai-engine/api-keys/:id`. `api_key: null` empties it. */
export class UpdateAIApiKeyDto extends PartialType(
  OmitType(CreateAIApiKeyDto, ['provider'] as const),
) {
  /** `true` makes it the key new models of its provider start with. */
  @IsOptional()
  @IsIn([true], {
    message: 'Para cambiar la clave por defecto, marca otra como por defecto.',
  })
  is_default?: boolean;
}

/** Body of `POST superadmin/ai-engine/api-keys/:id/assign`. */
export class AssignAIApiKeyDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Escoge al menos un modelo.' })
  @ArrayMaxSize(100, { message: 'Escoge máximo 100 modelos a la vez.' })
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  config_ids: number[];
}
