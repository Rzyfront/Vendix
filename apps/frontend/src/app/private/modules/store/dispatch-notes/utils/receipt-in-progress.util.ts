import { parseApiError } from '../../../../../core/utils/parse-api-error';

/**
 * QUI-1396 — aviso de que otra petición está recibiendo la remisión; `null` si
 * el error es otro. No es un fallo: la mercancía está entrando.
 */
export function receiptInProgressMessage(error: unknown): string | null {
  const { errorCode, userMessage } = parseApiError(error);
  return errorCode === 'DSP_RECEIVE_IN_PROGRESS_001' ? userMessage : null;
}
