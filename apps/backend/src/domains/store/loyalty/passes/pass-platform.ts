import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

/** Billeteras con emisor. Apple queda por fuera por ahora (T268). */
export type WalletPlatform = 'google';

export interface IssuerCredentials {
  id: number;
  /** Cuenta de emisor en la billetera. */
  issuer_id: string;
  service_account_email: string;
  key_id: string;
  /** PEM en claro: solo vive en memoria mientras se firma. */
  private_key: string;
}

export interface PassToSync {
  id: number;
  issuer_id: number;
  platform: WalletPlatform;
  /** Versión del contenido al tomar el pase de la cola. */
  content_version: bigint;
  attempts: number;
}

/** Un aviso que suena. `id` lo distingue: repetirlo no vuelve a sonar. */
export interface PassNotice {
  id: string;
  title: string;
  body: string;
  /** Hasta cuándo se ve en la tarjeta. */
  until: Date;
}

/**
 * QUI-1492 — lo que hace cada billetera. Todas las llamadas respetan `signal`: quien
 * lo ignore puede pasarse del tiempo apartado y escribir encima de otro servidor.
 */
export interface PassPlatform {
  readonly platform: WalletPlatform;
  /** La billetera acepta estas credenciales. */
  check(issuer: IssuerCredentials, signal: AbortSignal): Promise<void>;
  /** Deja el pase como está la tarjeta hoy. Repetirlo da lo mismo. */
  sync(pass: PassToSync, issuer: IssuerCredentials, signal: AbortSignal): Promise<void>;
  /**
   * Hace sonar un aviso. `not_saved`: la persona ya no la tiene ahí y no sonó. Si pudo
   * haber sonado sin que se sepa, lanza `PassNoticeUnknownError`; otro error es que no sonó.
   */
  notify(
    pass: { id: number },
    issuer: IssuerCredentials,
    notice: PassNotice,
    signal: AbortSignal,
  ): Promise<'sent' | 'not_saved'>;
}

/** Billeteras conectadas. Vacía hasta que exista una de verdad. */
export const PASS_PLATFORMS = Symbol('PASS_PLATFORMS');

/** Su mensaje se guarda y se muestra: nunca lleva claves, firmas ni enlaces. */
export class PassPlatformError extends Error {}

/** La billetera no acepta la tarjeta de una tienda; las demás del mismo emisor siguen. */
export class PassProgramRejectedError extends PassPlatformError {
  constructor(
    message: string,
    readonly program: { id: number; store_name: string },
  ) {
    super(message);
  }
}

/** El aviso se mandó y no se supo si llegó: cuenta como si hubiera sonado. */
export class PassNoticeUnknownError extends PassPlatformError {}

/** La billetera ya no acepta la clave: el emisor se detiene. */
export class PassIssuerRevokedError extends PassPlatformError {}

/** Motivo que se puede guardar: el texto de un error cualquiera podría traer la clave. */
export function safeReason(error: unknown): string {
  if (error instanceof PassPlatformError) return error.message.slice(0, 500);
  if (error instanceof VendixHttpException) {
    return error.errorCode === ErrorCodes.LOYALTY_ENCRYPTION_KEY_MISSING.code
      ? 'Falta en el servidor la clave que protege los datos de fidelidad'
      : error.errorCode;
  }
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  const label = [name, code].filter((part) => typeof part === 'string' && /^\w{1,60}$/.test(part));
  return `Falla inesperada${label.length ? ` (${label.join(', ')})` : ''}`;
}
