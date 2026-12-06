import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/** Hard cap so a pasted template cannot bloat the row (≈ 512 KB). */
export const EMAIL_TEMPLATE_HTML_MAX_LENGTH = 512_000;

export class CreateEmailTemplateDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  subject: string;

  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  body_html: string;

  @IsOptional()
  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  body_text?: string;
}

export class UpdateEmailTemplateDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  subject?: string;

  @IsOptional()
  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  body_html?: string;

  @IsOptional()
  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  body_text?: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class PreviewEmailTemplateDto {
  @IsString()
  @MaxLength(255)
  subject: string;

  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  body_html: string;
}

export class QueryEmailTemplatesDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
