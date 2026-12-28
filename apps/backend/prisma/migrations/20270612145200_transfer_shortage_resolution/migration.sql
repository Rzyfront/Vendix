-- QUI-1452 · Traslado incompleto: qué pasa con lo que falta.
--
-- DATA IMPACT:
-- Tables affected: stock_transfer_items (5 columnas nuevas con default constante),
--   stock_transfer_events (tabla nueva, vacía), notification_type_enum (+1 valor).
-- Expected row changes: none. Las filas existentes quedan en 0.
-- Destructive operations: none
-- FK/cascade risk: el historial no se borra en cascada: el traslado con historial
--   no se puede eliminar (RESTRICT); línea, usuario y remisión quedan en NULL.
-- Idempotency: CREATE TYPE guardado, IF NOT EXISTS y ADD VALUE IF NOT EXISTS.

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'transfer_event_type_enum') THEN
    CREATE TYPE "transfer_event_type_enum" AS ENUM ('received', 'resend_requested', 'resent', 'returned', 'lost', 'recovered');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'transfer_loss_bearer_enum') THEN
    CREATE TYPE "transfer_loss_bearer_enum" AS ENUM ('sender', 'receiver');
  END IF;
END $$;

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'stock_transfer_shortage';

ALTER TABLE "stock_transfer_items"
  ADD COLUMN IF NOT EXISTS "quantity_returned" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "quantity_resend_requested" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "quantity_resent" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "quantity_replaced" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "quantity_recovered" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "stock_transfer_events" (
  "id" SERIAL NOT NULL,
  "stock_transfer_id" INTEGER NOT NULL,
  "stock_transfer_item_id" INTEGER,
  "event_type" "transfer_event_type_enum" NOT NULL,
  "quantity" INTEGER NOT NULL,
  "unit_cost" DECIMAL(18,6) NOT NULL DEFAULT 0,
  "loss_bearer" "transfer_loss_bearer_enum",
  "reason" TEXT,
  "serial_numbers" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "quantity_recovered" INTEGER NOT NULL DEFAULT 0,
  "recovers_event_id" INTEGER,
  "dispatch_note_id" INTEGER,
  "created_by_user_id" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "stock_transfer_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stock_transfer_events_stock_transfer_id_fkey" FOREIGN KEY ("stock_transfer_id") REFERENCES "stock_transfers"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "stock_transfer_events_stock_transfer_item_id_fkey" FOREIGN KEY ("stock_transfer_item_id") REFERENCES "stock_transfer_items"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
  CONSTRAINT "stock_transfer_events_recovers_event_id_fkey" FOREIGN KEY ("recovers_event_id") REFERENCES "stock_transfer_events"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "stock_transfer_events_dispatch_note_id_fkey" FOREIGN KEY ("dispatch_note_id") REFERENCES "dispatch_notes"("id") ON DELETE SET NULL ON UPDATE NO ACTION,
  CONSTRAINT "stock_transfer_events_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION
);

-- lock-audit-ok: tabla recién creada y vacía.
CREATE INDEX IF NOT EXISTS "stock_transfer_events_stock_transfer_id_created_at_idx" ON "stock_transfer_events"("stock_transfer_id", "created_at");
-- lock-audit-ok: tabla recién creada y vacía.
CREATE INDEX IF NOT EXISTS "stock_transfer_events_stock_transfer_item_id_idx" ON "stock_transfer_events"("stock_transfer_item_id");
