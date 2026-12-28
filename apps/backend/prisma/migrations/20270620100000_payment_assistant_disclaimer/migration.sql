-- QUI-1464 — Quién aceptó el aviso de responsabilidad del asistente de pagos,
-- cuándo y qué versión.
--
-- DATA IMPACT:
--   Tables affected: payment_disclaimer_acceptances (nueva, vacía).
--   Expected row changes: ninguna. No se inventan aceptaciones: `auto_enabled_at`
--     prueba que se aceptó el texto anterior, no este. A las tiendas con la
--     validación automática activa se les pide de nuevo y, mientras tanto, el
--     asistente solo sugiere.
--   Destructive operations: none.
--   FK/cascade risk: una FK a stores con ON DELETE RESTRICT.
--   Hot tables: ninguna.
--   Idempotency: IF NOT EXISTS en todo.
--   DOWN (manual): ninguno necesario; la tabla sola no afecta nada.

CREATE TABLE IF NOT EXISTS "payment_disclaimer_acceptances" (
  "id"                  SERIAL PRIMARY KEY,
  "store_id"            INTEGER NOT NULL,
  "version"             INTEGER NOT NULL,
  "text"                TEXT NOT NULL,
  "accepted_by_user_id" INTEGER NOT NULL,
  "accepted_at"         TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_disclaimer_acceptances_store_id_fkey"
    FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION
);

CREATE UNIQUE INDEX IF NOT EXISTS "payment_disclaimer_acceptances_store_id_version_key"
  ON "payment_disclaimer_acceptances"("store_id", "version");
