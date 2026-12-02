-- DATA IMPACT:
-- Tables affected:
--   notifications               (ADD COLUMN scope NOT NULL DEFAULT 'store';
--                                backfill scope = 'platform' on rows with
--                                store_id IS NULL; ADD CHECK; 3 new indexes)
--   platform_push_subscriptions (CREATE TABLE, no rows)
-- Expected row changes: only the existing super-admin rows (store_id IS NULL,
--   today written by the PQR listener) get scope = 'platform'. Every row with
--   store_id keeps the default 'store'. No row is deleted.
-- Destructive operations: NONE. No DROP, no TRUNCATE, no CASCADE, no DELETE.
-- FK/cascade risk: the new FK platform_push_subscriptions.user_id -> users uses
--   ON DELETE CASCADE (same as push_subscriptions.user_id); it only removes a
--   user's own push endpoints, never business data. No existing FK is touched.
-- Idempotency: every step is guarded (pg_type, IF NOT EXISTS, pg_constraint);
--   the backfill WHERE excludes rows already migrated, so a re-run updates 0.
-- Approval: QUI-658 (explicit notification scope + platform feed).
--
-- WHY
-- "Platform" notifications were only a convention (store_id NULL + JSON data)
-- and nobody could read them: every feed filtered by the token's store. The
-- explicit scope column lets the super-admin feed query scope = 'platform'
-- (covered by the new indexes) and the CHECK makes it impossible for any
-- emitter to write a platform row with a store or a store row without one.

-- 1) Enum
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'notification_scope_enum') THEN
    CREATE TYPE "notification_scope_enum" AS ENUM ('store', 'platform');
  END IF;
END $$;

-- 2) Column (constant DEFAULT: no table rewrite on PG >= 11)
ALTER TABLE "notifications"
  ADD COLUMN IF NOT EXISTS "scope" "notification_scope_enum" NOT NULL DEFAULT 'store';

-- 3) Non-destructive backfill: existing super-admin rows become platform rows.
UPDATE "notifications"
SET "scope" = 'platform'
WHERE "store_id" IS NULL
  AND "scope" <> 'platform';

-- 4) Consistency CHECK: scope and store_id can never disagree.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'notifications_scope_store_consistency_chk'
  ) THEN
    ALTER TABLE "notifications"
      ADD CONSTRAINT "notifications_scope_store_consistency_chk"
      CHECK (
        ("scope" = 'store' AND "store_id" IS NOT NULL)
        OR ("scope" = 'platform' AND "store_id" IS NULL)
      );
  END IF;
END $$;

-- 5) Indexes for the platform feed (names match Prisma's @@index convention)
CREATE INDEX IF NOT EXISTS "notifications_scope_is_read_idx"
  ON "notifications"("scope", "is_read");
CREATE INDEX IF NOT EXISTS "notifications_scope_created_at_idx"
  ON "notifications"("scope", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "notifications_scope_severity_is_read_idx"
  ON "notifications"("scope", "severity", "is_read");

-- 6) Super-admin Web Push subscriptions (no store)
CREATE TABLE IF NOT EXISTS "platform_push_subscriptions" (
  "id"         SERIAL       NOT NULL,
  "user_id"    INTEGER      NOT NULL,
  "endpoint"   TEXT         NOT NULL,
  "p256dh"     TEXT         NOT NULL,
  "auth"       TEXT         NOT NULL,
  "user_agent" VARCHAR(512),
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_push_subscriptions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "platform_push_subscriptions_user_id_idx"
  ON "platform_push_subscriptions"("user_id");
CREATE UNIQUE INDEX IF NOT EXISTS "platform_push_subscriptions_user_id_endpoint_key"
  ON "platform_push_subscriptions"("user_id", "endpoint");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'platform_push_subscriptions_user_id_fkey'
  ) THEN
    ALTER TABLE "platform_push_subscriptions"
      ADD CONSTRAINT "platform_push_subscriptions_user_id_fkey"
      FOREIGN KEY ("user_id") REFERENCES "users"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
