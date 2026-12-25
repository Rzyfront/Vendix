import { ValidateBy, ValidationOptions } from 'class-validator';

/**
 * QUI-1257: WhatsApp user name of a person (`@laura.g`). Rules of the official
 * documentation (developers.facebook.com/docs/whatsapp/business-scoped-user-ids):
 * 3 to 35 characters, letters a-z, digits, period and underscore, at least one
 * letter, no period at the ends nor two in a row, not `www.` nor a domain.
 * Case is ignored, so it is always stored in lower case and without «@».
 */
export const WHATSAPP_USERNAME_MAX_LENGTH = 35;

export const WHATSAPP_USERNAME_MESSAGE =
  'El usuario de WhatsApp debe tener entre 3 y 35 caracteres: letras, números, puntos o guiones bajos, con al menos una letra';

const DOMAIN_SUFFIX =
  /\.(com|org|net|int|edu|gov|mil|arpa|html|htm|txt|xml)$/;

/** Without «@» nor spaces, lower case. Null when nothing is left. */
export function normalizeWhatsappUsername(
  raw: string | null | undefined,
): string | null {
  return (raw ?? '').replace(/[\s@]/g, '').toLowerCase() || null;
}

/** Whether an already normalized value is a user name WhatsApp would accept. */
export function isWhatsappUsername(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-z0-9._]{3,35}$/.test(value) &&
    /[a-z]/.test(value) &&
    !/^\.|\.$|\.\./.test(value) &&
    !value.startsWith('www.') &&
    !DOMAIN_SUFFIX.test(value)
  );
}

/** DTO rule; pair it with `normalizeWhatsappUsernameInput` in `@Transform`. */
export function IsWhatsappUsername(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isWhatsappUsername',
      validator: {
        validate: (value: unknown) => isWhatsappUsername(value),
        defaultMessage: () => WHATSAPP_USERNAME_MESSAGE,
      },
    },
    options,
  );
}

/** `undefined` = not sent (no change); empty = null (removes it). */
export function normalizeWhatsappUsernameInput({ value }: { value: unknown }): unknown {
  return typeof value === 'string' ? normalizeWhatsappUsername(value) : value;
}

/**
 * Business-scoped user ID (BSUID): the identifier Meta gives of a person who
 * may hide their phone, e.g. `CO.13491208655302741918`. Unlike the user name,
 * it can receive messages.
 */
const WHATSAPP_USER_ID = /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$/;

export function isWhatsappUserId(value: unknown): value is string {
  return typeof value === 'string' && WHATSAPP_USER_ID.test(value);
}
