import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { MaxSerializedLength } from '@common/decorators/max-serialized-length.decorator';
import { PrintFormatTypeEnum } from '../enums/print-format.enum';

// QUI-1199 (E-P12): mismos topes que las columnas (`print_templates.name`
// VarChar(120), `description` VarChar(255)); sin ellos Prisma fallaba con
// P2000 y la API respondía 500 en vez de un 400 legible.
export const PRINT_TEMPLATE_NAME_MAX = 120;
export const PRINT_TEMPLATE_DESCRIPTION_MAX = 255;

/** A name of only spaces is no name: trimmed before `@IsNotEmpty` checks it. */
const trimName = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const NAME_REQUIRED = { message: 'La plantilla necesita un nombre.' };

/**
 * QUI-1199 · Whole definition (or overrides) as JSON. The schema caps
 * each text and list; this caps the sum (the global body admits 50 MB). A
 * real format is a few KB; the free template alone admits 100 000 characters.
 */
export const PRINT_DEFINITION_MAX_SERIALIZED_LENGTH = 400_000;

export class CreatePrintTemplateDto {
  @IsEnum(PrintFormatTypeEnum)
  format_type: PrintFormatTypeEnum;

  @Transform(trimName)
  @IsString()
  @IsNotEmpty(NAME_REQUIRED)
  @MaxLength(PRINT_TEMPLATE_NAME_MAX, {
    message: `El nombre de la plantilla admite máximo ${PRINT_TEMPLATE_NAME_MAX} caracteres.`,
  })
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(PRINT_TEMPLATE_DESCRIPTION_MAX, {
    message: `La descripción admite máximo ${PRINT_TEMPLATE_DESCRIPTION_MAX} caracteres.`,
  })
  description?: string;

  @IsObject()
  @MaxSerializedLength(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH)
  definition: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  is_shared?: boolean;
}

export class UpdatePrintTemplateDto {
  @IsOptional()
  @Transform(trimName)
  @IsString()
  @IsNotEmpty(NAME_REQUIRED)
  @MaxLength(PRINT_TEMPLATE_NAME_MAX, {
    message: `El nombre de la plantilla admite máximo ${PRINT_TEMPLATE_NAME_MAX} caracteres.`,
  })
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(PRINT_TEMPLATE_DESCRIPTION_MAX, {
    message: `La descripción admite máximo ${PRINT_TEMPLATE_DESCRIPTION_MAX} caracteres.`,
  })
  description?: string;

  @IsOptional()
  @IsObject()
  @MaxSerializedLength(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH)
  definition?: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  is_shared?: boolean;
}

export class UpdateTemplateShareDto {
  @IsBoolean()
  is_shared: boolean;
}
