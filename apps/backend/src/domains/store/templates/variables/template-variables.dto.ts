import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { print_format_type_enum } from '@prisma/client';
import { EMAIL_TEMPLATE_HTML_MAX_LENGTH } from '../../settings/email-template-library/email-template-library.dto';
import { MESSAGE_VARIABLE_SCOPES, type MessageVariableScope } from './message-variables.catalog';
import { TEMPLATE_VARIABLE_CHANNELS, type TemplateVariableChannel } from './template-variables.types';

const CHANNEL_MESSAGE = `El canal debe ser uno de: ${TEMPLATE_VARIABLE_CHANNELS.join(', ')}.`;
const FORMAT_MESSAGE = 'Indica un formato de impresión válido.';
const SCOPE_MESSAGE = `El uso debe ser uno de: ${MESSAGE_VARIABLE_SCOPES.join(', ')}.`;

export class QueryTemplateVariablesDto {
  @IsIn(TEMPLATE_VARIABLE_CHANNELS, { message: CHANNEL_MESSAGE })
  channel: TemplateVariableChannel;

  @ValidateIf((dto: QueryTemplateVariablesDto) => dto.channel === 'print')
  @IsEnum(print_format_type_enum, { message: FORMAT_MESSAGE })
  format_type?: print_format_type_enum;

  @IsOptional()
  @IsIn(MESSAGE_VARIABLE_SCOPES, { message: SCOPE_MESSAGE })
  scope?: MessageVariableScope;
}

export class TemplateTextFieldDto {
  @IsString()
  @MaxLength(80)
  field: string;

  @IsString()
  @MaxLength(EMAIL_TEMPLATE_HTML_MAX_LENGTH)
  text: string;
}

export class TemplateBindingDto {
  @IsString()
  @MaxLength(80)
  field: string;

  @IsString()
  @MaxLength(120)
  token: string;
}

/**
 * What to check: print reads `definition` (its `custom_template` and each
 * section's `custom_content`) and/or `texts`; email reads `texts` (subject,
 * HTML, plain text); WhatsApp reads `bindings`.
 */
export class ValidateTemplateVariablesDto extends QueryTemplateVariablesDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => TemplateTextFieldDto)
  texts?: TemplateTextFieldDto[];

  @IsOptional()
  @IsObject()
  definition?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TemplateBindingDto)
  bindings?: TemplateBindingDto[];
}
