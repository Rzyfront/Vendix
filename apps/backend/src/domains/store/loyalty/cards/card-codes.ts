import { randomBytes } from 'crypto';

/** Sin I, L, O ni U: nadie confunde una letra al dictarla. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CARD_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** El enlace: 32 bytes al azar que no dicen nada del cliente. */
export const newCardToken = (): string => randomBytes(32).toString('base64url');

export const isCardToken = (value: unknown): value is string =>
  typeof value === 'string' && CARD_TOKEN.test(value);

/** El QR: `VXF` y 80 bits al azar. No es el enlace: fotografiarlo no abre la tarjeta. */
export const newScanCode = (): string =>
  // 256 es múltiplo de 32: ninguna letra sale más que otra.
  `VXF${Array.from(randomBytes(16), (byte) => ALPHABET[byte % 32]).join('')}`;

const SCAN_CODE = /^VXF[0-9A-HJKMNP-TV-Z]{16}$/;

/** Lo que entregó el lector, o `null` si no es una tarjeta. */
export const readScanCode = (value: string): string | null => {
  const code = value.trim().toUpperCase();
  return SCAN_CODE.test(code) ? code : null;
};
