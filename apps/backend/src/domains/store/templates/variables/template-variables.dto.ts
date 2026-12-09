import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  registerDecorator,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { print_format_type_enum } from '@prisma/client';
import { MaxSerializedLength } from '@common/decorators/max-serialized-length.decorator';
import { PRINT_DEFINITION_MAX_SERIALIZED_LENGTH } from '../../print-formats/dto/print-template.dto';
import { EMAIL_TEMPLATE_HTML_MAX_LENGTH } from '../../settings/email-template-library/email-template-library.dto';
import { MESSAGE_VARIABLE_SCOPES, type MessageVariableScope } from './message-variables.catalog';
import { TEMPLATE_VARIABLE_CHANNELS, type TemplateVariableChannel } from './template-variables.types';

const CHANNEL_MESSAGE = `El canal debe ser uno de: ${TEMPLATE_VARIABLE_CHANNELS.join(', ')}.`;
const FORMAT_MESSAGE = 'Indica un formato de impresión válido.';
/**
 * r7 H1 · All the texts of one validation together: one email (subject, HTML
 * and plain text at their own maximums) fits; fifty maximum-size texts do not.
 */
export const TEMPLATE_VALIDATION_TEXTS_MAX_LENGTH = 2 * EMAIL_TEMPLATE_HTML_MAX_LENGTH + 10_000;

function MaxTotalTextLength(limit: number) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'maxTotalTextLength',
      target: object.constructor,
      propertyName,
      constraints: [limit],
      validator: {
        validate(value: unknown): boolean {
          if (!Array.isArray(value)) return true;
          let total = 0;
          for (const item of value) total += typeof item?.text === 'string' ? item.text.length : 0;
          return total <= limit;
        },
        defaultMessage(): string {
          return `Los textos a revisar suman más de ${limit.toLocaleString('es-CO')} caracteres.`;
        },
      },
    });
  };
}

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
 * H10 · The saved content the editor opened. Variables that are already
 * invalid there come back as `legacy` and do not make the result invalid.
 */
export class TemplateVariablesBaselineDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => TemplateTextFieldDto)
  @MaxTotalTextLength(TEMPLATE_VALIDATION_TEXTS_MAX_LENGTH)
  texts?: TemplateTextFieldDto[];

  @IsOptional()
  @IsObject()
  @MaxSerializedLength(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH)
  definition?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TemplateBindingDto)
  bindings?: TemplateBindingDto[];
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
  @MaxTotalTextLength(TEMPLATE_VALIDATION_TEXTS_MAX_LENGTH)
  texts?: TemplateTextFieldDto[];

  @IsOptional()
  @IsObject()
  @MaxSerializedLength(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH)
  definition?: Record<string, unknown>;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => TemplateBindingDto)
  bindings?: TemplateBindingDto[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => TemplateVariablesBaselineDto)
  baseline?: TemplateVariablesBaselineDto;
}

/**
 * QUI-1199 (D93) · What fills the previews of the email and WhatsApp editors:
 * a customer and/or an order of the store (the order brings its items and its
 * customer; an explicit customer wins). Without both, the catalog examples.
 */
export class SampleTemplateVariablesDto {
  @IsIn(['whatsapp', 'email'], { message: 'El canal debe ser whatsapp o email.' })
  channel: 'whatsapp' | 'email';

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El cliente debe ser un número entero.' })
  @Min(1)
  customer_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La orden debe ser un número entero.' })
  @Min(1)
  order_id?: number;
}
