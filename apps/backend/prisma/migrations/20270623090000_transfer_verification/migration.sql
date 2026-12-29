-- QUI-1488 — Toda transferencia queda «Por verificar» hasta que llegue al banco.
--
-- DATA IMPACT:
--   Tables affected: payment_validation_records (+2 columnas), tabla nueva
--     transfer_verification_rollout (1 fila), notification_type_enum
--     (+ 'payment_not_seen').
--   Expected row changes: ninguna fila existente cambia. Se inserta UNA fila en
--     la tabla nueva: desde cuándo se verifican las transferencias. Los pagos
--     anteriores no cambian de estado ni generan alertas.
--   Destructive operations: none.
--   FK/cascade risk: none (sin FKs nuevas).
--   Hot tables: ninguna.
--   Enum: ADD VALUE IF NOT EXISTS, no se usa en esta misma migración.
--   Idempotency: IF NOT EXISTS / ON CONFLICT DO NOTHING en todo.
--   DOWN (manual): ninguno necesario; sin el código nuevo nadie lee estos datos.

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'payment_not_seen';

ALTER TABLE "payment_validation_records"
  -- El dinero ya estaba cobrado: verificar no lo movió y revertir tampoco.
  ADD COLUMN IF NOT EXISTS "collected" BOOLEAN NOT NULL DEFAULT false,
  -- Cuándo se avisó «No hemos visto este pago en el banco» (una sola vez).
  ADD COLUMN IF NOT EXISTS "alerted_at" TIMESTAMPTZ(6);

CREATE TABLE IF NOT EXISTS "transfer_verification_rollout" (
  "id" INTEGER PRIMARY KEY DEFAULT 1,
  "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "transfer_verification_rollout_single_row" CHECK ("id" = 1)
);

INSERT INTO "transfer_verification_rollout" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
