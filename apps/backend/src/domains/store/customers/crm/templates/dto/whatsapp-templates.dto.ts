import { Transform } from 'class-transformer';
import {
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Validate,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { WA_TEMPLATE_LIMITS, WaTemplateBindings, WaTemplateDesign } from '../whatsapp-templates';

const MAX_TOKEN_LENGTH = 60;
/** Body variables, buttons and cards: none of Meta's lists exceeds it. */
const MAX_LIST = WA_TEMPLATE_LIMITS.BODY_VARIABLES_MAX;

const isTokenList = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length <= MAX_LIST &&
  value.every((item) => typeof item === 'string' && item.length <= MAX_TOKEN_LENGTH);

const isCardBindings = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { body, buttons, ...rest } = value as Record<string, unknown>;
  return (
    Object.keys(rest).length === 0 &&
    (body === undefined || isTokenList(body)) &&
    (buttons === undefined || isTokenList(buttons))
  );
};

/**
 * Array (older shape) or `{ header?, body?, buttons?, cards?, offer_expiration_hours? }`
 * of short strings; `cards` holds the bindings of each carousel card.
 */
@ValidatorConstraint({ name: 'waTemplateBindings', async: false })
class BindingsShape implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (isTokenList(value)) return true;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const { header, body, buttons, cards, offer_expiration_hours, ...rest } = value as Record<
      string,
      unknown
    >;
    return (
      Object.keys(rest).length === 0 &&
      (header === undefined ||
        (typeof header === 'string' && header.length <= MAX_TOKEN_LENGTH)) &&
      (body === undefined || isTokenList(body)) &&
      (buttons === undefined || isTokenList(buttons)) &&
      (cards === undefined ||
        (Array.isArray(cards) && cards.length <= MAX_LIST && cards.every(isCardBindings))) &&
      (offer_expiration_hours === undefined ||
        offer_expiration_hours === null ||
        typeof offer_expiration_hours === 'number')
    );
  }

  defaultMessage(args?: ValidationArguments): string {
    const value = args?.value as Record<string, unknown> | unknown[] | null | undefined;
    const body = Array.isArray(value) ? value : (value as Record<string, unknown> | null)?.body;
    if (Array.isArray(body) && body.length > MAX_LIST) {
      return `El cuerpo admite hasta ${MAX_LIST} variables; tiene ${body.length}.`;
    }
    return 'Una variable solo puede ser un dato del negocio o texto fijo.';
  }
}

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

  /**
   * `{ header, body[], buttons[] }`: the token that fills each parameter
   * (`customer.first_name`…), `''` = fixed text. A plain array is the older
   * body-only shape. The service checks every token against the catalog.
   */
  @IsOptional()
  @Validate(BindingsShape)
  variable_bindings?: WaTemplateBindings | string[];
}

export class UploadWhatsappTemplateMediaDto {
  @IsIn(['IMAGE', 'VIDEO', 'DOCUMENT'])
  format!: 'IMAGE' | 'VIDEO' | 'DOCUMENT';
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
