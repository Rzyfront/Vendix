import { IsBoolean, IsEnum, IsIn, IsInt, Max, IsOptional, IsObject, ValidateBy, ValidateIf, ValidateNested, IsNumber, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { print_format_type_enum } from '@prisma/client';
import { MaxSerializedLength } from '@common/decorators/max-serialized-length.decorator';
import {
  PRINT_LOGO_MAX_SIZE_MM,
  PRINT_LOGO_MIN_SIZE_MM,
  type TicketLogoPreset,
} from '../lib/print-logo-size';
import { PRINT_DEFINITION_MAX_SERIALIZED_LENGTH } from './print-template.dto';

export class UpdatePrintFormatConfigDto {
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsBoolean()
  gateway_enabled?: boolean;

  @IsOptional()
  @IsNumber()
  template_id?: number | null;

  @IsOptional()
  @IsObject()
  @MaxSerializedLength(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH)
  overrides?: Record<string, any>;
}

export class PrintPreviewRequestDto {
  @IsOptional()
  @IsObject()
  @MaxSerializedLength(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH)
  overrides?: Record<string, any>;

  @IsOptional()
  @IsNumber()
  sample_document_id?: number;

  @IsOptional()
  @IsEnum(['dummy', 'tokenized', 'real'])
  render_mode?: 'dummy' | 'tokenized' | 'real';

  /**
   * QUI-1199 (P7): previews a library or store template as the format would
   * print it once assigned (same base as the render, `resolveBaseDefinition`).
   */
  @IsOptional()
  @IsInt({ message: 'La plantilla a previsualizar debe ser un número entero.' })
  @Min(1, { message: 'La plantilla a previsualizar debe ser un número entero.' })
  template_id?: number;
}

/** QUI-1442: el tamaño del logo para todos los tickets de la tienda. */
export class ApplyTicketLogoSizeDto {
  /** Pequeño, Mediano o Grande: cada ticket usa la medida de su papel. */
  @ValidateIf((dto: ApplyTicketLogoSizeDto) => dto.preset !== undefined || dto.size_mm === undefined)
  @IsIn(['small', 'medium', 'large'], { message: 'Elige un tamaño de logo: Pequeño, Mediano o Grande.' })
  preset?: TicketLogoPreset;

  /** A la medida: los mismos milímetros en todos, sin pasar del ancho del papel. */
  @ValidateIf((dto: ApplyTicketLogoSizeDto) => dto.size_mm !== undefined)
  @ValidateBy(
    {
      name: 'logoSizeWithoutPreset',
      validator: {
        validate: (_value, args) => (args?.object as ApplyTicketLogoSizeDto | undefined)?.preset === undefined,
      },
    },
    { message: 'Elige un tamaño con nombre o una medida en milímetros, no los dos.' },
  )
  @IsNumber({}, { message: 'La medida del logo debe ser un número de milímetros.' })
  @Min(PRINT_LOGO_MIN_SIZE_MM, { message: `El logo mide como mínimo ${PRINT_LOGO_MIN_SIZE_MM} mm.` })
  @Max(PRINT_LOGO_MAX_SIZE_MM, { message: `El logo mide como máximo ${PRINT_LOGO_MAX_SIZE_MM} mm.` })
  size_mm?: number;
}
