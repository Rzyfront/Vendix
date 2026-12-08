import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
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

export class SetTemplateActiveDto {
  @IsBoolean({ message: 'Indica si la plantilla queda activa (true) o inactiva (false).' })
  is_active: boolean;
}
