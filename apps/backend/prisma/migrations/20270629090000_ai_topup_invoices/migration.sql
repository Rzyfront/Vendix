-- QUI-1502 — Factura electrónica de las recargas de IA.
--
-- DATA IMPACT:
--   Tables affected: tabla nueva ai_topup_invoices (vacía).
--   Expected row changes: ninguna. Las recargas ya cobradas no se anotan: salen
--     en una lista para que el superadministrador decida.
--   Destructive operations: none.
--   FK/cascade risk: una FK nueva a store_ai_topups (RESTRICT).
--   Hot tables: ninguna.
--   Idempotency: IF NOT EXISTS en todo; FK y CHECK con guarda.
--   DOWN (manual): ninguno necesario; sin el código nuevo nadie lee la tabla.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "ai_topup_invoices" (
  "id" SERIAL PRIMARY KEY,
  "topup_id" INTEGER NOT NULL,
  "state" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "vat" VARCHAR(20),
  "emission" INTEGER NOT NULL DEFAULT 1,
  "transmission_id" INTEGER,
  "credit_note_id" INTEGER,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "next_attempt_at" TIMESTAMPTZ(6),
  "locked_until" TIMESTAMPTZ(6),
  "last_error" VARCHAR(500),
  "payment_registered_at" TIMESTAMPTZ(6),
  "delivered_at" TIMESTAMPTZ(6),
  "decided_by_user_id" INTEGER,
  "decided_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

-- Una recarga, una factura.
CREATE UNIQUE INDEX IF NOT EXISTS "ai_topup_invoices_topup_id_key" ON "ai_topup_invoices" ("topup_id");
CREATE INDEX IF NOT EXISTS "ai_topup_invoices_next_attempt_at_idx" ON "ai_topup_invoices" ("next_attempt_at");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_topup_invoices_topup_id_fkey') THEN
    ALTER TABLE "ai_topup_invoices"
      ADD CONSTRAINT "ai_topup_invoices_topup_id_fkey"
      FOREIGN KEY ("topup_id") REFERENCES "store_ai_topups"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_topup_invoices_state_chk') THEN
    ALTER TABLE "ai_topup_invoices"
      ADD CONSTRAINT "ai_topup_invoices_state_chk"
      CHECK ("state" IN ('pending', 'issued', 'attention', 'credit_pending', 'credited',
                         'credit_attention', 'cancelled', 'skipped'));
  END IF;
END $$;
