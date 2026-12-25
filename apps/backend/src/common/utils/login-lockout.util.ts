import { bucketHash } from './client-ip.util';

/**
 * QUI-1264 — dónde se intenta ingresar. El conteo es por correo y superficie:
 * el panel por un lado y, por otro, los clientes de cada organización, porque
 * el mismo correo puede ser cliente de varias.
 */
export type LoginSurface = 'panel' | `customer:${number}`;

/** Intentos con contraseña incorrecta antes de bloquear. */
export const LOGIN_LOCK_MAX_ATTEMPTS = 5;
/** Duración del bloqueo. */
export const LOGIN_LOCK_MS = 30 * 60 * 1000;
/** Sin intentos nuevos durante este tiempo, el conteo vence solo. */
export const LOGIN_COUNT_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * Cuánto ocupa su cupo un intento en curso. Si el proceso muere sin
 * resolverlo, el cupo se libera solo al pasar este tiempo.
 */
export const LOGIN_PENDING_MS = 15 * 1000;

/**
 * Único texto del bloqueo. Siempre en condicional: es el mismo exista o no
 * una cuenta con ese correo.
 */
export const LOGIN_LOCKED_MESSAGE =
  'Ingreso bloqueado por exceso de intentos fallidos. Si existe una cuenta con estos datos, enviamos un correo con los pasos para desbloquearla. Revisa también tu carpeta de spam.';

/** Claves de Redis de un correo en una superficie. El correo va con hash. */
export function loginLockoutKeys(surface: LoginSurface, email: string) {
  const base = `auth:lockout:${surface}:${bucketHash(email)}`;
  return {
    /** Intentos en curso, cada uno con su hora de inicio. */
    pending: `${base}:p`,
    /** Datos de cada intento fallido. */
    failures: `${base}:f`,
    /** Existe solo mientras dura el bloqueo. */
    locked: `${base}:locked`,
  };
}

/** Cubeta por cuenta del rate limit de `auth/login`. */
export function loginAccountBucketKey(email: string): string {
  return `rl:login:acct:${bucketHash(email)}`;
}
