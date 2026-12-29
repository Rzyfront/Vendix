-- QUI-1489 — Finalizar la orden sola cuando se valide su pago.
--
-- DATA IMPACT:
--   Tables affected: payment_assistant_settings (+1 columna con valor fijo),
--     tabla nueva payment_order_finishes (vacía).
--   Expected row changes: ninguna. La opción nace apagada en todas las tiendas y
--     no se anota ninguna orden anterior.
--   Destructive operations: none.
--   FK/cascade risk: una FK nueva a stores (RESTRICT), igual que el resto de Pagos.
--   Hot tables: ninguna.
--   Idempotency: IF NOT EXISTS en todo; la FK se crea con guarda.
--   DOWN (manual): ninguno necesario; sin el código nuevo nadie lee estos datos.

ALTER TABLE "payment_assistant_settings"
  ADD COLUMN IF NOT EXISTS "auto_finish_orders" BOOLEAN NOT NULL DEFAULT false;

-- Una fila por orden cuyo pago se validó con la opción encendida.
CREATE TABLE IF NOT EXISTS "payment_order_finishes" (
  "id" SERIAL PRIMARY KEY,
  "store_id" INTEGER NOT NULL,
  "order_id" INTEGER NOT NULL,
  "payment_ref" VARCHAR(60) NOT NULL,
  "source" VARCHAR(20) NOT NULL,
  "channel" VARCHAR(20),
  "validated_by_user_id" INTEGER,
  "validated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "status" VARCHAR(20) NOT NULL DEFAULT 'waiting',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "last_error" VARCHAR(500),
  "next_check_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "locked_until" TIMESTAMPTZ(6),
  "finished_at" TIMESTAMPTZ(6),
  "notified_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "payment_order_finishes_order_id_key" ON "payment_order_finishes" ("order_id");
CREATE INDEX IF NOT EXISTS "payment_order_finishes_status_next_check_at_idx" ON "payment_order_finishes" ("status", "next_check_at");
CREATE INDEX IF NOT EXISTS "payment_order_finishes_store_id_idx" ON "payment_order_finishes" ("store_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_order_finishes_store_id_fkey') THEN
    ALTER TABLE "payment_order_finishes"
      ADD CONSTRAINT "payment_order_finishes_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
