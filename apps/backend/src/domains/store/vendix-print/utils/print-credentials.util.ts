import { createHash, randomBytes, randomInt } from 'crypto';

/** Sin 0/O, 1/I/L: el código se dicta y se escribe a mano. */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 8;
const TOKEN_RE = /^vdxp_[A-Za-z0-9_-]{43}$/;

const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

/** `ABCD2345`; en pantalla se muestra como `ABCD-2345`. */
export function generatePairingCode(): string {
  return Array.from(
    { length: CODE_LENGTH },
    () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
  ).join('');
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Acepta minúsculas, guion y espacios. `null` = no puede ser un código. */
export function normalizePairingCode(raw: string): string | null {
  const code = raw.replace(/[\s-]/g, '').toUpperCase();
  return code.length === CODE_LENGTH &&
    [...code].every((c) => CODE_ALPHABET.includes(c))
    ? code
    : null;
}

export const hashPairingCode = (code: string) => sha256(`pair:${code}`);

/** El token se entrega una sola vez a la app; en la base solo queda el hash. */
export function generateAgentToken(): { token: string; token_hash: string } {
  const token = `vdxp_${randomBytes(32).toString('base64url')}`;
  return { token, token_hash: sha256(token) };
}

/** Hash del token de `Authorization: Bearer vdxp_…`; `null` si no es uno. */
export function agentTokenHashFromHeader(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const token = /^Bearer\s+(\S+)\s*$/i.exec(header)?.[1];
  return token && TOKEN_RE.test(token) ? sha256(token) : null;
}
