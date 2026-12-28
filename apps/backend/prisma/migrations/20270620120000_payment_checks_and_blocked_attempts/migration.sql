-- QUI-1462 — consultas «¿entró este pago?» e intentos frenados.
--
-- DATA IMPACT:
--   * Crea dos tablas vacías: `payment_checks` y `payment_blocked_attempts`.
--     No se inventa historia: ambas empiezan en cero.
--   * Inserta UN permiso (`store:payments:check`) y lo concede a los roles de
--     sistema owner, admin y manager (organization_id NULL). Supervisor, cajero
--     y mesero no lo reciben por defecto.
--   * No modifica ni borra filas existentes. Repetible.

SET LOCAL lock_timeout = '5s';

-- 1. Quién preguntó, por dónde y qué se le respondió -----------------------------
CREATE TABLE IF NOT EXISTS "payment_checks" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "user_id" INTEGER NOT NULL,
  "channel" VARCHAR(20) NOT NULL,
  "attachment_id" VARCHAR(100),
  "receipt_sha256" VARCHAR(64),
  "analysis_id" INTEGER,
  "payment_ref" VARCHAR(60),
  "amount" DECIMAL(14,2),
  "asked_at" TIMESTAMPTZ(6),
  "window_from" TIMESTAMPTZ(6),
  "window_to" TIMESTAMPTZ(6),
  "status" VARCHAR(20) NOT NULL,
  "answer" JSONB NOT NULL,
  "notice_id" INTEGER,
  "follow_up_until" TIMESTAMPTZ(6),
  "settled_at" TIMESTAMPTZ(6),
  "applied_payment_ref" VARCHAR(60),
  "applied_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "payment_checks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "payment_checks_store_id_created_at_idx" ON "payment_checks"("store_id", "created_at");
CREATE INDEX IF NOT EXISTS "payment_checks_store_id_receipt_sha256_idx" ON "payment_checks"("store_id", "receipt_sha256");

-- 2. Intentos frenados -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS "payment_blocked_attempts" (
  "id" SERIAL NOT NULL,
  "store_id" INTEGER NOT NULL,
  "reason" VARCHAR(30) NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'open',
  "channel" VARCHAR(20) NOT NULL,
  "amount" DECIMAL(14,2),
  "notice_amount" DECIMAL(14,2),
  "payment_ref" VARCHAR(60),
  "conflicting_payment_ref" VARCHAR(60),
  "notice_id" INTEGER,
  "check_id" INTEGER,
  "receipt_sha256" VARCHAR(64),
  "user_id" INTEGER,
  "cash_session_id" INTEGER,
  "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at" TIMESTAMPTZ(6),
  "dedup_key" VARCHAR(120) NOT NULL,
  CONSTRAINT "payment_blocked_attempts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_blocked_attempts_store_id_dedup_key_key" ON "payment_blocked_attempts"("store_id", "dedup_key");
CREATE INDEX IF NOT EXISTS "payment_blocked_attempts_store_id_status_occurred_at_idx" ON "payment_blocked_attempts"("store_id", "status", "occurred_at");

-- 3. Llaves foráneas (RESTRICT, guardadas) ---------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_checks_store_id_fkey') THEN
    ALTER TABLE "payment_checks" ADD CONSTRAINT "payment_checks_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_blocked_attempts_store_id_fkey') THEN
    ALTER TABLE "payment_blocked_attempts" ADD CONSTRAINT "payment_blocked_attempts_store_id_fkey"
      FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;
  END IF;
END $$;

-- 4. Permiso para preguntar si entró un pago (no permite validarlo) ---------------
INSERT INTO "permissions" ("name", "description", "path", "method", "status", "is_system_permission", "created_at", "updated_at")
VALUES
  ('store:payments:check',
   'Preguntar si un pago ya entró al banco, sin poder validarlo',
   '/api/store/payment-checks', 'POST', 'active', FALSE,
   CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "granted", "created_at")
SELECT r."id", p."id", TRUE, CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p ON p."name" = 'store:payments:check'
WHERE r."name" IN ('owner', 'admin', 'manager')
  AND r."organization_id" IS NULL
ON CONFLICT DO NOTHING;
