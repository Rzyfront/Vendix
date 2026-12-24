import { AbstractControl, ValidationErrors } from '@angular/forms';

/**
 * QUI-1257 · WhatsApp user name of a person («@laura.g»). Mirror of the
 * backend rule (`common/utils/whatsapp-username.util.ts`): 3 to 35 characters,
 * letters, digits, period and underscore, at least one letter, no period at
 * the ends nor two in a row, not `www.` nor a domain.
 */
export const WHATSAPP_USERNAME_MESSAGE =
  'Usa entre 3 y 35 caracteres: letras, números, puntos o guiones bajos, con al menos una letra';

/** Why a person without phone who never wrote cannot be reached. */
export const WHATSAPP_USERNAME_UNREACHABLE =
  'WhatsApp aún no permite escribir por usuario. Podrás escribirle cuando te escriba primero o si agregas su teléfono.';

const DOMAIN_SUFFIX = /\.(com|org|net|int|edu|gov|mil|arpa|html|htm|txt|xml)$/;

/** Without «@» nor spaces, lower case. Null when nothing is left. */
export function normalizeWhatsappUsername(raw: unknown): string | null {
  return (typeof raw === 'string' ? raw : '').replace(/[\s@]/g, '').toLowerCase() || null;
}

function isWhatsappUsername(value: string): boolean {
  return (
    /^[a-z0-9._]{3,35}$/.test(value) &&
    /[a-z]/.test(value) &&
    !/^\.|\.$|\.\./.test(value) &&
    !value.startsWith('www.') &&
    !DOMAIN_SUFFIX.test(value)
  );
}

/** Optional field: «@Laura.G» is as valid as «laura.g»; the saved value is normalized. */
export function whatsappUsernameValidator(control: AbstractControl): ValidationErrors | null {
  const username = normalizeWhatsappUsername(control.value);
  return !username || isWhatsappUsername(username) ? null : { whatsappUsername: true };
}

/** «@laura.g», or '' without a user name. */
export function whatsappUsernameLabel(raw: string | null | undefined): string {
  const username = normalizeWhatsappUsername(raw);
  return username ? `@${username}` : '';
}
