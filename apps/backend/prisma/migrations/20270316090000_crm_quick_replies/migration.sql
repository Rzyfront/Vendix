-- QUI-1218: respuestas rápidas del buzón del CRM.
--
-- DATA IMPACT:
--   Tables affected: 1 tabla NUEVA (crm_quick_replies).
--   Expected row changes: 0. No DML.
--   Destructive operations: ninguna. Sin DROP, UPDATE, DELETE ni TRUNCATE.
--   FK/cascade risk: crm_quick_replies.store_id -> stores ON DELETE RESTRICT.
--   Idempotency: CREATE TABLE/INDEX IF NOT EXISTS y FK protegida con pg_constraint.

CREATE TABLE IF NOT EXISTS "crm_quick_replies" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "title" VARCHAR(80) NOT NULL,
  "shortcut" VARCHAR(40) NOT NULL,
  "body" TEXT NOT NULL,
  "category" VARCHAR(60),
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "crm_quick_replies_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "crm_quick_replies_store_id_shortcut_key" ON "crm_quick_replies"("store_id", "shortcut");
CREATE INDEX IF NOT EXISTS "crm_quick_replies_store_id_is_active_idx" ON "crm_quick_replies"("store_id", "is_active");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'crm_quick_replies_store_id_fkey') THEN
    ALTER TABLE "crm_quick_replies" ADD CONSTRAINT "crm_quick_replies_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
