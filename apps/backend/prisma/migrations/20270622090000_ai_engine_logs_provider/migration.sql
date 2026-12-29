-- QUI-1474 · Quién atendió cada llamada de IA detrás del enrutador de modelos.
--
-- DATA IMPACT:
-- Tables affected: ai_engine_logs
-- Expected row changes: 0 (columna nueva, opcional; las filas viejas quedan en NULL)
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN IF NOT EXISTS
-- Approval: pedida por QUI-1474

SET LOCAL lock_timeout = '5s';

ALTER TABLE "ai_engine_logs" ADD COLUMN IF NOT EXISTS "provider" VARCHAR(80);
