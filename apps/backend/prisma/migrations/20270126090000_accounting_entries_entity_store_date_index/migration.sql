-- DATA IMPACT:
-- Table affected: accounting_entries; no row changes, backfill, data rewrite or FK changes.
-- Purpose: F1 (fiscales) M2 — store reads under fiscal_scope ORGANIZATION filter
-- accounting_entries by (accounting_entity_id, store_id, entry_date).
-- Destructive operations: none. Existing writes remain allowed during index build.
-- Idempotency: IF NOT EXISTS. An interrupted INVALID index needs separate operator review.
-- This file must contain exactly ONE SQL statement: PostgreSQL simple-query batches
-- otherwise form an implicit transaction incompatible with CONCURRENTLY.
-- Approval: approved F1 plan (fiscal modules); automatic migrate deploy. Not executed here.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "accounting_entries_accounting_entity_id_store_id_entry_date_idx" ON "accounting_entries"("accounting_entity_id", "store_id", "entry_date");
