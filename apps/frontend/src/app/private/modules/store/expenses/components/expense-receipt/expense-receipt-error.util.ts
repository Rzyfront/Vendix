import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';

/** El archivo ya no está: reintentar no lo trae de vuelta. */
export const RECEIPT_GONE_CODE = 'EXP_RECEIPT_NOT_FOUND_001';
const FINAL_CODES = [RECEIPT_GONE_CODE, 'EXP_FIND_001', 'AUTH_PERM_001'];

/** Aviso que se muestra cuando un comprobante no abre, y si vale reintentar. */
export function describeReceiptError(code: string | null): {
  message: string;
  retryable: boolean;
} {
  const known = code?.startsWith('EXP_') || code === 'AUTH_PERM_001';
  return {
    message:
      (known && code ? ERROR_MESSAGES[code] : undefined) ??
      'No pudimos cargar el comprobante. Revisa tu conexión e intenta de nuevo.',
    retryable: !code || !FINAL_CODES.includes(code),
  };
}
