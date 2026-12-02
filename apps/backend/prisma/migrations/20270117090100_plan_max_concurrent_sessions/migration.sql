-- DATA IMPACT:
-- Tables affected:
--   subscription_plans (ADD COLUMN max_concurrent_sessions INTEGER NULL)
--   refresh_tokens     (ADD COLUMN store_id INTEGER NULL,
--                       ADD COLUMN app_type VARCHAR(40) NULL,
--                       ADD COLUMN session_key VARCHAR(64) NULL,
--                       unique index on session_key, index on
--                       (store_id, app_type, revoked))
-- Expected row changes: NONE. Every new column is nullable with no default
--   and no backfill: every existing plan stays unlimited (NULL) and existing
--   sessions are tagged on their next refresh.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE,
--   no UPDATE.
-- FK/cascade risk: none; no FK is added or touched.
-- Idempotency: ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS.
-- Approval: QUI-1093 (Rafael, 2026-12-02: concurrent session cap per plan).
--
-- WHY
-- A plan can cap how many people use the store administration app at the
-- same time (Vendix Impulsa = 1). A session is one device: one refresh_tokens
-- row. The row now records the store and app it is open in, and an opaque
-- session key that the access token carries, so a session the owner closes
-- is rejected on its very next request.

ALTER TABLE "subscription_plans"
  ADD COLUMN IF NOT EXISTS "max_concurrent_sessions" INTEGER NULL;

COMMENT ON COLUMN "subscription_plans"."max_concurrent_sessions" IS
  'QUI-1093: max STORE_ADMIN device sessions open at the same time per store; NULL = unlimited.';

ALTER TABLE "refresh_tokens"
  ADD COLUMN IF NOT EXISTS "store_id" INTEGER NULL;

ALTER TABLE "refresh_tokens"
  ADD COLUMN IF NOT EXISTS "app_type" VARCHAR(40) NULL;

ALTER TABLE "refresh_tokens"
  ADD COLUMN IF NOT EXISTS "session_key" VARCHAR(64) NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "refresh_tokens_session_key_key"
  ON "refresh_tokens"("session_key");

CREATE INDEX IF NOT EXISTS "refresh_tokens_store_id_app_type_revoked_idx"
  ON "refresh_tokens"("store_id", "app_type", "revoked");
