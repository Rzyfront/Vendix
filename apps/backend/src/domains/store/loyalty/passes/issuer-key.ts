import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'crypto';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { PassPlatformError } from './pass-platform';

const MIN_RSA_BITS = 2048;

export interface ServiceAccountKey {
  service_account_email: string;
  key_id: string;
  private_key: string;
}

/** Lee el archivo de la cuenta de servicio de Google. El rechazo no repite nada de él. */
export function parseServiceAccount(file: string): ServiceAccountKey {
  try {
    const raw = JSON.parse(file) as Record<string, unknown>;
    const { type, client_email, private_key, private_key_id } = raw;
    if (
      type === 'service_account' &&
      typeof client_email === 'string' &&
      client_email.length <= 255 &&
      /^[\w.-]+@[\w.-]+\.gserviceaccount\.com$/.test(client_email) &&
      typeof private_key_id === 'string' &&
      /^\w{1,80}$/.test(private_key_id) &&
      typeof private_key === 'string'
    ) {
      assertCanSign(private_key);
      return { service_account_email: client_email, key_id: private_key_id, private_key };
    }
  } catch {
    // El error original puede citar el archivo.
  }
  throw new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_KEY_INVALID);
}

/** Firma algo y lo comprueba: la clave está completa y sirve. */
export function assertCanSign(private_key: string): void {
  let key: KeyObject;
  try {
    key = createPrivateKey(private_key);
  } catch {
    throw new PassPlatformError('La clave guardada no se puede leer');
  }
  if (
    key.asymmetricKeyType !== 'rsa' ||
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS
  ) {
    throw new PassPlatformError('La clave no es RSA de 2048 bits o más');
  }
  const probe = Buffer.from('vendix-loyalty');
  if (!verify('sha256', probe, createPublicKey(key), sign('sha256', probe, key))) {
    throw new PassPlatformError('La clave no firma bien');
  }
}
