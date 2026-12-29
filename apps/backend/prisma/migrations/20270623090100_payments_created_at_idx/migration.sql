-- QUI-1488 — DATA IMPACT: ninguna fila cambia. Índice para buscar las
-- transferencias recientes sin recorrer todos los pagos. CONCURRENTLY y solo en
-- su archivo: no bloquea los cobros mientras se crea.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "payments_created_at_idx" ON "payments" ("created_at");
