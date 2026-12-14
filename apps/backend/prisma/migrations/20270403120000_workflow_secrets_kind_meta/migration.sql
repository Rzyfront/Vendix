-- DATA IMPACT: none (new columns with default; no UPDATE/DELETE)
-- Tables affected: workflow_secrets (additive: kind, meta)
-- Expected row changes: existing rows read kind = 'secret' through the column default
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN IF NOT EXISTS
SET LOCAL lock_timeout = '5s';

ALTER TABLE "workflow_secrets" ADD COLUMN IF NOT EXISTS "kind" VARCHAR(20) NOT NULL DEFAULT 'secret';
ALTER TABLE "workflow_secrets" ADD COLUMN IF NOT EXISTS "meta" JSONB;
