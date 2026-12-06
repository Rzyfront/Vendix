-- DATA IMPACT:
-- Tables affected:
--   api_v1_idempotency_keys (CREATE TABLE, empty)
-- Expected row changes: NONE. The table is new and starts empty.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE,
--   no UPDATE.
-- FK/cascade risk: one FK api_v1_idempotency_keys.store_id -> stores.id with
--   ON DELETE RESTRICT (no cascade). No existing FK is touched.
-- Idempotency: CREATE TABLE IF NOT EXISTS / CREATE (UNIQUE) INDEX IF NOT EXISTS /
--   guarded ADD CONSTRAINT.
-- Scope: plan odd/tasks/vendix-factura-api.md, F-B «Migraciones: solo B1».
--   B2 (`/v1` invoices and notes) is the consumer of this table; it lives in
--   B1 because B1 is the only PR of F-B allowed to migrate (DECISIONES.md,
--   2026-12-03 · F-B · idempotencia). Additive and empty: nothing reads or
--   writes it until B2 is merged.
--
-- WHY
-- `/api/v1` creates invoices and credit/debit notes with an `Idempotency-Key`.
-- The same key with the same body returns the same document; with another body
-- it answers 409. Invoices already dedupe by `client_request_id`, but nothing
-- stores the request body's hash, and notes have no idempotency at all. One row
-- per (store, key environment, resource, key) keeps the hash and the document.

CREATE TABLE IF NOT EXISTS "api_v1_idempotency_keys" (
  "id"              SERIAL       NOT NULL,
  "store_id"        INTEGER      NOT NULL,
  "environment"     "api_key_environment_enum" NOT NULL,
  "resource"        VARCHAR(32)  NOT NULL,
  "idempotency_key" VARCHAR(80)  NOT NULL,
  "request_hash"    CHAR(64)     NOT NULL,
  "status"          VARCHAR(16)  NOT NULL DEFAULT 'pending',
  "document_id"     INTEGER      NULL,
  "api_key_id"      INTEGER      NULL,
  "created_at"      TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"      TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "api_v1_idempotency_keys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "api_v1_idempotency_keys_scope_key"
  ON "api_v1_idempotency_keys" ("store_id", "environment", "resource", "idempotency_key");

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'api_v1_idempotency_keys_store_id_fkey'
  ) THEN
    ALTER TABLE "api_v1_idempotency_keys"
      ADD CONSTRAINT "api_v1_idempotency_keys_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id")
      ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;
