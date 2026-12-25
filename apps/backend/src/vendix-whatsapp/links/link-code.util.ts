import { createHash, randomInt } from 'crypto';

/** Sin letras ni números que se confundan (I, L, O, U, 0, 1). */
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const GROUP = 5;
const CODE_PATTERN = new RegExp(`\\b([${ALPHABET}]{${GROUP}})[-\\s]?([${ALPHABET}]{${GROUP}})\\b`, 'g');

/** 10 caracteres al azar: unos 49 bits, con 10 minutos de vida y un solo uso. */
export function newLinkCode(): string {
  const pick = () =>
    Array.from({ length: GROUP }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${pick()}-${pick()}`;
}

/** Lo único que se guarda del código. */
export function hashLinkCode(code: string): string {
  return createHash('sha256').update(code.toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
}

/** Mensaje que WhatsApp abre ya escrito. */
export function linkMessage(code: string): string {
  return `Quiero conectar mi WhatsApp a Vendix. Código: ${code}`;
}

/** El código de un mensaje, o `null`. Solo cuenta tras la palabra «código». */
export function findLinkCode(text: string): string | null {
  const upper = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  const at = upper.lastIndexOf('CODIGO');
  const scope = at >= 0 ? upper.slice(at + 'CODIGO'.length) : upper.trim();
  const match = [...scope.matchAll(CODE_PATTERN)][0];
  if (!match) return null;
  // Sin la palabra «código», solo si el mensaje entero es el código.
  if (at < 0 && match[0] !== scope) return null;
  return `${match[1]}-${match[2]}`;
}
