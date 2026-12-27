import { parseApiError } from '../../../../../core/utils/parse-api-error';

/**
 * Lo que la persona puede entender o resolver: otra petición ya está recibiendo la
 * remisión (QUI-1396) o su pedido tiene una devolución registrada (QUI-1402).
 */
const EXPLAINED_CODES: ReadonlyArray<string | null> = [
  'DSP_RECEIVE_IN_PROGRESS_001',
  'RET_DECISION_CHANGED_001',
  'RET_DECISION_ALREADY_BACK_001',
];

/** Por qué no se recibió la remisión; `null` si es otro error. */
export function receiveBlockedMessage(error: unknown): string | null {
  const { errorCode, userMessage } = parseApiError(error);
  return EXPLAINED_CODES.includes(errorCode) ? userMessage : null;
}

/**
 * Por qué no se anuló la remisión, cuando la persona puede hacer algo: se está
 * recibiendo, tiene una devolución registrada o sus productos están en una nota crédito. `null` si es otro error.
 */
export function voidBlockedMessage(error: unknown): string | null {
  const { errorCode, userMessage } = parseApiError(error);
  return errorCode === 'DISPATCH_NOTE_VOID_RETURN_CREDITED'
    ? userMessage
    : receiveBlockedMessage(error);
}
