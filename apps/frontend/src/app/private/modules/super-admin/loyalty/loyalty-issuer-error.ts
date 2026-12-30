import { parseApiError } from '../../../../core/utils/parse-api-error';

/** The message plus the reason of a failed test, when the server gives one. */
export function loyaltyIssuerError(error: unknown): string {
  const { userMessage, details } = parseApiError(error);
  const reason: unknown = details?.reason;
  return typeof reason === 'string' && reason ? `${userMessage} Motivo: ${reason}.` : userMessage;
}
