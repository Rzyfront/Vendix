import { Type } from 'class-transformer';
import { EMAIL_PREHEADER_MAX_LENGTH } from '../../../../email/services/email-preheader';
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  ValidateIf,
  Min,
  IsString,
  MaxLength,
} from 'class-validator';

/** Hard cap so a pasted template cannot bloat the row (≈ 512 KB). */
export const EMAIL_TEMPLATE_HTML_MAX_LENGTH = 512_000;

/** The MJML source of a visual design may weigh up to 500 KB. */
export const EMAIL_TEMPLATE_MJML_MAX_LENGTH = 500_000;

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

  /** Visual design `{ mjml, project? }`; validated by the service. */
  @IsOptional()
  @IsObject()
  design_json?: { mjml: string; project?: Record<string, unknown> };

  /**
   * QUI-1199 (S6) · Line the inbox shows next to the subject; stored in
   * `design_json.preheader` and sent as hidden text. Empty = none.
   */
  @IsOptional()
  @IsString()
  @MaxLength(EMAIL_PREHEADER_MAX_LENGTH)
  preheader?: string;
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

  /** `null` clears the plain-text part (`@IsOptional` already lets it through). */
  @IsOptional()
  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  body_text?: string | null;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  /**
   * Visual design `{ mjml, project? }`; validated by the service. `null`
   * removes it (restoring a version that never had one); absent keeps it.
   */
  @IsOptional()
  @IsObject()
  design_json?: { mjml: string; project?: Record<string, unknown> } | null;

  /** QUI-1199 (S6) · Preheader; `''` or `null` removes it, absent keeps it. */
  @IsOptional()
  @IsString()
  @MaxLength(EMAIL_PREHEADER_MAX_LENGTH)
  preheader?: string | null;
}

export class PreviewEmailTemplateDto {
  @IsString()
  @MaxLength(255)
  subject: string;

  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  body_html: string;

  /** QUI-1199 (S6) · Draft preheader, rendered like the subject. */
  @IsOptional()
  @IsString()
  @MaxLength(EMAIL_PREHEADER_MAX_LENGTH)
  preheader?: string;

  /** Real customer of the store whose data fills the tokens. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  customer_id?: number;

  /**
   * QUI-1199 (D93) · Real order of the store: its data, its items and its
   * customer fill the tokens. A `customer_id` wins for the customer.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  order_id?: number;
}

export class TestSendEmailTemplateDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  customer_id?: number;

  /**
   * QUI-1199 (r11 H7) · The editor's unsaved draft, sent as the test instead
   * of what is saved and never stored: a draft is tested without publishing
   * it to the flows and campaigns that use the template. With `body_html`,
   * `subject` is required too (same fields as the preview).
   */
  @ValidateIf((dto: TestSendEmailTemplateDto) => dto.body_html !== undefined || dto.subject !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  subject?: string;

  @ValidateIf((dto: TestSendEmailTemplateDto) => dto.body_html !== undefined || dto.subject !== undefined)
  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  body_html?: string;

  @IsOptional()
  @IsString()
  @MaxLength(EMAIL_PREHEADER_MAX_LENGTH)
  preheader?: string;

  /** Same as in the preview: a real order of the store (D93). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  order_id?: number;
}

export class QueryEmailTemplatesDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
