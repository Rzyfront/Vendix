import { NETWORK_ERROR_MESSAGE } from './api-error-handler';
import { DEFAULT_ERROR_MESSAGE } from './error-messages';
import {
  parseApiError,
  type ApiMissingItem,
  type ApiSuggestedAction,
} from './parse-api-error';

/**
 * FQ2 (RQ2.9) · Un error HTTP listo para pintar en un banner o toast.
 *
 * Reúne lo que las pantallas fiscales necesitan y repetían a mano: el mensaje
 * real del código (o el texto fijo de la pantalla si el error no trae nada
 * presentable), su acción sugerida, la lista «qué falta» y, solo en 5xx, el
 * número de soporte.
 */
export interface ApiErrorView {
  message: string;
  suggestedAction: ApiSuggestedAction | null;
  missing: ApiMissingItem[];
  /** Solo en errores 5xx; `null` en el resto. */
  requestId: string | null;
  status: number;
}

export function toApiErrorView(err: unknown, fallback: string): ApiErrorView {
  const status = (err as { status?: number } | null)?.status ?? 0;
  if (status === 0) {
    return {
      message: NETWORK_ERROR_MESSAGE,
      suggestedAction: null,
      missing: [],
      requestId: null,
      status,
    };
  }
  const parsed = parseApiError(err);
  return {
    message:
      parsed.userMessage !== DEFAULT_ERROR_MESSAGE ? parsed.userMessage : fallback,
    suggestedAction: parsed.suggestedAction ?? null,
    missing: parsed.missing ?? [],
    requestId: status >= 500 ? (parsed.request_id ?? null) : null,
    status,
  };
}
