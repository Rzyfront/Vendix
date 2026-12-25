import { parseApiError } from '../../../../../core/utils/parse-api-error';

/**
 * QUI-1396 — aviso de que otra petición está recibiendo la remisión; `null` si
 * el error es otro. No es un fallo: la mercancía está entrando.
 */
export function receiptInProgressMessage(error: unknown): string | null {
  const { errorCode, userMessage } = parseApiError(error);
  return errorCode === 'DSP_RECEIVE_IN_PROGRESS_001' ? userMessage : null;
}

/**
 * Por qué no se anuló la remisión, cuando la persona puede hacer algo: se está
 * recibiendo o sus productos están en una nota crédito. `null` si es otro error.
 */
export function voidBlockedMessage(error: unknown): string | null {
  const { errorCode, userMessage } = parseApiError(error);
  return errorCode === 'DISPATCH_NOTE_VOID_RETURN_CREDITED'
    ? userMessage
    : receiptInProgressMessage(error);
}
