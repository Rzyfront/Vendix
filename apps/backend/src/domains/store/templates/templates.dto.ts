import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CreatePrintTemplateDto } from '../print-formats/dto/print-template.dto';
import { TEMPLATE_CHANNELS, type TemplateChannelKey } from './core/templates.types';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class QueryTemplatesDto {
  @IsOptional()
  @IsIn(TEMPLATE_CHANNELS, {
    message: `El tipo de plantilla debe ser uno de: ${TEMPLATE_CHANNELS.join(', ')}.`,
  })
  channel?: TemplateChannelKey;

  @IsOptional()
  @IsString()
  @MaxLength(120, { message: 'La búsqueda admite máximo 120 caracteres.' })
  @Transform(trim)
  search?: string;
}

/**
 * New template of the module. Email and WhatsApp keep their own create
 * endpoints (they already accept `store:templates:manage`); this one creates
 * the store print templates of D5.
 */
export class CreateStoreTemplateDto extends CreatePrintTemplateDto {
  @IsIn(['print'], { message: 'Por ahora solo se crean aquí plantillas de impresión.' })
  channel: 'print';
}

/**
 * Pages of the version history (D97). Without them the whole retained history
 * comes back, which is at most the last 50 versions plus the original.
 */
export class QueryTemplateVersionsDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La página debe ser un número entero.' })
  @Min(1, { message: 'La página mínima es 1.' })
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El tamaño de página debe ser un número entero.' })
  @Min(1, { message: 'El tamaño mínimo de página es 1.' })
  @Max(100, { message: 'El tamaño máximo de página es 100.' })
  limit?: number;
}

export class SetTemplateActiveDto {
  @IsBoolean({ message: 'Indica si la plantilla queda activa (true) o inactiva (false).' })
  is_active: boolean;
}
