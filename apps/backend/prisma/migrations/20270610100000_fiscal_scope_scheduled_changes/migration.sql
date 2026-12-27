-- QUI-1451: cambio de modo fiscal programado para el primer día del mes siguiente.
-- Guarda qué se pidió (modo, tienda principal, NIT), quién lo pidió y cómo terminó.
--
-- DATA IMPACT:
--   Tables affected: fiscal_scope_scheduled_changes (tabla nueva, nace vacía).
--   Expected row changes: 0. Sin DML.
--   Destructive operations: ninguna.
--   FK/cascade risk: ninguno; organización y solicitante con RESTRICT, tienda principal
--     y quien cancela con SET NULL. Nunca borra datos de negocio.
--   Idempotency: IF NOT EXISTS y restricciones protegidas con pg_constraint.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "fiscal_scope_scheduled_changes" (
  "id" SERIAL PRIMARY KEY,
  "organization_id" INTEGER NOT NULL,
  "target_scope" "fiscal_scope_enum" NOT NULL,
  "scheduled_for" DATE NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'pending',
  "principal_store_id" INTEGER,
  "nit" VARCHAR(20),
  "reason" TEXT,
  "requested_by_user_id" INTEGER NOT NULL,
  "reminder_sent_at" TIMESTAMP(6),
  "blocked_notified_at" TIMESTAMP(6),
  "last_attempt_at" TIMESTAMP(6),
  "last_blockers" JSONB,
  "applied_at" TIMESTAMP(6),
  "audit_log_id" INTEGER,
  "failed_at" TIMESTAMP(6),
  "cancelled_at" TIMESTAMP(6),
  "cancelled_by_user_id" INTEGER,
  "created_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fiscal_scope_scheduled_changes_status_chk') THEN
    ALTER TABLE "fiscal_scope_scheduled_changes"
      ADD CONSTRAINT "fiscal_scope_scheduled_changes_status_chk"
      CHECK ("status" IN ('pending', 'applied', 'cancelled', 'failed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fiscal_scope_scheduled_changes_organization_fkey') THEN
    ALTER TABLE "fiscal_scope_scheduled_changes"
      ADD CONSTRAINT "fiscal_scope_scheduled_changes_organization_fkey"
      FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fiscal_scope_scheduled_changes_principal_store_fkey') THEN
    ALTER TABLE "fiscal_scope_scheduled_changes"
      ADD CONSTRAINT "fiscal_scope_scheduled_changes_principal_store_fkey"
      FOREIGN KEY ("principal_store_id") REFERENCES "stores"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fiscal_scope_scheduled_changes_requested_by_fkey') THEN
    ALTER TABLE "fiscal_scope_scheduled_changes"
      ADD CONSTRAINT "fiscal_scope_scheduled_changes_requested_by_fkey"
      FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fiscal_scope_scheduled_changes_cancelled_by_fkey') THEN
    ALTER TABLE "fiscal_scope_scheduled_changes"
      ADD CONSTRAINT "fiscal_scope_scheduled_changes_cancelled_by_fkey"
      FOREIGN KEY ("cancelled_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE NO ACTION;
  END IF;
END $$;

-- Una organización tiene como mucho un cambio pendiente.
CREATE UNIQUE INDEX IF NOT EXISTS "fiscal_scope_scheduled_changes_one_pending_uidx"
  ON "fiscal_scope_scheduled_changes"("organization_id") WHERE "status" = 'pending';
CREATE INDEX IF NOT EXISTS "fiscal_scope_scheduled_changes_status_date_idx"
  ON "fiscal_scope_scheduled_changes"("status", "scheduled_for");
CREATE INDEX IF NOT EXISTS "fiscal_scope_scheduled_changes_org_created_idx"
  ON "fiscal_scope_scheduled_changes"("organization_id", "created_at" DESC);
