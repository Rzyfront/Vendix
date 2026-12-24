import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { OmitType, PartialType } from '@nestjs/mapped-types';
import {
  OFFICIAL_FISCAL_KINDS,
  type OfficialFiscalKind,
} from '@common/services/official-fiscal-resolver';

export class CreateOfficialFiscalVersionDto {
  @IsIn(OFFICIAL_FISCAL_KINDS)
  kind: OfficialFiscalKind;

  /** Igual en todas las versiones del mismo dato. */
  @IsString()
  @Matches(/^[A-Z0-9_]{2,30}$/, {
    message:
      'El código lleva de 2 a 30 letras mayúsculas, números o guion bajo, sin espacios ni tildes.',
  })
  code: string;

  @IsString()
  @MinLength(3)
  @MaxLength(150)
  name: string;

  /** Su forma depende de `kind`; la valida `parseOfficialFiscalData`. */
  @IsObject()
  data: Record<string, unknown>;

  /** Primer día en que rige, hora de Colombia. */
  @Matches(/^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, {
    message: 'La fecha de inicio debe tener el formato AAAA-MM-DD.',
  })
  effective_from: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  source_ref?: string;

  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(500)
  source_url?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  /** Falta confirmarlo con el contador. */
  @IsOptional()
  @IsBoolean()
  needs_review?: boolean;
}

export class UpdateOfficialFiscalVersionDto extends PartialType(
  OmitType(CreateOfficialFiscalVersionDto, ['kind', 'code'] as const),
) {}

export class ActivateOfficialFiscalVersionDto {
  /** «Ya lo validé con el contador». */
  @IsBoolean()
  reviewed: boolean;
}

export class WithdrawOfficialFiscalVersionDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Escribe por qué la retiras.' })
  @MaxLength(300)
  reason: string;
}

export class ActivateConfirmedDto extends ActivateOfficialFiscalVersionDto {
  @IsIn(OFFICIAL_FISCAL_KINDS)
  kind: OfficialFiscalKind;
}
