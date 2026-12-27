import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { PartialType } from '@nestjs/mapped-types';

const CIVIL_DATE = /^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
/** El formulario con archivo manda los campos vacíos como ''. */
const emptyToNull = ({ value }: { value: unknown }) =>
  value === '' ? null : value;

/** Datos del documento; el archivo viaja en el campo `file`. */
export class CreateReferenceDocumentDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  title: string;

  /** Entidad y norma, p. ej. «DIAN — Decreto 572 de 2025». */
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  source: string;

  @Type(() => Number)
  @IsInt()
  @Min(1990)
  @Max(2100)
  year: number;

  @Transform(emptyToNull)
  @IsOptional()
  @ValidateIf((dto) => dto.valid_from !== null)
  @Matches(CIVIL_DATE, { message: 'La vigencia desde no es una fecha válida.' })
  valid_from?: string | null;

  @Transform(emptyToNull)
  @IsOptional()
  @ValidateIf((dto) => dto.valid_until !== null)
  @Matches(CIVIL_DATE, { message: 'La vigencia hasta no es una fecha válida.' })
  valid_until?: string | null;
}

export class UpdateReferenceDocumentDto extends PartialType(
  CreateReferenceDocumentDto,
) {
  @IsOptional()
  @IsBoolean()
  is_published?: boolean;
}
