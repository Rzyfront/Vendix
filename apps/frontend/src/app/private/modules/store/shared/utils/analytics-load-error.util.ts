import {
  isPresentableApiMessage,
  parseApiError,
} from '../../../../../core/utils/parse-api-error';

export interface AnalyticsLoadError {
  /** Text for the toast. */
  message: string;
  /**
   * The API rejected the query itself (400 validation, e.g. an inverted range):
   * no period was served, so the screen still holds the previous one's figures.
   */
  rejectedQuery: boolean;
}

/**
 * Toast text for a failed analytics load (QUI-1018).
 *
 * A 400 validation error carries its reason in `details.validationErrors`. It
 * is shown only when it reads as Spanish product copy: class-validator texts
 * are mostly English and written for developers (`parseApiError` leaves them
 * out for the same reason), so anything else falls back to `fallback`.
 */
export function describeAnalyticsLoadError(
  err: unknown,
  fallback: string,
): AnalyticsLoadError {
  const parsed = parseApiError(err);
  if (parsed.errorCode !== 'SYS_VALIDATION_001') {
    return { message: fallback, rejectedQuery: false };
  }
  const reasons: unknown = parsed.details?.validationErrors;
  const reason: unknown = Array.isArray(reasons) ? reasons[0] : undefined;
  return {
    message: isPresentableApiMessage(reason) ? reason.trim() : fallback,
    rejectedQuery: true,
  };
}
