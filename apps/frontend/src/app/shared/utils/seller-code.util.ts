import { AbstractControl, ValidationErrors } from '@angular/forms';

/**
 * QUI-1284 · Código de vendedor de una persona. Espejo de la regla del backend:
 * opcional, hasta 20 caracteres, letras, números, guion y guion bajo; se
 * guarda y se muestra en mayúsculas.
 */
export const SELLER_CODE_MAX_LENGTH = 20;
export const SELLER_CODE_MESSAGE =
  'Usa hasta 20 caracteres: letras, números, guion o guion bajo, sin espacios';

/** Sin espacios alrededor y en mayúsculas. Null si no queda nada. */
export function normalizeSellerCode(raw: unknown): string | null {
  const value = (typeof raw === 'string' ? raw : '').trim().toUpperCase();
  return value || null;
}

export function sellerCodeValidator(control: AbstractControl): ValidationErrors | null {
  const code = normalizeSellerCode(control.value);
  if (!code) return null;
  return /^[A-Z0-9][A-Z0-9_-]{0,19}$/.test(code) ? null : { sellerCode: true };
}
