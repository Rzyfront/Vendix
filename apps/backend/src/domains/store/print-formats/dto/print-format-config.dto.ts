import { IsBoolean, IsEnum, IsInt, IsOptional, IsObject, ValidateNested, IsNumber, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { print_format_type_enum } from '@prisma/client';
import { MaxSerializedLength } from '@common/decorators/max-serialized-length.decorator';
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
