-- QUI-1484: la comanda sale sola donde está la impresora. Cola durable de comandas
-- y el equipo que las imprime cuando la tienda no usa Vendix Print.
--
-- DATA IMPACT:
--   Tables affected: kitchen_print_tasks, kitchen_print_devices (nuevas y vacías).
--   Expected row changes: ninguna fila existente cambia.
--   Destructive operations: ninguna.
--   FK/cascade risk: FKs salientes a stores con RESTRICT; ninguna CASCADE. Las
--     tablas están vacías: crear las FKs no recorre datos.
--   Idempotency: IF NOT EXISTS y guarda por pg_constraint.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "kitchen_print_tasks" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "order_id" INTEGER NOT NULL,
    "kitchen_ticket_id" INTEGER NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "document_id" VARCHAR(120) NOT NULL,
    "item_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
    "print_job_ids" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claim_id" VARCHAR(36),
    "lease_expires_at" TIMESTAMP(6),
    "error_code" VARCHAR(40),
    "error_message" VARCHAR(500),
    "requested_by" INTEGER,
    "queued_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "alerted_at" TIMESTAMP(6),
    "printed_at" TIMESTAMP(6),
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kitchen_print_tasks_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "kitchen_print_devices" (
    "id" SERIAL NOT NULL,
    "store_id" INTEGER NOT NULL,
    "device_key" VARCHAR(64) NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "last_seen_at" TIMESTAMP(6),
    "marked_by" INTEGER,
    "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kitchen_print_devices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "kitchen_print_tasks_store_id_document_id_key"
  ON "kitchen_print_tasks" ("store_id", "document_id");
CREATE INDEX IF NOT EXISTS "kitchen_print_tasks_store_id_status_id_idx"
  ON "kitchen_print_tasks" ("store_id", "status", "id");
CREATE INDEX IF NOT EXISTS "kitchen_print_tasks_status_updated_at_idx"
  ON "kitchen_print_tasks" ("status", "updated_at");
CREATE INDEX IF NOT EXISTS "kitchen_print_tasks_kitchen_ticket_id_idx"
  ON "kitchen_print_tasks" ("kitchen_ticket_id");
CREATE INDEX IF NOT EXISTS "kitchen_print_tasks_store_id_order_id_idx"
  ON "kitchen_print_tasks" ("store_id", "order_id");
CREATE INDEX IF NOT EXISTS "kitchen_print_tasks_created_at_idx"
  ON "kitchen_print_tasks" ("created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "kitchen_print_devices_store_id_key"
  ON "kitchen_print_devices" ("store_id");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kitchen_print_tasks_store_id_fkey') THEN
    ALTER TABLE "kitchen_print_tasks" ADD CONSTRAINT "kitchen_print_tasks_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'kitchen_print_devices_store_id_fkey') THEN
    ALTER TABLE "kitchen_print_devices" ADD CONSTRAINT "kitchen_print_devices_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
