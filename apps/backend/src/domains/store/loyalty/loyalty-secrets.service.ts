import { Injectable } from '@nestjs/common';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'crypto';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

const VERSION = 'v1';
const MIN_KEY_LENGTH = 32;

/**
 * QUI-1492 — protege enlaces, celulares y llaves de billetera con
 * `LOYALTY_ENCRYPTION_KEY`, propia y distinta de la fiscal. Sin clave no cifra ni
 * lee: nunca guarda en claro ni usa una de respaldo.
 */
@Injectable()
export class LoyaltySecretsService {
  /** AES-256-GCM: `v1:iv:etiqueta:texto` en hexadecimal. */
  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key('encryption'), iv);
    const text = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return [
      VERSION,
      ...[iv, cipher.getAuthTag(), text].map((part) => part.toString('hex')),
    ].join(':');
  }

  decrypt(value: string): string {
    const [version, iv, tag, text] = value.split(':');
    if (version !== VERSION || !iv || tag?.length !== 32 || text === undefined) {
      throw new Error('Valor cifrado de fidelidad con formato desconocido');
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key('encryption'),
      Buffer.from(iv, 'hex'),
    );
    decipher.setAuthTag(Buffer.from(tag, 'hex'));
    return Buffer.concat([
      decipher.update(Buffer.from(text, 'hex')),
      decipher.final(),
    ]).toString('utf8');
  }

  /** Huella de 64 letras para buscar sin guardar el dato; cada uso da otra. */
  hmac(purpose: 'phone' | 'token', value: string): string {
    return createHmac('sha256', this.key(`hmac:${purpose}`))
      .update(value)
      .digest('hex');
  }

  /** Se lee en cada uso: `SecretsManagerService` la carga después de arrancar. */
  private key(use: string): Buffer {
    const source = process.env.LOYALTY_ENCRYPTION_KEY?.trim() ?? '';
    if (source.length < MIN_KEY_LENGTH) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_ENCRYPTION_KEY_MISSING);
    }
    return Buffer.from(hkdfSync('sha256', source, '', `vendix:loyalty:${use}`, 32));
  }
}
