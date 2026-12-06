-- Ticket B (agenda híbrida): additive only.
-- DATA IMPACT:
-- Tables affected: products (new nullable column), enum booking_mode_enum (new label)
-- Expected row changes: none (no UPDATE/DELETE; existing services keep provider_required / free_booking and a NULL capacity = unlimited, the current behavior)
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD VALUE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS

ALTER TYPE "booking_mode_enum" ADD VALUE IF NOT EXISTS 'hybrid';

ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "booking_slot_capacity" INTEGER;
