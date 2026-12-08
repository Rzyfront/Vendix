import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { PrintFormatTypeEnum } from '../enums/print-format.enum';

// QUI-1199 (E-P12): mismos topes que las columnas (`print_templates.name`
// VarChar(120), `description` VarChar(255)); sin ellos Prisma fallaba con
// P2000 y la API respondía 500 en vez de un 400 legible.
export const PRINT_TEMPLATE_NAME_MAX = 120;
export const PRINT_TEMPLATE_DESCRIPTION_MAX = 255;

export class CreatePrintTemplateDto {
  @IsEnum(PrintFormatTypeEnum)
  format_type: PrintFormatTypeEnum;

  @IsString()
  @IsNotEmpty()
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
  definition: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  is_shared?: boolean;
}

export class UpdatePrintTemplateDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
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
  definition?: Record<string, any>;

  @IsOptional()
  @IsBoolean()
  is_shared?: boolean;
}

export class UpdateTemplateShareDto {
  @IsBoolean()
  is_shared: boolean;
}
