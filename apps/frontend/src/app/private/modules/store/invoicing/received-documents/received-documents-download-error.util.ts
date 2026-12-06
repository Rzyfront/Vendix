import { DEFAULT_ERROR_MESSAGE } from '../../../../../core/utils/error-messages';
import { NETWORK_ERROR_MESSAGE } from '../../../../../core/utils/api-error-handler';
import { parseApiErrorAsync } from '../../../../../core/utils/parse-api-error';

export const RECEIVED_DOWNLOAD_FALLBACK_MESSAGE = 'No se pudo descargar el archivo original.';

export interface ReceivedDownloadFailure {
  message: string;
  /** Número de soporte; solo en errores 5xx. */
  requestId?: string;
}

/**
 * FQ2 (RQ2.9 · D-08) — la descarga pide un `Blob`, así que cuando falla el
 * cuerpo del error llega como `Blob` con JSON y `parseApiError` lo veía vacío.
 * Se lee con `parseApiErrorAsync` y se muestra el mensaje real del servidor; el
 * texto fijo solo se usa si el error no trae nada presentable.
 */
export async function describeReceivedDownloadFailure(
  err: unknown,
): Promise<ReceivedDownloadFailure> {
  const status = (err as { status?: number } | null)?.status ?? 0;
  if (status === 0) return { message: NETWORK_ERROR_MESSAGE };
  const parsed = await parseApiErrorAsync(err);
  const message =
    parsed.userMessage !== DEFAULT_ERROR_MESSAGE
      ? parsed.userMessage
      : RECEIVED_DOWNLOAD_FALLBACK_MESSAGE;
  return status >= 500 && parsed.request_id
    ? { message, requestId: parsed.request_id }
    : { message };
}
