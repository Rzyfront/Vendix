-- QUI-1127 — Partial delivery on dispatch routes.
--
-- DATA IMPACT: none (schema only). Additive: two enums, three nullable/defaulted
-- columns on dispatch_route_stops, four nullable columns on dispatch_note_items,
-- one nullable FK + index. No rows are updated, deleted or backfilled; historical
-- stops keep partial_collection_mode NULL and undelivered_amount 0.
-- Idempotent: safe to re-run.

DO $$ BEGIN
  CREATE TYPE "dispatch_route_partial_collection_enum" AS ENUM ('full', 'delivered_only');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "return_item_disposition_enum" AS ENUM ('restock', 'discard');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "dispatch_route_stops"
  ADD COLUMN IF NOT EXISTS "partial_collection_mode" "dispatch_route_partial_collection_enum",
  ADD COLUMN IF NOT EXISTS "undelivered_amount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "return_dispatch_note_id" INTEGER;

DO $$ BEGIN
  ALTER TABLE "dispatch_route_stops"
    ADD CONSTRAINT "dispatch_route_stops_return_dispatch_note_id_fkey"
    FOREIGN KEY ("return_dispatch_note_id") REFERENCES "dispatch_notes"("id")
    ON DELETE SET NULL ON UPDATE NO ACTION;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "dispatch_route_stops_return_dispatch_note_id_idx"
  ON "dispatch_route_stops" ("return_dispatch_note_id");

ALTER TABLE "dispatch_note_items"
  ADD COLUMN IF NOT EXISTS "return_reason" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "return_reason_note" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "return_disposition" "return_item_disposition_enum",
  ADD COLUMN IF NOT EXISTS "disposition_reason" VARCHAR(255);
