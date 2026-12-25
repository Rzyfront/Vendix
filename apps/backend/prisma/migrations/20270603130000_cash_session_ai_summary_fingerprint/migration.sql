-- QUI-1396: huella de los datos con que se generó el resumen con IA de un cierre.
--
-- DATA IMPACT: ninguna fila cambia. Columna nueva, nula y sin valor por defecto:
-- no reescribe la tabla y el bloqueo dura milisegundos.
ALTER TABLE "cash_register_sessions"
  ADD COLUMN IF NOT EXISTS "ai_summary_fingerprint" VARCHAR(64);
