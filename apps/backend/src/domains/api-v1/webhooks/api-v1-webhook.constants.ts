import { createHash } from 'crypto';
import type { ApiKeyEnvironment } from '../../store/integrations/api-keys/api-key.constants';
import type { V1Document } from '../fiscal/api-v1-documents.service';

/**
 * Events a partner can subscribe to (post-piloto F4). Public contract: values
 * are only added, never renamed or removed without a new version.
 *  - `document.issued`: the document was transmitted to the DIAN and has a
 *    verdict (sent right before `document.accepted` / `document.rejected`).
 *  - `document.accepted` / `document.rejected`: the DIAN's verdict.
 *  - `document.radian_event`: a RADIAN event of the document was accepted.
 */
export const API_V1_WEBHOOK_EVENTS = [
  'document.issued',
  'document.accepted',
  'document.rejected',
  'document.radian_event',
] as const;
export type ApiV1WebhookEvent = (typeof API_V1_WEBHOOK_EVENTS)[number];

/** Active subscriptions per store and environment. */
export const API_V1_WEBHOOK_MAX_ACTIVE = 10;

export const API_V1_WEBHOOK_SECRET_PREFIX = 'whsec_';

/** Attempts per delivery (the first one plus five retries). */
export const API_V1_WEBHOOK_MAX_ATTEMPTS = 6;
/** Delay before attempt 2..6 (minutes): 1m, 5m, 30m, 2h, 12h. */
export const API_V1_WEBHOOK_BACKOFF_MINUTES = [1, 5, 30, 120, 720] as const;
/** Attempts kept in `attempt_log` (newest first). */
export const API_V1_WEBHOOK_ATTEMPT_LOG_MAX = 10;
/** Deliveries claimed per batch. */
export const API_V1_WEBHOOK_BATCH = 20;
/**
 * A claimed delivery is reclaimable after this long (crashed worker). Longer
 * than a whole batch at the transport deadline (20 × 10 s), so another worker
 * never reclaims a delivery of a batch still being sent.
 */
export const API_V1_WEBHOOK_LOCK_MS = 5 * 60_000;
/** A dispatch cycle stops claiming new batches after this long. */
export const API_V1_WEBHOOK_CYCLE_BUDGET_MS = 25_000;
/** Error / response text stored on a delivery is cut to this. */
export const API_V1_WEBHOOK_STORED_TEXT_MAX = 500;
/** Deliveries listed by `GET /v1/webhooks/:id/deliveries` at most. */
export const API_V1_WEBHOOK_DELIVERIES_MAX = 50;

/** Same signature header as Flujos webhooks (`t=<unix>,v1=<hex>`). */
export const API_V1_WEBHOOK_HEADERS = {
  signature: 'X-Vendix-Signature',
  event: 'X-Vendix-Event',
  eventId: 'X-Vendix-Event-Id',
  delivery: 'X-Vendix-Delivery',
  test: 'X-Vendix-Test',
} as const;

/** Public RADIAN event shape inside `data.radian_event`. */
export interface V1RadianEvent {
  id: number;
  event_code: string;
  cude: string | null;
  status: string;
  issued_at: string | null;
}

/** Body POSTed to the partner. `id` is the event id (stable across retries). */
export interface ApiV1WebhookBody {
  id: string;
  type: ApiV1WebhookEvent;
  api_version: 'v1';
  created_at: string;
  environment: ApiKeyEnvironment;
  /** `true` only for events of simulated documents (`vdx_test_` keys). */
  test: boolean;
  data: { document: V1Document; radian_event?: V1RadianEvent };
}

/**
 * Deterministic event id: the same business event (environment, store,
 * document, type and, for RADIAN, the event row) always gets the same id, so
 * a repeated internal signal never becomes a second delivery (unique
 * `(subscription_id, event_id)`) and the receiver can dedupe on it.
 */
export function webhookEventId(parts: {
  environment: ApiKeyEnvironment;
  store_id: number;
  type: ApiV1WebhookEvent;
  document_id: number | string;
  extra?: string | number | null;
}): string {
  const raw = [
    'v1',
    parts.environment,
    parts.store_id,
    parts.type,
    parts.document_id,
    parts.extra ?? '',
  ].join('|');
  return `evt_${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
}
