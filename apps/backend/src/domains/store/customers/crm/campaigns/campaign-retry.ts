/** Failures where the provider said no, or was never reached: sending again cannot repeat a message. */
const RETRYABLE_CODES = new Set([
  'RATE_LIMITED',
  'PROVIDER_ERROR',
  'AUTH',
  'CHANNEL_NOT_CONFIGURED',
  'SPEND_LIMIT',
  'INVALID_REQUEST',
  'TEMPLATE_INVALID',
  'WINDOW_CLOSED',
  'template_unavailable',
  'ENQUEUE_FAILED',
]);
/** Email reasons that would fail again, or that never confirmed the send. */
const FINAL_REASONS = new Set([
  'bounce_permanent',
  'bounce_no_email',
  'bounce_suppressed',
  'complaint',
  'invalid_address',
  'send_unconfirmed',
]);
/** Meta: the customer cannot or does not want to receive it. */
const FINAL_META_CODES = new Set(['130472', '131026', '131050']);

/**
 * Whether «Reintentar fallidos» may send this message again (QUI-1482). A
 * message the provider never confirmed (`UNKNOWN`, `TIMEOUT`) may have
 * arrived, so it is not repeated; a bounce already left. Meta answers with
 * its code in brackets when it did reject the message.
 */
export function isRetryableFailure(row: {
  status: string;
  error_code: string | null;
  error_message: string | null;
  status_reason_code: string | null;
}): boolean {
  if (row.status !== 'failed') return false;
  if (row.status_reason_code && FINAL_REASONS.has(row.status_reason_code)) return false;
  const metaCode = /^\[(\d+)\]/.exec(row.error_message ?? '')?.[1];
  if (metaCode && FINAL_META_CODES.has(metaCode)) return false;
  if (RETRYABLE_CODES.has(row.error_code ?? '')) return true;
  return row.error_code === 'UNKNOWN' && !!metaCode;
}
