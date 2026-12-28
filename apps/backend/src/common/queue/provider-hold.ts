/**
 * QUI-1478: `ai-embedding` is paused on purpose while the AI provider refuses
 * the key or the balance. The value is `{ code, since, at }`. While it exists
 * the queue is waiting, not stuck: the monitoring bot already sent the
 * provider's own alert and must not add «the queue is not processing».
 */
export const PROVIDER_HOLD_KEY = 'ai:provider-health:hold:ai-embedding';
export const PROVIDER_HOLD_QUEUE = 'ai-embedding';

/**
 * Set while the main AI provider is down for good (key or balance); the value
 * is the group key of its alert. Every other AI failure is counted in that
 * alert instead of opening its own. It expires by itself if nobody renews it.
 */
export const PROVIDER_OUTAGE_KEY = 'ai:provider-health:outage';
export const PROVIDER_OUTAGE_TTL_SECONDS = 15 * 60;
