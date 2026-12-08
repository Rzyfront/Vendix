import {
  parseApiError,
  readApiErrorRequestId,
  readInsufficientStockItems,
  withApiErrorReference,
} from '../../../../../../core/utils/parse-api-error';
import { formatStockShortageSummary } from '../../../../../../core/utils/stock-shortage.util';
import type { KitchenMutationError } from '../services/kitchen-tickets.service';

/**
 * Operator message for a failed kitchen mutation (fire, preview, deliver),
 * shared by the table session page and the station attention (QUI-1192). It
 * mirrors the KDS board's `onMutationError` so the operator gets a SPECIFIC
 * message instead of a generic "Error al …":
 *   - plain string error → shown as-is (network/auth path);
 *   - stock shortage details → every missing product listed;
 *   - `KitchenMutationError.code` → looked up in `ERROR_MESSAGES`
 *     (parseApiError falls back to DEFAULT_ERROR_MESSAGE);
 *   - anything else → its message or a generic fallback.
 * The request id is quoted back when the error kept it; never invented.
 */
export function kitchenMutationErrorText(err: unknown): string {
  if (typeof err === 'string') return err;
  const structured =
    typeof err === 'object' && err !== null
      ? (err as Partial<KitchenMutationError>)
      : null;
  const requestId = readApiErrorRequestId(err);
  const shortages = readInsufficientStockItems(structured?.details);
  if (shortages.length) {
    return withApiErrorReference(formatStockShortageSummary(shortages), requestId);
  }
  if (structured?.code) {
    const parsed = parseApiError({ error: { error_code: structured.code } });
    return withApiErrorReference(parsed.userMessage, requestId);
  }
  return withApiErrorReference(
    structured?.message ?? 'Error al actualizar el estado en cocina',
    requestId,
  );
}
