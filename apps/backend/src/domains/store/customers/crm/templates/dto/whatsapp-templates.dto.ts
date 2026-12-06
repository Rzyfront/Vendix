import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { WaTemplateDesign } from '../whatsapp-templates';

export const WA_TEMPLATE_STATUS_FILTERS = [
  'DRAFT',
  'PENDING',
  'APPROVED',
  'REJECTED',
  'PAUSED',
  'DISABLED',
];

/**
 * Create/update body. `design` is only checked as an object here; the
 * service validates it with `validateWaTemplate` (the shared Meta limits).
 */
export class SaveWhatsappTemplateDto {
  @IsObject()
  design!: WaTemplateDesign;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  variable_bindings?: string[];
}

export class WhatsappTemplatesQueryDto {
  @IsOptional()
  @IsIn(WA_TEMPLATE_STATUS_FILTERS)
  status?: string;

  @IsOptional()
  @IsIn(['MARKETING', 'UTILITY', 'AUTHENTICATION'])
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;
}
