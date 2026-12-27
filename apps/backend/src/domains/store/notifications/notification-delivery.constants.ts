export const DELIVERY_BATCH = 20;
export const DELIVERY_MAX_ATTEMPTS = 5;
/** Espera antes de los intentos 2..5 (minutos): 1m, 5m, 30m, 2h. */
export const DELIVERY_BACKOFF_MINUTES = [1, 5, 30, 120];
/**
 * Lease del claim: mientras un worker procesa la fila, `next_attempt_at` queda
 * en el futuro. Si el worker muere, la fila vuelve a estar disponible al vencer.
 */
export const DELIVERY_LEASE_MINUTES = 10;
/** Un ciclo drena lotes seguidos hasta vaciar la cola o gastar este tiempo. */
export const DELIVERY_CYCLE_BUDGET_MS = 50_000;
