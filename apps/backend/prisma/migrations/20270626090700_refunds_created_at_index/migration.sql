-- QUI-1492 — DATA IMPACT: ninguna fila cambia. Índice para buscar las devoluciones
-- recientes sin recorrerlas todas. CONCURRENTLY y solo en su archivo.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "refunds_created_at_idx" ON "refunds"("created_at");
