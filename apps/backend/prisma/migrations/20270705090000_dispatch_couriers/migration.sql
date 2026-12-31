-- Despacho rápido: nombres de domiciliarios guardados por tienda.
--
-- DATA IMPACT:
--   Tables affected: tabla nueva dispatch_couriers (vacía).
--   Expected row changes: ninguna. Las remisiones existentes no se leen ni se tocan.
--   Destructive operations: ninguna.
--   FK/cascade risk: una FK nueva a stores (RESTRICT).
--   Hot tables: stores, solo por la validación de la FK sobre una tabla vacía.
--   Idempotency: IF NOT EXISTS en todo; FK con guarda.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "dispatch_couriers" (
  "id" SERIAL PRIMARY KEY,
  "store_id" INTEGER NOT NULL,
  "name" VARCHAR(255) NOT NULL,
  "normalized_name" VARCHAR(255) NOT NULL,
  "uses_count" INTEGER NOT NULL DEFAULT 0,
  "last_used_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

-- «juan», «Juan » y «JUAN» son una sola fila por tienda.
CREATE UNIQUE INDEX IF NOT EXISTS "dispatch_couriers_store_id_normalized_name_key"
  ON "dispatch_couriers" ("store_id", "normalized_name");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dispatch_couriers_store_id_fkey') THEN
    ALTER TABLE "dispatch_couriers"
      ADD CONSTRAINT "dispatch_couriers_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
